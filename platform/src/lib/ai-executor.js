/**
 * Controlled transaction execution (Phase 6 of the autonomous-assistant program).
 *
 * The executor is the only path by which an approved AI task moves money-adjacent
 * state, and it is deliberately boring:
 *
 *   EXECUTION (approved, unexpired-within-window)
 *     -> prepare checkout from the approved recommendation (current catalog prices
 *        re-resolved; any change reported, never silently absorbed)
 *     -> submit the customer's real cart through commerce's single order path
 *        (`submitCartOrder`: order + items + invoice + ledger charge, atomically)
 *     -> VERIFICATION: re-read the authoritative rows and prove the write —
 *        order exists and is the customer's, items exist, invoice exists, the
 *        ledger charge exists exactly once under its idempotency key, and the
 *        totals agree to the cent
 *     -> COMPLETED only on that proof, with the invoice honestly reported as
 *        awaiting payment (the assistant neither takes payment nor claims it)
 *
 * Failure honesty:
 *  · A stale approval (older than the execution window) never executes; the task is
 *    escalated for review instead of spending a customer's old consent.
 *  · A cart that cannot be submitted leaves the task in EXECUTION for correction —
 *    nothing is marked failed that the customer can fix.
 *  · An order that was submitted but cannot be verified lands in OUTCOME_UNKNOWN,
 *    never COMPLETED, and `reconcileTask` re-verifies from the rows (adopting an
 *    order the customer submitted manually from the prepared cart rather than
 *    doubling it).
 *
 * Every step is evented concisely on the task; the executor never writes outside
 * the commerce tables and the task tables.
 */
'use strict';

const { uuidv7 } = require('./ids');
const { getOrCreateCart, resolvePlan, submitCartOrder } = require('../domains/commerce');
const { recordEvent, transitionTask } = require('./ai-tasks');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const EXECUTION_NEXT_STEPS = 'Your order is placed and invoice issued. Complete payment from your billing portal — the assistant does not take payment, and provisioning follows payment through the normal order flow.';

/**
 * Put the approved recommendation into the customer's real cart at CURRENT catalog
 * pricing. All plans resolve before anything is written: if a product changed or was
 * withdrawn since the recommendation, nothing is added and the caller is told.
 * Shared by the sales prepare-checkout endpoint and the executor.
 */
async function prepareCheckoutFromRecommendation(store, userId, recommendation) {
  if (!recommendation?.items?.length) {
    return { ok: false, code: 'no_recommendation', detail: 'This task has no approved recommendation to prepare.' };
  }
  const resolved = [];
  try {
    for (const item of recommendation.items) {
      if (!item.planSlug) continue;
      const { plan, pricing } = await resolvePlan(store, item.planSlug, item.billingCycle);
      resolved.push({ item, plan, pricing });
    }
  } catch (error) {
    return { ok: false, code: 'checkout_preparation_failed', detail: String(error?.message ?? error) };
  }
  if (resolved.length === 0) {
    return { ok: false, code: 'no_purchasable_items', detail: 'The approved recommendation has no purchasable items.' };
  }

  const cart = await getOrCreateCart(store, userId, null);
  const { rows: existing } = await store.table('cart_items').find({ cart_id: cart.id });
  const itemsAdded = [];
  const priceChanges = [];
  for (const { item, plan, pricing } of resolved) {
    const domain = item.role === 'domain' ? (item.domainName ?? null) : null;
    const alreadyThere = existing.some((row) => row.plan_id === plan.id
      && row.billing_cycle === item.billingCycle
      && (row.domain ?? null) === domain);
    if (alreadyThere) continue;
    await store.table('cart_items').insert({
      id: uuidv7(), cart_id: cart.id, plan_id: plan.id, quantity: 1,
      billing_cycle: item.billingCycle, currency: pricing.currency,
      unit_price: pricing.price, setup_fee: pricing.setup_fee, domain,
    });
    itemsAdded.push(item.planSlug);
    if (Number(pricing.price) !== Number(item.price) || Number(pricing.setup_fee ?? 0) !== Number(item.setupFee ?? 0)) {
      priceChanges.push({
        planSlug: item.planSlug, was: item.price, now: Number(pricing.price),
        wasSetupFee: item.setupFee ?? 0, nowSetupFee: Number(pricing.setup_fee ?? 0),
      });
    }
  }
  return {
    ok: true,
    checkout: {
      cartId: cart.id,
      preparedAt: new Date().toISOString(),
      itemsAdded,
      priceChanges,
    },
  };
}

/** The order this task belongs to, via its submitted order id or its prepared cart. */
async function findOrderForTask(store, task) {
  const orderId = task.context?.order?.orderId;
  if (orderId) {
    const order = await store.table('orders').findOne({ id: orderId });
    if (order && order.user_id === task.user_id) return order;
  }
  const cartId = task.context?.checkout?.cartId;
  if (cartId) {
    const order = await store.table('orders').findOne({ cart_id: cartId });
    if (order && order.user_id === task.user_id) return order;
  }
  return null;
}

/**
 * Prove an order against the authoritative rows. Returns every check outcome and the
 * list of failure codes — verification is a set of facts, not a vibe.
 */
