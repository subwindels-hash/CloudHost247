/**
 * Blockonomics gateway — Bitcoin callbacks.
 *
 * Ported from the WHMCS build's `modules/gateways/callback/blockonomics.php` (plugin v1.9.8), which
 * is the only Blockonomics implementation this repository has ever had — `platform/` had none at
 * all. What is ported is the callback contract, exactly: the same authentication, the same
 * field-shape validation, the same confirmation rule, the same de-duplication key.
 *
 * **Authentication.** Blockonomics does not sign a body. It calls a callback URL registered with the
 * provider, and that URL carries a shared secret as a query parameter. The WHMCS callback compared
 * it with `hash_equals`; this port compares digests with `timingSafeEqual`, so neither the value nor
 * its length leaks. Verification happens before the receiver reads a single row — an unverified
 * caller costs one hash and one connection.
 *
 * **Parsing.** The provider reports `status` (confirmations seen), `value` (satoshis), `addr` (the
 * address it was told to watch) and `txid`:
 *   · every field is shape-checked before use — `status` is a small signed integer, `value` is
 *     digits only, `addr`/`txid` are short and restricted to characters an address or a transaction
 *     id can contain. A field that does not match is a malformed delivery, not a payment.
 *   · `status < confirmations required` means **not paid yet**: an unhandled event, recorded and
 *     ignored. Money does not move on a transaction the network has not confirmed.
 *   · a delivery that has reached the threshold is a `payment.success`, addressed by the Bitcoin
 *     address it names, and de-duplicated per `(address, txid, confirmations)` — so a re-delivery of
 *     one confirmation level is dropped while the *transition* to a higher one is a new event.
 *   · the threshold is the deployment's setting (`BLOCKONOMICS_CONFIRMATIONS`). It is never read
 *     from the callback: letting a caller declare its own payment confirmed defeats the threshold.
 *
 * **How settlement works (2026-12-22).** A Bitcoin checkout is quoted in integer satoshis *before*
 * any address is issued: the fiat amount is converted at the provider's price API, rounded UP to
 * the next satoshi, and recorded on the pending payment as
 * `metadata.crypto = { currency, expected_minor, rate_minor_per_btc, fiat_currency, quoted_at }`.
 * The payment row itself stays fiat-denominated (`currency`/`amount` are the invoice's), because
 * this build's money columns are `NUMERIC(16,2)` and the JSON backend rounds numeric writes to two
 * decimals — a Bitcoin amount stored there becomes `0`. Integer satoshis in a JSON metadata field
 * never pass through a money column, so nothing is rounded away: the receiver compares the
 * callback's satoshis against the recorded quote (received >= quoted settles the invoice in full,
 * in fiat, through the same `applySuccessfulPayment` every other gateway uses; received < quoted
 * is refused by name as an underpayment — this platform settles in full or not at all). A BTC
 * delivery for a payment with NO recorded quote still hits the precision refusal
 * (`exceedsLedgerPrecision`), naming the figure it would have stored: there is no honest amount to
 * compare it against, and crediting it would mark the invoice paid for nothing.
 *
 * **Issuing the address.** `createCheckoutQuote` fetches the price, then calls the provider's
 * `new_address` with `match_callback=<callback secret>` and the deployment's `BLOCKONOMICS_API_KEY`
 * as a Bearer token — the same calls the WHMCS plugin makes (`api/price`, `api/new_address`).
 * Without the API key initiation is refused naming the missing variable; an address is never
 * handed to a customer unless issuance succeeded, and the caller records the quote on the payment
 * row as part of creating it, so a watched address always has a priced payment behind it.
 *
 * Also refused, by name rather than by conversion:
 *   · **USDT / BCH.** The plugin supported them; each is a different unit with its own scale (USDT
 *     has six decimals) and its own quote model.
 *   · **The plugin's underpayment slack.** The audited callback credited partial payments
 *     proportionally (`underpayment_slack` percent of the quoted amount, converted back to invoice
 *     currency). This platform's rule is full payment or staff involvement, so an underpayment stays
 *     on the manual gateway. The plugin's rule is recorded here because it is the reference, not
 *     because it is applied.
 *   · **A margin on the quote.** The plugin could widen the effective price by a configured margin;
 *     this port quotes the provider price as-is (rounded up to the next satoshi) and records the
 *     exact rate used, so the quote on the payment is the whole story.
 */
