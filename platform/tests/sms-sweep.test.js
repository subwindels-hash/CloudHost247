/**
 * SMS session sweep tests: the polling fallback that records landed codes for pending
 * sessions (webhooks remain primary), expires stale rows the provider has auto-refunded,
 * no-ops when HeroSMS is unconfigured, and is registered in the scheduler tick.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startServer, register } = require('./helpers');
const { runSmsSessionSweep, EXPIRY_MS } = require('../src/lib/sms-sweep');
const { runDueSweeps } = require('../src/lib/scheduler');

function stubProvider() {
  const state = { otps: new Map(), reads: [] };
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const match = req.url.match(/^\/api\/v1\/activations\/(\d+)\/otp\/last$/);
    if (req.method === 'GET' && match) {
      state.reads.push(match[1]);
      res.end(JSON.stringify({ data: state.otps.get(match[1]) ?? null }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  return { server, state };
}

async function seedSession(app, ownerId, { activationId, status = 'pending', createdAt } = {}) {
  return app.store.table('sms_verification_sessions').insert({
    provider: 'herosms',
    activation_id: activationId,
    service: 'tg',
    country: 2,
    phone: '79990001122',
    price: 0.15,
    max_price: 0.5,
    status,
    started_by: ownerId,
    ...(createdAt ? { created_at: createdAt } : {}),
  });
}

test('integration: sms session sweep records codes, expires stale rows, skips unconfigured', async (t) => {
  const { server: stub, state } = stubProvider();
  await new Promise((resolve) => { stub.listen(0, '127.0.0.1', resolve); });
  const stubBase = `http://127.0.0.1:${stub.address().port}`;

  const { base, app, close } = await startServer({
    HERO_SMS_API_KEY: 'sweep-key-123',
    HERO_SMS_BASE_URL: stubBase,
  });
  try {
    await register(base, 'sweep-owner@example.com');
    const owner = await app.store.table('users').findOne({ email: 'sweep-owner@example.com' });

    const withCode = await seedSession(app, owner.id, { activationId: '601' });
    const stillWaiting = await seedSession(app, owner.id, { activationId: '602' });
    const stale = await seedSession(app, owner.id, {
      activationId: '603',
      createdAt: new Date(Date.now() - EXPIRY_MS - 60000).toISOString(),
    });
    const alreadyCoded = await seedSession(app, owner.id, { activationId: '604', status: 'code_received' });

    state.otps.set('601', { smsCode: '135790', smsText: 'Your code is 135790', phoneFrom: '7900', receivedAt: '2026-12-22T10:05:00.000000Z' });

    const report = await runSmsSessionSweep({ store: app.store, config: app.config });
    assert.deepStrictEqual(
      { polled: report.polled, codesRecorded: report.codesRecorded, expired: report.expired, failed: report.failed },
      { polled: 2, codesRecorded: 1, expired: 1, failed: 0 },
    );
    assert.deepStrictEqual([...state.reads].sort(), ['601', '602'], 'only fresh pending sessions are polled');

    const recorded = await app.store.table('sms_verification_sessions').findById(withCode.id);
    assert.strictEqual(recorded.status, 'code_received');
    assert.strictEqual(recorded.otp_code, '135790');
    assert.ok(await app.store.table('audit_logs').findOne({
      action: 'sms_otp_received', entity_id: withCode.id,
    }), 'the sweep-recorded code is audited as a system event');

    const waiting = await app.store.table('sms_verification_sessions').findById(stillWaiting.id);
    assert.strictEqual(waiting.status, 'pending');

    const expiredRow = await app.store.table('sms_verification_sessions').findById(stale.id);
    assert.strictEqual(expiredRow.status, 'expired');
    assert.ok(await app.store.table('audit_logs').findOne({
      action: 'sms_verification_expired', entity_id: stale.id,
    }), 'expiry is audited');

    const untouched = await app.store.table('sms_verification_sessions').findById(alreadyCoded.id);
    assert.strictEqual(untouched.status, 'code_received', 'coded sessions await an operator, not the sweep');

    await t.test('unconfigured deployments skip without touching the provider', async () => {
      const readsBefore = state.reads.length;
      const skipped = await runSmsSessionSweep({ store: app.store, config: {} });
      assert.strictEqual(skipped.skipped, 'not_configured');
      assert.strictEqual(skipped.polled, 0);
      assert.strictEqual(state.reads.length, readsBefore);
    });

    await t.test('the scheduler tick carries the sweep', async () => {
      const tick = await runDueSweeps(app.deps);
      assert.ok('smsSessions' in tick.sweeps, 'sms-sessions sweep is registered');
      assert.ok(!tick.errors.some((e) => e.sweep === 'sms-sessions'), 'the sweep itself did not error');
    });
  } finally {
    await close();
    await new Promise((resolve) => { stub.close(resolve); });
  }
});
