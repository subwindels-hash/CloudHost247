/**
 * SMS verification lifecycle over an SMS provider (today: HeroSMS).
 *
 * The provider client (`src/lib/sms-providers/hero-sms.js`) speaks the wire protocol; this
 * service owns the money-and-timing rules around it:
 *
 *   · **No uncapped purchases.** Buying a number spends wallet balance, so
 *     `startVerification` refuses unless the caller states a positive `maxPrice` cap, and
 *     the purchase is sent `fixedPrice: true` — the provider then only sells at or below
 *     the cap. The price actually charged comes back on the activation and is the number
 *     of record; nothing here derives a price locally.
 *   · **Poll, then finish.** `pollForCode` reads the provider's latest-OTP endpoint until
 *     a code lands or the deadline passes. `verifyBySms` runs the whole arc: buy → poll →
 *     on code, finish the activation (funds kept) and return the code; on timeout, cancel
 *     the activation so the price is refunded and surface the outcome on the timeout
 *     error — a paid number is never silently left dangling.
 *   · **Provider refusals propagate.** Cancelling after a code arrived, or inside the
 *     provider's early-cancel cooldown, is refused by the provider; that refusal becomes
 *     the caller's error (with the provider's code attached), not something to retry
 *     around or swallow.
 *
 * This module is the reusable core. Wiring it into a customer-facing flow (which account
 * action asks for a phone verification, resend limits, abuse controls) is a product
 * decision layered on top — see the admin surface in `src/domains/admin-sms.js` for the
 * operator-visible part (provider status, balance, offers).
 */
'use strict';

const { uuidv7 } = require('./ids');
const heroSms = require('./sms-providers/hero-sms');
const {
  HeroSmsError,
  HeroSmsValidationError,
} = heroSms;

const DEFAULT_TIMEOUT_MS = 120000;
const DEFAULT_INTERVAL_MS = 5000;

