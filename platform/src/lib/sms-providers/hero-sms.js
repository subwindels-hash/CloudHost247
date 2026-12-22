/**
 * HeroSMS — virtual numbers for receiving SMS activation codes.
 *
 * Built against HeroSMS's current REST protocol (OpenAPI v1.0, https://hero-sms.com/api,
 * fetched 2026-12-22): JSON over `https://hero-sms.com/api/v1/...`, authenticated with the
 * account API key in the `Authorization: ApiKey <key>` header. (The legacy SMS-Activate
 * `stubs/handler_api.php` protocol HeroSMS also speaks is deliberately not used — the REST
 * protocol is the documented current one and returns JSON instead of colon-delimited text.)
 *
 * **Lifecycle.** Purchase an activation (a phone number leased for one service+country) →
 * poll the OTP endpoints until the code lands → finish the activation (funds kept) or cancel
 * it before any code arrives (funds refunded; the provider refuses cancellation once a code
 * has been received, and imposes an early-cancel cooldown — its refusal is surfaced by driver,
 * never retried around). Numbers can also be replaced (`.../replace`), listed (active +
 * history), and priced (`.../offers/...`) without buying.
 *
 * **Money.** Prices are floats in USD as returned by the provider; this module passes them
 * through and rounds only for display comparisons. Buying is money-spending, so purchases are
 * capped: callers pass `maxPrice` and the request sets `fixedPrice: true` (the provider then
 * only sells at or below the cap). The lifecycle service (`src/lib/sms-verification.js`)
 * refuses an uncapped purchase outright.
 *
 * **Configuration.** Nothing here works without `HERO_SMS_API_KEY` (Settings → API in the
 * HeroSMS account). Every method refuses by name when it is unset — the same posture as the
 * payment gateways — and no error ever echoes the key value. `HERO_SMS_BASE_URL` overrides
 * the activation API host (tests, proxies); the balance check lives on the partner account
 * host (`HERO_SMS_ACCOUNT_BASE_URL`, `apikey` header per the Account API docs) because that
 * is where HeroSMS documents it.
 *
 * **Status codes.** Only 6 (completed), 8 (cancelled) and 10 (refunded) are enumerated by the
 * fetched specification (as the history filter's completed statuses). Lifecycle states seen
 * on live activations (e.g. 4) are carried through raw as `statusCode` and labelled
 * `unknown_<n>` rather than guessed at; service logic keys off OTP arrival, never off a
 * guessed label.
 *
 * **Deliberately not built (yet):** rental prolong/reactivate management (the purchase call
 * accepts a rental `duration`, but managing renewals is a separate surface), temporary-email
 * activations (a different HeroSMS product line), and the OTP webhook push receiver (the
 * fetched spec sections do not publish its payload schema or an authentication scheme, so a
 * receiver built now would be guessing at both — polling the OTP endpoints is the built path).
 */
'use strict';

const id = 'herosms';
const label = 'HeroSMS (virtual numbers)';
const configKey = 'HERO_SMS_API_KEY';

const DEFAULT_BASE_URL = 'https://hero-sms.com';
const DEFAULT_ACCOUNT_BASE_URL = 'https://partners-api.hero-sms.com';
const PROVIDER_TIMEOUT_MS = 15000;

const VERIFICATION_TYPES = Object.freeze(['sms', 'call', 'voice']);
const RENTAL_DURATIONS = Object.freeze([24, 72, 168, 336, 720, 1440, 2160, 4320]);

/** Completed-status labels enumerated by the provider spec; anything else stays raw. */
const STATUS_LABELS = Object.freeze({ 6: 'completed', 8: 'cancelled', 10: 'refunded' });

class HeroSmsError extends Error {
  constructor(message, { providerCode = null, httpStatus = null } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.providerCode = providerCode;
    this.httpStatus = httpStatus;
  }
}

/** The deployment has no HeroSMS key configured. The message names the missing variable. */
class HeroSmsNotConfiguredError extends HeroSmsError {}

/** The provider rejected the API key (HTTP 401). The key value is never echoed. */
class HeroSmsAuthError extends HeroSmsError {}

/** The provider refused the request as invalid (HTTP 422); `providerCode` is its error string. */
class HeroSmsValidationError extends HeroSmsError {}

/** The named activation does not exist at the provider (HTTP 404). */
class HeroSmsNotFoundError extends HeroSmsError {}

/** The provider rate-limited the account (HTTP 429; account budget is documented per surface). */
class HeroSmsRateLimitedError extends HeroSmsError {}

