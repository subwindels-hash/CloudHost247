/**
 * Customer billing: read-only invoice and ledger views, caller-scoped.
 *
 * Ported from cloudhost247-node/src/routes/billing.ts. A customer only ever sees their own
 * invoices and ledger entries; the ledger is append-only elsewhere, so this module never writes.
 *
 * Phase 5E completion (2026-12-22): the detail view also carries what the portal renders — line
 * items resolved through the parent order, every payment attempt against the invoice, the linked
 * order and the customer — and the list/ledger views carry server-computed summary and standing
 * figures, so the screens never add up money client-side. All figures are computed here, in
 * integer minor units of each row's own currency (lib/money.js scales), never by summing floats.
 */
'use strict';

const { v } = require('../core/validate');
const { authenticate } = require('../lib/auth');
const { NotFoundError, ValidationError } = require('../core/errors');
const { uuidv7 } = require('../lib/ids');
const { subscriptionRow } = require('../lib/subscription-dto');
const { minorUnitScale, toMinorUnits } = require('../lib/money');

const name = 'billing';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function publicInvoice(row, order = null) {
  return {
    id: row.id,
    number: row.number,
    orderId: row.order_id ?? null,
    orderNumber: order?.reference ?? null,
    currency: row.currency,
    subtotal: row.subtotal,
    taxTotal: row.tax_total,
    discountTotal: row.discount_total,
    total: row.total,
    amountPaid: row.amount_paid,
    status: row.status,
    issuedAt: row.issued_at,
    dueAt: row.due_at,
    paidAt: row.paid_at,
  };
}

function publicLedger(row) {
  return {
    id: row.id,
    invoiceId: row.invoice_id ?? null,
    entryType: row.entry_type,
    amount: row.amount,
    currency: row.currency,
    description: row.description,
    createdAt: row.created_at,
  };
}

function publicPaymentAttempt(row) {
  return {
    id: row.id,
    gateway: row.gateway,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    reference: row.gateway_reference ?? null,
    failureReason: row.rejection_reason ?? null,
    createdAt: row.created_at,
    completedAt: row.confirmed_at ?? null,
  };
}

/** Invoice statuses that can still owe money. */
const OPEN_STATUSES = new Set(['unpaid', 'partially_paid']);

/** What an invoice still owes, in integer minor units of its own currency (never floated). */
function balanceMinor(row) {
  return Math.max(0, toMinorUnits(row.total, row.currency) - toMinorUnits(row.amount_paid, row.currency));
}

/**
 * Per-currency portal summary for the caller's invoices, computed server-side: how many invoices
 * are still open, how many are paid, and the total outstanding. Currencies are never merged —
 * a yen balance is not added into a dollar figure.
 */
function summarizeInvoices(rows) {
  const byCurrency = {};
  for (const row of rows) {
    const currency = row.currency ?? 'USD';
    const bucket = (byCurrency[currency] ??= { unpaidCount: 0, paidCount: 0, outstandingMinor: 0 });
    if (row.status === 'paid') bucket.paidCount += 1;
    const owed = balanceMinor(row);
    if (OPEN_STATUSES.has(row.status) && owed > 0) {
      bucket.unpaidCount += 1;
      bucket.outstandingMinor += owed;
    }
  }
  for (const [currency, bucket] of Object.entries(byCurrency)) {
    bucket.outstanding = bucket.outstandingMinor / 10 ** minorUnitScale(currency);
    delete bucket.outstandingMinor;
  }
  return byCurrency;
}

/**
 * Line items for an invoice's parent order, with the plan/product names the order snapshot did
 * not store resolved live from the catalog (the same resolution commerce's order views use).
 */
async function invoiceLineItems(store, invoice) {
  if (!invoice.order_id) return [];
  const { rows } = await store.table('order_items').find(
    { order_id: invoice.order_id },
    { orderBy: 'created_at' },
  );
  const resolved = [];
  for (const item of rows) {
    const plan = item.plan_id ? await store.table('catalog_product_plans').findById(item.plan_id) : null;
    const product = plan?.product_id ? await store.table('catalog_products').findById(plan.product_id) : null;
    resolved.push({
      id: item.id,
      description: item.description ?? plan?.name ?? product?.name ?? 'Plan',
      planName: plan?.name ?? null,
      billingPeriod: item.billing_cycle ?? null,
      quantity: item.quantity,
      unitPrice: item.unit_price,
      lineTotal: item.line_total,
      currency: invoice.currency,
    });
  }
  return resolved;
}

