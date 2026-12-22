/**
 * AI agent task engine (Phase 2).
 *
 * Pins the durable lifecycle the specialized agents will work through:
 *  · creation is tenant-scoped and idempotent under a caller key;
 *  · only validated edges are traversable, and EXECUTION is reachable solely through the
 *    customer's unexpired approval — never the generic transition, never by an admin;
 *  · a lapsed approval returns the task to RECOMMENDATION and cannot be approved;
 *  · tools run through the allowlist boundary: unknown 404, not-allowlisted 403, wrong
 *    task state 409, executed reads scoped to the owning customer;
 *  · canonical agents can be disabled in the control plane and then refuse new work;
 *  · staff-only agents (administrative) refuse customer task creation outright.
 *
 * Money-moving execution does not exist yet (Phase 6); nothing here exercises it.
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

const CUSTOMER_TASKS = '/api/v1/account/ai/tasks';
const ADMIN_TASKS = '/api/v1/admin/ai/agent-tasks';
const create = (base, token, body) => jsonFetch(base, { path: CUSTOMER_TASKS, method: 'POST', body }, token);
const move = (base, token, id, to, note) => jsonFetch(base, {
  path: `${CUSTOMER_TASKS}/${id}/transition`, method: 'POST', body: { to, ...(note ? { note } : {}) },
}, token);
const approve = (base, token, id) => jsonFetch(base, { path: `${CUSTOMER_TASKS}/${id}/approve`, method: 'POST', body: {} }, token);

async function walk(base, token, id, ...statuses) {
  let last;
  for (const to of statuses) {
    last = await move(base, token, id, to);
    assert.strictEqual(last.status, 200, `transition to ${to} failed: ${JSON.stringify(last.data)}`);
  }
  return last.data.task;
}

test('ai tasks: lifecycle, approvals, allowlists and isolation', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    const { token: admin } = await tokenFor(base, app, 'tasks-admin@example.com', 'admin');
    const { token: alice, userId: aliceId } = await tokenFor(base, app, 'tasks-alice@example.com');
    const { token: bob } = await tokenFor(base, app, 'tasks-bob@example.com');

    let taskId;
    await t.test('creation is tenant-scoped; another customer sees nothing', async () => {
      const created = await create(base, alice, { agent: 'account.agent', title: 'Review my account', intent: 'account_review' });
      assert.strictEqual(created.status, 201, JSON.stringify(created.data));
      taskId = created.data.task.id;
      assert.strictEqual(created.data.task.status, 'UNDERSTANDING');
      assert.strictEqual(created.data.task.agent, 'account.agent');

      const asBob = await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${taskId}` }, bob);
      assert.strictEqual(asBob.status, 404, 'a foreign task id is indistinguishable from nonexistent');

      const bobList = await jsonFetch(base, { path: CUSTOMER_TASKS }, bob);
      assert.strictEqual(bobList.data.count, 0);

      const aliceList = await jsonFetch(base, { path: CUSTOMER_TASKS }, alice);
      assert.strictEqual(aliceList.data.count, 1);
    });

    await t.test('unknown agent 400; staff-only agent 403 for customers', async () => {
      const unknown = await create(base, alice, { agent: 'nope.agent' });
      assert.strictEqual(unknown.status, 400);
      assert.strictEqual(unknown.data.error, 'unknown_agent');

      const staffOnly = await create(base, alice, { agent: 'administrative.agent' });
      assert.strictEqual(staffOnly.status, 403);
      assert.strictEqual(staffOnly.data.error, 'agent_not_customer_facing');
    });

    await t.test('idempotency key replays the original task instead of duplicating', async () => {
      const first = await create(base, alice, { agent: 'sales.agent', idempotencyKey: 'req-123' });
      assert.strictEqual(first.status, 201);
      const second = await create(base, alice, { agent: 'sales.agent', idempotencyKey: 'req-123' });
      assert.strictEqual(second.status, 200);
      assert.strictEqual(second.data.idempotentReplay, true);
      assert.strictEqual(second.data.task.id, first.data.task.id);

      const { rows } = await app.store.table('ai_agent_tasks').find({ user_id: aliceId, idempotency_key: 'req-123' });
      assert.strictEqual(rows.length, 1);
    });

    await t.test('impossible transitions and EXECUTION-by-transition are refused', async () => {
      const jump = await move(base, alice, taskId, 'COMPLETED');
      assert.strictEqual(jump.status, 409);
      assert.strictEqual(jump.data.error, 'invalid_transition');

      await walk(base, alice, taskId, 'INFORMATION_GATHERING', 'AVAILABILITY_CHECK', 'RECOMMENDATION', 'AWAITING_APPROVAL');
      const sneaky = await move(base, alice, taskId, 'EXECUTION');
      assert.strictEqual(sneaky.status, 409);
      assert.strictEqual(sneaky.data.error, 'approval_required', 'only the approve endpoint crosses into EXECUTION');
    });

    await t.test('approval carries the task through execution to completion', async () => {
      const approved = await approve(base, alice, taskId);
      assert.strictEqual(approved.status, 200, JSON.stringify(approved.data));
      assert.strictEqual(approved.data.task.status, 'EXECUTION');
      assert.ok(approved.data.task.approvedAt, 'the approval is timestamped');

      await walk(base, alice, taskId, 'VERIFICATION');
      const done = await move(base, alice, taskId, 'COMPLETED', 'Verified in the authoritative system.');
      assert.strictEqual(done.status, 200);
      assert.strictEqual(done.data.task.outcome, 'Verified in the authoritative system.');

      const events = (await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${taskId}` }, alice)).data.events;
      const types = events.map((e) => e.type);
      assert.ok(types.includes('APPROVAL_REQUESTED') && types.includes('APPROVED'), `events: ${types.join(',')}`);
    });

    await t.test('a lapsed approval returns to RECOMMENDATION and cannot be approved', async () => {
      const created = await create(base, alice, { agent: 'purchasing.agent', title: 'Buy a domain' });
      const id = created.data.task.id;
      await walk(base, alice, id, 'INFORMATION_GATHERING', 'AVAILABILITY_CHECK', 'RECOMMENDATION', 'AWAITING_APPROVAL');

      await app.store.table('ai_agent_tasks').updateById(id, {
        approval_expires_at: new Date(Date.now() - 1000).toISOString(),
      });

      const late = await approve(base, alice, id);
      assert.strictEqual(late.status, 409);
      assert.strictEqual(late.data.error, 'approval_expired');

      const reread = await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${id}` }, alice);
      assert.strictEqual(reread.data.task.status, 'RECOMMENDATION');
      assert.ok(reread.data.events.some((e) => e.type === 'APPROVAL_EXPIRED'), 'the lapse is on the record');

      // Re-confirmation works: request again, approve fresh.
      await move(base, alice, id, 'AWAITING_APPROVAL');
      const fresh = await approve(base, alice, id);
      assert.strictEqual(fresh.status, 200);
    });

    await t.test('rejection returns to RECOMMENDATION; cancel rules hold', async () => {
      const created = await create(base, alice, { agent: 'sales.agent', title: 'Domain + SSL + email' });
      const id = created.data.task.id;
      await walk(base, alice, id, 'INFORMATION_GATHERING', 'AVAILABILITY_CHECK', 'RECOMMENDATION', 'AWAITING_APPROVAL');

      const rejected = await jsonFetch(base, {
        path: `${CUSTOMER_TASKS}/${id}/reject`, method: 'POST', body: { note: 'Too expensive this month.' },
      }, alice);
      assert.strictEqual(rejected.status, 200);
      assert.strictEqual(rejected.data.task.status, 'RECOMMENDATION');

      const cancelled = await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${id}/cancel`, method: 'POST', body: {} }, alice);
      assert.strictEqual(cancelled.status, 200);
      assert.strictEqual(cancelled.data.task.status, 'CANCELLED');

      const again = await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${id}/cancel`, method: 'POST', body: {} }, alice);
      assert.strictEqual(again.status, 409);
      assert.strictEqual(again.data.error, 'task_terminal');
    });

    await t.test('run-tool enforces existence, allowlist, state — and scopes reads to the owner', async () => {
      const now = new Date().toISOString();
      await app.store.table('invoices').insert({
        id: uuidv7(), user_id: aliceId, number: 'INV-ALICE-1', currency: 'USD', subtotal: 1000,
        total: 1000, amount_paid: 0, status: 'open', issued_at: now, created_at: now,
      });
      const bobUser = await app.store.table('users').findOne({ email: 'tasks-bob@example.com' });
      await app.store.table('invoices').insert({
        id: uuidv7(), user_id: bobUser.id, number: 'INV-BOB-1', currency: 'USD', subtotal: 2000,
        total: 2000, amount_paid: 0, status: 'open', issued_at: now, created_at: now,
      });
      await app.store.table('ai_support_knowledge').insert({
        id: uuidv7(), title: 'Renew SSL certificates',
        body: 'To renew certificates for an SSL product, open the SSL page and choose renew before expiry.',
      });

      const acct = await create(base, alice, { agent: 'account.agent', title: 'Show my invoices' });
      const acctId = acct.data.task.id;
      const runTool = (id, tool, params) => jsonFetch(base, {
        path: `${CUSTOMER_TASKS}/${id}/run-tool`, method: 'POST', body: { tool, params },
      }, alice);

      const invoices = await runTool(acctId, 'account.invoices.list', {});
      assert.strictEqual(invoices.status, 200, JSON.stringify(invoices.data));
      const numbers = invoices.data.data.invoices.map((i) => i.invoiceNumber);
      assert.ok(numbers.includes('INV-ALICE-1'), 'own invoice returned');
      assert.ok(!numbers.includes('INV-BOB-1'), "another customer's invoice never appears");

      const kb = await runTool(acctId, 'knowledge.search', { query: 'renew certificates' });
      assert.strictEqual(kb.status, 200, JSON.stringify(kb.data));
      assert.ok(JSON.stringify(kb.data.data).includes('Renew SSL'), 'knowledge result is the seeded entry, not an invention');

      const denied = await runTool(acctId, 'account.domains.list.', {});
      assert.strictEqual(denied.status, 404);
      assert.strictEqual(denied.data.error, 'tool_not_found');

      const sales = await create(base, alice, { agent: 'sales.agent', title: 'Recommend a package' });
      const notAllowed = await runTool(sales.data.task.id, 'account.invoices.list', {});
      assert.strictEqual(notAllowed.status, 403);
      assert.strictEqual(notAllowed.data.error, 'tool_not_allowed', 'allowlist is per-agent');

      const frozen = await runTool(taskId, 'knowledge.search', { query: 'renew' });
      assert.strictEqual(frozen.status, 409);
      assert.strictEqual(frozen.data.error, 'task_not_tool_ready', 'a COMPLETED task runs no tools');

      const events = (await jsonFetch(base, { path: `${CUSTOMER_TASKS}/${acctId}` }, alice)).data.events;
      assert.ok(events.filter((e) => e.type === 'TOOL_RUN').length >= 2, 'executed tool runs are evented');
    });

    await t.test('admin oversight: list/inspect/transition; cannot approve for the customer', async () => {
      const asCustomer = await jsonFetch(base, { path: ADMIN_TASKS }, alice);
      assert.strictEqual(asCustomer.status, 403);

      const list = await jsonFetch(base, { path: `${ADMIN_TASKS}?status=CANCELLED` }, admin);
      assert.strictEqual(list.status, 200);
      assert.ok(list.data.tasks.every((t) => t.status === 'CANCELLED'));
      assert.ok(list.data.count >= 1);

      const created = await create(base, alice, { agent: 'technical-support.agent', title: 'VPS unreachable' });
      const id = created.data.task.id;
      await walk(base, alice, id, 'INFORMATION_GATHERING', 'AVAILABILITY_CHECK', 'RECOMMENDATION', 'AWAITING_APPROVAL');

      const adminExec = await jsonFetch(base, {
        path: `${ADMIN_TASKS}/${id}/transition`, method: 'POST', body: { to: 'EXECUTION' },
      }, admin);
      assert.strictEqual(adminExec.status, 409);
      assert.strictEqual(adminExec.data.error, 'approval_required', 'approval is customer authority, even for admins');

      const escalated = await move(base, alice, id, 'ESCALATED');
      assert.strictEqual(escalated.status, 200);
      const resumed = await jsonFetch(base, {
        path: `${ADMIN_TASKS}/${id}/transition`, method: 'POST', body: { to: 'UNDERSTANDING' },
      }, admin);
      assert.strictEqual(resumed.status, 200, JSON.stringify(resumed.data));
      assert.strictEqual(resumed.data.task.status, 'UNDERSTANDING');
    });

    await t.test('disabling a canonical agent refuses new tasks until re-enabled', async () => {
      const created = await jsonFetch(base, {
        path: '/api/v1/admin/ai/agents', method: 'POST', body: { name: 'Sales Agent', slug: 'sales.agent' },
      }, admin);
      assert.strictEqual(created.status, 201, JSON.stringify(created.data));
      const agentId = created.data.agent.id;
      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${agentId}/enabled`, method: 'POST', body: { enabled: false },
      }, admin);

      const refused = await create(base, alice, { agent: 'sales.agent' });
      assert.strictEqual(refused.status, 503);
      assert.strictEqual(refused.data.error, 'agent_disabled');

      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${agentId}/enabled`, method: 'POST', body: { enabled: true },
      }, admin);
      const back = await create(base, alice, { agent: 'sales.agent' });
      assert.strictEqual(back.status, 201, 're-enabling restores task creation');
    });
  } finally {
    await close();
  }
});
