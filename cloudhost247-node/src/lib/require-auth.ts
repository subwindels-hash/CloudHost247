import type { FastifyRequest } from 'fastify';
import type { Env } from '../config/env';
import type { Queryable } from '../db/types';
import { isTokenRevoked } from '../db/revoked-tokens';
import { touchAuthSession } from '../db/auth-sessions';
import { findUserById } from '../db/users';
import { findSupportSessionById, isSupportSessionActive } from '../db/support-sessions';
import { EmailVerificationRequiredError, UnauthorizedError } from './errors';
import { verifyAuthToken, type AuthTokenClaims } from './jwt';

export interface AuthenticatedRequestContext extends AuthTokenClaims {
  userId: string;
  /** The caller's permanent six-digit Customer ID (null only for rows predating assignment). */
  customerId: string | null;
  /** Set only inside a delegated admin support session (see src/lib/support-mode.ts). */
  supportSessionId: string | null;
  /** The administrator acting on the customer's behalf, when supportSessionId is set. */
  actingAdminId: string | null;
  /** DB-reverified role/status at request time — see requireRole() below. Populated here so
   * every protected route gets a single, consistent, DB-fresh view of the caller without a
   * second query per route. */
  status: string;
}

function extractBearerToken(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing bearer token');
  }
  return header.slice('Bearer '.length);
}

export interface AuthenticateOptions {
  /**
   * Accept a caller whose email address is not verified. Default false: every route denies
   * unverified accounts, whatever their role, unless it opts in here. The complete list of routes
   * that do is the set an unverified person needs in order to become verified or leave (all in
   * src/routes/auth.ts): GET /api/auth/me, POST /api/auth/logout, and
   * POST /api/auth/email-verification/{resend,change-email}. Do not add to it for convenience.
   */
  allowUnverified?: boolean;
}

/**
 * Shared authentication check used by every protected route. Verifies the JWT signature/expiry,
 * then checks the DB-backed revocation list so a token that was explicitly logged out via
 * /api/auth/logout is rejected immediately, not just once it naturally expires, and finally
 * re-verifies the user against the database (current status, and — Phase 4 — current
 * password_changed_at) rather than trusting only what was baked into the token at login time.
 */
export async function authenticate(
  request: FastifyRequest,
  env: Env,
  pool: Queryable,
  options: AuthenticateOptions = {}
): Promise<AuthenticatedRequestContext> {
  return authenticateToken(extractBearerToken(request), env, pool, options);
}

/**
 * For public endpoints that merely personalise themselves for a signed-in caller. No token, or a
 * token for an unverified account, means "anonymous": an unverified person gets exactly what any
 * stranger gets and none of their account data. An invalid, expired or revoked token still throws.
 */
export async function authenticateOptional(
  request: FastifyRequest,
  env: Env,
  pool: Queryable
): Promise<AuthenticatedRequestContext | null> {
  if (!request.headers.authorization) return null;
  try {
    return await authenticate(request, env, pool);
  } catch (error) {
    if (error instanceof EmailVerificationRequiredError) return null;
    throw error;
  }
}

/**
 * The check itself, for the one transport that cannot send an Authorization header (EventSource, see
 * src/routes/deployments.ts). Everything else goes through `authenticate`.
 */
