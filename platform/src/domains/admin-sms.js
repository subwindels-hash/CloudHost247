/**
 * Admin SMS providers — operator visibility and verification sessions over the configured
 * SMS providers.
 *
 * Two surfaces:
 *   · **Provider observability** (read-only): which providers exist, whether this deployment
 *     is configured to use each (and the exact variable to set when it is not), the provider
 *     wallet balance, and the price/stock offers catalogue.
 *   · **Verification sessions**: staff-operated purchases of virtual numbers through
 *     `src/lib/sms-verification.js`, persisted in `sms_verification_sessions` so a purchased
 *     number is never an untracked spend. Start is capped (no cap, no purchase), reading a
 *     pending session polls the provider once and records a landed code, finish keeps the
 *     provider's price, cancel refunds it — and the provider's own refusals (cancel after a
 *     code arrived, early-cancel cooldown) surface as 502s with the session left untouched.
 *     Every transition is audited with the acting admin's attribution.
 *
 * Reasons surface verbatim: an unconfigured provider answers 503 naming the missing
 * variable; provider failures answer 502 with the provider's own message (client errors
 * never contain the key).
 *
 * These sessions are an operator tool (e.g. completing a third-party verification during
 * support work). Selling numbers to customers, or verifying customers' own phones, are
 * product flows that would be layered on the same service — not built here.
 */
'use strict';

const { v } = require('../core/validate');
const { HttpError, NotFoundError, ValidationError, ConflictError } = require('../core/errors');
const { uuidv7 } = require('../lib/ids');
const { asAdmin } = require('../lib/auth');
const { getSmsProvider, listSmsProviders } = require('../lib/sms-providers');
const { HeroSmsError, HeroSmsNotConfiguredError, VERIFICATION_TYPES } = require('../lib/sms-providers/hero-sms');
const verification = require('../lib/sms-verification');

const name = 'admin-sms';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_STATUSES = ['pending', 'code_received'];

async function audit(deps, ctx, action, entityId, after) {
  await deps.store.table('audit_logs').insert({
    id: uuidv7(),
    actor_id: ctx.user.id,
    actor_role: ctx.user.role,
    action,
    entity_type: 'sms_verification_session',
    entity_id: entityId,
    ip_address: ctx.ip,
    user_agent: ctx.userAgent,
    ...(after ? { after } : {}),
  });
}