function register(router, deps) {
  const { store } = deps;

  router.get('/api/v1/invoices', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const { rows, total } = await store.table('invoices').find(
      { user_id: auth.id },
      { orderBy: '-created_at' }
    );
    // One caller-scoped order read resolves every row's order number (no per-row queries).
    const { rows: orders } = await store.table('orders').find({ user_id: auth.id });
    const orderById = new Map(orders.map((order) => [order.id, order]));
    ctx.json({
      invoices: rows.map((row) => publicInvoice(row, orderById.get(row.order_id))),
      total,
      summary: { byCurrency: summarizeInvoices(rows) },
    });
  });

  router.get('/api/v1/invoices/:id', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    // Scoped: someone else's invoice is a 404, never a 403.
    const invoice = await store.table('invoices').findOne({ id: ctx.params.id, user_id: auth.id });
    if (!invoice) throw new NotFoundError('Invoice not found');

    const [ledgerResult, items, paymentsResult, linkedOrder, customer] = await Promise.all([
      store.table('billing_ledger').find({ invoice_id: invoice.id }, { orderBy: 'created_at' }),
      invoiceLineItems(store, invoice),
      store.table('payments').find({ invoice_id: invoice.id }, { orderBy: '-created_at' }),
      invoice.order_id ? store.table('orders').findById(invoice.order_id) : Promise.resolve(null),
      store.table('users').findById(invoice.user_id),
    ]);
    // The order is only named when it is the caller's own — by construction it is (checkout wrote
    // both rows for this user), but the invoice scope above is not silently stretched to cover it.
    const order = linkedOrder && linkedOrder.user_id === auth.id ? linkedOrder : null;
    ctx.json({
      invoice: publicInvoice(invoice, order),
      ledger: ledgerResult.rows.map(publicLedger),
      items,
      payments: paymentsResult.rows.map(publicPaymentAttempt),
      order: order ? { id: order.id, reference: order.reference, status: order.status } : null,
      customer: customer ? { name: customer.full_name, email: customer.email } : null,
    });
  });

  router.get('/api/v1/billing/ledger', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const [{ rows, total }, activeServices, { rows: ownInvoices }] = await Promise.all([
      store.table('billing_ledger').find(
        { user_id: auth.id },
        { orderBy: '-created_at', limit: 200 }
      ),
      store.table('customer_services').count({ user_id: auth.id, status: 'active' }),
      store.table('invoices').find({ user_id: auth.id }),
    ]);
    const unpaidInvoices = Object.values(summarizeInvoices(ownInvoices))
      .reduce((sum, bucket) => sum + bucket.unpaidCount, 0);
    ctx.json({
      ledger: rows.map(publicLedger),
      total,
      standing: { activeServices, unpaidInvoices },
    });
  });

  router.get('/api/v1/billing/subscriptions', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const { rows } = await store.table('subscriptions').find({ user_id: auth.id }, { orderBy: '-created_at' });
    ctx.json({
      subscriptions: rows.map((s) => ({
        id: s.id,
        status: s.status,
        billingCycle: s.billing_cycle,
        renewsAt: s.renews_at,
        currentPeriodEnd: s.current_period_end,
      })),
    });
  });

  /**
   * Cancel the caller's own subscription. Cancellation takes effect at the end of the paid period
   * (cancel_at_period_end), and a subscription that is already cancelled/terminated/expired is
   * returned as-is with alreadyCancelled rather than erroring — the original's idempotent answer.
   */
  router.post('/api/v1/billing/subscriptions/:id/cancel', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    if (!UUID_RE.test(String(ctx.params.id ?? ''))) throw new ValidationError('id must be a valid UUID');

    const subscription = await store.table('subscriptions').findById(ctx.params.id);
    if (!subscription || subscription.user_id !== auth.id) throw new NotFoundError('No subscription was found with that id');

    if (['cancelled', 'terminated', 'expired'].includes(subscription.status)) {
      ctx.json({ subscription: subscriptionRow(subscription), alreadyCancelled: true });
      return;
    }

    const updated = await store.table('subscriptions').updateById(subscription.id, {
      status: 'cancelled',
      cancel_at_period_end: true,
      cancelled_at: new Date().toISOString(),
    });
    await store.table('audit_logs').insert({
      id: uuidv7(), actor_id: auth.id, actor_role: auth.role,
      action: 'subscription.cancelled', entity_type: 'subscription', entity_id: subscription.id,
      ip_address: ctx.ip, user_agent: ctx.userAgent,
    });
    ctx.json({ subscription: subscriptionRow(updated) });
  });

  /**
   * Request a plan change. The subscription keeps its current period — the change is priced into
   * the next renewal — so this records the request and returns the target plan as pendingPlanId
   * rather than mutating plan_id, exactly as the original does.
   */
  router.post('/api/v1/billing/subscriptions/:id/change-plan', async (ctx) => {
    const auth = await authenticate(ctx, deps);
    if (!UUID_RE.test(String(ctx.params.id ?? ''))) throw new ValidationError('id must be a valid UUID');
    // planSlug is accepted alongside planId because the public catalog is keyed by slug and never
    // exposes plan ids — without it a customer-facing client cannot name the plan it wants. Slugs
    // are unique per product (catalog_plans_slug_key), so a slug is resolved inside the product the
    // subscription is already on.
    const body = await ctx.validate(v.object({
      planId: v.string().uuid().optional(),
      planSlug: v.string().min(1).max(160).optional(),
    }));
    if (!body.planId && !body.planSlug) throw new ValidationError('planId or planSlug is required');

    const subscription = await store.table('subscriptions').findById(ctx.params.id);
    if (!subscription || subscription.user_id !== auth.id) throw new NotFoundError('No subscription was found with that id');

    let plan = body.planId
      ? await store.table('catalog_product_plans').findById(body.planId)
      : null;
    if (!plan && body.planSlug) {
      const current = subscription.plan_id
        ? await store.table('catalog_product_plans').findById(subscription.plan_id)
        : null;
      plan = current
        ? await store.table('catalog_product_plans').findOne({ product_id: current.product_id, slug: body.planSlug })
        : null;
      plan = plan ?? await store.table('catalog_product_plans').findOne({ slug: body.planSlug, status: 'active' });
    }
    if (!plan || plan.status !== 'active') {
      throw new NotFoundError(body.planSlug
        ? 'No purchasable plan was found with that slug'
        : 'No purchasable plan was found with that id');
    }
    if (subscription.status !== 'active') throw new ValidationError('Only active subscriptions can change plan');

    await store.table('audit_logs').insert({
      id: uuidv7(), actor_id: auth.id, actor_role: auth.role,
      action: 'subscription.plan_change_requested', entity_type: 'subscription', entity_id: subscription.id,
      ip_address: ctx.ip, user_agent: ctx.userAgent,
      after: { fromPlan: subscription.plan_id, toPlan: plan.id },
    });
    ctx.json({ subscription: subscriptionRow(subscription), pendingPlanId: plan.id });
  });
}

module.exports = { name, register };
