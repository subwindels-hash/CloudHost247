/**
 * Admin SMS screen contract (AdminSmsPage).
 *
 * Walks the exact HTTP sequence the page issues — providers, balance, verification list,
 * start, poll-on-read, finish, cancel — against the real app backed by a stateful stub
 * provider, asserting every response key the page renders and pinning the page + client
 * sources to the same contract. (Browser rendering itself is covered by `npm run smoke`.)
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { startServer, jsonFetch, register } = require('./helpers');

const PAGE_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'pages', 'AdminSmsPage.jsx'), 'utf8');
const API_CLIENT_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'lib', 'api.js'), 'utf8');
const APP_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'App.jsx'), 'utf8');
const LAYOUT_SRC = fs.readFileSync(path.join(__dirname, '..', 'spa', 'src', 'pages', 'AdminLayout.jsx'), 'utf8');

function stubProvider() {
  const state = { nextId: 500, otps: new Map() };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    const send = (status, payload) => { res.statusCode = status; res.end(payload ? JSON.stringify(payload) : ''); };

    if (req.method === 'POST' && req.url === '/api/v1/activations') {
      const activationId = ++state.nextId;
      send(200, {
        data: [{
          id: activationId, status: 4, phone: 79990001122, service: body.service, country: body.country,
          operator: 'axis', price: 0.15, verificationType: 'sms', otpLast: null, otpTotalCount: 0,
        }],
      });
    } else if (req.method === 'GET' && req.url.startsWith('/api/v1/balance')) {
      send(200, { status: 'success', data: { usd: 12.5, rub: 980 } });
    } else if (req.method === 'GET' && /\/otp\/last$/.test(req.url)) {
      const id = req.url.match(/activations\/(\d+)\//)[1];
      send(200, { data: state.otps.get(id) ?? null });
    } else if (req.method === 'POST' && /\/finish$/.test(req.url)) {
      send(204);
    } else if (req.method === 'DELETE' && /\/activations\/\d+$/.test(req.url)) {
      send(204);
    } else {
      send(404, { error: 'not_found' });
    }
  });
  return { server, state };
}

async function adminToken(base, app, email) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  await app.store.table('users').updateById(user.id, { role: 'super_admin' });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return login.data.accessToken;
}

test('admin sms screen: endpoint sequence and response contract', async () => {
  const { server: stub, state } = stubProvider();
  await new Promise((resolve) => { stub.listen(0, '127.0.0.1', resolve); });
  const stubBase = `http://127.0.0.1:${stub.address().port}`;

  const { base, app, close } = await startServer({
    HERO_SMS_API_KEY: 'screen-key-123',
    HERO_SMS_BASE_URL: stubBase,
    HERO_SMS_ACCOUNT_BASE_URL: stubBase,
  });
  try {
    const admin = await adminToken(base, app, 'sms-screen-admin@example.com');
    const customer = (await register(base, 'sms-screen-cust@example.com')).data.accessToken;

    // -- providers + balance (AdminSmsPage header cards) --
    const providers = await jsonFetch(base, { path: '/api/v1/admin/sms/providers' }, admin);
    assert.strictEqual(providers.status, 200);
    assert.strictEqual(providers.data.providers.length, 1);
    const provider = providers.data.providers[0];
    for (const key of ['id', 'label', 'configured', 'available', 'reason']) {
      assert.ok(key in provider, `provider row reads ${key}`);
    }
    assert.strictEqual(provider.id, 'herosms');

    const balance = await jsonFetch(base, { path: '/api/v1/admin/sms/providers/herosms/balance' }, admin);
    assert.strictEqual(balance.status, 200);
    assert.strictEqual(balance.data.provider, 'herosms');
    assert.strictEqual(balance.data.balance.data.usd, 12.5, 'the wallet figures ride through');

    // -- sessions: empty list, start, poll, finish --
    const empty = await jsonFetch(base, { path: '/api/v1/admin/sms/verifications' }, admin);
    assert.strictEqual(empty.status, 200);
    assert.strictEqual(empty.data.sessions.length, 0);

    const started = await jsonFetch(base, {
      path: '/api/v1/admin/sms/verifications', method: 'POST',
      body: { service: 'tg', country: 2, maxPrice: 0.5 },
    }, admin);
    assert.strictEqual(started.status, 201, JSON.stringify(started.data));
    const session = started.data.session;
    for (const key of ['id', 'activationId', 'phone', 'price', 'maxPrice', 'status', 'otp', 'service', 'country', 'createdAt']) {
      assert.ok(key in session, `session reads ${key}`);
    }
    assert.strictEqual(session.status, 'pending');

    const waiting = await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${session.id}` }, admin);
    assert.strictEqual(waiting.data.session.status, 'pending');
    assert.strictEqual(waiting.data.session.otp, null);

    state.otps.set(session.activationId, { smsCode: '424242', smsText: 'Your code is 424242', phoneFrom: '7900' });
    const arrived = await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${session.id}` }, admin);
    assert.strictEqual(arrived.data.session.status, 'code_received');
    assert.strictEqual(arrived.data.session.otp.code, '424242');

    const finished = await jsonFetch(base, {
      path: `/api/v1/admin/sms/verifications/${session.id}/finish`, method: 'POST', body: {},
    }, admin);
    assert.strictEqual(finished.status, 200);
    assert.strictEqual(finished.data.session.status, 'finished');

    // -- second session: cancel path + list order --
    const second = await jsonFetch(base, {
      path: '/api/v1/admin/sms/verifications', method: 'POST',
      body: { service: 'tg', country: 2, maxPrice: 0.5 },
    }, admin);
    const cancelled = await jsonFetch(base, {
      path: `/api/v1/admin/sms/verifications/${second.data.session.id}/cancel`, method: 'POST', body: {},
    }, admin);
    assert.strictEqual(cancelled.data.session.status, 'cancelled');

    const list = await jsonFetch(base, { path: '/api/v1/admin/sms/verifications' }, admin);
    assert.strictEqual(list.data.sessions.length, 2);
    assert.strictEqual(list.data.sessions[0].id, second.data.session.id, 'newest first');

    // -- staff gate --
    assert.strictEqual((await jsonFetch(base, { path: '/api/v1/admin/sms/providers' }, customer)).status, 403);

    // -- pin the page + client + routing to this contract --
    for (const key of ['adminSmsProviders', 'adminSmsBalance', 'adminSmsVerifications', 'adminSmsStartVerification', 'adminSmsFinishVerification', 'adminSmsCancelVerification', 'otp', 'maxPrice', 'phone']) {
      assert.ok(PAGE_SRC.includes(key), `AdminSmsPage uses '${key}'`);
    }
    for (const pathPart of ['/api/v1/admin/sms/providers', '/api/v1/admin/sms/verifications', '/finish', '/cancel']) {
      assert.ok(API_CLIENT_SRC.includes(pathPart), `adminApi covers ${pathPart}`);
    }
    assert.ok(APP_SRC.includes('AdminSmsPage') && APP_SRC.includes('path="sms"'), 'the page is routed at /admin/sms');
    assert.ok(LAYOUT_SRC.includes('/admin/sms'), 'the admin subnav links to the page');
  } finally {
    await close();
    await new Promise((resolve) => { stub.close(resolve); });
  }
});