async function verifyOrderIntegrity(store, orderId, userId) {
  const checks = {
    orderFound: false, itemsPresent: false, invoiceFound: false,
    ledgerChargeExactlyOnce: false, totalsAgree: false,
  };
  const failures = [];
  const order = await store.table('orders').findOne({ id: orderId });
  if (!order || order.user_id !== userId) {
    failures.push('order_not_found');
    return { ok: false, failures, checks };
  }
  checks.orderFound = true;

  const { rows: items } = await store.table('order_items').find({ order_id: orderId });
  checks.itemsPresent = items.length > 0;
  if (!checks.itemsPresent) failures.push('no_order_items');

  const invoice = await store.table('invoices').findOne({ order_id: orderId });
  checks.invoiceFound = Boolean(invoice);
  if (!invoice) failures.push('invoice_not_found');

  let ledgerCharge = null;
  if (invoice) {
    const { rows: ledger } = await store.table('billing_ledger').find({
      invoice_id: invoice.id, idempotency_key: `charge:${orderId}`,
    });
    checks.ledgerChargeExactlyOnce = ledger.length === 1;
    if (ledger.length === 0) failures.push('ledger_charge_missing');
    if (ledger.length > 1) failures.push('ledger_charge_duplicate');
    ledgerCharge = ledger[0] ?? null;
  }

  if (invoice && ledgerCharge) {
    checks.totalsAgree = Math.abs(round2(invoice.total) - round2(order.total)) < 0.001
      && Math.abs(round2(ledgerCharge.amount) - round2(order.total)) < 0.001;
    if (!checks.totalsAgree) failures.push('totals_mismatch');
  }

  return { ok: failures.length === 0, failures, checks, order, invoice: invoice ?? null };
}

async function patchContext(store, task, patch) {
  const context = { ...(task.context ?? {}), ...patch };
  await store.table('ai_agent_tasks').updateById(task.id, { context });
  return { ...task, context };
}

/**
 * Execute an approved task. Drives EXECUTION -> VERIFICATION -> COMPLETED (or the
 * honest failure states) and returns the outcome object the route maps to HTTP.
 * Callers guarantee: task.status === 'EXECUTION', customer-approved, transactional agent.
 */
async function executeApprovedTask(store, task, { executionWindowMinutes = 1440 } = {}) {
  if (task.approved_at
    && Date.now() - new Date(task.approved_at).getTime() > executionWindowMinutes * 60_000) {
    const updated = await transitionTask(store, task, 'ESCALATED', {
      actor: 'system',
      note: 'Approval aged out before execution; routed for review instead of executing stale consent.',
    });
    return { ok: false, code: 'approval_stale', task: updated };
  }

  if (!task.context?.checkout?.cartId) {
    const prepared = await prepareCheckoutFromRecommendation(store, task.user_id, task.context?.recommendation);
    if (!prepared.ok) {
      await recordEvent(store, task, {
        actor: 'system', type: 'EXECUTION_FAILED',
        summary: 'Checkout preparation failed before execution.',
        metadata: { code: prepared.code, detail: prepared.detail },
      });
      return { ok: false, code: prepared.code, detail: prepared.detail, task };
    }
    task = await patchContext(store, task, { checkout: prepared.checkout });
    await recordEvent(store, task, {
      actor: 'system', type: 'CHECKOUT_PREPARED',
      summary: `Checkout prepared in cart: ${prepared.checkout.itemsAdded.length} item(s) added from the approved recommendation.`,
      metadata: { cartId: prepared.checkout.cartId, itemsAdded: prepared.checkout.itemsAdded },
    });
  }

  let orderRef = null;
  const existing = await findOrderForTask(store, task);
  if (existing) {
    orderRef = {
      orderId: existing.id, reference: existing.reference,
      total: Number(existing.total), currency: existing.currency, adopted: true,
    };
    await recordEvent(store, task, {
      actor: 'system', type: 'ORDER_SUBMITTED',
      summary: `Existing order ${existing.reference} found for this task's cart; verifying it instead of submitting again.`,
      metadata: { orderId: existing.id, adopted: true },
    });
  } else {
    try {
      const submitted = await submitCartOrder(store, task.user_id);
      orderRef = {
        orderId: submitted.orderId, invoiceId: submitted.invoiceId,
        reference: submitted.reference, total: submitted.subtotal, currency: submitted.currency,
      };
      await recordEvent(store, task, {
        actor: 'system', type: 'ORDER_SUBMITTED',
        summary: `Order ${submitted.reference} submitted: ${submitted.subtotal} ${submitted.currency}.`,
        metadata: { orderId: submitted.orderId, invoiceId: submitted.invoiceId },
      });
    } catch (error) {
      const adoptable = await findOrderForTask(store, task);
      if (!adoptable) {
        await recordEvent(store, task, {
          actor: 'system', type: 'EXECUTION_FAILED',
          summary: `Order submission failed: ${String(error?.message ?? 'unknown')}`,
          metadata: { code: 'cart_not_submittable' },
        });
        return { ok: false, code: 'cart_not_submittable', detail: String(error?.message ?? error), task };
      }
      orderRef = {
        orderId: adoptable.id, reference: adoptable.reference,
        total: Number(adoptable.total), currency: adoptable.currency, adopted: true,
      };
      await recordEvent(store, task, {
        actor: 'system', type: 'ORDER_SUBMITTED',
        summary: `Existing order ${adoptable.reference} found for this task's cart; verifying it instead of submitting again.`,
        metadata: { orderId: adoptable.id, adopted: true },
      });
    }
  }

  task = await patchContext(store, task, { order: orderRef, submittedAt: new Date().toISOString() });
  task = await transitionTask(store, task, 'VERIFICATION', {
    actor: 'system', note: `Verifying order ${orderRef.reference} against billing records.`,
  });

  const verification = await verifyOrderIntegrity(store, orderRef.orderId, task.user_id);
  if (!verification.ok) {
    await recordEvent(store, task, {
      actor: 'system', type: 'VERIFICATION_FAILED',
      summary: `Verification failed for order ${orderRef.reference}: ${verification.failures.join(', ')}.`,
      metadata: { checks: verification.checks, failures: verification.failures },
    });
    task = await transitionTask(store, task, 'OUTCOME_UNKNOWN', {
      actor: 'system', note: 'Execution outcome could not be verified; routed to reconciliation.',
    });
    return { ok: false, code: 'verification_failed', failures: verification.failures, task };
  }

  await recordEvent(store, task, {
    actor: 'system', type: 'VERIFIED',
    summary: `Order ${verification.order.reference} verified against order items, invoice ${verification.invoice.number} and the billing ledger charge.`,
    metadata: { orderId: verification.order.id, invoiceId: verification.invoice.id },
  });
  task = await transitionTask(store, task, 'COMPLETED', {
    actor: 'system',
    note: `Order ${verification.order.reference} created and verified — invoice ${verification.invoice.number} for ${verification.order.total} ${verification.order.currency} awaiting payment.`,
  });
  return { ok: true, task, order: verification.order, invoice: verification.invoice };
}