/** Raised when no OTP arrived before the deadline. Carries the refund attempt's outcome. */
class HeroSmsPollTimeoutError extends HeroSmsError {
  constructor(message, { activationId, waitedMs, polls, cancelled = null, cancelError = null } = {}) {
    super(message);
    this.activationId = activationId;
    this.waitedMs = waitedMs;
    this.polls = polls;
    this.cancelled = cancelled;
    this.cancelError = cancelError;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function requireCap(maxPrice) {
  const cap = Number(maxPrice);
  if (maxPrice === undefined || maxPrice === null || !Number.isFinite(cap) || cap <= 0) {
    throw new HeroSmsValidationError(
      'A positive maxPrice cap is required — uncapped HeroSMS purchases are refused',
    );
  }
  return cap;
}

/**
 * Buy one number for a verification, under an explicit price cap. Returns the purchased
 * activation's public shape — the caller keeps `activationId` to poll/finish/cancel.
 */
async function startVerification(config, options = {}, { fetchImpl } = {}) {
  const cap = requireCap(options.maxPrice);
  const bought = await heroSms.purchaseActivation(config, { ...options, amount: 1, maxPrice: cap, fixedPrice: true }, { fetchImpl });
  const activation = bought[0];
  if (!activation) {
    throw new HeroSmsValidationError('HeroSMS returned no activation for the purchase');
  }
  return {
    activationId: activation.id,
    phone: activation.phone,
    price: activation.price,
    service: activation.service,
    country: activation.country,
    operator: activation.operator,
    expiresAt: activation.expiredAt,
  };
}

/**
 * Poll the provider's latest-OTP endpoint until a code arrives or the deadline passes.
 * Throws HeroSmsPollTimeoutError on timeout (a bare poll never cancels — cancelling is
 * `verifyBySms`'s job, so a caller polling manually keeps control of the number).
 */
async function pollForCode(config, {
  activationId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  fetchImpl,
  sleep = defaultSleep,
  now = Date.now,
} = {}) {
  if (!activationId) throw new HeroSmsValidationError('pollForCode requires an activationId');
  const started = now();
  let polls = 0;
  for (;;) {
    polls += 1;
    const otp = await heroSms.getLastOtp(config, activationId, { fetchImpl });
    if (otp) return { ...otp, activationId, polls };
    const waited = now() - started;
    if (waited >= timeoutMs) {
      throw new HeroSmsPollTimeoutError(
        `No SMS arrived for HeroSMS activation ${activationId} within ${timeoutMs}ms (${polls} polls)`,
        { activationId, waitedMs: waited, polls },
      );
    }
    await sleep(Math.min(intervalMs, timeoutMs - waited));
  }
}

/** Mark a verified activation complete (the provider keeps the price). */
async function completeVerification(config, { activationId, fetchImpl } = {}) {
  await heroSms.finishActivation(config, activationId, { fetchImpl });
  return { activationId, finished: true };
}

/** Cancel an activation before any code arrives (the provider refunds the wallet). */
async function cancelVerification(config, { activationId, fetchImpl } = {}) {
  await heroSms.cancelActivation(config, activationId, { fetchImpl });
  return { activationId, cancelled: true };
}

/**
 * The whole arc in one call: buy (capped) → poll → finish on code. On timeout the number
 * is cancelled for a refund before the timeout error is thrown, and the error reports
 * whether that cancel landed. If finishing a *received* code fails at the provider, that
 * error propagates with the activation id attached in its message — the code itself was
 * genuinely delivered, so the caller decides how to present it.
 */
async function verifyBySms(config, options = {}, { fetchImpl, sleep, now } = {}) {
  const started = await startVerification(config, options, { fetchImpl });
  let otp;
  try {
    otp = await pollForCode(config, {
      activationId: started.activationId,
      timeoutMs: options.timeoutMs,
      intervalMs: options.intervalMs,
      fetchImpl,
      sleep,
      now,
    });
  } catch (err) {
    if (err instanceof HeroSmsPollTimeoutError) {
      let cancelled = false;
      let cancelError = null;
      try {
        await cancelVerification(config, { activationId: started.activationId, fetchImpl });
        cancelled = true;
      } catch (cancelErr) {
        cancelError = cancelErr;
      }
      err.cancelled = cancelled;
      err.cancelError = cancelError;
      err.price = started.price;
    }
    throw err;
  }
  await completeVerification(config, { activationId: started.activationId, fetchImpl });
  return {
    code: otp.code,
    text: otp.text,
    receivedAt: otp.receivedAt,
    activationId: started.activationId,
    phone: started.phone,
    price: started.price,
    finished: true,
  };
}

/**
 * Record a landed OTP against a session row (shared by the webhook receiver and the cron
 * sweep). Newest wins by receivedAt: retries repeat the same SMS and are dropped as stale;
 * a resend (newer) replaces the recorded code. Code-less deliveries and terminal sessions
 * are ignored. Returns 'recorded' | 'stale' | 'ignored'.
 */
async function recordOtpReceived(deps, row, otp) {
  if (!otp?.code || !['pending', 'code_received'].includes(row.status)) return 'ignored';
  const incomingAt = otp.receivedAt ?? null;
  if (row.otp_code && row.otp_received_at && incomingAt && String(row.otp_received_at) >= String(incomingAt)) {
    return 'stale';
  }
  await deps.store.table('sms_verification_sessions').updateById(row.id, {
    status: 'code_received',
    otp_code: otp.code,
    otp_text: otp.text ?? null,
    otp_from: otp.from ?? null,
    otp_received_at: incomingAt,
  });
  await deps.store.table('audit_logs').insert({
    id: uuidv7(),
    actor_id: null,
    actor_role: 'system',
    action: 'sms_otp_received',
    entity_type: 'sms_verification_session',
    entity_id: row.id,
    after: { activationId: row.activation_id, receivedAt: incomingAt },
  });
  return 'recorded';
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_INTERVAL_MS,
  HeroSmsPollTimeoutError,
  startVerification,
  pollForCode,
  completeVerification,
  cancelVerification,
  verifyBySms,
  recordOtpReceived,
};