export async function authenticateToken(
  token: string,
  env: Env,
  pool: Queryable,
  options: AuthenticateOptions = {}
): Promise<AuthenticatedRequestContext> {
  let claims: AuthTokenClaims;
  try {
    claims = verifyAuthToken(env, token);
  } catch {
    throw new UnauthorizedError('Invalid or expired token');
  }

  if (await isTokenRevoked(pool, claims.jti)) {
    throw new UnauthorizedError('This session has been logged out');
  }

  const user = await findUserById(pool, claims.sub);
  if (!user) {
    throw new UnauthorizedError('Account no longer exists');
  }

  if (user.status !== 'active') {
    // Covers super_admin-only suspend/disable (Phase 4) as well as any pre-existing non-active
    // status: a still-valid, still-unrevoked JWT must not keep working once staff has suspended
    // or disabled the account it belongs to.
    throw new UnauthorizedError('Account is not active');
  }

  // Password-change/reset invalidation. Every token carries the current monotonic session
  // version; updatePasswordHash increments it in the same SQL statement as the new password
  // hash. This immediately invalidates all prior sessions, including one minted in the exact same
  // wall-clock second as the reset. Tokens issued before the 0059 migration lack `sv` and map to
  // zero, matching the migration's default without invalidating every deployed user at migration.
  if ((claims.sv ?? 0) !== user.auth_session_version) {
    throw new UnauthorizedError('Session invalidated by a password change — please log in again');
  }

  // The legacy timestamp check remains a conservative compatibility safeguard for deployments
  // that had password_changed_at before the session-version column existed.
  //
  // Comparison precision trade-off (deliberate, documented, accepted — not a bug):
  // JWT `iat` is whole-second precision (a standard `NumericDate`, per RFC 7519), while Postgres
  // `timestamptz` (`password_changed_at`) carries microsecond precision. Comparing them directly
  // (`iat < passwordChangedAtMs`) would reject a token minted in the *same* wall-clock second as
  // the password change, immediately after the change — the extremely common case of "user
  // changes their password, then their client immediately re-authenticates" — because the new
  // token's truncated-to-the-second `iat` can be milliseconds earlier than the sub-second
  // `password_changed_at` timestamp it should be compared against as "after". That was an actual
  // bug caught by this codebase's own tests (see tests/integration/account-api.test.ts).
  //
  // The fix applied here is to floor `password_changed_at` down to whole-second precision before
  // comparing, matching `iat`'s granularity. This guarantees a freshly issued post-change token
  // always validates immediately. Its accepted, narrow trade-off is the mirror image: a token
  // that was issued in the *exact same wall-clock second* as the password change (before the
  // change) is no longer distinguishable from a legitimate post-change token by this check alone,
  // and so is not invalidated until it separately expires. This is judged an acceptable residual
  // limitation rather than a security gap: it requires an attacker to already hold a valid,
  // unexpired, unrevoked token AND for the legitimate password change to happen to land in the
  // same one-second window as that token's issuance — versus the alternative of guaranteed,
  // reproducible failure for every legitimate immediate re-login after a password change, which
  // is strictly worse. Do not "fix" this by moving to sub-second comparison — that reintroduces
  // the original bug. See docs/API_CUSTOMER_APP.md for the full write-up of this contract.
  const tokenIssuedAtMs = claims.iat * 1000;
  const passwordChangedAtMs = Math.floor(new Date(user.password_changed_at).getTime() / 1000) * 1000;
  if (tokenIssuedAtMs < passwordChangedAtMs) {
    throw new UnauthorizedError('Session invalidated by a password change — please log in again');
  }

  // --- Delegated support session -------------------------------------------------------------
  // A token carrying `sup` only works while its support session row is still open and unexpired.
  // Ending the session (or letting it expire) therefore revokes the token immediately, without
  // needing to touch the revocation list, and an admin can never fabricate delegated access by
  // hand-crafting a claim: the row must exist, must name that same admin, and must point at this
  // exact customer.
  let supportSessionId: string | null = null;
  let actingAdminId: string | null = null;
  if (claims.sup) {
    const session = await findSupportSessionById(pool, claims.sup);
    if (!session || !isSupportSessionActive(session)) {
      throw new UnauthorizedError('This support session has ended');
    }
    if (session.customer_uuid !== claims.sub || (claims.act && session.admin_id !== claims.act)) {
      throw new UnauthorizedError('This support session is not valid for this account');
    }
    const admin = await findUserById(pool, session.admin_id);
    if (!admin || admin.status !== 'active' || !['admin', 'super_admin'].includes(admin.role)) {
      // The acting administrator lost their privileges (or their account) mid-session.
      throw new UnauthorizedError('This support session is no longer authorized');
    }
    supportSessionId = session.id;
    actingAdminId = session.admin_id;
  }

  // --- Email verification ----------------------------------------------------------------------
  // Mandatory for every role, in addition to (never instead of) role checks: requireRole() calls
  // this function first, so an unverified administrator is refused before their role is considered.
  // Read from the row loaded above, not from the JWT, so verifying unlocks existing sessions at once
  // and losing verification (an approved account recovery) locks them at once.
  if (!user.email_verified_at && !options.allowUnverified) {
    throw new EmailVerificationRequiredError();
  }

  // Refresh the session inventory's `last_seen_at` (Phase 6 security), throttled inside
  // src/db/auth-sessions.ts to one write per session per interval. Best effort by design: this is a
  // statistic for the customer's own review, so a failure here must never reject an otherwise valid
  // request — and a token with no recorded session row simply matches no rows.
  await touchAuthSession(pool, claims.jti).catch(() => undefined);

  return {
    ...claims,
    userId: claims.sub,
    status: user.status,
    customerId: user.customer_id ?? null,
    supportSessionId,
    actingAdminId,
  };
}
