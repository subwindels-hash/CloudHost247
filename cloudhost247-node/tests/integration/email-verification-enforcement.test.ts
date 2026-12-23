import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env';
import { buildApp } from '../../src/app';
import { PgliteClient } from '../../database/db-client';
import { migrateUp } from '../../database/migrate';
import { sessionFor } from '../helpers/register-account';
import { signAuthToken } from '../../src/lib/jwt';
import { hashPassword } from '../../src/lib/password';
import { createUser } from '../../src/db/users';
import { deliverAuthEmailOutbox, deriveAuthActionToken } from '../../src/services/auth-recovery-service';
import {
  RETAINED_RECORDS,
  deleteExpiredUnverifiedAccounts,
  deleteUnverifiedAccount,
} from '../../src/services/unverified-account-cleanup-service';
import { sweepUnverifiedAccounts } from '../../src/worker/sweeps';

/**
 * docs/EMAIL_VERIFICATION.md, end to end: real migrations on a real embedded PostgreSQL engine, real
 * HTTP routes, real tokens. Numbers in test names refer to the acceptance list in that document.
 */
const PASSWORD = 'correct-horse-battery';
const MAIL = { NOTIFICATION_EMAIL_WEBHOOK_URL: 'https://mailer.example.test/hook', NOTIFICATION_EMAIL_WEBHOOK_TOKEN: 'mail-token-with-at-least-16-chars' };

/** Turns Fastify's printed route tree back into method + path pairs. */
function routeTable(tree: string): Array<{ method: string; path: string }> {
  const parents: string[] = [];
  const routes: Array<{ method: string; path: string }> = [];
  for (const line of tree.split('\n')) {
    const m = /^([│ ]*)(?:├── |└── )(\S*)(?: \(([^)]*)\))?/.exec(line);
    if (!m) continue;
    const depth = m[1]!.length / 4;
    parents.length = depth;
    parents[depth] = m[2]!;
    const path = parents.join('');
    for (const method of (m[3] ?? '').split(', ')) if (method && !['HEAD', 'OPTIONS'].includes(method)) routes.push({ method, path });
  }
  return routes;
}

