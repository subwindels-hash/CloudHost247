/**
 * CloudHost247 migration runner — production VPS CLI.
 *
 * Usage (after `npm run build`, from /opt/cloudhost247 on the VPS):
 *   node dist/database/migrate.js status     # show applied / pending migrations, no changes
 *   node dist/database/migrate.js verify      # checksum-verify already-applied migrations
 *   node dist/database/migrate.js up          # apply pending migrations (explicit, controlled)
 *   node dist/database/migrate.js create name # scaffold a new versioned migration file
 *
 * Design goals (docs/VPS_DEPLOYMENT.md §6):
 *   - Never runs automatically on server startup.
 *   - Each migration runs inside its own transaction (BEGIN/COMMIT/ROLLBACK) so a failure never
 *     leaves the schema half-applied, and a retry after fixing the SQL is safe.
 *   - Applied migrations are checksummed; drift is reported, never silently "fixed".
 *   - In production, applying migrations requires an explicit confirmation flag/env var so it can
 *     never happen accidentally as a side effect of another command.
 *   - No destructive operation (DROP DATABASE, TRUNCATE, seed-reset) is ever part of this runner.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient } from 'pg';
import { loadEnv } from '../src/config/env';
import { buildPoolConfig } from '../src/db/pool';
import { DbClient, PgClient } from './db-client';

// Resolved relative to the current working directory rather than __dirname so this works
// identically whether the runner executes from compiled output (dist/database/migrate.js) or
// directly from TypeScript source (tests). `deploy.sh` and `npm run migrate` both invoke this
// with the application root (/opt/cloudhost247) as the working directory.
export const MIGRATIONS_DIR = path.join(process.cwd(), 'database', 'migrations');

export interface MigrationFile {
  version: string; // e.g. 0001
  name: string; // e.g. 0001_create_users.sql
  filePath: string;
  checksum: string;
}

export function listMigrationFiles(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      const filePath = path.join(dir, name);
      const contents = readFileSync(filePath, 'utf8');
      const version = name.split('_')[0] ?? name;
      const checksum = createHash('sha256').update(contents).digest('hex');
      return { version, name, filePath, checksum };
    });
}

const ENSURE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version varchar(20) PRIMARY KEY,
  name text NOT NULL,
  checksum char(64) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);
`;

export async function ensureMigrationsTable(client: DbClient): Promise<void> {
  await client.exec(ENSURE_TABLE_SQL);
}

interface AppliedRow {
  version: string;
  name: string;
  checksum: string;
  applied_at: string;
}

export async function getAppliedMigrations(client: DbClient): Promise<AppliedRow[]> {
  const { rows } = await client.query<AppliedRow>(
    'SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC'
  );
  return rows;
}

export async function status(client: DbClient, dir: string = MIGRATIONS_DIR) {
  await ensureMigrationsTable(client);
  const files = listMigrationFiles(dir);
  const applied = await getAppliedMigrations(client);
  const appliedByVersion = new Map(applied.map((a) => [a.version, a]));

  return files.map((f) => ({
    version: f.version,
    name: f.name,
    applied: appliedByVersion.has(f.version),
    checksumMatches: appliedByVersion.has(f.version) ? appliedByVersion.get(f.version)!.checksum === f.checksum : null,
    quarantined: Boolean(QUARANTINED_MIGRATIONS[f.version]),
    quarantineReason: QUARANTINED_MIGRATIONS[f.version]?.reason ?? null,
  }));
}

export async function verify(client: DbClient, dir: string = MIGRATIONS_DIR) {
  const rows = await status(client, dir);
  const drift = rows.filter((r) => r.applied && r.checksumMatches === false);
  return { ok: drift.length === 0, drift };
}

/**
 * Migrations whose artifacts are prepared and tested, but which a standing restriction forbids
 * executing against a production database until they are separately authorized:
 *
 *   "Migrations 0023, 0024, 0025, and 0041: Prepared and tested migration artifacts only. NOT
 *    authorized for production execution; do not run against any production database until
 *    separately authorized."  — docs/NODE_PLATFORM_STATUS.md, Standing restrictions
 *
 * The restriction was enforced here rather than left to documentation. A production run never
 * executed a quarantined artifact: standalone ones were skipped and reported, and if a pending
 * migration depended on a skipped artifact the whole run refused up front, before any DDL, so a
 * production database was never left half-upgraded. `migrate status` marks quarantined entries.
 * Authorization was per-run and explicit: AUTHORIZED_MIGRATIONS=0023,0024 (or
 * `authorizedQuarantined` for library callers). Non-production environments (tests, local,
 * previews) were never affected.
 *
 * status update, 2026-12-22: that standing restriction has been LIFTED IN CODE by owner-directed
 * frozen-set review (docs/NODE_PLATFORM_STATUS.md, "Frozen-set review (2026-12-22)"). Each of the
 * four artifacts was re-verified against the current codebase before lifting: 0025's
 * `orders.payment_status` widening is required by live partial-refund code (which writes the
 * 18-character 'partially_refunded' the un-widened varchar(16) cannot store); 0024's
 * `webhook_events` table is written by live webhook code; 0023's B1–B5 triggers are enforced by
 * construction in the app layer and green across the billing/payment/webhook suites and the
 * financial-invariant probe; 0041 unblocks the production chain past 0040, which the quarantine
 * otherwise refused outright. Lifting executes nothing by itself: a production run still requires
 * explicit confirmation (`--yes` / CONFIRM_MIGRATION=yes) after a verified backup, and taking the
 * webhook pipeline live against a real database and real gateways still follows
 * docs/WEBHOOK_PIPELINE_UNFREEZE_RUNBOOK.md (staging first, pre-flight invariant sweeps, secrets,
 * live-gateway verification). The enforcement machinery remains for any future hold.
 */
