/**
 * Integration tests for the admin SMS surface: provider observability plus staff-operated
 * verification sessions. Drives the real app against a stateful local HeroSMS stub over real
 * HTTP — purchases, OTP polling, finish/cancel outcomes, persistence, audits, and the
 * 401/403/503 staff gates. No live provider traffic.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startServer, jsonFetch, register } = require('./helpers');

async function adminToken(base, app, email) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  await app.store.table('users').updateById(user.id, { role: 'super_admin' });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return { token: login.data.accessToken, userId: user.id };
}

/** A stateful stand-in for the HeroSMS activation API. */
function stubProvider() {
  const state = {
    nextId: 776,
    purchases: [],
    otps: new Map(),
    cancelRefused: new Set(),
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    const send = (status, payload) => { res.statusCode = status; res.end(payload ? JSON.stringify(payload) : ''); };

    if (req.method === 'POST' && req.url === '/api/v1/activations') {
      const activationId = ++state.nextId;
      state.purchases.push({ body, authorization: req.headers.authorization });
      send(200, {
        data: [{
          id: activationId, status: 4, phone: 79990001122, service: body.service, country: body.country,
          countryPhoneCode: 7, operator: 'axis', price: 0.15, verificationType: 'sms',
          createdAt: '2026-12-22T10:00:00.000000Z', expiredAt: '2026-12-22T10:20:00.000000Z',
          otpLast: null, otpTotalCount: 0,
        }],
      });
      return;
    }
    const otpMatch = req.url.match(/^\/api\/v1\/activations\/(\d+)\/otp\/last$/);
    if (req.method === 'GET' && otpMatch) {
      send(200, { data: state.otps.get(otpMatch[1]) ?? null });
      return;
    }
    const finishMatch = req.url.match(/^\/api\/v1\/activations\/(\d+)\/finish$/);
    if (req.method === 'POST' && finishMatch) { send(204); return; }
    const cancelMatch = req.url.match(/^\/api\/v1\/activations\/(\d+)$/);
    if (req.method === 'DELETE' && cancelMatch) {
      if (state.cancelRefused.has(cancelMatch[1])) {
        send(422, { status: 'error', error: 'code_already_received' });
      } else {
        send(204);
      }
      return;
    }
    send(404, { error: 'not_found' });
  });
  return { server, state };
}

