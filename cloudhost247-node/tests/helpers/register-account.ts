import type { FastifyInstance } from 'fastify';
import type { Queryable } from '../../src/db/types';
import { findUserByEmail } from '../../src/db/users';
import { recordAuthSession } from '../../src/db/auth-sessions';
import { decodeAuthTokenClaims, signAuthToken } from '../../src/lib/jwt';
import type { Env } from '../../src/config/env';

interface RegisteredAccount {
  token: string;
  user: { id: string; username: string; customerId: string; email: string; emailVerified: boolean };
}

/**
 * Registers through the public API, which signs nobody in and returns nothing about the account, then
 * verifies the address in the database and logs in. For suites that need a customer, not the flow itself
 * (that is tests/integration/email-verification-enforcement.test.ts).
 */
export async function registerAndLogin(
  app: Pick<FastifyInstance, 'inject'>,
  db: Queryable,
  payload: { email: string; password: string; fullName: string; username?: string },
  userAgent = 'AgentA'
): Promise<RegisteredAccount> {
  const headers = { 'user-agent': userAgent };
  const registered = await app.inject({ method: 'POST', url: '/api/auth/register', headers, payload });
  if (registered.statusCode !== 202) throw new Error(`register: ${registered.statusCode} ${registered.body}`);
  await db.query(`UPDATE users SET email_verified_at = now(), account_deletion_scheduled_at = NULL WHERE lower(email) = lower($1)`, [payload.email]);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers, payload: { email: payload.email, password: payload.password } });
  if (login.statusCode !== 200) throw new Error(`login: ${login.statusCode} ${login.body}`);
  return login.json() as RegisteredAccount;
}

/** A session on an account as it stands, verified or not: one that predates mandatory verification. */
export async function sessionFor(env: Env, db: Queryable, email: string): Promise<{ id: string; token: string }> {
  const user = await findUserByEmail(db, email);
  if (!user) throw new Error(`no account for ${email}`);
  const token = signAuthToken(env, { sub: user.id, role: user.role, email: user.email, sv: user.auth_session_version });
  const { jti, exp } = decodeAuthTokenClaims(token);
  await recordAuthSession(db, { userId: user.id, jti, expiresAt: new Date(exp * 1000) });
  return { id: user.id, token };
}
