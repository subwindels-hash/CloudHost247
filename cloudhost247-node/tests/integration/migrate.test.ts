import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PgliteClient, type DbClient } from '../../database/db-client';
import { getAppliedMigrations, listMigrationFiles, QUARANTINED_MIGRATIONS, migrateUp, status, verify } from '../../database/migrate';

/**
 * Runs the *real* migration SQL files against @electric-sql/pglite — a WASM-compiled, real
 * PostgreSQL engine — so this test exercises actual Postgres SQL semantics without requiring a
 * running PostgreSQL server in CI or on a developer machine. This directly satisfies the
 * "migrations work" verification step required before cPanel deployment is considered ready.
 */
describe('migration runner against the real database/migrations SQL files', () => {
  let db: PGlite;
  let client: PgliteClient;

  beforeEach(async () => {
    db = new PGlite();
    client = new PgliteClient(db);
  });

  afterEach(async () => {
    await db.close();
  });

  const EXPECTED_MIGRATIONS = [
    '0001_create_users.sql',
    '0002_create_auth_audit_log.sql',
    '0003_create_revoked_tokens.sql',
    '0004_create_catalog_products.sql',
    '0005_create_catalog_product_plans.sql',
    '0006_create_catalog_plan_pricing.sql',
    '0007_create_catalog_plan_features.sql',
    '0008_create_customer_services.sql',
    '0009_create_customer_domains.sql',
    '0010_create_support_tickets.sql',
    '0011_create_support_ticket_messages.sql',
    '0012_add_password_changed_at_to_users.sql',
    '0013_extend_auth_audit_log_event_types.sql',
    '0014_create_carts.sql',
    '0015_create_cart_items.sql',
    '0016_create_orders.sql',
    '0017_create_order_items.sql',
    '0018_create_invoices.sql',
    '0019_create_billing_ledger.sql',
    '0020_create_payments.sql',
    '0021_add_payment_confirmation_fields.sql',
    '0022_extend_auth_audit_log_event_types_for_payments.sql',
    '0023_enforce_billing_invariants.sql',
    '0024_create_webhook_events.sql',
    '0025_extend_auth_audit_log_for_admin_billing.sql',
    '0026_create_domain_brokerage.sql',
    // Phase 6 — marketplace, deployments, servers, domains, billing lifecycle, audit.
    '0027_create_roles_user_roles.sql',
    '0028_create_servers_server_credentials.sql',
    '0029_create_application_categories.sql',
    '0030_create_applications.sql',
    '0031_create_application_versions.sql',
    '0032_create_application_installations.sql',
    '0033_create_deployments.sql',
    '0034_extend_domains.sql',
    '0035_create_application_environment_volumes.sql',
    '0036_create_backups.sql',
    '0037_create_subscriptions.sql',
    '0038_create_audit_logs.sql',
    '0039_create_server_metrics.sql',
    '0040_create_platform_settings.sql',
    '0041_create_os_catalog_and_server_provisioning.sql',
    '0042_expand_infrastructure_providers_and_server_operations.sql',
    '0043_create_control_panels_and_plans.sql',
    '0044_create_dns_zones_and_records.sql',
    '0045_create_ssl_certificates.sql',
    '0046_create_firewall_rules.sql',
    '0047_infrastructure_adapter_coverage.sql',
    '0048_operating_system_logo_assets.sql',
    '0049_notification_outbox_delivery_scheduling.sql',
    '0050_server_state_reconciliation.sql',
    '0051_operating_system_logo_assets.sql',
    '0052_serialize_server_infrastructure_operations.sql',
    '0053_customer_identity_and_support_sessions.sql',
    '0054_create_revenue_guardian.sql',
    '0055_create_cloudflare.sql',
    '0056_extend_platform_services_licenses_backups.sql',
    '0057_create_ai_support_operator.sql',
    '0058_create_worker_cycle_leases.sql',
    '0059_create_auth_recovery.sql',
    '0060_create_totp_mfa.sql',
    '0061_create_webauthn_passkeys.sql',
    '0062_create_webauthn_authentication_challenges.sql',
    '0063_create_domain_services_foundation.sql',
    '0064_relax_domain_extensions_shape.sql',
    '0065_create_domain_availability_watches.sql',
    '0066_create_ai_control_plane.sql',
    // Phase 7 — Native Tools Center (DNS/IP/network/developer/webmaster/security/domain/productivity).
    '0067_create_tools_center.sql',
    // A18(c) — a backup row records the agent's database-dump evidence (see backup-contents.test.ts).
    '0068_record_backup_database_dump.sql',
    // A19(b) — classify backup rows: the restore pipeline's safety snapshot vs standard backups.
    '0069_classify_backup_kind.sql',
    // A22 open item — record the agent's `includes` report (what the archive holds) on the row.
    '0070_record_backup_includes.sql',
    // CLOUDHOST247 global platform — cart lines for non-catalogue services and packaged platform
    // plans (0071), website builder (0072), AI website builder (0073), online store (0074),
    // expert services (0075), digital marketing (0076), logo maker (0077), unified inbox (0078),
    // platform-plan subscriptions (0079), multiple domain lines per order (0080), truthful inbox
    // delivery statuses (0081).
    '0071_create_service_cart_items_and_platform_plans.sql',
    '0072_create_website_builder.sql',
    '0073_create_ai_website_builder.sql',
    '0074_create_online_store.sql',
    '0075_create_expert_services.sql',
    '0076_create_digital_marketing_services.sql',
    '0077_create_logo_maker.sql',
    '0078_create_unified_inbox.sql',
    '0079_extend_subscriptions_for_platform_plans.sql',
    '0080_allow_multiple_domain_lines_per_order.sql',
    '0081_extend_inbox_delivery_status.sql',
    // Delivery outcome for an online-store order's digital download links (sent | manual | failed).
    '0082_record_digital_delivery.sql',
    '0083_create_display_fx_rates.sql',
    '0084_catalog_product_translations.sql',
    // Customer username, permanent nine-digit Customer ID, the rotating Security PIN, the
    // six-digit email-verification gate in front of it, and account recovery (0085).
    '0085_customer_username_pin_and_verification.sql',
    // Durable ledger for state-changing WHMCS operations (0086) — one row per order/payment intent,
    // so a retry after a lost reply reconciles instead of double-charging.
    '0086_create_whmcs_operations.sql',
    // B5.1 — one customer identity: the account↔WHMCS-client link and the audit rows for SSO
    // hand-offs (0087). The token itself is never stored.
    '0087_create_whmcs_identity.sql',
    // Cross-instance SSO hand-off budget (0088): one atomic counter row per account per window.
    '0088_create_whmcs_sso_rate_limits.sql',
    // Consent-aware Meta Pixel/CAPI configuration, consent, conversion activity and delivery outbox.
    '0089_create_marketing_integrations.sql',
    // Native Email Trace Centre (0090): collected Exim evidence, per-server collection sources and
    // collection-run bookkeeping. No message body, subject or credential column exists by design.
    '0090_create_email_trace_centre.sql',
    '0091_add_google_ads_integration.sql',
    // TikTok Pixel + Events API as another provider on the 0089 marketing tables.
    '0092_add_tiktok_pixel_integration.sql',
    '0093_add_ga4_configuration.sql',
    '0094_add_ga4_checkout_context.sql',
    '0095_add_ga4_purchase_delivery.sql',
    // Native Email Trace & Forensics Analyzer (0096). Version 0092 was already owned by the
    // TikTok integration, so this schema follows the GA4 migrations with its own unique version.
    '0096_create_email_forensics.sql',
    // Phase 14 (P14-02 remediation): idempotency key on billing_ledger refund entries.
    // (Renumbered 0093->0097 during the PR merge: main had independently taken 0093-0096.)
    '0097_refund_idempotency_key.sql',
    // Phase 16 hardening: refund idempotency keys become globally unique (one key = one operation).
    '0098_refund_idempotency_global_uniqueness.sql',
    // Consent-gated, optional Visitor Intelligence collection and aggregate reporting.
    '0099_create_visitor_intelligence.sql',
    // AI Website Intelligence: the assistant's knowledge index. Renumbered 0097 -> 0100 when the
    // AI line and the release line were combined, because the release line had independently taken
    // 0097 for refund idempotency. Every earlier prefix is occupied on one history or the other, so
    // 0100 is the first number that is free on both.
    '0100_ai_website_knowledge.sql',
    // Preserve main's published Fraud Sentinel migration version.
    '0101_create_fraud_sentinel.sql',
    // AI trust is renumbered to avoid a duplicate schema_migrations primary key.
    '0102_ai_source_trust.sql',
    // Community Forum: the forum's own tables, the twelve seeded categories, and the knowledge-base
    // vocabulary that lets a verified answer be published into the corpus.
    '0103_create_community.sql',
    '0104_seed_community_configuration.sql',
    '0105_community_ai_knowledge.sql',
    // Support attachments and ACME renumbered 0103/0104 -> 0106/0107 for the same reason 0102 was
    // renumbered: the forum line landed on main first and took 0103-0105. `schema_migrations.version`
    // is the primary key, so two files sharing a prefix is a hard collision, not a merge nuisance.
    '0106_create_support_ticket_attachments.sql',
    '0107_create_acme_accounts_and_challenges.sql',
    '0108_ai_approval_execution_claim.sql',
    '0109_ai_launch_orchestration.sql',
    '0110_ai_event_dispatch_claim.sql',
    '0111_ai_event_investigations.sql',
    '0112_ai_incomplete_workflow_runs_index.sql',
    '0113_ai_acknowledged_run_investigations.sql',
    '0114_ai_approval_argument_integrity.sql',
    '0115_ai_task_heartbeat_and_reconciliation.sql',
    '0116_ai_task_entry_point.sql',
    '0117_ai_effect_outbox.sql',
    '0118_ai_support_message_requests.sql',
    '0119_create_auth_sessions.sql',
  
    '0120_create_incidents.sql',
    '0121_create_abuse_reports.sql',
    '0122_create_agency_tables.sql',
    '0123_create_email_forwarders.sql',
    '0124_create_email_authentication.sql',
    '0126_add_auto_renew_to_domains.sql',
    '0127_extend_deployment_actions.sql',
    '0128_create_ip_addresses.sql',
    '0129_create_live_chat.sql',
    '0130_add_custom_domain_to_stores.sql',
    '0131_create_php_configs.sql',
    '0132_create_website_access_shares.sql',
    '0133_restore_infrastructure_deployment_actions.sql',
    '0134_create_infrastructure_provider_credentials.sql',
    '0135_create_web_chat.sql',
    '0136_web_chat_ai.sql',
    '0137_web_chat_ai_envelope.sql',
    '0138_enforce_email_verification.sql',
    '0139_hide_registered_emails.sql',
];

  it('quarantines legacy unprocessed events with workflow history on claim upgrade', async () => {
    await db.exec(`CREATE TABLE ai_events (id uuid PRIMARY KEY, processed_at timestamptz, occurred_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE ai_workflow_runs (event_id uuid, started_at timestamptz NOT NULL DEFAULT now());
      INSERT INTO ai_events (id, processed_at) VALUES
        ('00000000-0000-4000-8000-000000000001', NULL),
        ('00000000-0000-4000-8000-000000000002', NULL),
        ('00000000-0000-4000-8000-000000000003', now());
      INSERT INTO ai_workflow_runs (event_id) VALUES
        ('00000000-0000-4000-8000-000000000001'),
        ('00000000-0000-4000-8000-000000000003');`);
    const sql = readFileSync(path.join(process.cwd(), 'database/migrations/0110_ai_event_dispatch_claim.sql'), 'utf8');
    await db.exec(sql);
    const rows = await db.query<{ id: string; claimed: boolean; dated: boolean }>(
      `SELECT id, dispatch_claim_token IS NOT NULL AS claimed, dispatch_claimed_at IS NOT NULL AS dated FROM ai_events ORDER BY id`);
    expect(rows.rows.map(({ claimed, dated }) => [claimed, dated])).toEqual([[true, true], [false, false], [false, false]]);
  });

  it('finds the committed migration files in order', () => {
    const files = listMigrationFiles();
    expect(files.length).toBeGreaterThanOrEqual(EXPECTED_MIGRATIONS.length);
    expect(files.map((f) => f.name).slice(0, EXPECTED_MIGRATIONS.length)).toEqual(EXPECTED_MIGRATIONS);
  });

  it('applies all pending migrations and records them in schema_migrations', async () => {
    const result = await migrateUp(client, { isProduction: false });
    expect(result.applied).toEqual(EXPECTED_MIGRATIONS);

    const applied = await getAppliedMigrations(client);
    expect(applied.map((a) => a.name)).toEqual(EXPECTED_MIGRATIONS);

    const tables = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(
      expect.arrayContaining([
        'users',
        'user_profile_images',
        'admin_support_sessions',
        'security_number_attempts',
        'auth_audit_log',
        'revoked_tokens',
        'products',
        'product_plans',
        'plan_pricing',
        'plan_features',
        'schema_migrations',
        // Phase 6
        'roles',
        'servers',
        'server_credentials',
        'application_categories',
        'applications',
        'application_versions',
        'application_installations',
        'deployments',
        'deployment_steps',
        'deployment_events',
        'application_domains',
        'application_environment',
        'application_volumes',
        'backups',
        'subscriptions',
        'audit_logs',
        'server_metrics',
        'platform_settings',
        'operating_systems',
        'operating_system_versions',
        'infrastructure_providers',
        'infrastructure_regions',
        'infrastructure_datacenters',
        'server_os_images',
        'server_product_configurations',
        'provisioning_jobs',
        'customer_ssh_keys',
        'user_notifications',
        'ai_support_conversations',
        'ai_support_messages',
        'newsletter_subscriptions',
        'support_agent_presence',
        'worker_cycle_leases',
        'auth_action_tokens',
        'auth_email_outbox',
        'user_mfa_totp',
        'user_mfa_recovery_codes',
        'auth_mfa_login_challenges',
        'user_passkeys',
        'webauthn_registration_challenges',
        'webauthn_authentication_challenges',
        'domain_service_providers',
        'domain_service_provider_credentials',
        'domain_extensions',
        'domain_provider_extension_offerings',
        'domain_searches',
        'domain_search_results',
        'domain_bulk_searches',
        'domain_contacts',
        'domain_registrations',
        'domain_transfers',
        'domain_appraisals',
        'domain_whois_lookups',
        'domain_auctions',
        'domain_bids',
        'domain_club_plans',
        'domain_club_memberships',
        'domain_transactions',
        'domain_availability_watches',
        // WHMCS integration (B2–B5)
        'whmcs_operations',
        'whmcs_client_links',
        'whmcs_sso_handoffs',
        'whmcs_sso_rate_limits',
      ])
    );
  });

  it('is idempotent: running up twice applies nothing the second time', async () => {
    await migrateUp(client, { isProduction: false });
    const second = await migrateUp(client, { isProduction: false });
    expect(second.applied).toEqual([]);
  });

  it('actually enforces the users table constraints created by the migration', async () => {
    await migrateUp(client, { isProduction: false });

    await client.query(
      "INSERT INTO users (id, email, password_hash, full_name) VALUES ('11111111-1111-1111-1111-111111111111', 'a@example.com', 'hash', 'A')"
    );

    await expect(
      client.query(
        "INSERT INTO users (id, email, password_hash, full_name, role) VALUES ('22222222-2222-2222-2222-222222222222', 'b@example.com', 'hash', 'B', 'not-a-real-role')"
      )
    ).rejects.toThrow();

    // Case-insensitive unique email index should reject a duplicate with different casing.
    await expect(
      client.query(
        "INSERT INTO users (id, email, password_hash, full_name) VALUES ('33333333-3333-3333-3333-333333333333', 'A@EXAMPLE.COM', 'hash', 'A2')"
      )
    ).rejects.toThrow();
  });

  it('refuses to apply migrations in production without explicit confirmation', async () => {
    const result = await migrateUp(client, { isProduction: true, confirmedForProduction: false });
    expect(result.applied).toEqual([]);
    expect(result.skippedReason).toMatch(/explicit confirmation/i);

    const applied = await getAppliedMigrations(client);
    expect(applied).toEqual([]);
  });

  it('applies in production once explicitly confirmed and the quarantined artifacts are authorized', async () => {
    const result = await migrateUp(client, {
      isProduction: true,
      confirmedForProduction: true,
      authorizedQuarantined: Object.keys(QUARANTINED_MIGRATIONS),
    });
    expect(result.applied.length).toBe(EXPECTED_MIGRATIONS.length);
    expect(result.quarantined).toBeUndefined();
  });

  it('status reports pending migrations before running and applied after', async () => {
    const before = await status(client);
    expect(before.every((m) => !m.applied)).toBe(true);

    await migrateUp(client, { isProduction: false });

    const after = await status(client);
    expect(after.every((m) => m.applied)).toBe(true);
    expect(after.every((m) => m.checksumMatches === true)).toBe(true);
  });

  it('verify() detects checksum drift without mutating anything', async () => {
    await migrateUp(client, { isProduction: false });
    const ok = await verify(client);
    expect(ok.ok).toBe(true);

    // Simulate drift: someone hand-edited an already-applied migration's checksum record.
    await client.query("UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = '0001'");
    const drifted = await verify(client);
    expect(drifted.ok).toBe(false);
    expect(drifted.drift[0]?.name).toBe('0001_create_users.sql');
  });

  it('refuses to apply further migrations when drift is detected', async () => {
    await migrateUp(client, { isProduction: false });
    await client.query("UPDATE schema_migrations SET checksum = repeat('0', 64) WHERE version = '0001'");

    await expect(migrateUp(client, { isProduction: false })).rejects.toThrow(/checksum drift/i);
  });

  it('reports an unknown commit outcome if the commit acknowledgement is lost', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ch247-migrations-'));
    try {
      writeFileSync(path.join(dir, '0001_local.sql'), 'CREATE TABLE committed_despite_disconnect (id int);');
      const lostAck: DbClient = {
        exec: async (sql) => {
          await client.exec(sql);
          if (sql === 'COMMIT') throw new Error('simulated lost acknowledgement');
        },
        query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => client.query<T>(sql, params),
      };
      await expect(migrateUp(lostAck, { isProduction: false }, dir)).rejects.toThrow(/commit outcome unknown/i);
      expect((await getAppliedMigrations(client)).map((row) => row.version)).toEqual(['0001']);
      expect((await client.query(`SELECT to_regclass('committed_despite_disconnect') AS name`)).rows[0]).toMatchObject({ name: 'committed_despite_disconnect' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses to rewrite unrecognized historical 0048 content', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ch247-migrations-'));
    try {
      const original = readFileSync(path.join(process.cwd(), 'database/migrations/0048_operating_system_logo_assets.sql'), 'utf8');
      writeFileSync(path.join(dir, '0048_operating_system_logo_assets.sql'), original + '\n-- unreviewed alteration\n');
      await expect(migrateUp(client, { isProduction: false }, dir)).rejects.toThrow(/unrecognized historical 0048/i);
      expect(await getAppliedMigrations(client)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls back a failing migration file cleanly (no partial schema left behind)', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ch247-migrations-'));
    writeFileSync(path.join(dir, '0001_ok.sql'), 'CREATE TABLE ok_table (id int primary key);');
    writeFileSync(path.join(dir, '0002_broken.sql'), 'CREATE TABLE broken_table (id int primary key); THIS IS NOT SQL;');

    await expect(migrateUp(client, { isProduction: false }, dir)).rejects.toThrow(/0002_broken\.sql failed/);

    const tables = await client.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    // 0001 committed successfully; 0002's own (broken) DDL must not have partially applied.
    expect(tables.rows.map((r) => r.table_name)).toEqual(expect.arrayContaining(['ok_table']));
    expect(tables.rows.map((r) => r.table_name)).not.toContain('broken_table');

    rmSync(dir, { recursive: true, force: true });
  });
});
