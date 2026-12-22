/**
 * Customer AI Assistant screen contract (AiAssistantPage).
 *
 * Walks the exact HTTP sequence the page performs for the canonical sales flow —
 * first message (questions), second message (recommendation), task list + detail,
 * approve, execute — asserting every response key the page renders, including the
 * recommendation/order fields on the task detail DTO it displays after reload.
 * Sources are pinned so the page, client, router and nav cannot drift from the API.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');

const PAGE_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'pages', 'AiAssistantPage.jsx'), 'utf8');
const API_CLIENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'lib', 'api.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'App.jsx'), 'utf8');

test('sources pin the page to the customer AI endpoints', () => {
  for (const fn of ['salesMessage', 'accountMessage', 'techsupportMessage', 'taskApprove', 'taskExecute', 'tasks(', 'prepareCheckout']) {
    assert.ok(PAGE_SRC.includes(fn), `page calls ${fn}`);
  }
  for (const endpoint of [
    '/api/v1/account/ai/sales/message',
    '/api/v1/account/ai/account/message',
    '/api/v1/account/ai/techsupport/message',
    '/api/v1/account/ai/tasks',
  ]) {
    assert.ok(API_CLIENT_SRC.includes(endpoint), `client hits ${endpoint}`);
  }
  assert.ok(APP_SRC.includes('path="/ai-assistant"'), 'route exists');
  assert.ok(APP_SRC.includes('to="/ai-assistant"'), 'nav links to the page');
  assert.ok(PAGE_SRC.includes('Place order &amp; verify') || PAGE_SRC.includes('Place order & verify'), 'execute action is labelled');
});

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
}

test('customer ai screen sequence: ask, answer, approve, execute, history', async () => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    await seedCatalog(app);
    await register(base, 'ai-screen-customer@example.com', 'SuperSecret123!');
    const login = await jsonFetch(base, {
      path: '/api/v1/auth/login', method: 'POST',
      body: { email: 'ai-screen-customer@example.com', password: 'SuperSecret123!' },
    });
    const token = login.data.accessToken;
    const post = (pathName, body) => jsonFetch(base, { path: pathName, method: 'POST', body }, token);

    const first = await post('/api/v1/account/ai/sales/message', {
      agent: 'sales.agent',
      message: 'I want to host my business website. I need a domain, SSL and professional email',
    });
    assert.strictEqual(first.status, 200, JSON.stringify(first.data));
    assert.ok(Array.isArray(first.data.questions) && first.data.questions.length >= 1, 'page renders the questions');
    const taskId = first.data.task.id;

    const second = await post('/api/v1/account/ai/sales/message', {
      taskId, message: 'example.com — shared hosting is fine, annual',
    });
    assert.strictEqual(second.data.stage, 'AWAITING_APPROVAL');
    assert.strictEqual(second.data.recommendation.items[0].planSlug, 'shared-starter', 'page renders recommendation items');
    assert.strictEqual(typeof second.data.recommendation.firstTermTotal, 'number');

    const list = await jsonFetch(base, { path: '/api/v1/account/ai/tasks' }, token);
    assert.strictEqual(list.data.tasks[0].id, taskId, 'page lists the consultation');

    const detailBefore = await jsonFetch(base, { path: `/api/v1/account/ai/tasks/${taskId}` }, token);
    assert.strictEqual(detailBefore.data.task.status, 'AWAITING_APPROVAL');
    assert.ok(detailBefore.data.task.recommendation.items.length >= 1, 'detail DTO carries the recommendation for reload rendering');
    assert.ok(detailBefore.data.events.length >= 3, 'detail carries the event history the page renders');

    const approved = await post(`/api/v1/account/ai/tasks/${taskId}/approve`, {});
    assert.strictEqual(approved.data.task.status, 'EXECUTION');

    const executed = await post(`/api/v1/account/ai/tasks/${taskId}/execute`, {});
    assert.strictEqual(executed.status, 200, JSON.stringify(executed.data));
    assert.strictEqual(executed.data.task.status, 'COMPLETED');
    assert.match(executed.data.order.reference, /^ORD-/, 'page renders the order reference');

    const detailAfter = await jsonFetch(base, { path: `/api/v1/account/ai/tasks/${taskId}` }, token);
    assert.strictEqual(detailAfter.data.task.order.reference, executed.data.order.reference, 'detail DTO carries the order for reload rendering');
    assert.ok(detailAfter.data.events.some((e) => e.type === 'VERIFIED'), 'history shows verification');
  } finally {
    await close();
  }
});
