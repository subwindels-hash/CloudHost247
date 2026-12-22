/**
 * HeroSMS OTP webhook receiver tests.
 *
 * The provider pushes each incoming SMS as a JSON POST (field names `code`/`text`, unlike the
 * REST API's `smsCode`/`smsText`), unsigned — authentication is the documented source-IP
 * allowlist or, behind a proxy, a configured shared secret. These tests pin: recording a
 * landed code against its session, newest-wins dedupe under provider retries, ACK-200 for
 * strangers/duplicates/code-less deliveries, 400 for malformed payloads, and both
 * authentication modes (allowlist hit/miss, secret required/matched via header and query).
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, register } = require('./helpers');

async function deliver(base, payload, headers = {}) {
  const res = await fetch(`${base}/api/v1/webhooks/herosms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data };
}

async function seedSession(app, { activationId = '555', status = 'pending', otpCode = null, otpReceivedAt = null } = {}) {
  const user = await app.store.table('users').findOne({ email: 'hook-owner@example.com' });
  return app.store.table('sms_verification_sessions').insert({
    provider: 'herosms',
    activation_id: activationId,
    service: 'tg',
    country: 2,
    phone: '79990001122',
    price: 0.15,
    max_price: 0.5,
    status,
    otp_code: otpCode,
    otp_received_at: otpReceivedAt,
    started_by: user.id,
  });
}

test('integration: herosms webhook receiver (IP allowlist mode)', async (t) => {
  const { base, app, close } = await startServer({
    HERO_SMS_WEBHOOK_SOURCE_IPS: '127.0.0.1,::1,::ffff:127.0.0.1',
  });
  try {
    await register(base, 'hook-owner@example.com');
    const session = await seedSession(app);

    const payload = {
      id: 9001, activationId: 555, phoneFrom: '7900', service: 'tg',
      text: 'Your code is 999888', code: '999888', country: 2,
      receivedAt: '2026-12-22T10:05:00.000000Z',
    };

    await t.test('a well-formed delivery records the code and ACKs 200', async () => {
      const res = await deliver(base, payload);
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      assert.strictEqual(res.data.status, 'accepted');

      const stored = await app.store.table('sms_verification_sessions').findById(session.id);
      assert.strictEqual(stored.status, 'code_received');
      assert.strictEqual(stored.otp_code, '999888');
      assert.strictEqual(stored.otp_text, 'Your code is 999888');
      assert.strictEqual(stored.otp_from, '7900');
      assert.strictEqual(stored.otp_received_at, '2026-12-22T10:05:00.000000Z');

      const auditRow = await app.store.table('audit_logs').findOne({
        action: 'sms_otp_received', entity_id: session.id,
      });
      assert.ok(auditRow, 'the machine-recorded code is audited');
      assert.strictEqual(auditRow.actor_id, null);
      assert.strictEqual(auditRow.actor_role, 'system');
      assert.ok(!JSON.stringify(auditRow.after).includes('999888'), 'the code itself stays out of the audit trail');
    });

    await t.test('retries and stale deliveries ACK without overwriting', async () => {
      const retry = await deliver(base, payload);
      assert.strictEqual(retry.status, 200);

      const stale = await deliver(base, { ...payload, code: '111111', text: 'old code', receivedAt: '2026-12-22T10:01:00.000000Z' });
      assert.strictEqual(stale.status, 200);

      const stored = await app.store.table('sms_verification_sessions').findById(session.id);
      assert.strictEqual(stored.otp_code, '999888', 'the newest received code stands');
      const { rows } = await app.store.table('audit_logs').find({ action: 'sms_otp_received', entity_id: session.id });
      assert.strictEqual(rows.length, 1, 'exactly one recording audit');
    });

    await t.test('a newer resend replaces the recorded code', async () => {
      const resend = await deliver(base, {
        ...payload, code: '222222', text: 'Your new code is 222222', receivedAt: '2026-12-22T10:09:00.000000Z',
      });
      assert.strictEqual(resend.status, 200);
      const stored = await app.store.table('sms_verification_sessions').findById(session.id);
      assert.strictEqual(stored.otp_code, '222222');
    });

    await t.test('strangers, code-less deliveries and terminal sessions ACK harmlessly', async () => {
      const stranger = await deliver(base, { ...payload, activationId: 424242 });
      assert.strictEqual(stranger.status, 200);

      const codeless = await deliver(base, {
        ...payload, code: null, text: 'no code here', receivedAt: '2026-12-22T10:20:00.000000Z',
      });
      assert.strictEqual(codeless.status, 200);
      let stored = await app.store.table('sms_verification_sessions').findById(session.id);
      assert.strictEqual(stored.otp_code, '222222', 'a code-less delivery changes nothing');

      await app.store.table('sms_verification_sessions').updateById(session.id, { status: 'finished' });
      const late = await deliver(base, {
        ...payload, code: '333333', receivedAt: '2026-12-22T10:30:00.000000Z',
      });
      assert.strictEqual(late.status, 200);
      stored = await app.store.table('sms_verification_sessions').findById(session.id);
      assert.strictEqual(stored.status, 'finished');
      assert.strictEqual(stored.otp_code, '222222', 'terminal sessions are not reopened by deliveries');
    });

    await t.test('a payload without activationId is malformed, not ACKed', async () => {
      const res = await deliver(base, { code: '123456' });
      assert.strictEqual(res.status, 400);
      assert.match(res.data.message, /activationId is required/);
    });
  } finally {
    await close();
  }
});

test('integration: herosms webhook receiver (default allowlist refuses strangers)', async () => {
  const { base, app, close } = await startServer({});
  try {
    await register(base, 'hook-owner@example.com');
    const session = await seedSession(app);
    const res = await deliver(base, { activationId: 555, code: '999888', receivedAt: '2026-12-22T10:05:00.000000Z' });
    assert.strictEqual(res.status, 403);
    assert.strictEqual(res.data.error, 'HEROSMS_WEBHOOK_FORBIDDEN');
    const stored = await app.store.table('sms_verification_sessions').findById(session.id);
    assert.strictEqual(stored.status, 'pending', 'a refused delivery records nothing');
  } finally {
    await close();
  }
});

test('integration: herosms webhook receiver (shared-secret mode)', async () => {
  const { base, app, close } = await startServer({ HERO_SMS_WEBHOOK_SECRET: 'whsec-test-123456' });
  try {
    await register(base, 'hook-owner@example.com');
    const session = await seedSession(app);
    const payload = {
      activationId: 555, code: '999888', text: 'Your code is 999888', receivedAt: '2026-12-22T10:05:00.000000Z',
    };

    assert.strictEqual((await deliver(base, payload)).status, 403, 'no secret, no entry');
    assert.strictEqual((await deliver(base, payload, { 'x-herosms-secret': 'wrong-secret-value' })).status, 403);

    const viaHeader = await deliver(base, payload, { 'x-herosms-secret': 'whsec-test-123456' });
    assert.strictEqual(viaHeader.status, 200);
    let stored = await app.store.table('sms_verification_sessions').findById(session.id);
    assert.strictEqual(stored.otp_code, '999888');

    const viaQuery = await fetch(`${base}/api/v1/webhooks/herosms?secret=whsec-test-123456`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, code: '777777', receivedAt: '2026-12-22T10:12:00.000000Z' }),
    });
    assert.strictEqual(viaQuery.status, 200, 'the documented URL-carried secret also opens the gate');
    stored = await app.store.table('sms_verification_sessions').findById(session.id);
    assert.strictEqual(stored.otp_code, '777777');
  } finally {
    await close();
  }
});
