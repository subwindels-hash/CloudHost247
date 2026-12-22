/**
 * SMS session sweep — the polling fallback for OTP delivery.
 *
 * The HeroSMS webhook push (src/domains/herosms-webhooks.js) is the primary path, but a
 * staging host behind a VPN often cannot receive it, so this sweep polls the provider's
 * latest-OTP endpoint for every still-pending session and records landed codes the same
 * way the webhook does (`recordOtpReceived`, shared newest-wins dedupe). Sessions still
 * pending past the provider's ~20-minute activation lifetime are marked expired — by then
 * HeroSMS has auto-refunded the wallet, so expiry only reconciles our row. The sweep is a
 * no-op when HeroSMS is not configured, and one session's provider failure never stops the
 * rest. Registered in src/lib/scheduler.js so the crontab tick runs it.
 */
'use strict';

const { uuidv7 } = require('./ids');
const { getSmsProvider } = require('./sms-providers');
const { recordOtpReceived } = require('./sms-verification');

/** Standard activations auto-refund after ~20 minutes; expire our row thirty minutes in. */
const EXPIRY_MS = 30 * 60_000;
const BATCH_LIMIT = 100;

async function runSmsSessionSweep(deps, { now = () => Date.now() } = {}) {
  const report = { polled: 0, codesRecorded: 0, expired: 0, failed: 0 };
  const provider = getSmsProvider('herosms');
  if (!provider.status(deps.config).available) {
    report.skipped = 'not_configured';
    return report;
  }

  const { rows } = await deps.store.table('sms_verification_sessions')
    .find({ status: 'pending' }, { orderBy: 'created_at', limit: BATCH_LIMIT });
  const at = now();

  for (const row of rows) {
    const ageMs = at - new Date(row.created_at).getTime();
    if (Number.isFinite(ageMs) && ageMs > EXPIRY_MS) {
      await deps.store.table('sms_verification_sessions').updateById(row.id, { status: 'expired' });
      await deps.store.table('audit_logs').insert({
        id: uuidv7(),
        actor_id: null,
        actor_role: 'system',
        action: 'sms_verification_expired',
        entity_type: 'sms_verification_session',
        entity_id: row.id,
        after: { activationId: row.activation_id, ageMs },
      });
      report.expired += 1;
      continue;
    }
    report.polled += 1;
    try {
      const otp = await provider.getLastOtp(deps.config, row.activation_id);
      if (otp && (await recordOtpReceived(deps, row, otp)) === 'recorded') report.codesRecorded += 1;
    } catch {
      report.failed += 1;
    }
  }
  return report;
}

module.exports = { runSmsSessionSweep, EXPIRY_MS, BATCH_LIMIT };
