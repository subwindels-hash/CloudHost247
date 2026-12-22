/**
 * Account intelligence (Phase 4).
 *
 * The Account Agent answers from the customer's own rows only:
 *  · payment-failure reasons come from the payment row (verbatim, absent = "no reason
 *    recorded"), never diagnosed;
 *  · SSL/domain expiry answers name the real seeded dates and stay inside their stated
 *    windows; empty checks render as honest empties;
 *  · invoices, services and the profile summary contain the asker's rows and never
 *    another customer's;
 *  · questions outside the checks get the capabilities list — no tool runs, no guess;
 *  · the INFORMATION_GATHERING -> COMPLETED edge concludes read-only consultations and
 *    is refused for transactional agents at the generic transition endpoint.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');

async function tokenFor(base, app, email) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return { token: login.data.accessToken, userId: user.id };
}

const say = (base, token, body) => jsonFetch(base, {
  path: '/api/v1/account/ai/account/message', method: 'POST', body,
}, token);
const getTask = (base, token, id) => jsonFetch(base, { path: `/api/v1/account/ai/tasks/${id}` }, token);

const DAY = 86_400_000;
const inDays = (d, extraMs = 0) => new Date(Date.now() + d * DAY + extraMs).toISOString();

async function seed(app, { aliceId, bobId }) {
  const now = new Date().toISOString();

  await app.store.table('payments').insert({
    id: uuidv7(), user_id: aliceId, gateway: 'stripe', currency: 'USD', amount: 4200,
    status: 'failed', rejection_reason: 'card_declined: insufficient funds',
    created_at: new Date(Date.now() - 3_600_000).toISOString(),
  });
  await app.store.table('payments').insert({
    id: uuidv7(), user_id: bobId, gateway: 'stripe', currency: 'USD', amount: 9999,
    status: 'failed', rejection_reason: 'bob_secret_reason',
    created_at: new Date(Date.now() - 1_800_000).toISOString(),
  });

  await app.store.table('invoices').insert({
    id: uuidv7(), user_id: aliceId, number: 'INV-ALICE-1', currency: 'USD', subtotal: 1500,
    total: 1500, amount_paid: 0, status: 'unpaid', issued_at: now, due_at: inDays(7), created_at: now,
  });
  await app.store.table('invoices').insert({
    id: uuidv7(), user_id: aliceId, number: 'INV-ALICE-2', currency: 'USD', subtotal: 700,
    total: 700, amount_paid: 700, status: 'paid', issued_at: now, created_at: now,
  });
  await app.store.table('invoices').insert({
    id: uuidv7(), user_id: bobId, number: 'INV-BOB-9', currency: 'USD', subtotal: 31337,
    total: 31337, amount_paid: 0, status: 'unpaid', issued_at: now, due_at: inDays(3), created_at: now,
  });

  const product = await app.store.table('catalog_products').insert({
    id: uuidv7(), slug: 'shared-hosting', name: 'Shared Hosting', category: 'hosting',
    status: 'active', sort_order: 0, metadata: {},
  });
  const plan = await app.store.table('catalog_product_plans').insert({
    id: uuidv7(), product_id: product.id, slug: 'shared-starter', name: 'Shared Starter',
    status: 'active', sort_order: 0, limits: {}, metadata: {},
  });
  await app.store.table('subscriptions').insert({
    id: uuidv7(), user_id: aliceId, plan_id: plan.id, status: 'active', billing_cycle: 'annual', created_at: now,
  });
  await app.store.table('customer_services').insert({
    id: uuidv7(), user_id: aliceId, status: 'active', created_at: now,
  });

  await app.store.table('customer_domains').insert({
    id: uuidv7(), user_id: aliceId, domain: 'alice-shop.com', registrar: 'test',
    expires_at: inDays(10, 12 * 3_600_000), auto_renew: true, created_at: now,
  });
  await app.store.table('customer_domains').insert({
    id: uuidv7(), user_id: bobId, domain: 'bob-secret.com', registrar: 'test',
    expires_at: inDays(5), auto_renew: false, created_at: now,
  });

  await app.store.table('ssl_certificates').insert({
    id: uuidv7(), user_id: aliceId, domain_name: 'alice-shop.com', status: 'active',
    expires_at: inDays(12, 12 * 3_600_000), auto_renew: false, created_at: now,
  });
  await app.store.table('ssl_certificates').insert({
    id: uuidv7(), user_id: aliceId, domain_name: 'legacy.alice-shop.com', status: 'failed',
    expires_at: null, auto_renew: false, created_at: now,
  });

  await app.store.table('support_tickets').insert({
    id: uuidv7(), user_id: aliceId, subject: 'Need help', status: 'open', created_at: now, updated_at: now,
  });
}

test('ai account: answers from the customer\'s own rows, refuses to guess', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    const { token: alice, userId: aliceId } = await tokenFor(base, app, 'acct-alice@example.com');
    const { token: bob, userId: bobId } = await tokenFor(base, app, 'acct-bob@example.com');
    await seed(app, { aliceId, bobId });

    let taskId;
    await t.test('greeting opens a consultation with the capabilities list', async () => {
      const reply = await say(base, alice, { message: 'hi there' });
      assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
      taskId = reply.data.task.id;
      assert.strictEqual(reply.data.task.agent, 'account.agent');
      assert.strictEqual(reply.data.answer, null);
      assert.ok(reply.data.capabilities.length >= 5);
    });

    await t.test('failed payment answer quotes the recorded reason, only the asker\'s', async () => {
      const reply = await say(base, alice, { taskId, message: 'why did my payment fail?' });
      assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
      assert.strictEqual(reply.data.intent, 'failed_payments');
      assert.match(reply.data.answer.headline, /1 failed payment/);
      const joined = reply.data.answer.lines.join('\n');
      assert.ok(joined.includes('card_declined: insufficient funds'), 'recorded reason verbatim');
      assert.ok(joined.includes('4200'), 'amount as stored');
      assert.ok(!joined.includes('bob_secret_reason'), "another customer's failure never surfaces");
    });

    await t.test('SSL answer names real dates and the failed certificate', async () => {
      const reply = await say(base, alice, { taskId, message: 'when does my SSL expire?' });
      assert.strictEqual(reply.data.intent, 'ssl_expiry');
      const joined = reply.data.answer.lines.join('\n');
      assert.ok(joined.includes('alice-shop.com'), 'own certificate named');
      assert.ok(/13 days/.test(joined), `expiry distance from the stored date (platform rounds up): ${joined}`);
      assert.ok(joined.includes('legacy.alice-shop.com') && /failed/.test(joined), 'failed cert reported as failed');
      assert.ok(!joined.includes('bob-secret.com'), "another customer's domain never surfaces");
    });

    await t.test('services, invoices, domains and profile stay inside the asker\'s rows', async () => {
      const services = await say(base, alice, { taskId, message: 'what services do I have?' });
      assert.strictEqual(services.data.intent, 'services');
      assert.ok(services.data.answer.lines.join(' ').includes('Shared Starter'));

      const invoices = await say(base, alice, { taskId, message: 'show my invoices' });
      assert.strictEqual(invoices.data.intent, 'invoices');
      const invJoined = invoices.data.answer.lines.join('\n');
      assert.ok(invJoined.includes('INV-ALICE-1') && invJoined.includes('INV-ALICE-2'));
      assert.ok(!invJoined.includes('INV-BOB-9'));

      const domains = await say(base, alice, { taskId, message: 'when does my domain expire?' });
      assert.strictEqual(domains.data.intent, 'domains_expiring');
      const domJoined = domains.data.answer.lines.join('\n');
      assert.ok(domJoined.includes('alice-shop.com') && /11 days/.test(domJoined));
      assert.ok(domJoined.includes('auto-renew on'));
      assert.ok(!domJoined.includes('bob-secret.com'));

      const profile = await say(base, alice, { taskId, message: 'account summary please' });
      assert.strictEqual(profile.data.intent, 'profile');
      const pJoined = profile.data.answer.lines.join('\n');
      assert.match(pJoined, /1 active services \(1 total\)/);
      assert.match(pJoined, /1 unpaid invoice\(s\) \(0 overdue\) totalling 1500 USD/);
      assert.match(pJoined, /1 failed payment\(s\) in the last 30 days/);
      assert.match(pJoined, /1 open support ticket\(s\) \(1 total\)/);
    });

    await t.test('an unmatched question runs no tool and guesses nothing', async () => {
      const before = (await getTask(base, alice, taskId)).data.events.filter((e) => e.type === 'TOOL_RUN').length;
      const reply = await say(base, alice, { taskId, message: 'what is the weather like today?' });
      assert.strictEqual(reply.status, 200);
      assert.strictEqual(reply.data.intent, null);
      assert.strictEqual(reply.data.answer, null);
      assert.ok(reply.data.capabilities.length >= 5);
      const after = (await getTask(base, alice, taskId)).data.events.filter((e) => e.type === 'TOOL_RUN').length;
      assert.strictEqual(after, before, 'no tool ran for the unmatched question');
    });

    await t.test('another customer cannot continue this consultation', async () => {
      const intruder = await say(base, bob, { taskId, message: 'show my invoices' });
      assert.strictEqual(intruder.status, 404);
    });

    await t.test('thanks concludes the consultation; further messages are refused', async () => {
      const done = await say(base, alice, { taskId, message: "thanks, that's all" });
      assert.strictEqual(done.status, 200, JSON.stringify(done.data));
      assert.strictEqual(done.data.task.status, 'COMPLETED');

      const late = await say(base, alice, { taskId, message: 'show my invoices' });
      assert.strictEqual(late.status, 409);
      assert.strictEqual(late.data.error, 'task_terminal');
    });

    await t.test('empty checks render as honest empties with their window', async () => {
      const reply = await say(base, bob, { message: 'when does my SSL expire?' });
      assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
      assert.strictEqual(reply.data.intent, 'ssl_expiry');
      assert.match(reply.data.answer.headline, /No SSL certificates are expiring within 30 days/);
    });

    await t.test('new tools are allowlisted per agent and owner-scoped at run-tool', async () => {
      const created = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'account.agent' },
      }, alice);
      const id = created.data.task.id;
      const runTool = (token, task, tool) => jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${task}/run-tool`, method: 'POST', body: { tool, params: { days: 30 } },
      }, token);

      const failed = await runTool(alice, id, 'account.payments.failed');
      assert.strictEqual(failed.status, 200, JSON.stringify(failed.data));
      assert.ok(failed.data.data.payments.some((p) => p.failureReason === 'card_declined: insufficient funds'));
      assert.ok(!JSON.stringify(failed.data.data).includes('bob_secret_reason'));

      const salesTask = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'sales.agent' },
      }, alice);
      const denied = await runTool(alice, salesTask.data.task.id, 'account.profile');
      assert.strictEqual(denied.status, 403);
      assert.strictEqual(denied.data.error, 'tool_not_allowed');
    });

    await t.test('IG -> COMPLETED is refused for transactional agents, allowed for account', async () => {
      const salesTask = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'sales.agent' },
      }, alice);
      const sid = salesTask.data.task.id;
      await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${sid}/transition`, method: 'POST', body: { to: 'INFORMATION_GATHERING' },
      }, alice);
      const refused = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${sid}/transition`, method: 'POST', body: { to: 'COMPLETED' },
      }, alice);
      assert.strictEqual(refused.status, 409);
      assert.strictEqual(refused.data.error, 'completion_not_available');

      const acctTask = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'account.agent' },
      }, alice);
      const aid = acctTask.data.task.id;
      await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${aid}/transition`, method: 'POST', body: { to: 'INFORMATION_GATHERING' },
      }, alice);
      const allowed = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${aid}/transition`, method: 'POST', body: { to: 'COMPLETED' },
      }, alice);
      assert.strictEqual(allowed.status, 200, JSON.stringify(allowed.data));
      assert.strictEqual(allowed.data.task.status, 'COMPLETED');
    });
  } finally {
    await close();
  }
});