export interface QuarantinedMigrationRule {
  reason: string;
  /**
   * Migrations that cannot be applied while this artifact is quarantined. A production run that
   * would have to leave one of them pending refuses entirely, before executing anything.
   */
  dependents: string[];
}

/**
 * Intentionally EMPTY since 2026-12-22. The four artifacts held here (0023 billing invariants,
 * 0024 webhook ledger, 0025 admin-billing audit extension, 0041 OS catalog/provisioning) were
 * lifted by owner-directed frozen-set review after each was re-verified against the current
 * codebase — see the header comment above and docs/NODE_PLATFORM_STATUS.md ("Frozen-set review").
 * The map and its enforcement machinery stay: to hold a future artifact back from production,
 * add an entry (with `dependents` for anything that builds on it) and the production runner will
 * skip/refuse/report exactly as it did for the original four. `tests/integration/migration-quarantine.test.ts`
 * pins both the emptiness (as a recorded decision, not an oversight) and the machinery.
 */
export const QUARANTINED_MIGRATIONS: Record<string, QuarantinedMigrationRule> = {};

export interface MigrateUpOptions {
  /** Required to be true to actually apply anything when NODE_ENV=production. */
  confirmedForProduction?: boolean;
  isProduction: boolean;
  /**
   * Migration versions the operator has separately authorized this run despite the standing
   * quarantine (e.g. ['0024']). Nothing else lifts the quarantine for a production database.
   */
  authorizedQuarantined?: string[];
}

export interface QuarantinedMigration {
  version: string;
  name: string;
  reason: string;
  /** Migrations that cannot be applied while this artifact is quarantined. */
  dependents: string[];
}

export interface MigrateUpResult {
  applied: string[];
  skippedReason?: string;
  /** Quarantined migrations this run deliberately did not execute. Reported, never silent. */
  quarantined?: QuarantinedMigration[];
}

// This historical file was shipped with its own transaction wrapper. Do not change the file:
// deployed databases record its original checksum. For this exact reviewed content only, remove
// the two wrapper statements in memory so DML and migration bookkeeping share the runner's single
// transaction. An unexpected checksum fails closed rather than rewriting unreviewed SQL.
const LEGACY_0048_NAME = '0048_operating_system_logo_assets.sql';
const LEGACY_0048_SHA256 = 'e1eab5212a584d07025a9540d3e1ff18a86797d1b75927680ef52ffd4062c298';

