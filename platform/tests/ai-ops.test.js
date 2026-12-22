/**
 * AI operations monitoring (Phase 7).
 *
 * The overview is computed from the task/event rows themselves: status totals
 * (zero-filled across all 14), per-agent volumes with a completion rate that is
 * null — not a fabricated 0% — when nothing has concluded, the attention count,
 * stale executions, per-tool outcomes, and 24h volumes. Approval expiry is applied
 * on load, so a lapsed approval counts as RECOMMENDATION rather than pending
 * forever. The attention queue carries each task's own reason (failure text,
 * linked ticket). Everything is Super-Admin territory: staff and customers are out.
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

const hoursAgo = (h) => new Date(Date.now() - h * 3_600_000).toISOString();
const minsAhead = (m) => new Date(Date.now() + m * 60_000).toISOString();

async function seedTasks(app, userId) {
  const base = { user_id: userId, title: 'seeded', summary: null, intent: null, idempotency_key: null, context: {} };
  const done = await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'sales.agent', status: 'COMPLETED',
    context: { order: { orderId: 'o1', reference: 'ORD-1' } },
    created_at: hoursAgo(2), updated_at: hoursAgo(1),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'sales.agent', status: 'FAILED',
    failure_reason: 'boom: upstream refused', created_at: hoursAgo(3), updated_at: hoursAgo(3),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'purchasing.agent', status: 'OUTCOME_UNKNOWN',
    created_at: hoursAgo(5), updated_at: hoursAgo(5),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'account.agent', status: 'ESCALATED',
    context: { ticketReference: 'TCK-TEST1' }, created_at: hoursAgo(26), updated_at: hoursAgo(26),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'technical-support.agent', status: 'INFORMATION_GATHERING',
    created_at: hoursAgo(0.5), updated_at: hoursAgo(0.5),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'sales.agent', status: 'AWAITING_APPROVAL',
    approval_expires_at: minsAhead(-10), created_at: hoursAgo(1), updated_at: hoursAgo(1),
  });
  await app.store.table('ai_agent_tasks').insert({
    ...base, id: uuidv7(), agent_slug: 'sales.agent', status: 'EXECUTION',
    approved_at: hoursAgo(48), created_at: hoursAgo(49), updated_at: hoursAgo(48),
  });

  const toolRun = (tool, outcome) => app.store.table('ai_agent_task_events').insert({
    id: uuidv7(), task_id: done.id, user_id: userId, actor: 'customer', type: 'TOOL_RUN',
    summary: `${tool} ${outcome}`, metadata: { tool, outcome }, created_at: hoursAgo(1),
  });
  await toolRun('knowledge.search', 'executed');
  await toolRun('knowledge.search', 'executed');
  await toolRun('catalog.options', 'failed');
}

const OVERVIEW = '/api/v1/admin/ai/agent-ops/overview';
const ATTENTION = '/api/v1/admin/ai/agent-ops/attention';

test('ai ops: overview aggregates the real rows; attention queue is actionable', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    const { token: admin } = await tokenFor(base, app, 'ops-admin@example.com', 'admin');
    const { token: staff } = await tokenFor(base, app, 'ops-staff@example.com', 'staff');
    const { token: alice, userId: aliceId } = await tokenFor(base, app, 'ops-alice@example.com');
    await seedTasks(app, aliceId);

    await t.test('overview counts every status, agent and tool honestly', async () => {
      const res = await jsonFetch(base, { path: OVERVIEW }, admin);
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      const o = res.data;
      assert.strictEqual(o.totals.tasks, 7);
      assert.strictEqual(o.totals.byStatus.COMPLETED, 1);
      assert.strictEqual(o.totals.byStatus.FAILED, 1);
      assert.strictEqual(o.totals.byStatus.ESCALATED, 1);
      assert.strictEqual(o.totals.byStatus.RECOMMENDATION, 1, 'the lapsed approval counts as RECOMMENDATION after expiry-on-load');
      assert.strictEqual(o.totals.byStatus.AWAITING_APPROVAL, 0);
      assert.strictEqual(o.totals.attentionCount, 3, 'FAILED + OUTCOME_UNKNOWN + ESCALATED');
      assert.strictEqual(o.totals.escalatedWithTicket, 1);
      assert.strictEqual(o.totals.staleExecutions, 1, 'the 48h-old approval is stale against the 24h window');
      assert.strictEqual(o.totals.createdLast24h, 5, 'the 26h-old escalation and the 49h-old execution are outside the window');
      assert.strictEqual(o.totals.toolRunsLast24h, 3);

      const sales = o.agents.find((a) => a.agent === 'sales.agent');
      assert.strictEqual(sales.total, 4);
      assert.strictEqual(sales.completed, 1);
      assert.strictEqual(sales.failed, 1);
      assert.strictEqual(sales.inFlight, 2, 'RECOMMENDATION + EXECUTION still open');
      assert.strictEqual(sales.completionRate, 50);

      const tech = o.agents.find((a) => a.agent === 'technical-support.agent');
      assert.strictEqual(tech.inFlight, 1);
      assert.strictEqual(tech.completionRate, null, 'nothing concluded yet — null, not a fabricated 0%');

      const kb = o.tools.find((x) => x.tool === 'knowledge.search');
      assert.deepStrictEqual([kb.executed, kb.failed, kb.total], [2, 0, 2]);
      const catalog = o.tools.find((x) => x.tool === 'catalog.options');
      assert.deepStrictEqual([catalog.executed, catalog.failed, catalog.total], [0, 1, 1]);
    });

    await t.test('attention queue carries reasons and ticket links', async () => {
      const res = await jsonFetch(base, { path: ATTENTION }, admin);
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      assert.strictEqual(res.data.count, 3);
      const escalated = res.data.tasks.find((x) => x.status === 'ESCALATED');
      assert.strictEqual(escalated.ticketReference, 'TCK-TEST1');
      assert.match(escalated.attentionReason, /TCK-TEST1/);
      const failed = res.data.tasks.find((x) => x.status === 'FAILED');
      assert.match(failed.attentionReason, /boom: upstream refused/);
      const unknown = res.data.tasks.find((x) => x.status === 'OUTCOME_UNKNOWN');
      assert.match(unknown.attentionReason, /could not be verified/);

      const onlyFailed = await jsonFetch(base, { path: `${ATTENTION}?status=FAILED` }, admin);
      assert.strictEqual(onlyFailed.data.count, 1);
      assert.strictEqual(onlyFailed.data.tasks[0].status, 'FAILED');

      const badStatus = await jsonFetch(base, { path: `${ATTENTION}?status=NOPE` }, admin);
      assert.strictEqual(badStatus.status, 400);
    });

    await t.test('staff and customers are refused', async () => {
      assert.strictEqual((await jsonFetch(base, { path: OVERVIEW }, staff)).status, 403);
      assert.strictEqual((await jsonFetch(base, { path: OVERVIEW }, alice)).status, 403);
      assert.strictEqual((await jsonFetch(base, { path: ATTENTION }, staff)).status, 403);
      assert.strictEqual((await jsonFetch(base, { path: ATTENTION }, alice)).status, 403);
    });
  } finally {
    await close();
  }
});

test('ai ops: an empty platform reports honest zeroes', async () => {
  const { base, app, close } = await startServer({});
  try {
    const { token: admin } = await tokenFor(base, app, 'ops-empty-admin@example.com', 'admin');
    const res = await jsonFetch(base, { path: OVERVIEW }, admin);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.data.totals.tasks, 0);
    assert.deepStrictEqual(res.data.agents, []);
    assert.deepStrictEqual(res.data.tools, []);
    assert.strictEqual(res.data.totals.byStatus.COMPLETED, 0);
    assert.strictEqual(res.data.totals.attentionCount, 0);
    const attention = await jsonFetch(base, { path: ATTENTION }, admin);
    assert.strictEqual(attention.data.count, 0);
  } finally {
    await close();
  }
});