/**
 * Re-verify a task whose outcome is unproven (VERIFICATION / OUTCOME_UNKNOWN /
 * RECONCILIATION_REQUIRED). Success walks it to COMPLETED through the legal edges;
 * continued failure parks it in RECONCILIATION_REQUIRED with the failure codes on
 * record. Read-only against commerce tables: reconciliation never writes orders.
 */
async function reconcileTask(store, task) {
  const order = await findOrderForTask(store, task);
  if (!order) {
    if (task.status === 'VERIFICATION' || task.status === 'OUTCOME_UNKNOWN') {
      task = await transitionTask(store, task, 'RECONCILIATION_REQUIRED', {
        actor: 'system', note: 'Reconciliation required: no order could be found for this task.',
      });
    }
    await recordEvent(store, task, {
      actor: 'system', type: 'RECONCILIATION_FAILED', summary: 'Reconciliation found no order for this task.',
    });
    return { ok: false, code: 'order_not_found', task };
  }

  if (task.context?.order?.orderId !== order.id) {
    task = await patchContext(store, task, {
      order: {
        orderId: order.id, reference: order.reference,
        total: Number(order.total), currency: order.currency, adopted: true,
      },
    });
  }

  const verification = await verifyOrderIntegrity(store, order.id, task.user_id);
  if (!verification.ok) {
    if (task.status === 'VERIFICATION' || task.status === 'OUTCOME_UNKNOWN') {
      task = await transitionTask(store, task, 'RECONCILIATION_REQUIRED', {
        actor: 'system', note: `Reconciliation: verification still failing (${verification.failures.join(', ')}).`,
      });
    }
    await recordEvent(store, task, {
      actor: 'system', type: 'RECONCILIATION_FAILED',
      summary: `Reconciliation verification failed for order ${order.reference}: ${verification.failures.join(', ')}.`,
      metadata: { checks: verification.checks, failures: verification.failures },
    });
    return { ok: false, code: 'verification_failed', failures: verification.failures, task };
  }

  await recordEvent(store, task, {
    actor: 'system', type: 'VERIFIED',
    summary: `Reconciliation verified order ${verification.order.reference} against order items, invoice ${verification.invoice.number} and the billing ledger charge.`,
    metadata: { orderId: verification.order.id, invoiceId: verification.invoice.id },
  });
  if (task.status === 'OUTCOME_UNKNOWN') {
    task = await transitionTask(store, task, 'RECONCILIATION_REQUIRED', {
      actor: 'system', note: 'Reconciliation verified the order; completing.',
    });
  }
  task = await transitionTask(store, task, 'COMPLETED', {
    actor: 'system',
    note: `Reconciled: order ${verification.order.reference} verified — invoice ${verification.invoice.number} awaiting payment.`,
  });
  return { ok: true, task, order: verification.order, invoice: verification.invoice };
}

module.exports = {
  EXECUTION_NEXT_STEPS,
  prepareCheckoutFromRecommendation,
  findOrderForTask,
  verifyOrderIntegrity,
  executeApprovedTask,
  reconcileTask,
};