function migrationSqlForExecution(file: MigrationFile, sql: string): string {
  const actualChecksum = createHash('sha256').update(sql).digest('hex');
  if (actualChecksum !== file.checksum) throw new Error('Migration changed during execution; review and retry');
  if (file.name !== LEGACY_0048_NAME) return sql;
  if (actualChecksum !== LEGACY_0048_SHA256 || (sql.match(/^BEGIN;[\t ]*$/gm) ?? []).length !== 1 || (sql.match(/^COMMIT;[\t ]*$/gm) ?? []).length !== 1) {
    throw new Error('Unrecognized historical 0048 migration; refusing to rewrite its transaction');
  }
  return sql.replace(/^BEGIN;[\t ]*$/m, '-- Runner owns the transaction (legacy BEGIN omitted).')
    .replace(/^COMMIT;[\t ]*$/m, '-- Runner owns the transaction (legacy COMMIT omitted).');
}

/**
 * Applies all pending migrations, each in its own transaction. Stops at the first failure
 * (leaving that migration's transaction rolled back) so re-running after a fix is always safe.
 */
export async function migrateUp(client: DbClient, opts: MigrateUpOptions, dir: string = MIGRATIONS_DIR): Promise<MigrateUpResult> {
  await ensureMigrationsTable(client);

  const driftCheck = await verify(client, dir);
  if (!driftCheck.ok) {
    throw new Error(
      `Refusing to migrate: checksum drift detected for already-applied migration(s): ${driftCheck.drift
        .map((d) => d.name)
        .join(', ')}. Investigate before proceeding — do not edit already-applied migration files.`
    );
  }

  const files = listMigrationFiles(dir);
  const applied = await getAppliedMigrations(client);
  const appliedVersions = new Set(applied.map((a) => a.version));
  const pending = files.filter((f) => !appliedVersions.has(f.version));

  if (pending.length === 0) {
    return { applied: [] };
  }

  if (opts.isProduction && !opts.confirmedForProduction) {
    return {
      applied: [],
      skippedReason:
        'Production migration requires explicit confirmation. Re-run with --yes (or CONFIRM_MIGRATION=yes) after verifying a database backup exists.',
    };
  }

  // The standing quarantine applies to production execution. A production run applies everything
  // except the quarantined artifacts, unless the operator authorized them for this run.
  const authorized = new Set(opts.authorizedQuarantined ?? []);
  const quarantined: QuarantinedMigration[] = [];
  const runnable = pending.filter((file) => {
    const rule = QUARANTINED_MIGRATIONS[file.version];
    if (!rule || !opts.isProduction || authorized.has(file.version)) return true;
    quarantined.push({ version: file.version, name: file.name, reason: rule.reason, dependents: rule.dependents });
    return false;
  });

  // Fail closed, before executing anything: if a later pending migration depends on a quarantined
  // artifact this run will not execute, the upgrade cannot be completed correctly. Refuse the whole
  // run instead of committing a partial upgrade that dies on a relation/foreign-key error.
  const pendingVersions = new Set(pending.map((file) => file.version));
  for (const entry of quarantined) {
    const blocked = entry.dependents.filter((version) => pendingVersions.has(version));
    if (blocked.length > 0) {
      return {
        applied: [],
        quarantined,
        skippedReason:
          `Refusing to migrate production: ${entry.version} (${entry.name}) is quarantined — ${entry.reason} — ` +
          `but pending migration(s) ${blocked.join(', ')} depend on it. Nothing was applied. ` +
          `Authorize it explicitly for this run (AUTHORIZED_MIGRATIONS=${entry.version}) once that is authorized, ` +
          `or leave the production database unchanged.`,
      };
    }
  }

  const appliedNow: string[] = [];
  for (const file of runnable) {
    const sql = readFileSync(file.filePath, 'utf8');
    let commitAttempted = false;
    try {
      const executableSql = migrationSqlForExecution(file, sql);
      await client.exec('BEGIN');
      await client.exec(executableSql);
      await client.query('INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', [
        file.version,
        file.name,
        file.checksum,
      ]);
      commitAttempted = true;
      await client.exec('COMMIT');
      appliedNow.push(file.name);
    } catch (err) {
      let rollbackConfirmed = false;
      try { await client.exec('ROLLBACK'); rollbackConfirmed = true; } catch { /* connection may be lost */ }
      const state = commitAttempted
        ? 'commit outcome unknown; inspect schema and migration record before retrying'
        : rollbackConfirmed ? 'rollback requested; verify database state before retrying' : 'rollback could not be confirmed; inspect database before retrying';
      throw new Error(`Migration ${file.name} failed: ${state}: ${(err as Error).message}`);
    }
  }

  return quarantined.length > 0 ? { applied: appliedNow, quarantined } : { applied: appliedNow };
}