/** Any other provider failure: 5xx, malformed body, DNS/TLS/timeout. */
class HeroSmsProviderError extends HeroSmsError {}

function apiKeyOf(config) {
  const key = config?.[configKey];
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

function requireApiKey(config, action) {
  const key = apiKeyOf(config);
  if (!key) {
    throw new HeroSmsNotConfiguredError(
      `${configKey} is unset — cannot ${action} with HeroSMS until the deployment configures it`,
    );
  }
  return key;
}

function baseUrlOf(config) {
  const base = config?.HERO_SMS_BASE_URL;
  return (typeof base === 'string' && base.trim() ? base.trim() : DEFAULT_BASE_URL).replace(/\/+$/, '');
}

function accountBaseUrlOf(config) {
  const base = config?.HERO_SMS_ACCOUNT_BASE_URL;
  return (typeof base === 'string' && base.trim() ? base.trim() : DEFAULT_ACCOUNT_BASE_URL).replace(/\/+$/, '');
}

/** Configuration readiness for the registry/admin surface. Never reads the key value aloud. */
function status(config) {
  const configured = Boolean(apiKeyOf(config));
  return {
    id,
    label,
    configured,
    available: configured,
    reason: configured ? null : `${configKey} is unset — HeroSMS is not configured on this deployment`,
  };
}

async function providerFetch(fetchImpl, url, init) {
  const impl = fetchImpl ?? globalThis.fetch;
  if (typeof impl !== 'function') throw new HeroSmsProviderError('No fetch implementation available for HeroSMS API calls');
  return impl(url, { redirect: 'error', signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS), ...init });
}

function providerCodeOf(body) {
  const code = body?.error ?? body?.code ?? body?.message;
  return typeof code === 'string' && code ? code : null;
}

function mapHttpError(httpStatus, body) {
  const providerCode = providerCodeOf(body);
  const detail = providerCode ? `: provider error "${providerCode}"` : '';
  if (httpStatus === 401) {
    return new HeroSmsAuthError(`HeroSMS rejected the API key (HTTP 401)${detail}`, { providerCode, httpStatus });
  }
  if (httpStatus === 404) {
    return new HeroSmsNotFoundError(`HeroSMS activation not found (HTTP 404)${detail}`, { providerCode, httpStatus });
  }
  if (httpStatus === 422) {
    return new HeroSmsValidationError(`HeroSMS refused the request (HTTP 422)${detail}`, { providerCode, httpStatus });
  }
  if (httpStatus === 429) {
    return new HeroSmsRateLimitedError(`HeroSMS rate-limited this account (HTTP 429)${detail}`, { providerCode, httpStatus });
  }
  return new HeroSmsProviderError(`HeroSMS request failed (HTTP ${httpStatus})${detail}`, { providerCode, httpStatus });
}

/**
 * One JSON call against the activation API (default) or the partner account API
 * (`accountHost: true` — different host, `apikey` header). Returns the parsed body, or null
 * for a 204. Non-2xx responses become typed errors; transport failures become
 * HeroSmsProviderError preserving the underlying message.
 */
