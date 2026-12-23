import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/config/env';
import { buildApp } from '../../src/app';
import { PgliteClient } from '../../database/db-client';
import { migrateUp } from '../../database/migrate';
import { registerAndLogin } from '../helpers/register-account';
import { virtualPasskey } from '../helpers/virtual-passkey';

describe('passkeys', () => {
  let db: PGlite;
  const env = loadEnv({ NODE_ENV:'test', DATABASE_URL:'postgresql://user:pass@localhost:5432/cloudhost247', JWT_SECRET:'p'.repeat(32), APP_URL:'https://app.example.test' } as NodeJS.ProcessEnv);
  beforeEach(async () => { db = new PGlite(); await migrateUp(new PgliteClient(db), { isProduction:false }); });
  afterEach(async () => db.close());

  it('requires password step-up and persists only a hash of a registration challenge', async () => {
    const app = buildApp(env, { serveFrontend:false, pool:db });
    const { token } = await registerAndLogin(app, db, {email:'passkey@example.com',password:'correct-horse-battery',fullName:'Pass Key'});
    const denied = await app.inject({ method:'POST',url:'/api/auth/passkeys/register/options',headers:{authorization:`Bearer ${token}`},payload:{password:'wrong'} });
    expect(denied.statusCode).toBe(400);
    const started = await app.inject({ method:'POST',url:'/api/auth/passkeys/register/options',headers:{authorization:`Bearer ${token}`},payload:{password:'correct-horse-battery'} });
    expect(started.statusCode).toBe(200);
    const body = started.json() as { challengeId:string; options:{ challenge:string; rp:{ id:string }; authenticatorSelection:{ userVerification:string } } };
    expect(body.options.rp.id).toBe('app.example.test');
    expect(body.options.authenticatorSelection.userVerification).toBe('required');
    const row = await db.query<Record<string,unknown>>(`SELECT * FROM webauthn_registration_challenges WHERE id=$1`, [body.challengeId]);
    expect(JSON.stringify(row.rows[0])).not.toContain(body.options.challenge);
    const listed = await app.inject({ method:'GET',url:'/api/auth/passkeys',headers:{authorization:`Bearer ${token}`} });
    expect(listed.json().passkeys).toEqual([]);
    await app.close();
  });

  const ORIGIN = 'https://app.example.test';
  const PASSWORD = 'correct-horse-battery';
  async function customer(app: ReturnType<typeof buildApp>, email: string) {
    const { token } = await registerAndLogin(app, db, { email, password: PASSWORD, fullName: 'Pass Key' });
    const post = (url: string, payload: object, bearer: string | null = token) =>
      app.inject({ method: 'POST', url, payload, ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}) });
    return { token, post };
  }

  it('adds a passkey, logs in with it, and stops accepting it once it is removed', async () => {
    const app = buildApp(env, { serveFrontend: false, pool: db });
    const { token, post } = await customer(app, 'round-trip@example.com');
    const device = virtualPasskey(ORIGIN);

    const start = (await post('/api/auth/passkeys/register/options', { password: PASSWORD })).json();
    const added = await post('/api/auth/passkeys/register/verify', { challengeId: start.challengeId, name: 'Laptop', response: device.register(start.options.challenge) });
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json().passkey.name).toBe('Laptop');

    const logIn = async (tamper = (r: ReturnType<typeof device.authenticate>) => r) => {
      const challenge = (await post('/api/auth/passkeys/login/options', { email: 'round-trip@example.com' }, null)).json();
      const response = tamper(device.authenticate(challenge.options.challenge));
      const verify = () => post('/api/auth/passkeys/login/verify', { challengeId: challenge.challengeId, response }, null);
      return { challenge, verify, result: await verify() };
    };
    const good = await logIn();
    expect(good.challenge.options.allowCredentials[0].id).toBe(device.credentialId);
    expect(good.result.statusCode, good.result.body).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/v1/invoices', headers: { authorization: `Bearer ${good.result.json().token}` } })).statusCode).toBe(200);
    expect((await good.verify()).statusCode).toBe(401); // an answer works once

    // A signature that does not check out is a refusal, not a server error.
    const forged = await logIn((r) => ({ ...r, response: { ...r.response, signature: Buffer.from('forged').toString('base64url') } }));
    expect(forged.result.statusCode).toBe(401);

    const removed = await app.inject({ method: 'DELETE', url: `/api/auth/passkeys/${added.json().passkey.id}`, headers: { authorization: `Bearer ${token}` }, payload: { password: PASSWORD } });
    expect(removed.statusCode, removed.body).toBeLessThan(300);
    expect((await logIn()).result.statusCode).toBe(401);
    await app.close();
  });

  it('refuses a response made for another challenge or another site', async () => {
    const app = buildApp(env, { serveFrontend: false, pool: db });
    const { post } = await customer(app, 'refused@example.com');
    const start = (await post('/api/auth/passkeys/register/options', { password: PASSWORD })).json();
    for (const response of [
      virtualPasskey(ORIGIN).register(Buffer.from('some other challenge').toString('base64url')),
      virtualPasskey('https://phishing.example').register(start.options.challenge),
    ]) {
      const res = await post('/api/auth/passkeys/register/verify', { challengeId: start.challengeId, name: 'x', response });
      expect(res.statusCode, res.body).toBe(400);
    }
    expect((await db.query(`SELECT 1 FROM user_passkeys`)).rows).toHaveLength(0);
    await app.close();
  });

  it('does not reveal through passkey login who has an account', async () => {
    const app = buildApp(env, { serveFrontend: false, pool: db });
    const { post } = await customer(app, 'has-account@example.com');
    const ask = async (email: string) => (await post('/api/auth/passkeys/login/options', { email }, null));
    const shape = (res: Awaited<ReturnType<typeof ask>>) => {
      const { challengeId, options } = res.json();
      const [offered, ...rest] = options.allowCredentials;
      return [res.statusCode, challengeId.length, Object.keys(options).sort(), offered.id.length, rest.length];
    };
    const known = await ask('has-account@example.com');
    const unknown = await ask('nobody@example.com');
    expect(shape(known)).toEqual(shape(unknown));
    // Asking twice must not give the invented passkey away by changing it.
    expect((await ask('Nobody@example.com')).json().options.allowCredentials).toEqual(unknown.json().options.allowCredentials);

    const challenge = unknown.json();
    const res = await post('/api/auth/passkeys/login/verify', { challengeId: challenge.challengeId, response: virtualPasskey(ORIGIN).authenticate(challenge.options.challenge) }, null);
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});