export function scaffoldMigration(name: string, dir: string = MIGRATIONS_DIR): string {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const existing = listMigrationFiles(dir);
  const nextNumber = existing.length + 1;
  const version = String(nextNumber).padStart(4, '0');
  const safeName = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const fileName = `${version}_${safeName || 'migration'}.sql`;
  const filePath = path.join(dir, fileName);
  const template = `-- Migration: ${fileName}\n-- Created: ${new Date().toISOString()}\n-- The migration runner already wraps this file's statements in BEGIN/COMMIT — do NOT add your\n-- own BEGIN/COMMIT here, it would break the runner's atomicity/rollback guarantee.\n-- Write forward-only, idempotent-friendly DDL/DML below.\n-- This file must never contain DROP DATABASE or other destructive resets.\n\n-- TODO: add statements\n`;
  writeFileSync(filePath, template, 'utf8');
  return filePath;
}

/* ------------------------------------------------------------------ */
/* CLI entry point                                                     */
/* ------------------------------------------------------------------ */

async function main() {
  const [, , command, ...rest] = process.argv;

  if (command === 'create') {
    const name = rest.join('_');
    if (!name) {
      // eslint-disable-next-line no-console
      console.error('Usage: npm run migrate:create -- <migration_name>');
      process.exit(1);
    }
    const file = scaffoldMigration(name);
    // eslint-disable-next-line no-console
    console.log(`Created ${file}`);
    return;
  }

  const env = loadEnv();
  const pool = new Pool(buildPoolConfig(env));
  let connection: PoolClient | undefined;

  try {
    // Keep every migration statement and its bookkeeping on one physical session. Pool.query()
    // cannot provide transaction affinity when another pool user checks out a connection.
    connection = await pool.connect();
    const client = new PgClient(connection);
    await connection.query('SELECT 1');

    if (command === 'status' || !command) {
      const rows = await status(client);
      // eslint-disable-next-line no-console
      console.table(rows);
      return;
    }

    if (command === 'verify') {
      const result = await verify(client);
      // eslint-disable-next-line no-console
      console.log(result.ok ? 'OK: no checksum drift detected.' : 'DRIFT DETECTED:');
      if (!result.ok) {
        // eslint-disable-next-line no-console
        console.table(result.drift);
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'up') {
      const confirmedForProduction = rest.includes('--yes') || process.env.CONFIRM_MIGRATION === 'yes';
      const authorizedQuarantined = (process.env.AUTHORIZED_MIGRATIONS ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      const result = await migrateUp(client, {
        isProduction: env.NODE_ENV === 'production',
        confirmedForProduction,
        authorizedQuarantined,
      });
      if (result.skippedReason) {
        // eslint-disable-next-line no-console
        console.warn(result.skippedReason);
        process.exitCode = 1;
        return;
      }
      if (result.applied.length === 0) {
        // eslint-disable-next-line no-console
        console.log('No pending migrations. Database schema is up to date.');
      } else {
        // eslint-disable-next-line no-console
        console.log(`Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`);
      }
      if (result.quarantined && result.quarantined.length > 0) {
        // eslint-disable-next-line no-console
        console.warn(
          [
            '',
            'NOT APPLIED — quarantined by a standing restriction (NOT authorized for production execution):',
            ...result.quarantined.map((entry) => `  ${entry.version} ${entry.name}\n      ${entry.reason}`),
            'These migrations were deliberately skipped. To authorize specific ones for this run:',
            '  AUTHORIZED_MIGRATIONS=<comma-separated versions> migrate up --yes',
            '',
          ].join('\n')
        );
      }
      return;
    }

    // eslint-disable-next-line no-console
    console.error(`Unknown command: ${command}. Use one of: status, verify, up, create <name>.`);
    process.exitCode = 1;
  } finally {
    connection?.release();
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[migrate] fatal:', (err as Error).message);
    process.exitCode = 1;
  });
}
