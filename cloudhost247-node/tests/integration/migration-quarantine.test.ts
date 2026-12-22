import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PgliteClient } from '../../database/db-client';
import { QUARANTINED_MIGRATIONS, migrateUp, status, type QuarantinedMigrationRule } from '../../database/migrate';

/**
 * The standing restriction that held 0023/0024/0025/0041 back from production execution was LIFTED
 * IN CODE on 2026-12-22 by owner-directed frozen-set review (docs/NODE_PLATFORM_STATUS.md,
 * "Frozen-set review"). These tests pin both halves of that decision:
 *
 *  - the lift itself: the quarantine set is empty ON PURPOSE (a recorded decision, not an
 *    oversight — re-adding an entry must be a deliberate act that also updates this file), a
 *    confirmed production run applies the full chain including the four formerly-held artifacts,
 *    and the documentation records the same decision, so code and doc cannot drift apart silently;
 *  - the machinery: if an entry is ever added back, production runs still skip standalone
 *    artifacts, refuse the whole run before any DDL when a dependent migration is pending, apply
 *    an entry only under explicit per-run authorization, and `migrate status` marks it. Those
 *    behaviours are exercised by temporarily injecting an entry into the exported map (and always
 *    removing it afterwards), because with an honestly-empty set they would otherwise be dead code
 *    that nothing verifies.
 *
 * Non-production environments (tests, local, previews) are unaffected throughout.
 */
const FORMERLY_QUARANTINED = ['0023', '0024', '0025', '0041'];

