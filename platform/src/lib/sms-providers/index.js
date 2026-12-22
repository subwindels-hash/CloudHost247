/**
 * SMS provider registry — the HeroSMS-shaped counterpart of the payment gateway registry.
 *
 * One place that answers: which SMS providers exist in this build, which one handles a given
 * provider id, and whether a provider is usable right now (with the reason when it is not).
 * The reasons are operator-facing verbatim: an unconfigured provider names the missing
 * environment variable instead of failing obscurely at purchase time.
 */
'use strict';

const heroSms = require('./hero-sms');

/** SMS activation providers, keyed by the provider id used in URLs and operator tooling. */
const SMS_PROVIDERS = { herosms: heroSms };

function getSmsProvider(providerId) {
  return SMS_PROVIDERS[providerId] ?? null;
}

function listSmsProviders(config) {
  return Object.values(SMS_PROVIDERS).map((provider) => provider.status(config));
}

/**
 * Whether `providerId` can be used with this deployment's configuration, with the reason
 * when it cannot. Unknown ids are refused by name.
 */
function smsProviderStatus(providerId, config) {
  const provider = getSmsProvider(providerId);
  if (!provider) {
    return { id: providerId, label: null, configured: false, available: false, reason: `Unknown SMS provider "${providerId}"` };
  }
  return provider.status(config);
}

module.exports = {
  SMS_PROVIDERS,
  getSmsProvider,
  listSmsProviders,
  smsProviderStatus,
};