'use strict';

const crypto = require('node:crypto');
const { minorUnitScale, toMinorUnits } = require('../money');

const id = 'blockonomics';
const label = 'Bitcoin (Blockonomics)';
const configKey = 'BLOCKONOMICS_CALLBACK_SECRET';

/** The crypto this module settles. Everything else is refused by name, never guessed at. */
const SUPPORTED_CRYPTO = Object.freeze(['BTC']);
const CURRENCY = 'BTC';

/** Default number of confirmations before a payment is considered settled (plugin default: 2). */
const DEFAULT_CONFIRMATIONS = 2;

/** The gateway is driven by GET query parameters, not a signed body (Blockonomics' callback). */
const queryCallback = true;

const ADDRESS_RE = /^[a-zA-Z0-9:_-]{1,128}$/;
const TXID_RE = /^[a-zA-Z0-9]{1,128}$/;
const STATUS_RE = /^-?\d{1,2}$/;
const VALUE_RE = /^\d{1,20}$/;

function isConfigured(config) {
  return Boolean(config?.[configKey]);
}

/** Constant-time comparison over fixed-length digests, so neither value nor length leaks. */
function secretMatches(expected, supplied) {
  const a = crypto.createHash('sha256').update(String(expected)).digest();
  const b = crypto.createHash('sha256').update(String(supplied)).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verify the callback secret from the query string.
 *
 * `context.query` is the parsed query object the receiver hands to every gateway. A gateway that
 * signs a body ignores it; this one has nothing else to check, because nothing else is signed.
 */
async function verify(_rawBody, _headers, config, context = {}) {
  const secret = config?.[configKey];
  if (!secret) return false;
  const supplied = context?.query?.secret;
  if (typeof supplied !== 'string' || supplied === '') return false;
  return secretMatches(secret, supplied);
}

/**
 * The confirmations this deployment requires — from configuration only.
 *
 * The callback carries the confirmations *observed*; the number *required* is the operator's
 * setting, exactly as the WHMCS plugin configured it. Accepting a threshold from the callback would
 * let a caller declare its own payment confirmed, which is the whole point of having a threshold.
 */
function confirmationsRequired(config) {
  const configured = Number(config?.BLOCKONOMICS_CONFIRMATIONS);
  return Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_CONFIRMATIONS;
}

/** The address-issuance credential — distinct from the callback secret (see core/config.js). */
const apiKeyConfigKey = 'BLOCKONOMICS_API_KEY';

const API_BASE = 'https://www.blockonomics.co/api';

/** Bound on provider calls: a checkout initiation must fail named, not hang the request. */
const PROVIDER_TIMEOUT_MS = 10_000;

/**
 * Whether this deployment can start a Bitcoin checkout: it must be able to *issue* a monitored
 * address (API key) and *verify* the callbacks that address will produce (callback secret).
 * Either one alone is half a gateway — an issued address nobody can verify, or a verifier with
 * nothing to verify — so initiationStatus refuses naming whichever is missing.
 */
function isInitiationConfigured(config) {
  return isConfigured(config) && Boolean(config?.[apiKeyConfigKey]);
}

/**
 * The satoshis a fiat amount quotes to at a recorded rate, rounded UP.
 *
 * `fiatMinor` is integer minor units of the fiat currency (cents for USD); `rateMinorPerBtc` is
 * integer fiat minor units per 1 BTC. Expected satoshis = ceil(fiatMinor * 10^8 / rateMinorPerBtc),
 * computed in BigInt so no float ever enters the quote. Rounding up means the quoted amount is
 * never worth less than the invoice — the customer sending exactly the quote always covers it.
 */
function quoteExpectedMinor(fiatMinor, rateMinorPerBtc, cryptoCurrency = CURRENCY) {
  const fiat = BigInt(fiatMinor);
  const rate = BigInt(rateMinorPerBtc);
  if (rate <= 0n) throw new Error(`Cannot quote against a non-positive ${cryptoCurrency} rate`);
  const scale = 10n ** BigInt(minorUnitScale(cryptoCurrency));
  return Number((fiat * scale + rate - 1n) / rate);
}

async function providerFetch(fetchImpl, url, init) {
  const impl = fetchImpl ?? globalThis.fetch;
  if (typeof impl !== 'function') throw new Error('No fetch implementation available for Blockonomics API calls');
  return impl(url, { redirect: 'error', signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS), ...init });
}

