/**
 * Blockonomics gateway — the platform's Bitcoin callback endpoint.
 *
 * The WHMCS build had a Blockonomics plugin; the `platform/` build had nothing at all, so this suite
 * is written against the plugin's actual rules (`modules/gateways/callback/blockonomics.php`): a
 * timing-safe secret carried in the callback URL's query string, every field shape-checked before
 * use, an address that must be one the platform issued, and a payment that does not move on an
 * unconfirmed transaction.
 *
 * The suite also pins the precision boundary. The platform's money columns hold two decimals
 * (`NUMERIC(16,2)`, mirrored by the JSON backend), so a Bitcoin amount can never be *credited as a
 * decimal* — it would be stored as 0 while the payment was marked succeeded. Settlement therefore
 * runs on a recorded integer-satoshi quote against a fiat-denominated payment (the gateway module's
 * header is the design record): the quote tests below pin the integer math, the issued-address
 * calls, and a full callback-to-ledger settlement — while a BTC payment with NO recorded quote
 * still hits the named precision refusal, asserted exactly as before. Provider HTTP is stubbed at
 * `globalThis.fetch` (the unit under test resolves it per call); loopback test traffic delegates to
 * the real fetch.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');
const gateway = require('../src/lib/gateways/blockonomics');
const money = require('../src/lib/money');

const JWT_SECRET = 'blockonomics-test-secret-value-32chars';
const CALLBACK_SECRET = 'blockonomics-callback-secret-40chars-abcd';
const ADDRESS = 'bc1qexampleaddress0000000000000000000000';
const TXID = 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12';

const question = (params) => new URLSearchParams(params).toString();
const delivery = (base, params, secret = CALLBACK_SECRET) => fetch(
  `${base}/api/v1/webhooks/blockonomics?${question(secret === null ? params : { ...params, secret })}`,
);

/** Read a response body exactly once, as parsed JSON when it is JSON. */
async function bodyOf(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function customer(base, app, email) {
  await register(base, email, 'SuperSecret123!');
  return app.store.table('users').findOne({ email });
}

const API_KEY = 'blockonomics-api-key-for-tests-0001';
const ISSUED_ADDRESS = 'bc1qissuedaddress111111111111111111111111';

/** Routes Blockonomics API calls to a fake provider; loopback traffic still uses the real fetch. */
function stubBlockonomicsApi(t, { price = 50000, address = ISSUED_ADDRESS, calls = [] } = {}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target.includes('blockonomics.co/api/price')) {
      calls.push({ kind: 'price', url: target, init });
      return new Response(JSON.stringify({ price }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('blockonomics.co/api/new_address')) {
      calls.push({ kind: 'new_address', url: target, init });
      return new Response(JSON.stringify({ address, response_code: 200 }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return realFetch(url, init);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return calls;
}

/** A USD invoice with a pending legacy BTC-denominated payment — the shape the precision refusal exists for. */

async function seedInvoiceWithCryptoPayment(app, { userId, currency = 'USD', total = 25, reference = ADDRESS }) {
  const invoice = await app.store.table('invoices').insert({
    id: uuidv7(), user_id: userId, number: `INV-BTC-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    currency, subtotal: total, tax_total: 0, discount_total: 0, total, amount_paid: 0,
    status: 'unpaid', issued_at: new Date().toISOString(),
  });
  const payment = await app.store.table('payments').insert({
    id: uuidv7(), user_id: userId, invoice_id: invoice.id, gateway: 'blockonomics',
    gateway_reference: reference, currency: 'BTC', amount: 0.00042, status: 'pending',
  });
  return { invoice, payment };
}

// ============================================================================ unit: the gateway itself

test('the gateway verifies its callback secret, in constant time, and refuses everything else', async () => {
  const config = { BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET };

  assert.strictEqual(gateway.queryCallback, true, 'the receiver must know this gateway is query-driven');
  assert.strictEqual(gateway.isConfigured(config), true);
  assert.strictEqual(gateway.isConfigured({}), false);

  const good = await gateway.verify(Buffer.from(''), {}, config, { query: { secret: CALLBACK_SECRET } });
  assert.strictEqual(good, true);
  assert.strictEqual(await gateway.verify(Buffer.from(''), {}, config, { query: { secret: 'nope' } }), false);
  assert.strictEqual(await gateway.verify(Buffer.from(''), {}, config, { query: { secret: '' } }), false);
  assert.strictEqual(await gateway.verify(Buffer.from(''), {}, config, { query: {} }), false);
  assert.strictEqual(await gateway.verify(Buffer.from(''), {}, config, { query: { secret: `${CALLBACK_SECRET} ` } }), false);
  // An unconfigured gateway cannot verify anything — not even with the right secret.
  assert.strictEqual(await gateway.verify(Buffer.from(''), {}, {}, { query: { secret: CALLBACK_SECRET } }), false);
});

test('the parser settles only on confirmation, and refuses malformed or unsupported callbacks', () => {
  const config = { BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET, BLOCKONOMICS_CONFIRMATIONS: 2 };
  const base = { secret: CALLBACK_SECRET, addr: ADDRESS, txid: TXID, value: '42000' };
  const parse = (query, cfg = config) => gateway.parseEvent(Buffer.from(''), {}, 'hash', { query, config: cfg });

  const confirmed = parse({ ...base, status: '2' });
  assert.strictEqual(confirmed.canonicalEventType, 'payment.success');
  assert.strictEqual(confirmed.outcome, 'succeeded');
  assert.strictEqual(confirmed.currency, 'BTC');
  assert.strictEqual(confirmed.amountCents, 42000, 'minor units are satoshis for BTC');
  assert.strictEqual(confirmed.providerPaymentReference, ADDRESS, 'the address is the payment reference');
  assert.strictEqual(confirmed.confirmationsRequired, 2);

  // Unconfirmed is recorded and ignored — never settled, and never retried forever either.
  for (const status of ['0', '1']) {
    const pending = parse({ ...base, status });
    assert.strictEqual(pending.canonicalEventType, 'unhandled');
    assert.strictEqual(pending.outcome, 'pending');
  }
  // Distinct event ids per confirmation level: the *transition* to confirmed is a new event and must
  // not be deduplicated away, while a re-delivery of the same level must be.
  assert.notStrictEqual(parse({ ...base, status: '1' }).providerEventId, parse({ ...base, status: '2' }).providerEventId);
  assert.strictEqual(parse({ ...base, status: '2' }).providerEventId, confirmed.providerEventId);

  // The required confirmations are the operator's setting, never the caller's.
  const strict = parse({ ...base, status: '2' }, { ...config, BLOCKONOMICS_CONFIRMATIONS: 3 });
  assert.strictEqual(strict.canonicalEventType, 'unhandled');
  assert.strictEqual(strict.confirmationsRequired, 3);
  assert.strictEqual(gateway.confirmationsRequired({}), gateway.DEFAULT_CONFIRMATIONS);

  // Malformed field shapes are refused before anything is used.
  assert.throws(() => parse({ ...base, status: '2x' }), /status is missing or malformed/);
  assert.throws(() => parse({ ...base, status: '2', value: '-100' }), /value is missing or malformed/);
  assert.throws(() => parse({ ...base, status: '2', txid: 'not a txid!' }), /txid is missing or malformed/);
  assert.throws(() => parse({ ...base, status: '2', addr: 'x'.repeat(129) }), /addr is missing or malformed/);
  assert.throws(() => parse({ status: '2', value: '1', addr: ADDRESS }), /txid is missing or malformed/);
  // A confirmed callback that moved nothing is not a payment.
  assert.throws(() => parse({ ...base, status: '2', value: '0' }), /zero amount/);
  // Another crypto is refused by name rather than credited as BTC.
  assert.throws(() => parse({ ...base, status: '2', crypto: 'USDT' }), /settles BTC; the callback reports USDT/);

  // A POST delivery with the parameters in the body works too (the plugin read `$_GET`, which PHP
  // fills either way), and a body that is not JSON fails loudly.
  const fromBody = gateway.parseEvent(Buffer.from(JSON.stringify({ ...base, status: '2' })), {}, 'hash', { config });
  assert.strictEqual(fromBody.canonicalEventType, 'payment.success');
  assert.throws(
    () => gateway.parseEvent(Buffer.from('not json'), {}, 'hash', { config }),
    (err) => err instanceof SyntaxError,
  );
});

test('minor units are per currency, and the ledger precision is stated in one place', () => {
  assert.strictEqual(money.toMinorUnits(0.00042, 'BTC'), 42000);
  assert.strictEqual(money.toMinorUnits(12.34, 'USD'), 1234);
  assert.strictEqual(money.toMinorUnits(1000, 'JPY'), 1000);
  assert.strictEqual(money.toMinorUnits(12.34, 'ZZZ'), 1234, 'an unknown currency keeps the platform default');
  assert.strictEqual(money.roundToMinorUnits(0.00042, 'BTC'), 0.00042);
  assert.strictEqual(money.roundToMinorUnits(12.345, 'USD'), 12.35);
  assert.strictEqual(money.roundToMinorUnits(12.4, 'JPY'), 12);
  assert.throws(() => money.toMinorUnits('not a number', 'USD'), TypeError);

  // What the ledger can hold is asserted against the schema that defines it, not against a comment.
  const schema = require('../src/store/schema');
  assert.strictEqual(schema.TYPES.numeric, `NUMERIC(16,${money.LEDGER_SCALE})`);
  assert.strictEqual(money.exceedsLedgerPrecision('BTC'), true);
  assert.strictEqual(money.exceedsLedgerPrecision('btc'), true);
  assert.strictEqual(money.exceedsLedgerPrecision('USD'), false);
  assert.strictEqual(money.exceedsLedgerPrecision('JPY'), false);
});

// ============================================================================ integration

test('a Blockonomics callback is verified, gated, deduplicated and audited — and never credited blindly', async (t) => {
  const { base, app, close } = await startServer({ JWT_SECRET, BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET });
  t.after(() => close());

  const user = await customer(base, app, 'btc-payer@example.com');
  const { invoice, payment } = await seedInvoiceWithCryptoPayment(app, { userId: user.id });
  const params = { addr: ADDRESS, txid: TXID, value: '42000' };

  // ---- unconfirmed: recorded, ignored, and nothing moves --------------------
  const unconfirmed = await delivery(base, { ...params, status: '1' });
  const unconfirmedBody = await bodyOf(unconfirmed);
  assert.strictEqual(unconfirmed.status, 200, JSON.stringify(unconfirmedBody));
  assert.deepStrictEqual(unconfirmedBody, { received: true, status: 'ignored', applied: false });
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');
  assert.strictEqual((await app.store.table('payments').findById(payment.id)).status, 'pending');
  assert.strictEqual(
    (await app.store.table('webhook_events').findOne({ provider: 'blockonomics', event_id: `${ADDRESS}:${TXID}:1` })).status,
    'ignored',
  );

  // ---- once confirmed: verified and recorded, but refused by name -----------
  const confirmed = await delivery(base, { ...params, status: '2' });
  const confirmedBody = await bodyOf(confirmed);
  assert.strictEqual(confirmed.status, 400, JSON.stringify(confirmedBody));
  assert.match(confirmedBody.message, /money columns hold 2 decimal places/);
  assert.match(confirmedBody.message, /0\.00042 BTC \(42000 minor units\) would be stored as 0\.00/);
  assert.match(confirmedBody.message, /manual gateway/);

  const event = await app.store.table('webhook_events').findOne({ provider: 'blockonomics', event_id: `${ADDRESS}:${TXID}:2` });
  assert.strictEqual(event.status, 'rejected', 'the refusal is recorded as evidence, not swallowed');
  assert.strictEqual(event.signature_valid, true);
  assert.strictEqual(event.event_type, 'payment.success');
  assert.strictEqual(event.payload.currency, 'BTC');
  assert.strictEqual(event.payload.amount_cents, 42000);
  assert.ok(event.payload.payload_hash, 'the raw material received is hashed for audit');
  assert.strictEqual(event.payload.provider_payload.secret, CALLBACK_SECRET, 'the platform never rewrites what the provider sent');

  // Nothing was credited, and no ledger row exists in a currency the ledger cannot hold.
  const settledInvoice = await app.store.table('invoices').findById(invoice.id);
  assert.strictEqual(settledInvoice.status, 'unpaid');
  assert.strictEqual(Number(settledInvoice.amount_paid), 0);
  assert.strictEqual((await app.store.table('payments').findById(payment.id)).status, 'pending');
  assert.strictEqual((await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows.length, 0);

  // ---- a re-delivery of the same confirmation level is deduplicated ---------
  const replay = await delivery(base, { ...params, status: '2' });
  assert.deepStrictEqual(await bodyOf(replay), { received: true, status: 'rejected', applied: false });
  assert.strictEqual((await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows.length, 0);
});

test('an unverified, unknown or malformed callback changes nothing at all', async (t) => {
  const { base, app, close } = await startServer({ JWT_SECRET, BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET });
  t.after(() => close());

  const user = await customer(base, app, 'btc-unverified@example.com');
  const { invoice, payment } = await seedInvoiceWithCryptoPayment(app, { userId: user.id });
  const params = { addr: ADDRESS, txid: TXID, value: '42000', status: '2' };

  // Wrong secret → 401, and not one row is written: verification happens before any database access.
  const before = await app.store.table('webhook_events').count({});
  const wrongSecret = await delivery(base, params, 'a-different-secret-of-the-same-length!!');
  assert.strictEqual(wrongSecret.status, 401);
  assert.strictEqual(await app.store.table('webhook_events').count({}), before, 'an unverified caller writes nothing');
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');

  // No secret at all → 401 for the same reason.
  assert.strictEqual((await delivery(base, params, null)).status, 401);

  // Verified but an address the platform never issued → 404, recorded as rejected, no money moved.
  const unknownAddress = 'bc1qunknownaddress1111111111111111111111';
  const unknown = await delivery(base, { ...params, addr: unknownAddress });
  assert.strictEqual(unknown.status, 404);
  const rejected = await app.store.table('webhook_events').findOne({
    provider: 'blockonomics', event_id: `${unknownAddress}:${TXID}:2`,
  });
  assert.strictEqual(rejected.status, 'rejected');
  assert.match(rejected.error, /No payment record matches/);
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');
  assert.strictEqual((await app.store.table('payments').findById(payment.id)).status, 'pending');

  // A malformed callback is a 400 from the shape gate: nothing recorded, nothing moved.
  const malformed = await delivery(base, { addr: ADDRESS, txid: TXID, value: 'lots', status: '2' });
  assert.strictEqual(malformed.status, 400);
  assert.match((await bodyOf(malformed)).message, /Malformed webhook payload/);
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');
  assert.strictEqual(
    (await app.store.table('webhook_events').find({ provider: 'blockonomics', event_id: `:${TXID}:2` })).rows.length, 0,
    'a body that failed the shape gate is never given an event row',
  );
});

test('the callback endpoint is not a general webhook door', async (t) => {
  const { base, app, close } = await startServer({
    JWT_SECRET,
    BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET,
    STRIPE_WEBHOOK_SECRET: 'stripe-secret-for-this-suite-0000',
  });
  t.after(() => close());

  // A GET for a signature-based gateway is refused for the missing signed body, and writes nothing.
  const before = await app.store.table('webhook_events').count({});
  const stripeGet = await fetch(`${base}/api/v1/webhooks/stripe?secret=${CALLBACK_SECRET}&status=2`);
  assert.strictEqual(stripeGet.status, 400);
  assert.strictEqual(await app.store.table('webhook_events').count({}), before);

  // An unconfigured Blockonomics deployment refuses with the variable name, not a 500.
  const other = await startServer({ JWT_SECRET });
  t.after(() => other.close());
  const unconfigured = await fetch(`${other.base}/api/v1/webhooks/blockonomics?secret=${CALLBACK_SECRET}&status=2&addr=${ADDRESS}&txid=${TXID}&value=42000`);
  assert.strictEqual(unconfigured.status, 401);
  assert.match((await bodyOf(unconfigured)).message, /BLOCKONOMICS_CALLBACK_SECRET/);

  // And an unknown provider is still a 404 rather than a fallback to any secret scheme.
  const unknown = await fetch(`${base}/api/v1/webhooks/acme?secret=${CALLBACK_SECRET}`);
  assert.strictEqual(unknown.status, 404);
});

test('the admin reconciliation reports each currency separately and never folds crypto into USD', async (t) => {
  const { base, app, close } = await startServer({ JWT_SECRET });
  t.after(() => close());

  const user = await customer(base, app, 'btc-ledger@example.com');
  const paid = await app.store.table('invoices').insert({
    id: uuidv7(), user_id: user.id, number: 'INV-LEDGER-1', currency: 'USD',
    subtotal: 25, tax_total: 0, discount_total: 0, total: 25, amount_paid: 0,
    status: 'unpaid', issued_at: new Date().toISOString(),
  });
  // A staff-confirmed manual Bitcoin payment is how a BTC ledger row can exist at all in this build
  // — and it is stored at the ledger's two-decimal precision, which is exactly the constraint the
  // gateway refusal names.
  await app.store.table('billing_ledger').insert({
    id: uuidv7(), user_id: user.id, invoice_id: paid.id, entry_type: 'charge',
    amount: 0.00042, currency: 'BTC', description: 'Bitcoin charge',
  });
  assert.strictEqual(
    Number((await app.store.table('billing_ledger').find({ currency: 'BTC' })).rows[0].amount), 0,
    'a BTC amount cannot be represented in a NUMERIC(16,2) money column',
  );
  await app.store.table('billing_ledger').insert({
    id: uuidv7(), user_id: user.id, invoice_id: paid.id, entry_type: 'charge',
    amount: 25, currency: 'USD', description: 'Monthly plan',
  });

  await register(base, 'btc-admin@example.com', 'SuperSecret123!');
  const adminUser = await app.store.table('users').findOne({ email: 'btc-admin@example.com' });
  await app.store.table('users').updateById(adminUser.id, { role: 'admin' });
  const login = await jsonFetch(base, { path: '/api/v1/auth/login', method: 'POST', body: { email: 'btc-admin@example.com', password: 'SuperSecret123!' } });
  const res = await jsonFetch(base, { path: '/api/v1/admin/billing/reconciliation' }, login.data.accessToken);

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.data.currency, 'USD');
  assert.strictEqual(res.data.charges, 25, 'the BTC row is not added into the dollar figures');
  assert.strictEqual(res.data.entries, 1);
  assert.strictEqual(res.data.otherCurrencies.BTC.charges, 0, 'and it is still kept out of the dollar figures');
  assert.strictEqual(res.data.otherCurrencies.BTC.entries, 1);
  assert.match(res.data.note, /never added into these figures/);
});

// ============================================================================ quote + issuance (2026-12-22)

test('the satoshi quote is integer-exact and rounds up', () => {
  // $25.00 at $50,000/BTC → 2500 × 1e8 / 5,000,000 = 50,000 satoshis exactly.
  assert.strictEqual(gateway.quoteExpectedMinor(2500, 5_000_000), 50000);
  // 1 cent at $100/BTC → exactly 10,000 satoshis.
  assert.strictEqual(gateway.quoteExpectedMinor(1, 10_000), 10000);
  // 1 cent at $3/BTC → 333333.33… → 333334: up, never down, so the quote always covers the invoice.
  assert.strictEqual(gateway.quoteExpectedMinor(1, 300), 333334);
  assert.throws(() => gateway.quoteExpectedMinor(100, 0), /non-positive/);
});

test('checkout preparation prices first, then issues an address bound to the callback secret', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url: String(url), init });
    if (String(url).includes('/api/price')) {
      return new Response(JSON.stringify({ price: 67234.56 }), { status: 200 });
    }
    return new Response(JSON.stringify({ address: ISSUED_ADDRESS }), { status: 200 });
  };
  const config = { BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET, BLOCKONOMICS_API_KEY: API_KEY };
  assert.strictEqual(gateway.isInitiationConfigured(config), true);
  assert.strictEqual(gateway.isInitiationConfigured({ BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET }), false);
  assert.strictEqual(gateway.isInitiationConfigured({ BLOCKONOMICS_API_KEY: API_KEY }), false);

  const quote = await gateway.createCheckoutQuote(config, { fiatCurrency: 'USD', fiatAmount: 25, fetchImpl: fakeFetch });
  assert.strictEqual(quote.rateMinorPerBtc, 6723456, 'the float price becomes integer minor units per BTC');
  assert.strictEqual(quote.expectedMinor, Math.ceil((2500 * 1e8) / 6723456));
  assert.strictEqual(quote.address, ISSUED_ADDRESS);
  assert.strictEqual(quote.crypto.currency, 'BTC');
  assert.strictEqual(quote.crypto.expected_minor, quote.expectedMinor);
  assert.strictEqual(quote.crypto.rate_minor_per_btc, 6723456);
  assert.strictEqual(quote.crypto.fiat_currency, 'USD');
  assert.ok(quote.crypto.quoted_at);

  assert.strictEqual(seen.length, 2);
  assert.match(seen[0].url, /\/api\/price\?currency=USD/, 'price is fetched first');
  assert.strictEqual(seen[1].init.method, 'POST');
  assert.strictEqual(seen[1].init.headers.Authorization, `Bearer ${API_KEY}`);
  assert.ok(seen[1].url.includes(`match_callback=${CALLBACK_SECRET}`), 'the issued address is bound to our callback secret');

  // Failure modes are named, never a half-checkout.
  const unauthorized = async () => new Response(JSON.stringify({ message: 'bad key' }), { status: 401 });
  await assert.rejects(
    gateway.createCheckoutQuote(config, { fiatCurrency: 'USD', fiatAmount: 25, fetchImpl: unauthorized }),
    /HTTP 401/,
  );
  const noPrice = async () => new Response(JSON.stringify({ price: 0 }), { status: 200 });
  await assert.rejects(
    gateway.fetchRateMinorPerBtc(config, 'USD', { fetchImpl: noPrice }),
    /no usable USD price/,
  );
  await assert.rejects(
    gateway.createCheckoutQuote({ BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET }, { fiatCurrency: 'USD', fiatAmount: 25, fetchImpl: fakeFetch }),
    /BLOCKONOMICS_API_KEY is unset/,
  );
});

test('a quoted Bitcoin checkout settles in full on a confirmed callback — and only once', async (t) => {
  const calls = stubBlockonomicsApi(t, { price: 50000 });
  const { base, app, close } = await startServer({
    JWT_SECRET, BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET, BLOCKONOMICS_API_KEY: API_KEY,
  });
  t.after(() => close());

  await register(base, 'btc-quote@example.com', 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email: 'btc-quote@example.com' });
  const login = await jsonFetch(base, { path: '/api/v1/auth/login', method: 'POST', body: { email: 'btc-quote@example.com', password: 'SuperSecret123!' } });
  const token = login.data.accessToken;
  const invoice = await app.store.table('invoices').insert({
    id: uuidv7(), user_id: user.id, number: 'INV-BTC-QUOTE-1', currency: 'USD',
    subtotal: 25, tax_total: 0, discount_total: 0, total: 25, amount_paid: 0,
    status: 'unpaid', issued_at: new Date().toISOString(),
  });

  const initiated = await jsonFetch(base, {
    path: '/api/v1/payments', method: 'POST', body: { invoiceId: invoice.id, gateway: 'blockonomics' },
  }, token);
  assert.strictEqual(initiated.status, 201, JSON.stringify(initiated.data));
  assert.strictEqual(initiated.data.address, ISSUED_ADDRESS);
  assert.strictEqual(initiated.data.expectedSatoshis, 50000);
  assert.strictEqual(initiated.data.cryptoCurrency, 'BTC');
  assert.strictEqual(initiated.data.fiatAmount, 25);
  assert.strictEqual(initiated.data.rateMinorPerBtc, 5_000_000);

  const payment = await app.store.table('payments').findById(initiated.data.paymentId);
  assert.strictEqual(payment.currency, 'USD', 'the payment row stays fiat-denominated; no BTC decimal ever reaches a money column');
  assert.strictEqual(payment.amount, 25);
  assert.strictEqual(payment.gateway_reference, ISSUED_ADDRESS);
  assert.strictEqual(payment.metadata.crypto.currency, 'BTC');
  assert.strictEqual(payment.metadata.crypto.expected_minor, 50000);
  assert.strictEqual(payment.metadata.crypto.rate_minor_per_btc, 5_000_000);
  assert.strictEqual(payment.metadata.crypto.fiat_currency, 'USD');
  assert.ok(payment.metadata.crypto.quoted_at);

  const issue = calls.find((c) => c.kind === 'new_address');
  assert.ok(issue, 'initiation issued an address with the provider');
  assert.strictEqual(issue.init.method, 'POST');
  assert.strictEqual(issue.init.headers.Authorization, `Bearer ${API_KEY}`);
  assert.ok(issue.url.includes(`match_callback=${CALLBACK_SECRET}`));

  const params = { addr: ISSUED_ADDRESS, txid: TXID, value: '50000' };
  const unconfirmed = await delivery(base, { ...params, status: '1' });
  assert.deepStrictEqual(await bodyOf(unconfirmed), { received: true, status: 'ignored', applied: false });
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');

  const confirmed = await delivery(base, { ...params, status: '2' });
  assert.deepStrictEqual(await bodyOf(confirmed), { received: true, status: 'processed', applied: true });
  const settledInvoice = await app.store.table('invoices').findById(invoice.id);
  assert.strictEqual(settledInvoice.status, 'paid');
  assert.strictEqual(Number(settledInvoice.amount_paid), 25);
  assert.strictEqual((await app.store.table('payments').findById(payment.id)).status, 'succeeded');
  const ledger = (await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows;
  assert.strictEqual(ledger.length, 1);
  assert.strictEqual(Number(ledger[0].amount), 25);
  assert.strictEqual(ledger[0].currency, 'USD', 'the ledger credit is the fiat invoice amount, never a rounded BTC decimal');

  const replay = await delivery(base, { ...params, status: '2' });
  assert.deepStrictEqual(await bodyOf(replay), { received: true, status: 'already_processed', applied: false });
  assert.strictEqual(
    (await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows.length, 1,
    'a re-delivery cannot double-credit a settled Bitcoin payment',
  );
});

test('an underpaid Bitcoin delivery is refused by name; an overpayment settles the invoice in full and no more', async (t) => {
  stubBlockonomicsApi(t, { price: 50000 });
  const { base, app, close } = await startServer({
    JWT_SECRET, BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET, BLOCKONOMICS_API_KEY: API_KEY,
  });
  t.after(() => close());

  await register(base, 'btc-underpay@example.com', 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email: 'btc-underpay@example.com' });
  const login = await jsonFetch(base, { path: '/api/v1/auth/login', method: 'POST', body: { email: 'btc-underpay@example.com', password: 'SuperSecret123!' } });
  const token = login.data.accessToken;
  const invoice = await app.store.table('invoices').insert({
    id: uuidv7(), user_id: user.id, number: 'INV-BTC-QUOTE-2', currency: 'USD',
    subtotal: 25, tax_total: 0, discount_total: 0, total: 25, amount_paid: 0,
    status: 'unpaid', issued_at: new Date().toISOString(),
  });

  // Initiate through the invoice-scoped route this time (the other route is covered above).
  const initiated = await jsonFetch(base, {
    path: `/api/v1/invoices/${invoice.id}/payments`, method: 'POST', body: { gateway: 'blockonomics' },
  }, token);
  assert.strictEqual(initiated.status, 201, JSON.stringify(initiated.data));
  assert.strictEqual(initiated.data.payment.providerReference, ISSUED_ADDRESS);
  assert.strictEqual(initiated.data.payment.cryptoQuote.expected_minor, 50000);
  const paymentId = initiated.data.payment.id;

  const underpaid = await delivery(base, { addr: ISSUED_ADDRESS, txid: `${TXID}aa`, value: '49999', status: '2' });
  const underpaidBody = await bodyOf(underpaid);
  assert.strictEqual(underpaid.status, 400, JSON.stringify(underpaidBody));
  assert.match(underpaidBody.message, /Underpayment: received 49999 BTC minor units/);
  assert.match(underpaidBody.message, /requires 50000/);
  assert.strictEqual((await app.store.table('invoices').findById(invoice.id)).status, 'unpaid');
  assert.strictEqual((await app.store.table('payments').findById(paymentId)).status, 'pending');
  assert.strictEqual(
    (await app.store.table('webhook_events').findOne({ provider: 'blockonomics', event_id: `${ISSUED_ADDRESS}:${TXID}aa:2` })).status,
    'rejected',
  );
  assert.strictEqual((await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows.length, 0);

  const overpaid = await delivery(base, { addr: ISSUED_ADDRESS, txid: `${TXID}bb`, value: '51000', status: '2' });
  assert.deepStrictEqual(await bodyOf(overpaid), { received: true, status: 'processed', applied: true });
  const settled = await app.store.table('invoices').findById(invoice.id);
  assert.strictEqual(settled.status, 'paid');
  assert.strictEqual(Number(settled.amount_paid), 25, 'the fiat credit is the invoice total — an overpayment is never credited above it');
  const ledger = (await app.store.table('billing_ledger').find({ invoice_id: invoice.id })).rows;
  assert.strictEqual(ledger.length, 1);
  assert.strictEqual(Number(ledger[0].amount), 25);
});

test('without BLOCKONOMICS_API_KEY, Bitcoin checkout is refused by name before any payment row exists', async (t) => {
  const { base, app, close } = await startServer({ JWT_SECRET, BLOCKONOMICS_CALLBACK_SECRET: CALLBACK_SECRET });
  t.after(() => close());

  await register(base, 'btc-unconfigured@example.com', 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email: 'btc-unconfigured@example.com' });
  const login = await jsonFetch(base, { path: '/api/v1/auth/login', method: 'POST', body: { email: 'btc-unconfigured@example.com', password: 'SuperSecret123!' } });
  const token = login.data.accessToken;
  const invoice = await app.store.table('invoices').insert({
    id: uuidv7(), user_id: user.id, number: 'INV-BTC-QUOTE-3', currency: 'USD',
    subtotal: 25, tax_total: 0, discount_total: 0, total: 25, amount_paid: 0,
    status: 'unpaid', issued_at: new Date().toISOString(),
  });

  const refused = await jsonFetch(base, {
    path: '/api/v1/payments', method: 'POST', body: { invoiceId: invoice.id, gateway: 'blockonomics' },
  }, token);
  assert.strictEqual(refused.status, 400);
  assert.match(refused.data.message, /BLOCKONOMICS_API_KEY/);
  assert.match(refused.data.message, /address-issuance/);
  assert.strictEqual(
    (await app.store.table('payments').find({ invoice_id: invoice.id })).rows.length, 0,
    'refused initiation leaves no dangling payment row',
  );

  const methods = await jsonFetch(base, { path: `/api/v1/billing/invoices/${invoice.id}/payment-methods` }, token);
  const bitcoin = methods.data.gateways.find((g) => g.id === 'blockonomics');
  assert.strictEqual(bitcoin.available, false);
  assert.match(bitcoin.reason, /recorded BTC quote/);
});