test('integration: admin sms verification sessions', async (t) => {
  const { server: stub, state } = stubProvider();
  await new Promise((resolve) => { stub.listen(0, '127.0.0.1', resolve); });
  const stubBase = `http://127.0.0.1:${stub.address().port}`;

  const { base, app, close } = await startServer({
    HERO_SMS_API_KEY: 'integration-key-1',
    HERO_SMS_BASE_URL: stubBase,
    HERO_SMS_ACCOUNT_BASE_URL: stubBase,
  });
  try {
    const { token: admin, userId: adminId } = await adminToken(base, app, 'sms-sess-admin@example.com');
    const customer = (await register(base, 'sms-sess-cust@example.com')).data.accessToken;
    const SOME_UUID = '00000000-0000-4000-8000-000000000099';

    await t.test('the session surface is closed to anonymous callers and customers', async () => {
      const routes = [
        { method: 'POST', path: '/api/v1/admin/sms/verifications', body: { service: 'tg', country: 2, maxPrice: 0.5 } },
        { method: 'GET', path: '/api/v1/admin/sms/verifications' },
        { method: 'GET', path: `/api/v1/admin/sms/verifications/${SOME_UUID}` },
        { method: 'POST', path: `/api/v1/admin/sms/verifications/${SOME_UUID}/finish`, body: {} },
        { method: 'POST', path: `/api/v1/admin/sms/verifications/${SOME_UUID}/cancel`, body: {} },
      ];
      for (const route of routes) {
        assert.strictEqual((await jsonFetch(base, route)).status, 401, `anonymous ${route.method} ${route.path}`);
        assert.strictEqual((await jsonFetch(base, route, customer)).status, 403, `customer ${route.method} ${route.path}`);
      }
    });

    await t.test('starting refuses uncapped purchases and unknown providers before spending', async () => {
      const noCap = await jsonFetch(base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST', body: { service: 'tg', country: 2 },
      }, admin);
      assert.strictEqual(noCap.status, 400, 'maxPrice is required — no cap, no purchase');

      const unknown = await jsonFetch(base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST',
        body: { provider: 'nope', service: 'tg', country: 2, maxPrice: 0.5 },
      }, admin);
      assert.strictEqual(unknown.status, 404);

      const badService = await jsonFetch(base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST',
        body: { service: 't', country: 2, maxPrice: 0.5 },
      }, admin);
      assert.strictEqual(badService.status, 400);
      assert.strictEqual(state.purchases.length, 0, 'the wallet was never touched');
    });

    let sessionId;
    let activationId;
    let tSession2;
    await t.test('starting buys a capped number, persists the session and audits it', async () => {
      const started = await jsonFetch(base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST',
        body: { service: 'tg', country: 2, maxPrice: 0.5 },
      }, admin);
      assert.strictEqual(started.status, 201, JSON.stringify(started.data));
      const { session } = started.data;
      sessionId = session.id;
      activationId = session.activationId;
      assert.strictEqual(session.status, 'pending');
      assert.strictEqual(session.phone, '79990001122');
      assert.strictEqual(session.price, 0.15);
      assert.strictEqual(session.maxPrice, 0.5);
      assert.strictEqual(session.otp, null);

      assert.strictEqual(state.purchases.length, 1);
      const purchase = state.purchases[0];
      assert.strictEqual(purchase.authorization, 'ApiKey integration-key-1');
      assert.strictEqual(purchase.body.amount, 1);
      assert.strictEqual(purchase.body.maxPrice, 0.5);
      assert.strictEqual(purchase.body.fixedPrice, true, 'the cap rides as a fixed-price purchase');
      assert.strictEqual(purchase.body.resellerUserId, sessionId, 'ban attribution names this session');

      const stored = await app.store.table('sms_verification_sessions').findById(sessionId);
      assert.strictEqual(stored.started_by, adminId);
      assert.strictEqual(stored.activation_id, activationId);

      const auditRow = await app.store.table('audit_logs').findOne({
        action: 'sms_verification_started', entity_id: sessionId,
      });
      assert.ok(auditRow, 'the purchase is audited');
      assert.strictEqual(auditRow.actor_id, adminId);
      assert.strictEqual(auditRow.after.activationId, activationId);
      assert.strictEqual(auditRow.after.maxPrice, 0.5);
    });

    await t.test('reading an open session polls the provider and records a landed code', async () => {
      const waiting = await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${sessionId}` }, admin);
      assert.strictEqual(waiting.data.session.status, 'pending');
      assert.strictEqual(waiting.data.session.otp, null);
      assert.ok(!('providerError' in waiting.data));

      state.otps.set(activationId, {
        smsCode: '424242', smsText: 'Your Telegram code is 424242', phoneFrom: '7900', receivedAt: '2026-12-22T10:05:00.000000Z',
      });
      const arrived = await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${sessionId}` }, admin);
      assert.strictEqual(arrived.data.session.status, 'code_received');
      assert.strictEqual(arrived.data.session.otp.code, '424242');
      assert.strictEqual(arrived.data.session.otp.from, '7900');

      const stored = await app.store.table('sms_verification_sessions').findById(sessionId);
      assert.strictEqual(stored.status, 'code_received');
      assert.strictEqual(stored.otp_code, '424242', 'the code is persisted, not just echoed');
    });

    await t.test('finishing closes the session once; later transitions are conflicts', async () => {
      const finished = await jsonFetch(base, {
        path: `/api/v1/admin/sms/verifications/${sessionId}/finish`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(finished.status, 200, JSON.stringify(finished.data));
      assert.strictEqual(finished.data.session.status, 'finished');

      assert.ok(await app.store.table('audit_logs').findOne({
        action: 'sms_verification_finished', entity_id: sessionId,
      }), 'the finish is audited');

      const again = await jsonFetch(base, {
        path: `/api/v1/admin/sms/verifications/${sessionId}/finish`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(again.status, 409);
      assert.match(again.data.message, /status 'finished'/);

      const cancelAfter = await jsonFetch(base, {
        path: `/api/v1/admin/sms/verifications/${sessionId}/cancel`, method: 'POST', body: { reason: 'too late' },
      }, admin);
      assert.strictEqual(cancelAfter.status, 409);
    });

    await t.test('a provider cancel-refusal surfaces as 502 and leaves the session open', async () => {
      const started = await jsonFetch(base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST',
        body: { service: 'tg', country: 2, maxPrice: 0.5 },
      }, admin);
      assert.strictEqual(started.status, 201);
      const secondId = started.data.session.id;
      const secondActivation = started.data.session.activationId;

      state.otps.set(secondActivation, { smsCode: '111111' });
      await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${secondId}` }, admin);
      state.cancelRefused.add(secondActivation);

      const refused = await jsonFetch(base, {
        path: `/api/v1/admin/sms/verifications/${secondId}/cancel`, method: 'POST', body: { reason: 'changed mind' },
      }, admin);
      assert.strictEqual(refused.status, 502);
      assert.strictEqual(refused.data.error, 'SMS_PROVIDER_UNAVAILABLE');
      assert.match(refused.data.message, /code_already_received/, 'the provider refusal is named verbatim');
      const stored = await app.store.table('sms_verification_sessions').findById(secondId);
      assert.strictEqual(stored.status, 'code_received', 'a refused cancel does not close the session');

      state.cancelRefused.delete(secondActivation);
      const cancelled = await jsonFetch(base, {
        path: `/api/v1/admin/sms/verifications/${secondId}/cancel`, method: 'POST', body: { reason: 'changed mind' },
      }, admin);
      assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.data));
      assert.strictEqual(cancelled.data.session.status, 'cancelled');
      assert.strictEqual(cancelled.data.session.cancelReason, 'changed mind');

      const auditRow = await app.store.table('audit_logs').findOne({
        action: 'sms_verification_cancelled', entity_id: secondId,
      });
      assert.ok(auditRow, 'the cancel is audited');
      assert.strictEqual(auditRow.after.reason, 'changed mind');

      // Stash for the list assertions below.
      tSession2 = secondId;
    });

    await t.test('the list reads newest-first and filters by status', async () => {
      const all = await jsonFetch(base, { path: '/api/v1/admin/sms/verifications' }, admin);
      assert.strictEqual(all.status, 200);
      assert.ok(all.data.total >= 2);
      assert.strictEqual(all.data.sessions[0].id, tSession2, 'newest session first');

      const finished = await jsonFetch(base, { path: '/api/v1/admin/sms/verifications?status=finished' }, admin);
      assert.ok(finished.data.sessions.length >= 1);
      assert.ok(finished.data.sessions.every((s) => s.status === 'finished'), 'the status filter is exact');
      assert.ok(finished.data.sessions.some((s) => s.id === sessionId));
    });

    await t.test('malformed and unknown ids are refused by name', async () => {
      assert.strictEqual((await jsonFetch(base, { path: '/api/v1/admin/sms/verifications/not-a-uuid' }, admin)).status, 400);
      const missing = await jsonFetch(base, { path: `/api/v1/admin/sms/verifications/${SOME_UUID}` }, admin);
      assert.strictEqual(missing.status, 404);
      assert.match(missing.data.message, /No SMS verification session/);
    });
  } finally {
    await close();
    await new Promise((resolve) => { stub.close(resolve); });
  }

  await t.test('an unconfigured deployment refuses purchases with 503 naming the variable', async () => {
    const unconfigured = await startServer({ HERO_SMS_API_KEY: '' });
    try {
      const { token: admin } = await adminToken(unconfigured.base, unconfigured.app, 'sms-unconf-admin@example.com');
      const started = await jsonFetch(unconfigured.base, {
        path: '/api/v1/admin/sms/verifications', method: 'POST',
        body: { service: 'tg', country: 2, maxPrice: 0.5 },
      }, admin);
      assert.strictEqual(started.status, 503);
      assert.strictEqual(started.data.error, 'SMS_PROVIDER_NOT_CONFIGURED');
      assert.match(started.data.message, /HERO_SMS_API_KEY is unset/);
      const { rows } = await unconfigured.app.store.table('sms_verification_sessions').find({});
      assert.strictEqual(rows.length, 0, 'no session row is created for a refused purchase');
    } finally {
      await unconfigured.close();
    }
  });
});