async function request(config, { method, path, query, body, fetchImpl, accountHost = false, action }) {
  const key = requireApiKey(config, action);
  const base = accountHost ? accountBaseUrlOf(config) : baseUrlOf(config);
  const url = new URL(`${base}/api/v1${path}`);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null || value === '') continue;
    // Array filters (history's services[]/countries[]/statuses[]) ride as repeated
    // PHP-style bracket params, the shape the provider's history endpoint documents.
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(`${name}[]`, String(item));
    } else {
      url.searchParams.set(name, String(value));
    }
  }
  const headers = { Accept: 'application/json' };
  if (accountHost) headers.apikey = key;
  else headers.Authorization = `ApiKey ${key}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await providerFetch(fetchImpl, url.toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof HeroSmsError) throw err;
    throw new HeroSmsProviderError(`HeroSMS ${action} failed before a response: ${err?.message ?? String(err)}`);
  }
  if (res.status === 204) return null;
  const parsed = await res.json().catch(() => null);
  if (!res.ok) throw mapHttpError(res.status, parsed);
  return parsed;
}

function statusLabel(statusCode) {
  return STATUS_LABELS[statusCode] ?? `unknown_${statusCode}`;
}

function toOtp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const code = raw.smsCode ?? raw.code;
  if (code === undefined || code === null || code === '') return null;
  return {
    code: String(code),
    text: raw.smsText ?? raw.text ?? null,
    receivedAt: raw.receivedAt ?? null,
    from: raw.phoneFrom ?? raw.from ?? null,
    type: raw.type ?? null,
  };
}

function toActivation(raw) {
  const statusCode = Number(raw.status);
  return {
    id: Number(raw.id),
    statusCode,
    status: statusLabel(statusCode),
    phone: raw.phone === undefined || raw.phone === null ? null : String(raw.phone),
    service: raw.service ?? null,
    country: raw.country === undefined || raw.country === null ? null : Number(raw.country),
    countryPhoneCode: raw.countryPhoneCode === undefined || raw.countryPhoneCode === null ? null : String(raw.countryPhoneCode),
    operator: raw.operator ?? null,
    price: raw.price === undefined || raw.price === null ? null : Number(raw.price),
    createdAt: raw.createdAt ?? null,
    expiredAt: raw.expiredAt ?? null,
    verificationType: raw.verificationType ?? null,
    otpLast: toOtp(raw.otpLast),
    otpCount: raw.otpTotalCount === undefined || raw.otpTotalCount === null ? null : Number(raw.otpTotalCount),
  };
}

function requireServiceAndCountry(service, country) {
  if (typeof service !== 'string' || !/^[a-zA-Z0-9]{2,4}$/.test(service)) {
    throw new HeroSmsValidationError('HeroSMS purchase requires a 2–4 character service code (e.g. "tg")');
  }
  if (!Number.isInteger(country) || country < 0 || country > 999) {
    throw new HeroSmsValidationError('HeroSMS purchase requires an integer country id (0–999)');
  }
}

/**
 * Buy activation(s): one leased number per unit, for one service in one country. When
 * `maxPrice` is given the purchase is sent `fixedPrice: true` so the provider only sells at
 * or below the cap. Returns the activations as bought (usually one).
 */
async function purchaseActivation(config, options = {}, { fetchImpl } = {}) {
  const {
    service, country, amount = 1, maxPrice, fixedPrice, operator, phoneException,
    verificationType = 'sms', duration, resellerUserId,
  } = options;
  requireServiceAndCountry(service, country);
  if (!VERIFICATION_TYPES.includes(verificationType)) {
    throw new HeroSmsValidationError(`verificationType must be one of ${VERIFICATION_TYPES.join(', ')}`);
  }
  if (duration !== undefined && !RENTAL_DURATIONS.includes(duration)) {
    throw new HeroSmsValidationError(`duration must be one of ${RENTAL_DURATIONS.join(', ')} hours`);
  }
  const body = {
    service,
    country,
    amount,
    ...(operator ? { operator } : {}),
    ...(phoneException ? { phoneException } : {}),
    ...(verificationType !== 'sms' ? { verificationType } : {}),
    ...(duration ? { duration } : {}),
    ...(resellerUserId ? { resellerUserId: String(resellerUserId) } : {}),
    ...(maxPrice !== undefined && maxPrice !== null ? { maxPrice: Number(maxPrice), fixedPrice: fixedPrice !== false } : {}),
  };
  const parsed = await request(config, { method: 'POST', path: '/activations', body, fetchImpl, action: 'buy a number' });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  return rows.map(toActivation);
}

/** Cancel an activation before any code arrives; the price is refunded to the wallet. */
async function cancelActivation(config, activationId, { fetchImpl } = {}) {
  await request(config, {
    method: 'DELETE', path: `/activations/${encodeURIComponent(activationId)}`, fetchImpl, action: 'cancel an activation',
  });
  return true;
}

/** Finish an activation after its code has been used. The price is kept by the provider. */
async function finishActivation(config, activationId, { fetchImpl } = {}) {
  await request(config, {
    method: 'POST', path: `/activations/${encodeURIComponent(activationId)}/finish`, fetchImpl, action: 'finish an activation',
  });
  return true;
}

/** Swap an activation for a fresh number (e.g. the first number never receives the SMS). */
async function replaceActivation(config, activationId, { fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'POST', path: `/activations/${encodeURIComponent(activationId)}/replace`, fetchImpl, action: 'replace an activation number',
  });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  return rows.map(toActivation);
}

/** List currently active activations (numbers still in flight). */
async function listActivations(config, { verificationType, page, size, search, fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET',
    path: '/activations',
    query: { verificationType, page, size, search },
    fetchImpl,
    action: 'list active activations',
  });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  return { items: rows.map(toActivation), meta: parsed?.meta ?? null };
}

/** The most recent OTP for an activation, or null when no SMS has arrived yet. */
async function getLastOtp(config, activationId, { fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET', path: `/activations/${encodeURIComponent(activationId)}/otp/last`, fetchImpl, action: 'read the latest OTP',
  });
  return toOtp(parsed?.data);
}

/** Every OTP received for an activation, oldest first as the provider returns them. */
async function listOtps(config, activationId, { fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET', path: `/activations/${encodeURIComponent(activationId)}/otp`, fetchImpl, action: 'list received OTPs',
  });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  return rows.map(toOtp).filter(Boolean);
}

/**
 * Completed-activation history for a window. `from`/`to` are required ISO datetimes by the
 * provider. Rows are mapped onto the same activation shape (history uses `cost`/`createDate`
 * field names, normalized here).
 */
async function getHistory(config, { from, to, services, countries, statuses, page, size, fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET',
    path: '/activations/history',
    query: { from, to, services, countries, statuses, page, size },
    fetchImpl,
    action: 'read activation history',
  });
  const rows = Array.isArray(parsed?.data) ? parsed.data : [];
  return {
    items: rows.map((raw) => ({
      ...toActivation({
        id: raw.id, status: raw.status, phone: raw.phone, service: raw.service, country: raw.country,
        price: raw.cost, createdAt: raw.createDate,
        otpLast: raw.moreCodes ? { smsCode: raw.moreCodes } : null,
      }),
      moreCodes: raw.moreCodes ?? null,
      phoneCode: raw.phoneCode ?? null,
      currencyCode: raw.currency ?? null,
    })),
    totals: parsed?.totals ?? null,
    meta: parsed?.meta ?? null,
  };
}

/**
 * Price/stock offers by service+country for a verification type. The provider's nested map
 * is returned as-is (it is a pricing catalogue, not a record): `{ [service]: { [country]:
 * { prices, counts, map } } }`.
 */
async function getOffers(config, { verificationType = 'sms', services, countries, fetchImpl } = {}) {
  if (!VERIFICATION_TYPES.includes(verificationType)) {
    throw new HeroSmsValidationError(`verificationType must be one of ${VERIFICATION_TYPES.join(', ')}`);
  }
  const parsed = await request(config, {
    method: 'GET',
    path: `/activations/offers/${encodeURIComponent(verificationType)}`,
    query: { services, countries },
    fetchImpl,
    action: 'read activation offers',
  });
  return parsed?.data ?? {};
}

/** Operator-level offers for one service+country — the price breakdown picker UIs use. */
async function getOperatorOffers(config, { verificationType = 'sms', service, country, operators, fetchImpl } = {}) {
  requireServiceAndCountry(service, country);
  const parsed = await request(config, {
    method: 'GET',
    path: `/activations/offers/${encodeURIComponent(verificationType)}/services/${encodeURIComponent(service)}/countries/${country}/operators`,
    query: { operators },
    fetchImpl,
    action: 'read operator offers',
  });
  return parsed?.data ?? {};
}

/** Account success-rate statistics per country/service (optionally for one `date`). */
async function getStats(config, { date, fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET', path: '/activations/stats', query: { date }, fetchImpl, action: 'read activation statistics',
  });
  return parsed?.data ?? {};
}

/**
 * Wallet balance from the partner Account API (USD + RUB per the docs). The fetched
 * reference publishes only the status codes for this endpoint, not its field schema, so the
 * provider body is returned verbatim under `raw` rather than key-guessed into a shape.
 */
async function getBalance(config, { fetchImpl } = {}) {
  const parsed = await request(config, {
    method: 'GET', path: '/balance', fetchImpl, accountHost: true, action: 'read the HeroSMS balance',
  });
  return { raw: parsed };
}

module.exports = {
  id,
  label,
  configKey,
  VERIFICATION_TYPES,
  RENTAL_DURATIONS,
  statusLabel,
  status,
  purchaseActivation,
  cancelActivation,
  finishActivation,
  replaceActivation,
  listActivations,
  getLastOtp,
  listOtps,
  getHistory,
  getOffers,
  getOperatorOffers,
  getStats,
  getBalance,
  HeroSmsError,
  HeroSmsNotConfiguredError,
  HeroSmsAuthError,
  HeroSmsValidationError,
  HeroSmsNotFoundError,
  HeroSmsRateLimitedError,
  HeroSmsProviderError,
};
