/**
 * Inbound HeroSMS OTP webhooks — the provider PUSHES each incoming SMS as a JSON POST to
 * URLs configured in the HeroSMS account profile (up to three), so sessions tracked in
 * `sms_verification_sessions` learn their codes as they land instead of waiting for a poll.
 *
 * Contract (provider docs at hero-sms.com/api + HeroSMS's own otp-automation example,
 * fetched 2026-12-22):
 *   · POST JSON inside a 3-second response budget; anything but 200 is retried at least
 *     7 times over 3+ minutes, so well-formed deliveries are ACKed 200 even when the
 *     activation is not one of ours or the payload is a duplicate — refusing would only
 *     manufacture retries, and the session effect is idempotent by receivedAt.
 *   · Payload: { id, activationId, phoneFrom, service, text, code, country, receivedAt } —
 *     `code` is nullable; code-less deliveries change nothing.
 *   · No request signature exists. Authentication is the documented source-IP allowlist
 *     (84.32.223.53, 185.138.88.87) against the socket peer — the same peer `ctx.ip`
 *     reports. Behind a proxy that peer is the proxy, so deployments there should set
 *     HERO_SMS_WEBHOOK_SECRET and carry it in the configured URL (?secret=…) or the
 *     x-herosms-secret header instead: when a secret is configured it is required
 *     (constant-time compared) and the IP allowlist is not consulted.
 *     HERO_SMS_WEBHOOK_SOURCE_IPS overrides the allowlist (comma-separated).
 *   · Newest wins: a delivery applies only when its receivedAt is newer than what the
 *     session already recorded (retries repeat the same SMS; resends are newer).
 *
 * This complements — never replaces — polling: staging hosts behind VPNs often cannot
 * receive webhooks at all, so the cron sweep and poll-on-read remain the fallback paths.
 */
'use strict';

const crypto = require('node:crypto');
const { HttpError, ValidationError } = require('../core/errors');
const { recordOtpReceived } = require('../lib/sms-verification');

const name = 'herosms-webhooks';

const DEFAULT_SOURCE_IPS = Object.freeze(['84.32.223.53', '185.138.88.87']);
const FORBIDDEN = 'HEROSMS_WEBHOOK_FORBIDDEN';

function sourceIps(config) {
  const configured = config?.HERO_SMS_WEBHOOK_SOURCE_IPS;
  if (typeof configured === 'string' && configured.trim()) {
    return configured.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_SOURCE_IPS;
}

function secretMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(String(provided)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function assertAuthorized(ctx, config) {
  const secret = config?.HERO_SMS_WEBHOOK_SECRET;
  if (secret) {
    const provided = ctx.headers?.['x-herosms-secret'] ?? ctx.query?.secret;
    if (!secretMatches(provided, secret)) {
      throw new HttpError(403, 'HeroSMS webhook secret mismatch', FORBIDDEN);
    }
    return;
  }
  if (!sourceIps(config).includes(ctx.ip)) {
    throw new HttpError(403, 'HeroSMS webhook source is not allowlisted', FORBIDDEN);
  }
}

function payloadOf(ctx) {
  if (ctx.body && typeof ctx.body === 'object') return ctx.body;
  try {
    return JSON.parse(ctx.rawBody?.toString('utf8') ?? '');
  } catch {
    return null;
  }
}

function register(router, deps) {
  router.post('/api/v1/webhooks/herosms', async (ctx) => {
    assertAuthorized(ctx, deps.config);
    // The body is read off the socket only on demand; without this ctx.body/rawBody are empty.
    await ctx.parseBody();
    const payload = payloadOf(ctx);
    if (!payload || payload.activationId === undefined || payload.activationId === null || payload.activationId === '') {
      throw new ValidationError('Invalid HeroSMS webhook payload: activationId is required');
    }

    const row = await deps.store.table('sms_verification_sessions')
      .findOne({ activation_id: String(payload.activationId) });
    if (row) {
      await recordOtpReceived(deps, row, {
        // The webhook's field names differ from the REST API's (code/text vs smsCode/smsText);
        // accept both spellings so a provider-side rename degrades to polling, not silence.
        code: payload.code ?? payload.smsCode ?? null,
        text: payload.text ?? payload.smsText ?? null,
        from: payload.phoneFrom ?? payload.from ?? null,
        receivedAt: payload.receivedAt ?? null,
      });
    }

    // ACK every well-formed delivery — ours, duplicates, and strangers alike.
    ctx.json({ status: 'accepted' });
  });
}

module.exports = { name, register, DEFAULT_SOURCE_IPS };
