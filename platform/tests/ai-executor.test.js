/**
 * Controlled transaction execution (Phase 6).
 *
 * The executor submits the approved cart through commerce's single order path, then
 * VERIFIES against the authoritative rows (order, items, invoice, the ledger charge
 * under its idempotency key, totals agreeing) before any COMPLETED claim:
 *  · happy path ends COMPLETED with the invoice honestly "awaiting payment";
 *  · replaying execute returns the same order — never a second one;
 *  · an order the customer submitted manually from the prepared cart is adopted,
 *    not duplicated;
 *  · a stale approval never executes — the task escalates for review;
 *  · unapproved and non-transactional tasks are refused;
 *  · reconciliation re-verifies from the rows: success completes through legal
 *    edges, failure parks in RECONCILIATION_REQUIRED with the failure codes on record.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');

async function tokenFor(base, app, email, role) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  if (role) await app.store.table('users').updateById(user.id, { role });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return { token: login.data.accessToken, userId: user.id };
}

async function seedCatalog(app) {
  const product = await app.store.table('catalog_products').insert({
    id: uuidv7(), slug: 'shared-hosting', name: 'Shared Hosting', category: 'hosting',
    status: 'active', sort_order: 0, metadata: {},
  });
  const plan = await app.store.table('catalog_product_plans').insert({
    id: uuidv7(), product_id: product.id, slug: 'shared-starter', name: 'Shared Starter',
    status: 'active', sort_order: 0, limits: {}, metadata: {},
  });
  await app.store.table('catalog_plan_pricing').insert({
    id: uuidv7(), plan_id: plan.id, currency: 'USD', billing_cycle: 'annual', price: 59.88, setup_fee: 0, is_active: true,
  });
  const ssl = await app.store.table('catalog_products').insert({
    id: uuidv7(), slug: 'ssl-certificates', name: 'SSL Certificates', category: 'ssl',
    status: 'active', sort_order: 0, metadata: {},
  });
  const sslPlan = await app.store.table('catalog_product_plans').insert({
    id: uuidv7(), product_id: ssl.id, slug: 'ssl-standard', name: 'SSL Standard',
    status: 'active', sort_order: 0, limits: {}, metadata: {},
  });
  await app.store.table('catalog_plan_pricing').insert({
    id: uuidv7(), plan_id: sslPlan.id, currency: 'USD', billing_cycle: 'annual', price: 19.99, setup_fee: 0, is_active: true,
  });
}

const say = (base, token, body) => jsonFetch(base, {
  path: '/api/v1/account/ai/sales/message', method: 'POST', body,
}, token);
const approve = (base, token, id) => jsonFetch(base, {
  path: `/api/v1/account/ai/tasks/${id}/approve`, method: 'POST', body: {},
}, token);
const execute = (base, token, id) => jsonFetch(base, {
  path: `/api/v1/account/ai/tasks/${id}/execute`, method: 'POST', body: {},
}, token);

async function approvedTask(base, alice) {
  const first = await say(base, alice, { message: 'I want to host my business website. I need SSL' });
  const id = first.data.task.id;
  const second = await say(base, alice, { taskId: id, message: 'example.com, shared hosting, annual, no email' });
  assert.strictEqual(second.data.stage, 'AWAITING_APPROVAL', JSON.stringify(second.data));
  const approved = await approve(base, alice, id);
  assert.strictEqual(approved.status, 200);
  return id;
}

const ordersOf = async (app, userId) => (await app.store.table('orders').all()).filter((o) => o.user_id === userId);

test('ai executor: submit, verify, complete — exactly once', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    await seedCatalog(app);
    const { token: alice, userId: aliceId } = await tokenFor(base, app, 'exec-alice@example.com');
    const { token: admin } = await tokenFor(base, app, 'exec-admin@example.com', 'admin');

    let taskId;
    await t.test('execution submits via commerce and verifies against billing rows', async () => {
      taskId = await approvedTask(base, alice);
      const result = await execute(base, alice, taskId);
      assert.strictEqual(result.status, 200, JSON.stringify(result.data));
      assert.strictEqual(result.data.executed, true);
      assert.strictEqual(result.data.task.status, 'COMPLETED');
      assert.match(result.data.order.reference, /^ORD-/);
      assert.ok(Math.abs(result.data.order.total - 79.87) < 0.001, `total ${result.data.order.total}`);
      assert.strictEqual(result.data.invoice.status, 'unpaid', 'invoice honestly awaiting payment, not claimed paid');
      assert.match(result.data.nextSteps, /does not take payment/);
      assert.ok(result.data.task.outcome.includes(result.data.order.reference), 'outcome names the verified order');

      const orders = await ordersOf(app, aliceId);
      assert.strictEqual(orders.length, 1);
      const order = orders[0];
      const invoice = await app.store.table('invoices').findOne({ order_id: order.id });
      assert.ok(invoice, 'invoice row exists');
      const { rows: ledger } = await app.store.table('billing_ledger').find({
        invoice_id: invoice.id, idempotency_key: `charge:${order.id}`,
      });
      assert.strictEqual(ledger.length, 1, 'exactly one ledger charge under the idempotency key');
      assert.ok(Math.abs(Number(ledger[0].amount) - 79.87) < 0.001);
      const { rows: items } = await app.store.table('order_items').find({ order_id: order.id });
      assert.strictEqual(items.length, 2, 'hosting + SSL lines on the order');

      const detail = await jsonFetch(base, { path: `/api/v1/account/ai/tasks/${taskId}` }, alice);
      const types = detail.data.events.map((e) => e.type);
      assert.ok(types.includes('ORDER_SUBMITTED') && types.includes('VERIFIED'), `events: ${types.join(',')}`);
    });

    await t.test('replaying execute returns the same order, never a second', async () => {
      const replay = await execute(base, alice, taskId);
      assert.strictEqual(replay.status, 200);
      assert.strictEqual(replay.data.alreadyExecuted, true);
      assert.strictEqual((await ordersOf(app, aliceId)).length, 1);
    });

    await t.test('unapproved and non-transactional executions are refused', async () => {
      const pending = await say(base, alice, { message: 'I need SSL for my site' });
      const notApproved = await execute(base, alice, pending.data.task.id);
      assert.strictEqual(notApproved.status, 409);
      assert.strictEqual(notApproved.data.error, 'not_approved');

      const acct = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'account.agent' },
      }, alice);
      const wrongAgent = await execute(base, alice, acct.data.task.id);
      assert.strictEqual(wrongAgent.status, 409);
      assert.strictEqual(wrongAgent.data.error, 'not_transactional_agent');
    });

    await t.test('a manually submitted cart order is adopted, not duplicated', async () => {
      const id = await approvedTask(base, alice);
      const prepared = await jsonFetch(base, {
        path: `/api/v1/account/ai/sales/tasks/${id}/prepare-checkout`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(prepared.status, 200, JSON.stringify(prepared.data));

      const manual = await jsonFetch(base, { path: '/api/v1/orders', method: 'POST', body: {} }, alice);
      assert.strictEqual(manual.status, 201, JSON.stringify(manual.data));

      const result = await execute(base, alice, id);
      assert.strictEqual(result.status, 200, JSON.stringify(result.data));
      assert.strictEqual(result.data.task.status, 'COMPLETED');
      assert.strictEqual(result.data.order.reference, manual.data.reference, 'the manual order is the executed order');
      assert.strictEqual((await ordersOf(app, aliceId)).length, 2, 'one manual + one earlier execution; no executor duplicate');
    });

    await t.test('a stale approval escalates instead of executing', async () => {
      const id = await approvedTask(base, alice);
      await app.store.table('ai_agent_tasks').updateById(id, {
        approved_at: new Date(Date.now() - 48 * 3_600_000).toISOString(),
      });
      const stale = await execute(base, alice, id);
      assert.strictEqual(stale.status, 409);
      assert.strictEqual(stale.data.error, 'approval_stale');
      assert.strictEqual(stale.data.task.status, 'ESCALATED');
      assert.strictEqual((await ordersOf(app, aliceId)).length, 2, 'no order was submitted on stale consent');
    });

    await t.test('reconciliation verifies from the rows and parks failures honestly', async () => {
      const ghostId = uuidv7();
      await app.store.table('ai_agent_tasks').insert({
        id: ghostId, user_id: aliceId, agent_slug: 'sales.agent', status: 'OUTCOME_UNKNOWN',
        title: 'Ghost order', context: { order: { orderId: uuidv7(), reference: 'ORD-GHOST' } },
      });

      const failed = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${ghostId}/reconcile`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(failed.status, 200, JSON.stringify(failed.data));
      assert.strictEqual(failed.data.reconciled, false);
      assert.strictEqual(failed.data.code, 'order_not_found');
      assert.strictEqual(failed.data.task.status, 'RECONCILIATION_REQUIRED');

      const asCustomer = await jsonFetch(base, {
        path: `/api/v1/admin/ai/agent-tasks/${ghostId}/reconcile`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(asCustomer.status, 403, 'admin reconcile is admin authority');

      const asAdmin = await jsonFetch(base, {
        path: `/api/v1/admin/ai/agent-tasks/${ghostId}/reconcile`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(asAdmin.status, 200);
      assert.strictEqual(asAdmin.data.task.status, 'RECONCILIATION_REQUIRED', 'still parked, honestly');

      const realOrder = (await ordersOf(app, aliceId))[0];
      const verifyId = uuidv7();
      await app.store.table('ai_agent_tasks').insert({
        id: verifyId, user_id: aliceId, agent_slug: 'sales.agent', status: 'VERIFICATION',
        title: 'Verify me', context: { order: { orderId: realOrder.id, reference: realOrder.reference } },
      });
      const healed = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${verifyId}/reconcile`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(healed.status, 200, JSON.stringify(healed.data));
      assert.strictEqual(healed.data.reconciled, true);
      assert.strictEqual(healed.data.task.status, 'COMPLETED');
      assert.strictEqual(healed.data.order.reference, realOrder.reference);
    });

    await t.test('reconcile refuses tasks in the wrong state', async () => {
      const fresh = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'sales.agent' },
      }, alice);
      const wrong = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${fresh.data.task.id}/reconcile`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(wrong.status, 409);
      assert.strictEqual(wrong.data.error, 'not_reconcilable');
    });
  } finally {
    await close();
  }
});