describe('mandatory email verification', () => {
  let db: PGlite;
  let app: ReturnType<typeof buildApp>;
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/cloudhost247',
    JWT_SECRET: 'e'.repeat(32),
    APP_URL: 'https://panel.example.test',
  } as NodeJS.ProcessEnv);

  beforeEach(async () => {
    db = new PGlite();
    await migrateUp(new PgliteClient(db), { isProduction: false });
    app = buildApp(env, { serveFrontend: false, pool: db });
  });

  afterEach(async () => {
    await app.close();
    await db.close();
  });

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, token?: string, payload?: object) =>
    app.inject({ method, url, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}), ...(payload ? { payload } : {}) });

  /** Registers, and opens the session a browser would have had before registering stopped signing people in. */
  async function register(email = `${randomUUID()}@example.com`) {
    const res = await call('POST', '/api/auth/register', undefined, { email, password: PASSWORD, fullName: 'Ada <Lovelace>' });
    expect(res.statusCode, res.body).toBe(202);
    return { ...(await sessionFor(env, db, email)), email };
  }
  const login = (email: string, password = PASSWORD) => call('POST', '/api/auth/login', undefined, { email, password });
  const outbox = async (type: string) =>
    (await db.query<{ recipient_email: string; user_id: string }>(
      `SELECT recipient_email, user_id FROM auth_email_outbox WHERE email_type = $1 ORDER BY created_at`, [type])).rows;

  async function account(role: 'customer' | 'staff' | 'admin' | 'super_admin', verified: boolean) {
    const user = await createUser(db, {
      id: randomUUID(), email: `${role}-${randomUUID()}@example.com`, passwordHash: await hashPassword(PASSWORD),
      fullName: role, role, emailVerifiedAt: verified ? new Date() : null,
    });
    return { id: user.id, email: user.email, token: signAuthToken(env, { sub: user.id, role, email: user.email, sv: 0 }) };
  }

  async function latestLink(userId: string) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM auth_action_tokens WHERE user_id = $1 AND purpose = 'email_verification' ORDER BY created_at DESC, used_at NULLS FIRST LIMIT 1`,
      [userId]
    );
    return deriveAuthActionToken(env.JWT_SECRET, 'email_verification', rows[0]!.id);
  }
  const confirm = (token: string) => call('POST', '/api/auth/email-verification/confirm', undefined, { token });

  /** Moves an account back in time, as if it had registered `days` ago. */
  const age = (userId: string, days: number) =>
    db.query(
      `UPDATE users SET created_at = now() - ($2 || ' days')::interval,
              account_deletion_scheduled_at = account_deletion_scheduled_at - ($2 || ' days')::interval WHERE id = $1`,
      [userId, String(days)]
    );
  const row = async (userId: string) =>
    (await db.query<Record<string, unknown>>(`SELECT * FROM users WHERE id = $1`, [userId])).rows[0]!;
  const deletionAudits = async (userId: string) =>
    (await db.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM audit_logs WHERE action = 'unverified_account_deleted' AND resource_id = $1`, [userId])).rows;

  function expectLocked(res: { statusCode: number; body: string }, label = '') {
    expect(res.statusCode, `${label} ${res.body}`).toBe(403);
    expect(JSON.parse(res.body).error, label).toBe('EMAIL_VERIFICATION_REQUIRED');
  }

  describe('backend lockout', () => {
    it('(1,2,3,7) refuses every protected API until the link is used, then unlocks the same session', async () => {
      const user = await register();
      const protectedCalls = [
        ['GET', '/api/v1/invoices'], ['GET', '/api/v1/account/security'], ['GET', '/api/v1/orders'],
        ['GET', '/api/v1/account/tickets'], ['GET', '/api/auth/passkeys'],
      ] as const;
      for (const [method, url] of protectedCalls) {
        const res = await call(method, url, user.token);
        if (res.statusCode === 404) throw new Error(`${url} is not a route; the test would prove nothing`);
        expectLocked(res, url);
      }
      expectLocked(await call('POST', '/api/v1/account/tickets', user.token, { subject: 'x', body: 'y' }), 'create ticket');

      expect((await confirm(await latestLink(user.id))).statusCode).toBe(200);
      for (const [method, url] of protectedCalls) {
        const res = await call(method, url, user.token);
        expect(res.body, url).not.toContain('EMAIL_VERIFICATION_REQUIRED');
        expect(res.statusCode, url).not.toBe(403);
      }
      const { rows } = await db.query(`SELECT 1 FROM auth_audit_log WHERE user_id = $1 AND event_type = 'email_verified'`, [user.id]);
      expect(rows).toHaveLength(1);
    });

    /**
     * The generic proof, over the whole route table. A route is protected when it answers a guest with
     * 401; every one of those must refuse an unverified super administrator with the specific code.
     * Every other route must either do the same or answer them as it answers a guest: being signed in
     * but unverified buys nothing anywhere.
     */
    it('(2) has no protected route, under any method, that serves an unverified account', async () => {
      const exempt = new Set([
        'GET /api/auth/me', 'POST /api/auth/logout',
        'POST /api/auth/email-verification/resend', 'POST /api/auth/email-verification/change-email',
      ]);
      const unverified = await account('super_admin', false);
      const seenExempt = new Set<string>();
      const leaks: string[] = [];
      let guarded = 0;
      let ip = 0;
      const ask = (method: string, url: string, token?: string) => {
        ip += 1; // A new address each time, so rate limits do not hide the answer.
        return app.inject({
          method: method as 'GET', url,
          headers: { 'x-forwarded-for': `10.${ip >> 16}.${(ip >> 8) & 255}.${ip & 255}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
          ...(method === 'GET' ? {} : { payload: {} }),
        });
      };
      await app.ready();
      for (const { method, path } of routeTable(app.printRoutes({ commonPrefix: false }))) {
        if (!path.startsWith('/api/')) continue;
        const url = path.replace(/:[A-Za-z]+/g, randomUUID()).replace('*', 'x');
        const guest = await ask(method, url);
        const key = `${method} ${path}`;
        if (exempt.has(key)) {
          // Resend also serves somebody who is signed out, and then needs to be told the address.
          expect(guest.statusCode, key).toBe(key.endsWith('/resend') ? 400 : 401);
          seenExempt.add(key);
          continue;
        }
        const res = await ask(method, url, unverified.token);
        if (guest.statusCode !== 401) {
          if (res.statusCode !== guest.statusCode && !res.body.includes('EMAIL_VERIFICATION_REQUIRED')) leaks.push(`${key} -> guest ${guest.statusCode}, unverified ${res.statusCode}`);
          continue;
        }
        // Not account sessions: server agents have their own signed identity, visitor chat its own token.
        if (/^\/api\/v1\/(agent|web-chat)\//.test(path)) { expect(res.statusCode, key).toBe(401); continue; }
        // An EventSource cannot send headers, so this route takes the token from the query string.
        const answer = path === '/api/v1/deployments/:id/events' ? await ask(method, `${url}?token=${unverified.token}`) : res;
        guarded += 1;
        const body = answer.json() as { error?: string; code?: string };
        // The tools API reports its errors as { code } rather than { error }.
        if (answer.statusCode !== 403 || (body.error ?? body.code) !== 'EMAIL_VERIFICATION_REQUIRED') {
          leaks.push(`${key} -> ${answer.statusCode} ${answer.body.slice(0, 120)}`);
        }
      }
      console.info(`protected routes checked: ${guarded}`);
      expect(leaks).toEqual([]);
      expect([...seenExempt].sort()).toEqual([...exempt].sort());
      expect(guarded).toBeGreaterThan(900);
    }, 300_000);

    it('(12) keeps role checks on top: no role skips verification, and verification grants no role', async () => {
      for (const role of ['staff', 'admin', 'super_admin'] as const) {
        expectLocked(await call('GET', '/api/v1/admin/users', (await account(role, false)).token), role);
      }
      const customer = await call('GET', '/api/v1/admin/users', (await account('customer', true)).token);
      expect(customer.statusCode).toBe(403);
      expect(customer.json().error).toBe('FORBIDDEN');
      expect((await call('GET', '/api/v1/admin/users', (await account('admin', true)).token)).statusCode).toBe(200);
    });

    it('(4,14) ignores what the client claims, and locks sessions that already existed', async () => {
      const user = await account('customer', true);
      expect((await call('GET', '/api/v1/invoices', user.token)).statusCode).toBe(200);
      await db.query(`UPDATE users SET email_verified_at = NULL WHERE id = $1`, [user.id]);
      expectLocked(await call('GET', '/api/v1/invoices', user.token));

      const forged = signAuthToken(env, { sub: user.id, role: 'customer', email: user.email, sv: 0, emailVerified: true, email_verified: true } as never);
      expectLocked(await call('GET', '/api/v1/invoices?emailVerified=true', forged));
    });

    it('gives an unverified account a way in to its own verification, and out again', async () => {
      const user = await register();
      const again = await login(user.email);
      expect(again.json().user.emailVerified).toBe(false);
      expectLocked(await call('GET', '/api/v1/invoices', again.json().token), 'fresh login');

      const me = await call('GET', '/api/auth/me', user.token);
      expect(me.statusCode).toBe(200);
      const deadline = new Date(me.json().user.accountDeletionScheduledAt).getTime();
      expect(Math.abs(deadline - Date.now() - 5 * 86_400_000)).toBeLessThan(120_000);
      expect((await call('POST', '/api/auth/logout', user.token)).statusCode).toBe(204);
      expect((await call('GET', '/api/auth/me', user.token)).statusCode).toBe(401);
    });

    it('treats an unverified caller as a guest on public tools rather than refusing them', async () => {
      const user = await register();
      const asUser = await call('GET', '/api/tools/navigation', user.token);
      expect(asUser.statusCode).toBe((await call('GET', '/api/tools/navigation')).statusCode);
    });

    it('(13) starts an account from any other sign-up path unverified unless ownership was proved', async () => {
      const admin = await account('super_admin', true);
      const created = await call('POST', '/api/v1/admin/users', admin.token, {
        email: 'hire@example.com', fullName: 'New Hire', password: PASSWORD, role: 'admin',
      });
      expect(created.statusCode, created.body).toBe(201);
      expect(created.json().user.emailVerified).toBe(false);
      const id = created.json().user.id as string;
      const mail = await db.query(`SELECT 1 FROM auth_email_outbox WHERE user_id = $1 AND email_type = 'email_verification'`, [id]);
      expect(mail.rows).toHaveLength(1);
      expect((await login('hire@example.com')).statusCode).toBe(401);
      expectLocked(await call('GET', '/api/v1/admin/users', (await sessionFor(env, db, 'hire@example.com')).token));

      const support = await call('POST', `/api/v1/admin/customers/${(await account('customer', false)).id}/switch`, admin.token, { reason: 'help' });
      expect(support.statusCode, support.body).toBe(400);
    });
  });

  describe('links', () => {
    it('(5) rejects an expired link, whose lifetime is independent of the deletion deadline', async () => {
      const user = await register();
      const link = await latestLink(user.id);
      await db.query(`UPDATE auth_action_tokens SET expires_at = now() - interval '1 second' WHERE user_id = $1`, [user.id]);
      expect((await confirm(link)).statusCode).toBe(400);
      expect((await row(user.id)).email_verified).toBe(false);
      // The account is still days from deletion and can get a working link.
      expect((await call('POST', '/api/auth/email-verification/resend', user.token)).json().queued).toBe(true);
      expect((await confirm(await latestLink(user.id))).statusCode).toBe(200);
    });

    it('(6) rejects a used link, and a link replaced by a newer one', async () => {
      const user = await register();
      const first = await latestLink(user.id);
      await call('POST', '/api/auth/email-verification/resend', user.token);
      expect((await confirm(first)).statusCode).toBe(400);
      const second = await latestLink(user.id);
      expect((await confirm(second)).statusCode).toBe(200);
      expect((await confirm(second)).statusCode).toBe(400);
    });

    it('limits how many links one account can request', async () => {
      const user = await register();
      const queued: boolean[] = [];
      for (let i = 0; i < 4; i += 1) queued.push((await call('POST', '/api/auth/email-verification/resend', user.token)).json().queued);
      expect(queued).toEqual([true, true, false, false]);
    });

    it('mails a branded, escaped message with the link, the reason and the deletion notice, and stores no raw token', async () => {
      const user = await register('ada@example.com');
      const sent: Array<Record<string, string>> = [];
      const report = await deliverAuthEmailOutbox(db, {
        env, source: MAIL as NodeJS.ProcessEnv,
        fetchImpl: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); },
      });
      expect(report).toMatchObject({ claimed: 1, delivered: 1 });
      const link = await latestLink(user.id);
      expect(sent[0]!.to).toBe('ada@example.com');
      for (const body of [sent[0]!.text!, sent[0]!.html!]) {
        expect(body).toContain(`https://panel.example.test/verify-email?token=${link}`);
        expect(body).toContain('before you can open your dashboard');
        expect(body).toContain('within five days of registration');
        expect(body).toContain('CloudHost247');
      }
      expect(sent[0]!.text).toContain('Ada <Lovelace>');
      expect(sent[0]!.html).not.toContain('<Lovelace>');
      const stored = await db.query(`SELECT * FROM auth_action_tokens`);
      expect(JSON.stringify(stored.rows)).not.toContain(link);
    });
  });

  describe('changing the address before verification', () => {
    const change = (token: string, email: string, password = PASSWORD) =>
      call('POST', '/api/auth/email-verification/change-email', token, { email, password });

    it('needs the password, and moves the account only when the new address is proved', async () => {
      const user = await register('typo@example.com');
      const oldLink = await latestLink(user.id);
      await call('POST', '/api/auth/password-reset/request', undefined, { email: 'typo@example.com' });
      const reset = await db.query<{ id: string }>(`SELECT id FROM auth_action_tokens WHERE user_id = $1 AND purpose = 'password_reset'`, [user.id]);

      expect((await change(user.token, 'right@example.com', 'wrong-password')).statusCode).toBe(400);
      const before = await row(user.id);
      expect((await change(user.token, 'right@example.com')).statusCode).toBe(202);
      expect(await row(user.id)).toMatchObject({ email: 'typo@example.com', email_verified_at: null, account_deletion_scheduled_at: before.account_deletion_scheduled_at });
      expect((await confirm(oldLink)).statusCode).toBe(400);

      // Another link goes to the address that was asked for, not back to the mistyped one.
      expect((await call('POST', '/api/auth/email-verification/resend', user.token)).json().queued).toBe(true);
      expect((await outbox('email_verification')).map((m) => m.recipient_email)).toEqual(['typo@example.com', 'right@example.com', 'right@example.com']);

      expect((await confirm(await latestLink(user.id))).statusCode).toBe(200);
      expect(await row(user.id)).toMatchObject({ email: 'right@example.com', email_verified: true });
      const audits = await db.query<{ action: string }>(`SELECT action FROM audit_logs WHERE resource_id = $1 AND action LIKE 'unverified_email%' ORDER BY created_at`, [user.id]);
      expect(audits.rows.map((r) => r.action)).toEqual(['unverified_email_change_requested', 'unverified_email_changed']);

      // Nothing the old address was sent, and no session from before, outlives the move.
      const stolen = await call('POST', '/api/auth/password-reset/confirm', undefined, {
        token: deriveAuthActionToken(env.JWT_SECRET, 'password_reset', reset.rows[0]!.id), password: 'attacker-password-1',
      });
      expect(stolen.statusCode).toBe(400);
      expect((await call('GET', '/api/auth/me', user.token)).statusCode).toBe(401);
      expect((await login('right@example.com')).statusCode).toBe(200);
      expect((await login('typo@example.com')).statusCode).toBe(401);
    });

    it('answers for an address in use exactly as for a free one, including the hourly limit', async () => {
      const owner = await account('customer', true);
      const answers: string[][] = [];
      for (const target of [owner.email.toUpperCase(), `free-${randomUUID()}@example.com`]) {
        const user = await register();
        const steps = [
          await change(user.token, target),
          await call('GET', '/api/auth/me', user.token),
          await call('POST', '/api/auth/email-verification/resend', user.token),
          await change(user.token, target),
        ];
        const me = steps[1]!.json().user;
        expect(me.email).toBe(user.email);
        answers.push([
          ...steps.filter((_, i) => i !== 1).map((res) => `${res.statusCode} ${res.body.replaceAll(target, 'TARGET')}`),
          Object.keys(me).sort().join(),
        ]);
      }
      expect(answers[0]).toEqual(answers[1]);
      expect(answers[0]!.map((a) => a.slice(0, 3)).slice(0, 3)).toEqual(['202', '202', '429']);
      // The owner hears about it once, not once per attempt, and keeps the address.
      expect(await outbox('account_exists')).toEqual([{ recipient_email: owner.email, user_id: owner.id }]);
      expect((await row(owner.id)).email).toBe(owner.email);
    });

    it('gives an address two accounts asked for to the first one that proves it', async () => {
      const first = await register();
      const second = await register();
      await change(first.token, 'wanted@example.com');
      await change(second.token, 'wanted@example.com');
      expect((await confirm(await latestLink(second.id))).statusCode).toBe(200);
      expect((await confirm(await latestLink(first.id))).statusCode).toBe(400);
      expect(await row(first.id)).toMatchObject({ email: first.email, email_verified: false });
    });

    it('is refused for a verified account', async () => {
      const verified = await account('customer', true);
      expect((await change(verified.token, 'new@example.com')).statusCode).toBe(409);
    });

    it('does not let a link sent to an old address verify the current one', async () => {
      const user = await register();
      const link = await latestLink(user.id);
      // An address changed by any other route, without the link being cancelled.
      await db.query(`UPDATE users SET email = 'someone-else@example.com' WHERE id = $1`, [user.id]);
      expect((await confirm(link)).statusCode).toBe(400);
      expect((await row(user.id)).email_verified_at).toBeNull();
    });
  });

  describe('not revealing who has an account', () => {
    const STRANGERS = 'a-strangers-password';
    let visitor = 0;
    /** Everything a stranger can observe by registering an address and then poking at the result. */
    async function probe(email: string, username?: string) {
      visitor += 1; // Each stranger has an address of their own, so rate limits do not hide the answer.
      const headers = { 'x-forwarded-for': `10.9.0.${visitor}` };
      const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload, headers });
      const logIn = (identifier: string) => post('/api/auth/login', { email: identifier, password: STRANGERS });
      const name = username ?? email.split('@')[0]!.replace(/[^a-z0-9]/g, '').slice(0, 24);
      const available = async () => (await app.inject({ method: 'GET', url: `/api/v1/account/username/availability?username=${name}`, headers })).json().available;
      const before = await available();
      const answers = [
        await post('/api/auth/register', { email, password: STRANGERS, fullName: 'Stranger', ...(username ? { username } : {}) }),
        await logIn(email),
        await logIn(name),
        await post('/api/auth/email-verification/resend', { email }),
        await post('/api/auth/password-reset/request', { email }),
        await post('/api/auth/register', { email, password: STRANGERS, fullName: 'Stranger', username: `${name}x` }),
      ].map((res) => `${res.statusCode} ${res.body}`);
      return { before, after: await available(), answers };
    }

    it('looks the same from outside whether the address is free, verified, waiting or suspended', async () => {
      const verified = await account('customer', true);
      const waiting = `waiting-${randomUUID()}@example.com`;
      await call('POST', '/api/auth/register', undefined, { email: waiting, password: 'the-owners-own-password', fullName: 'Owner', username: 'waitingowner' });
      const suspended = await account('customer', true);
      await db.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [suspended.id]);

      const free = await probe(`free-${randomUUID()}@example.com`, 'chosenname0');
      expect(free).toMatchObject({ before: true, after: false });
      expect(free.answers.map((a) => a.slice(0, 3))).toEqual(['202', '401', '401', '202', '202', '202']);
      expect(await probe(verified.email, 'chosenname1')).toEqual(free);
      expect(await probe(waiting, 'chosenname2')).toEqual(free);
      expect(await probe(suspended.email.toUpperCase(), 'chosenname3')).toEqual(free);

      // The same with no username given, where one is derived from the address.
      await account('customer', true);
      await db.query(`UPDATE users SET email = 'derivedtaken@example.com', username = 'somethingelse' WHERE id = $1`, [verified.id]);
      expect(await probe('derivedtaken@example.com')).toEqual(await probe('derivedfree@example.com'));
    });

    it('creates nothing for an existing address, and tells its owner by email at most once an hour', async () => {
      const owner = await account('customer', true);
      const before = await row(owner.id);
      for (let i = 0; i < 3; i += 1) await call('POST', '/api/auth/register', undefined, { email: owner.email, password: 'a-strangers-password', fullName: 'Stranger' });
      expect(await row(owner.id)).toEqual(before);
      expect((await db.query(`SELECT 1 FROM users`)).rows).toHaveLength(1);
      expect((await login(owner.email, 'a-strangers-password')).statusCode).toBe(401);
      expect(await outbox('account_exists')).toHaveLength(1);

      const sent: Array<Record<string, string>> = [];
      const report = await deliverAuthEmailOutbox(db, {
        env, source: MAIL as NodeJS.ProcessEnv,
        fetchImpl: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); },
      });
      expect(report).toMatchObject({ delivered: 1, cancelled: 0 });
      expect(sent[0]).toMatchObject({ to: owner.email, subject: 'You already have a CloudHost247 account' });
      expect(sent[0]!.text).toContain('https://panel.example.test/login');
      expect(sent[0]!.text).toContain('https://panel.example.test/forgot-password');
      expect(sent[0]!.text).not.toMatch(/token=|Stranger/);

      // Somebody whose account is closed is not sent round in circles.
      await db.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [owner.id]);
      await db.query(`UPDATE auth_email_outbox SET created_at = now() - interval '61 minutes'`);
      await call('POST', '/api/auth/register', undefined, { email: owner.email, password: PASSWORD, fullName: 'Stranger' });
      await deliverAuthEmailOutbox(db, {
        env, source: MAIL as NodeJS.ProcessEnv,
        fetchImpl: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response(null, { status: 202 }); },
      });
      expect(sent).toHaveLength(2);
      expect(sent[1]!.text).toContain('https://panel.example.test/contact');
      expect(sent[1]!.text).not.toContain('/login');
    });

    it('lets a new customer in once they open their link, and not before', async () => {
      const email = 'fresh@example.com';
      await call('POST', '/api/auth/register', undefined, { email, password: PASSWORD, fullName: 'Fresh' });
      const refused = await login(email);
      expect(refused.statusCode).toBe(401);
      expect(refused.json().message).toContain('open the verification link');
      const { rows } = await db.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [email]);
      const first = await latestLink(rows[0]!.id);
      await call('POST', '/api/auth/email-verification/resend', undefined, { email });
      expect((await confirm(first)).statusCode).toBe(400);
      expect((await confirm(await latestLink(rows[0]!.id))).statusCode).toBe(200);
      const inside = await login(email);
      expect(inside.statusCode).toBe(200);
      expect((await call('GET', '/api/v1/invoices', inside.json().token)).statusCode).toBe(200);
    });

    it('survives two registrations of one address at the same moment', async () => {
      const both = await Promise.all([1, 2].map((n) =>
        call('POST', '/api/auth/register', undefined, { email: 'race@example.com', password: PASSWORD, fullName: 'Race', username: `racer${n}` })));
      expect(both.map((res) => res.statusCode)).toEqual([202, 202]);
      expect(both[0]!.body).toBe(both[1]!.body);
      expect((await db.query(`SELECT 1 FROM users`)).rows).toHaveLength(1);
    });
  });

  describe('five-day cleanup', () => {
    it('(8,9,10) deletes only what is unverified and at least five days old', async () => {
      const overdue = await register();
      const almost = await register();
      const verified = await register();
      await confirm(await latestLink(verified.id));
      await age(overdue.id, 5);
      await age(almost.id, 4.99);
      await age(verified.id, 400);

      expect(await deleteExpiredUnverifiedAccounts(db)).toEqual({ deleted: 1, failed: 0 });
      expect((await row(overdue.id)).status).toBe('deleted');
      expect((await row(almost.id)).status).toBe('active');
      expect((await row(verified.id)).status).toBe('active');
      expect((await row(verified.id)).account_deletion_scheduled_at).toBeNull();
    });

    it('revokes sessions and links, erases personal data and lets the person register again', async () => {
      const user = await register('again@example.com');
      const link = await latestLink(user.id);
      const before = await row(user.id);
      await age(user.id, 6);
      await deleteExpiredUnverifiedAccounts(db);

      expect((await call('GET', '/api/auth/me', user.token)).statusCode).toBe(401);
      expect((await confirm(link)).statusCode).toBe(400);
      expect((await call('POST', '/api/auth/login', undefined, { email: 'again@example.com', password: PASSWORD })).statusCode).toBe(401);
      const live = await db.query(`SELECT 1 FROM auth_sessions WHERE user_id = $1 AND revoked_at IS NULL`, [user.id]);
      expect(live.rows).toHaveLength(0);
      const after = await row(user.id);
      expect(after.customer_id).toBe(before.customer_id);
      expect(JSON.stringify([after.email, after.username, after.full_name])).not.toMatch(/again|Ada/);
      expect(JSON.stringify(await deletionAudits(user.id))).not.toMatch(/again@|Ada/);

      expect((await register('again@example.com')).id).not.toBe(user.id);
      const admin = await account('super_admin', true);
      expect((await call('PATCH', `/api/v1/admin/users/${user.id}`, admin.token, { status: 'active' })).statusCode).toBe(409);
    });

    it('(11) is repeatable and concurrent without errors or duplicate audit events', async () => {
      const user = await register();
      await age(user.id, 6);
      const runs = await Promise.all([deleteExpiredUnverifiedAccounts(db), deleteExpiredUnverifiedAccounts(db)]);
      expect(runs.map((r) => r.failed)).toEqual([0, 0]);
      expect(runs[0]!.deleted + runs[1]!.deleted).toBe(1);
      expect(await deleteExpiredUnverifiedAccounts(db)).toEqual({ deleted: 0, failed: 0 });
      const audits = await deletionAudits(user.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]!.metadata).toMatchObject({ reason: 'email_not_verified', identityErased: true, retainedRecords: [] });
    });

    it('(11) rolls one failed account back completely, deletes the rest, and finishes it on the next run', async () => {
      const bad = await register();
      const good = await register();
      await age(bad.id, 6);
      await age(good.id, 6);
      await db.exec(`CREATE FUNCTION fail_audit() RETURNS trigger AS $$ BEGIN
          IF NEW.resource_id = '${bad.id}' THEN RAISE EXCEPTION 'injected'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql;
        CREATE TRIGGER fail_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_audit();`);
      const errors: string[] = [];
      expect(await deleteExpiredUnverifiedAccounts(db, { batchSize: 1, onError: (id) => errors.push(id) })).toEqual({ deleted: 1, failed: 1 });
      expect(errors).toEqual([bad.id]);
      expect(await row(bad.id)).toMatchObject({ status: 'active', email: bad.email });
      expect((await call('GET', '/api/auth/me', bad.token)).statusCode).toBe(200);

      await db.exec(`DROP TRIGGER fail_audit ON audit_logs`);
      expect(await deleteExpiredUnverifiedAccounts(db)).toEqual({ deleted: 1, failed: 0 });
      expect(await deletionAudits(bad.id)).toHaveLength(1);
    });

    it('re-checks the account at the moment of deletion', async () => {
      const user = await register();
      await age(user.id, 6);
      await confirm(await latestLink(user.id));
      expect(await deleteUnverifiedAccount(db, user.id)).toBe(false);
    });

    it('keeps the five days even if the stored deadline is wrong', async () => {
      const user = await register();
      await db.query(`UPDATE users SET account_deletion_scheduled_at = now() - interval '1 day' WHERE id = $1`, [user.id]);
      expect((await deleteExpiredUnverifiedAccounts(db)).deleted).toBe(0);
    });

    it('never touches an account on hold, suspended by an administrator, or verified in the past', async () => {
      const admin = await account('super_admin', true);
      const held = await register();
      const suspended = await register();
      const recovered = await register();
      await confirm(await latestLink(recovered.id));
      await db.query(`UPDATE users SET email_verified_at = NULL WHERE id = $1`, [recovered.id]);
      await db.query(`UPDATE users SET status = 'suspended' WHERE id = $1`, [suspended.id]);
      const hold = `/api/v1/admin/users/${held.id}/deletion-hold`;
      expect((await call('PUT', hold, (await account('admin', true)).token, { reason: 'Case 1' })).statusCode).toBe(403);
      expect((await call('PUT', hold, admin.token, { reason: 'Legal case 2026-114' })).statusCode).toBe(200);
      for (const user of [held, suspended, recovered]) await age(user.id, 30);

      expect((await deleteExpiredUnverifiedAccounts(db)).deleted).toBe(0);
      expectLocked(await call('GET', '/api/v1/invoices', held.token), 'a hold grants no access');
      expectLocked(await call('GET', '/api/v1/invoices', recovered.token), 'must verify again');

      expect((await call('DELETE', hold, admin.token)).json().user.deletionHoldReason).toBeNull();
      expect((await deleteExpiredUnverifiedAccounts(db)).deleted).toBe(1);
      const audits = await db.query<{ action: string }>(
        `SELECT action FROM audit_logs WHERE resource_id = $1 AND action LIKE '%hold%' ORDER BY created_at`, [held.id]);
      expect(audits.rows.map((r) => r.action)).toEqual(['account_deletion_hold_set', 'account_deletion_hold_released']);
    });

    it('keeps financial records and the identity they belong to, and such an account can be restored', async () => {
      const user = await register('payer@example.com');
      await db.query(
        `WITH o AS (INSERT INTO orders (id, user_id, subtotal_amount, total_amount) VALUES ($1, $3, 10, 10) RETURNING id)
         INSERT INTO invoices (id, order_id, user_id, subtotal_amount, total_amount) SELECT $2, id, $3, 10, 10 FROM o`,
        [randomUUID(), randomUUID(), user.id]
      );
      await age(user.id, 6);
      expect((await deleteExpiredUnverifiedAccounts(db)).deleted).toBe(1);
      const invoices = await db.query(`SELECT 1 FROM invoices WHERE user_id = $1`, [user.id]);
      expect(invoices.rows).toHaveLength(1);
      expect(await row(user.id)).toMatchObject({ status: 'deleted', email: 'payer@example.com' });
      expect((await deletionAudits(user.id))[0]!.metadata).toMatchObject({ identityErased: false, retainedRecords: ['invoices', 'orders'] });

      const admin = await account('super_admin', true);
      expect((await call('PATCH', `/api/v1/admin/users/${user.id}`, admin.token, { status: 'active' })).statusCode).toBe(200);
      expect((await row(user.id)).status).toBe('active');
    });

    it('knows every table the database protects from losing its customer', async () => {
      const { rows } = await db.query<{ t: string; c: string }>(
        `SELECT c.conrelid::regclass::text AS t, a.attname AS c
           FROM pg_constraint c JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
          WHERE c.contype = 'f' AND c.confrelid = 'users'::regclass AND c.confdeltype IN ('r', 'a')`
      );
      const listed = new Set(RETAINED_RECORDS.map(([t, c]) => `${t}.${c}`));
      expect(rows.length).toBeGreaterThan(5);
      expect(rows.map(({ t, c }) => `${t}.${c}`).filter((key) => !listed.has(key))).toEqual([]);
    });

    it('is paused by the worker while no email can be sent, and gives everyone a fair period afterwards', async () => {
      const user = await register();
      await age(user.id, 30);
      expect(await sweepUnverifiedAccounts(db, { source: {} as NodeJS.ProcessEnv })).toBeNull();
      expect(await sweepUnverifiedAccounts(db, { source: MAIL as NodeJS.ProcessEnv })).toEqual({ deleted: 0, failed: 0 });
      expect((await row(user.id)).status).toBe('active');
      await age(user.id, 6);
      expect(await sweepUnverifiedAccounts(db, { source: MAIL as NodeJS.ProcessEnv })).toEqual({ deleted: 1, failed: 0 });
    });
  });

  it('gives accounts that existed before the migration five days from the migration', async () => {
    const old = await account('customer', false);
    const verified = await account('customer', true);
    const recovered = await account('customer', false);
    await db.query(`INSERT INTO auth_audit_log (id, user_id, event_type) VALUES ($1, $2, 'email_verified')`, [randomUUID(), recovered.id]);
    await db.exec(`
      ALTER TABLE users DROP COLUMN email_verified, DROP COLUMN account_deletion_scheduled_at,
        DROP COLUMN deletion_hold_reason, DROP COLUMN deletion_hold_at, DROP COLUMN deletion_hold_by;
      UPDATE users SET created_at = now() - interval '2 years';
      DELETE FROM schema_migrations WHERE name LIKE '0138%';`);
    await migrateUp(new PgliteClient(db), { isProduction: false });
    expect((await deleteExpiredUnverifiedAccounts(db)).deleted).toBe(0);
    const deadline = (await row(old.id)).account_deletion_scheduled_at as Date;
    expect(new Date(deadline).getTime()).toBeGreaterThan(Date.now() + 4.9 * 86_400_000);
    expect((await row(verified.id)).account_deletion_scheduled_at).toBeNull();
    expect((await row(recovered.id)).account_deletion_scheduled_at).toBeNull();
  });
});
