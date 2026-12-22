/**
 * Admin SMS providers — operator visibility over the configured SMS providers.
 *
 * Read-only surface over `src/lib/sms-providers/`: which providers exist, whether this
 * deployment is configured to use each (and the exact variable to set when it is not), the
 * provider wallet balance, and the price/stock offers catalogue. No route here buys, polls,
 * finishes or cancels a number — those are lifecycle operations owned by
 * `src/lib/sms-verification.js` and whatever customer flow adopts it. Reasons surface
 * verbatim: an unconfigured provider answers 503 naming the missing variable, and provider
 * failures answer 502 with the provider's own message (client errors never contain the key).
 */
'use strict';

const { HttpError, NotFoundError, ValidationError } = require('../core/errors');
const { asAdmin } = require('../lib/auth');
const { getSmsProvider, listSmsProviders } = require('../lib/sms-providers');
const { HeroSmsError, HeroSmsNotConfiguredError, VERIFICATION_TYPES } = require('../lib/sms-providers/hero-sms');

const name = 'admin-sms';

function register(router, deps) {
  const admin = (handler) => async (ctx) => {
    await asAdmin(ctx, deps);
    return handler(ctx);
  };

  const providerOr404 = (providerId) => {
    const provider = getSmsProvider(providerId);
    if (!provider) throw new NotFoundError(`Unknown SMS provider "${providerId}"`);
    return provider;
  };

  const failure = (err) => {
    if (err instanceof HeroSmsNotConfiguredError) {
      throw new HttpError(503, err.message, 'SMS_PROVIDER_NOT_CONFIGURED');
    }
    if (err instanceof HeroSmsError) {
      throw new HttpError(502, err.message, 'SMS_PROVIDER_UNAVAILABLE');
    }
    throw err;
  };

  router.get('/api/v1/admin/sms/providers', admin(async (ctx) => {
    ctx.json({ providers: listSmsProviders(deps.config) });
  }));

  router.get('/api/v1/admin/sms/providers/:id/balance', admin(async (ctx) => {
    const provider = providerOr404(ctx.params.id);
    try {
      const { raw } = await provider.getBalance(deps.config);
      ctx.json({ provider: provider.id, balance: raw });
    } catch (err) {
      failure(err);
    }
  }));

  router.get('/api/v1/admin/sms/providers/:id/offers', admin(async (ctx) => {
    const provider = providerOr404(ctx.params.id);
    const verificationType = ctx.query.verificationType ?? 'sms';
    if (!VERIFICATION_TYPES.includes(verificationType)) {
      throw new ValidationError(`verificationType must be one of ${VERIFICATION_TYPES.join(', ')}`);
    }
    try {
      const offers = await provider.getOffers(deps.config, {
        verificationType,
        services: ctx.query.services,
        countries: ctx.query.countries,
      });
      ctx.json({ provider: provider.id, offers });
    } catch (err) {
      failure(err);
    }
  }));
}

module.exports = { name, register };