function sessionDto(row) {
  const money = (value) => (value === null || value === undefined ? null : Number(value));
  return {
    id: row.id,
    provider: row.provider,
    activationId: row.activation_id,
    service: row.service,
    country: row.country,
    operator: row.operator ?? null,
    phone: row.phone,
    price: money(row.price),
    maxPrice: money(row.max_price),
    status: row.status,
    otp: row.otp_code
      ? { code: row.otp_code, text: row.otp_text ?? null, from: row.otp_from ?? null, receivedAt: row.otp_received_at ?? null }
      : null,
    cancelReason: row.cancel_reason ?? null,
    startedBy: row.started_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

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

  const loadSession = async (id) => {
    if (!UUID_RE.test(String(id ?? ''))) throw new ValidationError('id must be a valid UUID');
    const row = await deps.store.table('sms_verification_sessions').findById(id);
    if (!row) throw new NotFoundError('No SMS verification session was found with that id');
    return row;
  };

  const refetch = (id) => deps.store.table('sms_verification_sessions').findById(id);

  // --- Provider observability (read-only) ---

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

  // --- Verification sessions (staff-operated purchases) ---

  router.post('/api/v1/admin/sms/verifications', admin(async (ctx) => {
    const body = await ctx.validate(v.object({
      provider: v.string().trim().max(40).optional(),
      service: v.string().trim().min(2).max(4),
      country: v.number().int().min(0).max(999),
      maxPrice: v.number().positive(),
      operator: v.string().trim().max(80).optional(),
      phoneException: v.string().trim().max(200).optional(),
    }));
    const providerId = body.provider ?? 'herosms';
    providerOr404(providerId);

    // The session id exists before the purchase so it can ride along as the provider's
    // reseller user id — ban attribution then lands on this session, not the whole account.
    const sessionId = uuidv7();
    let started;
    try {
      started = await verification.startVerification(deps.config, {
        service: body.service,
        country: body.country,
        maxPrice: body.maxPrice,
        operator: body.operator,
        phoneException: body.phoneException,
        resellerUserId: sessionId,
      });
    } catch (err) {
      failure(err);
    }

    const row = await deps.store.table('sms_verification_sessions').insert({
      id: sessionId,
      provider: providerId,
      activation_id: String(started.activationId),
      service: started.service ?? body.service,
      country: started.country ?? body.country,
      operator: started.operator ?? body.operator ?? null,
      phone: started.phone,
      price: started.price,
      max_price: body.maxPrice,
      status: 'pending',
      started_by: ctx.user.id,
    });
    await audit(deps, ctx, 'sms_verification_started', row.id, {
      activationId: row.activation_id,
      service: row.service,
      country: row.country,
      phone: row.phone,
      price: row.price === null || row.price === undefined ? null : Number(row.price),
      maxPrice: body.maxPrice,
      operator: row.operator,
    });
    ctx.code(201).json({ session: sessionDto(row) });
  }));

  router.get('/api/v1/admin/sms/verifications', admin(async (ctx) => {
    const limit = Math.min(Number(ctx.query.limit) || 100, 200);
    const match = ctx.query.status ? { status: ctx.query.status } : {};
    const { rows, total } = await deps.store.table('sms_verification_sessions')
      .find(match, { orderBy: '-created_at', limit });
    ctx.json({ sessions: rows.map(sessionDto), total });
  }));

  router.get('/api/v1/admin/sms/verifications/:id', admin(async (ctx) => {
    let row = await loadSession(ctx.params.id);
    let providerError = null;
    if (OPEN_STATUSES.includes(row.status)) {
      // Poll-on-read: one provider read per open-session view. A provider failure is
      // surfaced in the payload rather than failing the read — the session record stands.
      try {
        const provider = providerOr404(row.provider);
        const otp = await provider.getLastOtp(deps.config, row.activation_id);
        if (otp && otp.code !== row.otp_code) {
          await deps.store.table('sms_verification_sessions').updateById(row.id, {
            status: 'code_received',
            otp_code: otp.code,
            otp_text: otp.text,
            otp_from: otp.from,
            otp_received_at: otp.receivedAt,
          });
          row = await refetch(row.id);
        }
      } catch (err) {
        if (err instanceof HeroSmsError) providerError = err.message;
        else throw err;
      }
    }
    ctx.json({ session: sessionDto(row), ...(providerError ? { providerError } : {}) });
  }));

  router.post('/api/v1/admin/sms/verifications/:id/finish', admin(async (ctx) => {
    const row = await loadSession(ctx.params.id);
    if (!OPEN_STATUSES.includes(row.status)) {
      throw new ConflictError(`Cannot finish a verification session with status '${row.status}'`);
    }
    try {
      await verification.completeVerification(deps.config, { activationId: row.activation_id });
    } catch (err) {
      failure(err);
    }
    await deps.store.table('sms_verification_sessions').updateById(row.id, { status: 'finished' });
    await audit(deps, ctx, 'sms_verification_finished', row.id, {
      activationId: row.activation_id,
      phone: row.phone,
      price: row.price === null || row.price === undefined ? null : Number(row.price),
    });
    ctx.json({ session: sessionDto(await refetch(row.id)) });
  }));

  router.post('/api/v1/admin/sms/verifications/:id/cancel', admin(async (ctx) => {
    const body = await ctx.validate(v.object({
      reason: v.string().trim().max(500).optional(),
    }));
    const row = await loadSession(ctx.params.id);
    if (!OPEN_STATUSES.includes(row.status)) {
      throw new ConflictError(`Cannot cancel a verification session with status '${row.status}'`);
    }
    try {
      await verification.cancelVerification(deps.config, { activationId: row.activation_id });
    } catch (err) {
      failure(err);
    }
    await deps.store.table('sms_verification_sessions').updateById(row.id, {
      status: 'cancelled',
      cancel_reason: body.reason ?? null,
    });
    await audit(deps, ctx, 'sms_verification_cancelled', row.id, {
      activationId: row.activation_id,
      reason: body.reason ?? null,
    });
    ctx.json({ session: sessionDto(await refetch(row.id)) });
  }));
}

module.exports = { name, register };
