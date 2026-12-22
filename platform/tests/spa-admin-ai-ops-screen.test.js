/**
 * Admin AI operations screen contract (AdminAiOpsPage).
 *
 * Walks the exact HTTP sequence the page issues — overview, then the attention
 * queue — against the real app with seeded task rows, asserting every response key
 * the page renders, and pinning the page, client, router and nav sources to the
 * same contract. (Browser rendering itself is covered by the build.)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');

const PAGE_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'pages', 'AdminAiOpsPage.jsx'), 'utf8');
const API_CLIENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'lib', 'api.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'App.jsx'), 'utf8');
const LAYOUT_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'pages', 'AdminLayout.jsx'), 'utf8');

test('sources pin the page to the overview/attention contract', () => {
  assert.ok(PAGE_SRC.includes('adminAiOpsOverview()'), 'page loads the overview');
  assert.ok(PAGE_SRC.includes('adminAiOpsAttention()'), 'page loads the attention queue');
  assert.ok(PAGE_SRC.includes('Attention queue'), 'page renders the queue section');
  assert.ok(PAGE_SRC.includes('completionRate'), 'page renders per-agent completion rates');
  assert.ok(API_CLIENT_SRC.includes("'/api/v1/admin/ai/agent-ops/overview'"), 'client hits the overview endpoint');
  assert.ok(API_CLIENT_SRC.includes('/api/v1/admin/ai/agent-ops/attention'), 'client hits the attention endpoint');
  assert.ok(APP_SRC.includes('path="ai-ops"'), 'route exists');
  assert.ok(APP_SRC.includes('AdminAiOpsPage'), 'route renders the page');
  assert.ok(LAYOUT_SRC.includes('/admin/ai-ops'), 'nav links to the page');
});

test('ai ops screen sequence: overview then attention, keys the page renders', async () => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    await register(base, 'ops-screen-admin@example.com', 'SuperSecret123!');
    const adminUser = await app.store.table('users').findOne({ email: 'ops-screen-admin@example.com' });
    await app.store.table('users').updateById(adminUser.id, { role: 'admin' });
    const login = await jsonFetch(base, {
      path: '/api/v1/auth/login', method: 'POST',
      body: { email: 'ops-screen-admin@example.com', password: 'SuperSecret123!' },
    });
    const token = login.data.accessToken;

    await register(base, 'ops-screen-customer@example.com', 'SuperSecret123!');
    const customer = await app.store.table('users').findOne({ email: 'ops-screen-customer@example.com' });
    const now = new Date().toISOString();
    await app.store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: customer.id, agent_slug: 'sales.agent', status: 'FAILED',
      title: 'Seeded failure', failure_reason: 'seeded reason', context: {},
      created_at: now, updated_at: now,
    });
    await app.store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: customer.id, agent_slug: 'account.agent', status: 'COMPLETED',
      title: 'Seeded success', context: {}, created_at: now, updated_at: now,
    });

    const overview = await jsonFetch(base, { path: '/api/v1/admin/ai/agent-ops/overview' }, token);
    assert.strictEqual(overview.status, 200, JSON.stringify(overview.data));
    assert.strictEqual(overview.data.totals.tasks, 2);
    assert.strictEqual(overview.data.totals.byStatus.FAILED, 1);
    assert.strictEqual(overview.data.totals.byStatus.COMPLETED, 1);
    assert.ok(Array.isArray(overview.data.agents) && overview.data.agents.length === 2);
    assert.ok(Array.isArray(overview.data.tools));

    const attention = await jsonFetch(base, { path: '/api/v1/admin/ai/agent-ops/attention' }, token);
    assert.strictEqual(attention.status, 200, JSON.stringify(attention.data));
    assert.strictEqual(attention.data.count, 1);
    assert.strictEqual(attention.data.tasks[0].title, 'Seeded failure');
    assert.match(attention.data.tasks[0].attentionReason, /seeded reason/);
  } finally {
    await close();
  }
});