/**
 * The provider's current fiat price of 1 BTC, as INTEGER minor units of that fiat currency
 * (e.g. USD 67,234.56 → 6723456). The price API returns a float; converting through the currency's
 * own scale — never a hard-coded ×100 — keeps a zero-decimal currency (JPY) honest.
 */
async function fetchRateMinorPerBtc(_config, fiatCurrency, { fetchImpl } = {}) {
  const currency = String(fiatCurrency ?? 'USD').toUpperCase();
  const res = await providerFetch(fetchImpl, `${API_BASE}/price?currency=${encodeURIComponent(currency)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Blockonomics price API returned HTTP ${res.status} for ${currency}`);
  const body = await res.json().catch(() => null);
  const price = Number(body?.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Blockonomics price API returned no usable ${currency} price for BTC`);
  }
  return Math.round(price * 10 ** minorUnitScale(currency));
}

/**
 * Asks the provider to watch a fresh address for this deployment's callback secret. The same call
 * the WHMCS plugin makes (`POST /api/new_address?match_callback=<secret>`, Bearer API key); the
 * returned address is what the customer pays, and what later callbacks name.
 */
async function issueCheckoutAddress(config, { fetchImpl } = {}) {
  const apiKey = config?.[apiKeyConfigKey];
  const callbackSecret = config?.[configKey];
  if (!apiKey) throw new Error(`${apiKeyConfigKey} is unset — cannot issue a Blockonomics address`);
  if (!callbackSecret) throw new Error(`${configKey} is unset — cannot bind a Blockonomics address to a callback`);
  const url = `${API_BASE}/new_address?match_callback=${encodeURIComponent(callbackSecret)}`;
  const res = await providerFetch(fetchImpl, url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
  });
  const body = await res.json().catch(() => null);
  const address = typeof body?.address === 'string' ? body.address : null;
  if (!res.ok || !address || !ADDRESS_RE.test(address)) {
    const detail = body?.message ? `: ${String(body.message).slice(0, 120)}` : '';
    throw new Error(`Blockonomics address issuance failed (HTTP ${res.status})${detail}`);
  }
  return address;
}

/**
 * Prepares a Bitcoin checkout for one invoice amount: price the fiat sum, quote it in satoshis,
 * and issue the monitored address. Price first, so a failed quote never burns an issued address.
 * The caller records `crypto` on the payment row it creates and shows the customer `address` +
 * `expectedMinor` — never an address without its quote behind it.
 */
async function createCheckoutQuote(config, { fiatCurrency, fiatAmount, fetchImpl } = {}) {
  const currency = String(fiatCurrency ?? 'USD').toUpperCase();
  const rateMinorPerBtc = await fetchRateMinorPerBtc(config, currency, { fetchImpl });
  const expectedMinor = quoteExpectedMinor(toMinorUnits(fiatAmount, currency), rateMinorPerBtc, CURRENCY);
  const address = await issueCheckoutAddress(config, { fetchImpl });
  const quotedAt = new Date().toISOString();
  return {
    address,
    expectedMinor,
    rateMinorPerBtc,
    fiatCurrency: currency,
    quotedAt,
    crypto: {
      currency: CURRENCY,
      expected_minor: expectedMinor,
      rate_minor_per_btc: rateMinorPerBtc,
      fiat_currency: currency,
      quoted_at: quotedAt,
    },
  };
}

class MalformedCallback extends Error {}

function requiredField(source, name, pattern) {
  const value = source[name];
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new MalformedCallback(`${name} is missing or malformed`);
  }
  return value;
}

/**
 * Parse a Blockonomics callback into the platform's canonical event.
 *
 * `context.query` is the authority when there is no body: the plugin reads the callback's parameters
 * from the query string, and so does this.
 */
function parseEvent(rawBody, _headers, payloadHash, context = {}) {  // eslint-disable-line no-unused-vars
  let source = context?.query ?? {};
  if (!source || Object.keys(source).length === 0) {
    // A POST delivery with the parameters in the body is accepted too — the plugin's `$_GET` reads
    // either, so a provider that POSTs them keeps working.
    source = JSON.parse(rawBody.toString('utf8'));
  }

  const status = requiredField(source, 'status', STATUS_RE);
  const value = requiredField(source, 'value', VALUE_RE);
  const addr = requiredField(source, 'addr', ADDRESS_RE);
  const txid = requiredField(source, 'txid', TXID_RE);

  const cryptoCode = String(source.crypto ?? CURRENCY).toUpperCase();
  if (!SUPPORTED_CRYPTO.includes(cryptoCode)) {
    throw new MalformedCallback(`This gateway settles ${SUPPORTED_CRYPTO.join('/')}; the callback reports ${cryptoCode}`);
  }

  const observed = Number(status);
  const satoshis = Number(value);

  // One event id per (address, transaction, confirmation level): a re-delivery of the same state is
  // deduplicated by the receiver, while the transition from unconfirmed to confirmed is a *new*
  // event and therefore allowed to settle.
  const providerEventId = `${addr}:${txid}:${observed}`;

  const base = {
    gateway: id,
    providerEventId,
    // The address is the platform's payment reference: it is what the payment row was issued with,
    // and the receiver looks the pending payment up by it.
    providerPaymentReference: addr,
    amountCents: satoshis, // minor units: satoshis for BTC (see lib/money.js)
    currency: CURRENCY,
    eventOccurredAt: source.timestamp ? new Date(Number(source.timestamp) * 1000).toISOString() : new Date().toISOString(),
    payloadHash,
    confirmations: observed,
  };

  const threshold = confirmationsRequired(context?.config);
  if (observed < threshold) {
    // Unconfirmed (or partially confirmed). Recorded, ignored, and no money moves — the platform's
    // representation of "waiting for the network" that cannot be mistaken for payment.
    return { ...base, canonicalEventType: 'unhandled', outcome: 'pending', confirmationsRequired: threshold };
  }

  if (satoshis <= 0) {
    // A confirmed transaction that moved nothing is not a payment. Refused outright: there is no
    // honest way to credit an invoice from it.
    throw new MalformedCallback('A confirmed callback reported a zero amount');
  }

  return {
    ...base,
    canonicalEventType: 'payment.success',
    outcome: 'succeeded',
    confirmationsRequired: threshold,
    txid,
  };
}

module.exports = {
  id,
  label,
  configKey,
  apiKeyConfigKey,
  queryCallback,
  isConfigured,
  isInitiationConfigured,
  verify,
  parseEvent,
  confirmationsRequired,
  fetchRateMinorPerBtc,
  issueCheckoutAddress,
  createCheckoutQuote,
  quoteExpectedMinor,
  SUPPORTED_CRYPTO,
  CURRENCY,
  DEFAULT_CONFIRMATIONS,
  MalformedCallback,
};
