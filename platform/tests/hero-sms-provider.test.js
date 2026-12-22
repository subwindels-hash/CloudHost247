/**
 * HeroSMS provider + SMS verification lifecycle tests.
 *
 * The wire protocol is pinned against a scripted fetch (request shape, auth header, error
 * mapping, unconfigured refusals naming HERO_SMS_API_KEY); the lifecycle service is pinned
 * over scripted OTP polling (code → finish, timeout → refund-cancel, uncapped purchase
 * refused); and the admin routes are integration-tested against a local stub provider over
 * real HTTP — no test ever touches the live HeroSMS hosts or spends wallet balance.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { startServer, jsonFetch, register } = require('./helpers');
const heroSms = require('../src/lib/sms-providers/hero-sms');
const { getSmsProvider, listSmsProviders, smsProviderStatus } = require('../src/lib/sms-providers');
const {
  startVerification, pollForCode, verifyBySms, HeroSmsPollTimeoutError,
} = require('../src/lib/sms-verification');

const CONFIG = { HERO_SMS_API_KEY: 'test-key-123456' };

const ACTIVATION = {
  id: 123456, status: 4, phone: 79991234567, service: 'tg', country: 2, countryPhoneCode: 7,
  operator: 'axis', price: 0.4321, createdAt: '2025-12-16T10:30:00.000000Z',
  expiredAt: '2025-12-16T10:50:00.000000Z', verificationType: 'sms', subtype: 1,
  otpLast: null, otpTotalCount: 0,
};

/** A fetch stand-in: records every call, delegates the response to `handler(url, init)`. */
function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    const { status = 200, body = null } = await handler(String(url), init, calls.length);
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    };
  };
  impl.calls = calls;
  return impl;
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

test('herosms client: configuration refusals name the missing variable', async () => {
  const fetchImpl = fakeFetch(() => ({ body: { data: [] } }));
  for (const call of [
    () => heroSms.purchaseActivation({}, { service: 'tg', country: 2 }, { fetchImpl }),
    () => heroSms.cancelActivation({}, 1, { fetchImpl }),
    () => heroSms.finishActivation({}, 1, { fetchImpl }),
    () => heroSms.getLastOtp({}, 1, { fetchImpl }),
    () => heroSms.getBalance({}, { fetchImpl }),
  ]) {
    await assert.rejects(call, (err) => {
      assert.ok(err instanceof heroSms.HeroSmsNotConfiguredError, `typed refusal, got ${err}`);
      assert.match(err.message, /HERO_SMS_API_KEY is unset/);
      return true;
    });
  }
  assert.strictEqual(fetchImpl.calls.length, 0, 'an unconfigured provider never reaches the network');
});