describe('production migration quarantine — lifted 2026-12-22, machinery retained', () => {
  let db: PGlite;

  beforeEach(async () => {
    db = new PGlite();
  });

  afterEach(async () => {
    await db.close();
  });

  it('holds no migration back from production: the empty set is the recorded 2026-12-22 decision', () => {
    expect(Object.keys(QUARANTINED_MIGRATIONS)).toEqual([]);
  });

  it('matches the decision recorded in docs/NODE_PLATFORM_STATUS.md', () => {
    const docPath = path.resolve(process.cwd(), '..', 'docs', 'NODE_PLATFORM_STATUS.md');
    const doc = readFileSync(docPath, 'utf8');
    const at = doc.indexOf('## Frozen-set review');
    expect(at, 'the Frozen-set review section heading').toBeGreaterThan(-1);
    const section = doc.slice(at, at + 6000);
    for (const version of FORMERLY_QUARANTINED) {
      expect(section, version).toContain(version);
    }
    expect(section).toMatch(/lifted/i);
  });

  it('applies the full chain in a confirmed production run, including the four formerly-held artifacts', async () => {
    const client = new PgliteClient(db);
    const result = await migrateUp(client, { isProduction: true, confirmedForProduction: true });

    expect(result.quarantined).toBeUndefined();
    expect(result.skippedReason).toBeUndefined();
    for (const version of FORMERLY_QUARANTINED) {
      expect(result.applied.some((name) => name.startsWith(version)), version).toBe(true);
    }

    // 0024's ledger table exists, 0041's provisioning tables exist, and 0023's three billing
    // invariant triggers are installed — the artifacts really ran, not merely appear in a list.
    const tables = await db.query<{ webhook: boolean; osCatalog: boolean; provisioning: boolean }>(
      `SELECT to_regclass('public.webhook_events') IS NOT NULL AS webhook,
              to_regclass('public.operating_systems') IS NOT NULL AS "osCatalog",
              to_regclass('public.provisioning_jobs') IS NOT NULL AS provisioning`
    );
    expect(tables.rows[0]).toEqual({ webhook: true, osCatalog: true, provisioning: true });

    const triggers = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_trigger
       WHERE tgname IN ('invoices_validate_invariants', 'payments_validate_invariants', 'billing_ledger_validate_invariants')
         AND NOT tgisinternal`
    );
    expect(triggers.rows[0]!.n).toBe(3);
  });

  it('still requires explicit production confirmation before applying anything', async () => {
    const client = new PgliteClient(db);
    const result = await migrateUp(client, { isProduction: true });
    expect(result.applied).toEqual([]);
    expect(result.skippedReason).toMatch(/requires explicit confirmation/i);
  });

  it('marks nothing quarantined in status output while the set is empty', async () => {
    const client = new PgliteClient(db);
    const rows = await status(client);
    expect(rows.filter((row) => row.quarantined)).toEqual([]);
    for (const version of FORMERLY_QUARANTINED) {
      const row = rows.find((entry) => entry.version === version);
      expect(row, version).toBeDefined();
      expect(row!.quarantined).toBe(false);
      expect(row!.quarantineReason).toBeNull();
    }
  });

  // --- the machinery, exercised against a temporarily injected entry ---------------------------

  /** Runs `fn` with one quarantine entry injected into the exported map, always removed after. */
  async function withInjectedRule<T>(rule: QuarantinedMigrationRule, fn: () => Promise<T>): Promise<T> {
    QUARANTINED_MIGRATIONS['0024'] = rule;
    try {
      return await fn();
    } finally {
      delete QUARANTINED_MIGRATIONS['0024'];
    }
  }

  function probeDir(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'ch247-migrations-'));
    writeFileSync(path.join(dir, '0024_create_webhook_events.sql'), 'CREATE TABLE probe_0024 (id int);');
    writeFileSync(path.join(dir, '0060_create_totp_mfa.sql'), 'CREATE TABLE probe_0060 (id int);');
    return dir;
  }

  it('skips a standalone quarantined artifact and still applies the rest of a production run', async () => {
    const dir = probeDir();
    try {
      const client = new PgliteClient(db);
      await withInjectedRule({ reason: 'injected test hold — NOT authorized for production execution', dependents: [] }, async () => {
        const result = await migrateUp(client, { isProduction: true, confirmedForProduction: true }, dir);
        expect(result.applied).toEqual(['0060_create_totp_mfa.sql']);
        expect(result.quarantined?.map((entry) => entry.version)).toEqual(['0024']);
        expect(result.skippedReason).toBeUndefined();
      });

      const probes = await db.query<{ held: boolean; later: boolean }>(
        `SELECT to_regclass('public.probe_0024') IS NOT NULL AS held,
                to_regclass('public.probe_0060') IS NOT NULL AS later`
      );
      expect(probes.rows[0]).toEqual({ held: false, later: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a production run whole, before any DDL, when a dependent migration is pending', async () => {
    const dir = probeDir();
    try {
      const client = new PgliteClient(db);
      await withInjectedRule(
        { reason: 'injected test hold — NOT authorized for production execution', dependents: ['0060'] },
        async () => {
          const result = await migrateUp(client, { isProduction: true, confirmedForProduction: true }, dir);
          expect(result.applied).toEqual([]);
          expect(result.skippedReason).toContain('Refusing to migrate production');
          expect(result.skippedReason).toContain('0024');
          expect(result.skippedReason).toContain('0060');
          expect(result.skippedReason).toContain('AUTHORIZED_MIGRATIONS=0024');
          expect(result.quarantined?.map((entry) => entry.version)).toEqual(['0024']);
        }
      );

      const probes = await db.query<{ held: boolean; later: boolean }>(
        `SELECT to_regclass('public.probe_0024') IS NOT NULL AS held,
                to_regclass('public.probe_0060') IS NOT NULL AS later`
      );
      expect(probes.rows[0]).toEqual({ held: false, later: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies a held artifact only when the operator authorizes that version for the run', async () => {
    const dir = probeDir();
    try {
      const client = new PgliteClient(db);
      await withInjectedRule(
        { reason: 'injected test hold — NOT authorized for production execution', dependents: ['0060'] },
        async () => {
          const result = await migrateUp(
            client,
            { isProduction: true, confirmedForProduction: true, authorizedQuarantined: ['0024'] },
            dir
          );
          expect(result.applied).toEqual(['0024_create_webhook_events.sql', '0060_create_totp_mfa.sql']);
          expect(result.quarantined).toBeUndefined();
          expect(result.skippedReason).toBeUndefined();
        }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks an injected entry in status output, applied or not', async () => {
    const dir = probeDir();
    try {
      const client = new PgliteClient(db);
      await withInjectedRule({ reason: 'injected test hold — NOT authorized for production execution', dependents: [] }, async () => {
        const rows = await status(client, dir);
        const held = rows.find((row) => row.version === '0024');
        expect(held?.quarantined).toBe(true);
        expect(held?.quarantineReason).toMatch(/NOT authorized for production execution/i);
        const normal = rows.find((row) => row.version === '0060');
        expect(normal?.quarantined).toBe(false);
        expect(normal?.quarantineReason).toBeNull();
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