test('herosms client: purchase sends the documented shape and maps the activation', async () => {
  const fetchImpl = fakeFetch(() => ({ body: { data: [ACTIVATION] } }));
  const bought = await heroSms.purchaseActivation(CONFIG, {
    service: 'tg', country: 2, maxPrice: 0.5, resellerUserId: 'user-42',
  }, { fetchImpl });

  assert.strictEqual(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.strictEqual(url, 'https://hero-sms.com/api/v1/activations');
  assert.strictEqual(init.method, 'POST');
  assert.strictEqual(init.headers.Authorization, 'ApiKey test-key-123456');
  assert.strictEqual(init.headers['Content-Type'], 'application/json');
  const sent = JSON.parse(init.body);
  assert.deepStrictEqual(sent, {
    service: 'tg', country: 2, amount: 1, resellerUserId: 'user-42', maxPrice: 0.5, fixedPrice: true,
  });

  assert.strictEqual(bought.length, 1);
  assert.strictEqual(bought[0].id, 123456);
  assert.strictEqual(bought[0].phone, '79991234567');
  assert.strictEqual(bought[0].price, 0.4321);
  assert.strictEqual(bought[0].statusCode, 4);
  assert.strictEqual(bought[0].status, 'unknown_4', 'undocumented lifecycle codes stay raw, never guessed');
  assert.strictEqual(bought[0].otpLast, null);

  // The enumerated completed statuses keep their documented labels.
  assert.strictEqual(heroSms.statusLabel(6), 'completed');
  assert.strictEqual(heroSms.statusLabel(8), 'cancelled');
  assert.strictEqual(heroSms.statusLabel(10), 'refunded');
});

test('herosms client: local input validation fires before any request', async () => {
  const fetchImpl = fakeFetch(() => ({ body: { data: [] } }));
  await assert.rejects(
    heroSms.purchaseActivation(CONFIG, { service: 't', country: 2 }, { fetchImpl }),
    heroSms.HeroSmsValidationError,
  );
  await assert.rejects(
    heroSms.purchaseActivation(CONFIG, { service: 'tg', country: 1000 }, { fetchImpl }),
    heroSms.HeroSmsValidationError,
  );
  await assert.rejects(
    heroSms.purchaseActivation(CONFIG, { service: 'tg', country: 2, verificationType: 'pigeon' }, { fetchImpl }),
    heroSms.HeroSmsValidationError,
  );
  assert.strictEqual(fetchImpl.calls.length, 0);
});

test('herosms client: cancel and finish are the documented 204 calls', async () => {
  const fetchImpl = fakeFetch(() => ({ status: 204, body: null }));
  assert.strictEqual(await heroSms.cancelActivation(CONFIG, 123456, { fetchImpl }), true);
  assert.strictEqual(await heroSms.finishActivation(CONFIG, 123456, { fetchImpl }), true);
  assert.strictEqual(fetchImpl.calls[0].url, 'https://hero-sms.com/api/v1/activations/123456');
  assert.strictEqual(fetchImpl.calls[0].init.method, 'DELETE');
  assert.strictEqual(fetchImpl.calls[1].url, 'https://hero-sms.com/api/v1/activations/123456/finish');
  assert.strictEqual(fetchImpl.calls[1].init.method, 'POST');
});

test('herosms client: OTP reads normalize the code or its absence', async () => {
  const withCode = fakeFetch(() => ({
    body: {
      data: {
        smsCode: '987654', smsText: 'Your verification code is 987654',
        receivedAt: '2025-12-16T10:31:00.000000Z', phoneFrom: '89854', type: 'sms',
      },
    },
  }));
  assert.deepStrictEqual(await heroSms.getLastOtp(CONFIG, 123456, { fetchImpl: withCode }), {
    code: '987654', text: 'Your verification code is 987654', receivedAt: '2025-12-16T10:31:00.000000Z', from: '89854', type: 'sms',
  });

  const waiting = fakeFetch(() => ({ body: { data: null } }));
  assert.strictEqual(await heroSms.getLastOtp(CONFIG, 123456, { fetchImpl: waiting }), null);
});

test('herosms client: HTTP failures map to typed errors and never leak the key', async () => {
  const cases = [
    { status: 401, body: { error: 'unauthorized' }, cls: heroSms.HeroSmsAuthError, code: 'unauthorized' },
    { status: 404, body: { error: 'activation_not_found' }, cls: heroSms.HeroSmsNotFoundError, code: 'activation_not_found' },
    { status: 422, body: { status: 'error', error: 'invalid_country' }, cls: heroSms.HeroSmsValidationError, code: 'invalid_country' },
    { status: 429, body: { error: 'too_many_requests' }, cls: heroSms.HeroSmsRateLimitedError, code: 'too_many_requests' },
    { status: 500, body: {}, cls: heroSms.HeroSmsProviderError, code: null },
  ];
  for (const { status, body, cls, code } of cases) {
    const fetchImpl = fakeFetch(() => ({ status, body }));
    await assert.rejects(
      heroSms.getLastOtp(CONFIG, 123456, { fetchImpl }),
      (err) => {
        assert.ok(err instanceof cls, `HTTP ${status} → ${cls.name}, got ${err?.constructor?.name}`);
        assert.strictEqual(err.httpStatus, status);
        assert.strictEqual(err.providerCode, code);
        assert.ok(!err.message.includes('test-key-123456'), 'the API key never appears in an error');
        return true;
      },
    );
  }

  const dead = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(heroSms.getLastOtp(CONFIG, 1, { fetchImpl: dead }), (err) => {
    assert.ok(err instanceof heroSms.HeroSmsProviderError);
    assert.match(err.message, /ECONNREFUSED/);
    return true;
  });
});

test('herosms client: balance rides the partner account host with its own auth header', async () => {
  const fetchImpl = fakeFetch(() => ({ body: { status: 'success', data: { usd: 12.5, rub: 980 } } }));
  const result = await heroSms.getBalance(CONFIG, { fetchImpl });
  const { url, init } = fetchImpl.calls[0];
  assert.strictEqual(url, 'https://partners-api.hero-sms.com/api/v1/balance');
  assert.strictEqual(init.headers.apikey, 'test-key-123456');
  assert.ok(!('Authorization' in init.headers), 'account host does not take the ApiKey scheme');
  assert.deepStrictEqual(result, { raw: { status: 'success', data: { usd: 12.5, rub: 980 } } });
});

test('sms provider registry answers availability with reasons, never secrets', () => {
  assert.strictEqual(getSmsProvider('herosms'), heroSms);
  assert.strictEqual(getSmsProvider('nope'), null);

  const unconfigured = smsProviderStatus('herosms', {});
  assert.strictEqual(unconfigured.available, false);
  assert.match(unconfigured.reason, /HERO_SMS_API_KEY is unset/);
  assert.ok(!JSON.stringify(unconfigured).includes('test-key'));

  const configured = smsProviderStatus('herosms', CONFIG);
  assert.deepStrictEqual(
    { available: configured.available, configured: configured.configured, reason: configured.reason },
    { available: true, configured: true, reason: null },
  );
  assert.strictEqual(listSmsProviders(CONFIG).length, 1);
  assert.match(smsProviderStatus('nope', CONFIG).reason, /Unknown SMS provider/);
});

test('sms verification: an uncapped purchase is refused before any request', async () => {
  const fetchImpl = fakeFetch(() => ({ body: { data: [ACTIVATION] } }));
  await assert.rejects(
    startVerification(CONFIG, { service: 'tg', country: 2 }, { fetchImpl }),
    (err) => {
      assert.ok(err instanceof heroSms.HeroSmsValidationError);
      assert.match(err.message, /maxPrice cap is required/);
      return true;
    },
  );
  assert.strictEqual(fetchImpl.calls.length, 0, 'no cap, no purchase — the wallet is never touched');
});

test('sms verification: code arrival finishes the activation', async () => {
  let otpReads = 0;
  const fetchImpl = fakeFetch((url, init) => {
    if (url.endsWith('/activations') && init.method === 'POST') return { body: { data: [ACTIVATION] } };
    if (url.endsWith('/otp/last')) {
      otpReads += 1;
      return { body: { data: otpReads < 3 ? null : { smsCode: '123456', smsText: 'Your code is 123456', receivedAt: '2025-12-16T10:31:00.000000Z' } } };
    }
    if (url.endsWith('/finish')) return { status: 204, body: null };
    throw new Error(`unexpected call ${init.method} ${url}`);
  });

  const result = await verifyBySms(CONFIG, {
    service: 'tg', country: 2, maxPrice: 0.5, timeoutMs: 60000, intervalMs: 1000,
  }, { fetchImpl, sleep: async () => {} });

  assert.strictEqual(result.code, '123456');
  assert.strictEqual(result.finished, true);
  assert.strictEqual(result.activationId, 123456);
  assert.strictEqual(result.price, 0.4321);
  assert.strictEqual(otpReads, 3, 'polled until the code landed');
  const purchase = JSON.parse(fetchImpl.calls[0].init.body);
  assert.strictEqual(purchase.maxPrice, 0.5);
  assert.strictEqual(purchase.fixedPrice, true, 'the cap rides as a fixed-price purchase');
  assert.ok(fetchImpl.calls.some((c) => c.url.endsWith('/activations/123456/finish')), 'finish was called');
});

test('sms verification: poll timeout cancels for refund and reports the outcome', async () => {
  let clock = 0;
  const fetchImpl = fakeFetch((url, init) => {
    if (url.endsWith('/activations') && init.method === 'POST') return { body: { data: [ACTIVATION] } };
    if (url.endsWith('/otp/last')) return { body: { data: null } };
    if (url.endsWith('/activations/123456') && init.method === 'DELETE') return { status: 204, body: null };
    throw new Error(`unexpected call ${init.method} ${url}`);
  });

  await assert.rejects(
    verifyBySms(CONFIG, { service: 'tg', country: 2, maxPrice: 0.5, timeoutMs: 12000, intervalMs: 5000 }, {
      fetchImpl,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
    }),
    (err) => {
      assert.ok(err instanceof HeroSmsPollTimeoutError);
      assert.strictEqual(err.activationId, 123456);
      assert.strictEqual(err.cancelled, true, 'the refund cancel landed before the error surfaced');
      assert.strictEqual(err.price, 0.4321);
      return true;
    },
  );
  assert.ok(fetchImpl.calls.some((c) => c.init.method === 'DELETE'), 'cancel was issued on timeout');
});

test('sms verification: a manual poll keeps control of the number (no auto-cancel)', async () => {
  let reads = 0;
  const fetchImpl = fakeFetch((url) => {
    if (url.endsWith('/otp/last')) {
      reads += 1;
      return { body: { data: reads < 2 ? null : { smsCode: '555000' } } };
    }
    throw new Error(`unexpected call ${url}`);
  });
  const otp = await pollForCode(CONFIG, {
    activationId: 9, timeoutMs: 60000, intervalMs: 1000, fetchImpl, sleep: async () => {},
  });
  assert.strictEqual(otp.code, '555000');
  assert.strictEqual(otp.polls, 2);
  assert.ok(!fetchImpl.calls.some((c) => c.init.method === 'DELETE'), 'bare polling never cancels');
});

test('integration: admin sms surface over a stub provider + unconfigured refusal', async (t) => {
  const seen = [];
  const stub = http.createServer((req, res) => {
    seen.push({ url: req.url, apikey: req.headers.apikey ?? null, authorization: req.headers.authorization ?? null });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/v1/balance')) {
      res.end(JSON.stringify({ status: 'success', data: { usd: 12.5, rub: 980 } }));
    } else if (req.url.startsWith('/api/v1/activations/offers/sms')) {
      res.end(JSON.stringify({ data: { tg: { 2: { prices: { default: 0.15 }, counts: { total: 10 } } } } }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  });
  await new Promise((resolve) => { stub.listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${stub.address().port}`;

  try {
    const configured = await startServer({
      HERO_SMS_API_KEY: 'integration-key-1',
      HERO_SMS_BASE_URL: base,
      HERO_SMS_ACCOUNT_BASE_URL: base,
    });
    try {
      const admin = await adminToken(configured.base, configured.app, 'sms-admin@example.com');
      const customer = (await register(configured.base, 'sms-cust@example.com')).data.accessToken;

      const providers = await jsonFetch(configured.base, { path: '/api/v1/admin/sms/providers' }, admin);
      assert.strictEqual(providers.status, 200);
      assert.strictEqual(providers.data.providers.length, 1);
      assert.strictEqual(providers.data.providers[0].id, 'herosms');
      assert.strictEqual(providers.data.providers[0].available, true);
      assert.ok(!JSON.stringify(providers.data).includes('integration-key-1'), 'the key is never served');

      const balance = await jsonFetch(configured.base, { path: '/api/v1/admin/sms/providers/herosms/balance' }, admin);
      assert.strictEqual(balance.status, 200, JSON.stringify(balance.data));
      assert.strictEqual(balance.data.balance.data.usd, 12.5);
      assert.ok(seen.some((s) => s.apikey === 'integration-key-1'), 'the account host received the apikey header');

      const offers = await jsonFetch(configured.base, { path: '/api/v1/admin/sms/providers/herosms/offers?services=tg&countries=2' }, admin);
      assert.strictEqual(offers.status, 200, JSON.stringify(offers.data));
      assert.strictEqual(offers.data.offers.tg['2'].prices.default, 0.15);

      assert.strictEqual(
        (await jsonFetch(configured.base, { path: '/api/v1/admin/sms/providers/herosms/offers?verificationType=banana' }, admin)).status,
        400,
      );
      assert.strictEqual(
        (await jsonFetch(configured.base, { path: '/api/v1/admin/sms/providers/nope/balance' }, admin)).status,
        404,
      );

      // Staff gate: anonymous 401, customer 403, across the surface.
      for (const path of ['/api/v1/admin/sms/providers', '/api/v1/admin/sms/providers/herosms/balance', '/api/v1/admin/sms/providers/herosms/offers']) {
        assert.strictEqual((await jsonFetch(configured.base, { path })).status, 401, `anonymous ${path}`);
        assert.strictEqual((await jsonFetch(configured.base, { path }, customer)).status, 403, `customer ${path}`);
      }
    } finally {
      await configured.close();
    }

    const unconfigured = await startServer({});
    try {
      const admin = await adminToken(unconfigured.base, unconfigured.app, 'sms-admin2@example.com');
      const providers = await jsonFetch(unconfigured.base, { path: '/api/v1/admin/sms/providers' }, admin);
      assert.strictEqual(providers.data.providers[0].available, false);
      assert.match(providers.data.providers[0].reason, /HERO_SMS_API_KEY is unset/);

      const balance = await jsonFetch(unconfigured.base, { path: '/api/v1/admin/sms/providers/herosms/balance' }, admin);
      assert.strictEqual(balance.status, 503);
      assert.strictEqual(balance.data.error, 'SMS_PROVIDER_NOT_CONFIGURED');
    } finally {
      await unconfigured.close();
    }
  } finally {
    await new Promise((resolve) => { stub.close(resolve); });
  }
});
