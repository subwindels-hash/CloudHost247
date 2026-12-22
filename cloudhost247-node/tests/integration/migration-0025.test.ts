import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PgliteClient } from '../../database/db-client';
import { migrateUp } from '../../database/migrate';

describe('migration 0025: extend auth_audit_log for admin billing events', () => {
  let db: PGlite;
  let client: PgliteClient;

  beforeEach(async () => {
    db = new PGlite();
    client = new PgliteClient(db);
    await migrateUp(client, { isProduction: false });
  });

  afterEach(async () => {
    await db.close();
  });

  it('accepts admin_invoice_refunded and admin_invoice_cancelled in auth_audit_log', async () => {
    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (id, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [randomUUID(), 'staff@example.com', 'hash', 'Staff Admin', 'admin']
    );
    const userId = userRes.rows[0].id;

    // Test admin_invoice_refunded
    await expect(
      client.query(
        `INSERT INTO auth_audit_log (id, user_id, event_type, ip_address, metadata)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), userId, 'admin_invoice_refunded', '127.0.0.1', JSON.stringify({ amount: '50.00' })]
      )
    ).resolves.toBeDefined();

    // Test admin_invoice_cancelled
    await expect(
      client.query(
        `INSERT INTO auth_audit_log (id, user_id, event_type, ip_address, metadata)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), userId, 'admin_invoice_cancelled', '127.0.0.1', JSON.stringify({ reason: 'Abandoned' })]
      )
    ).resolves.toBeDefined();
  });

  it('rejects unrecognized audit event types', async () => {
    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (id, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [randomUUID(), 'staff2@example.com', 'hash', 'Staff Admin', 'admin']
    );
    const userId = userRes.rows[0].id;

    await expect(
      client.query(
        `INSERT INTO auth_audit_log (id, user_id, event_type, ip_address, metadata)
         VALUES ($1, $2, $3, $4, $5)`,
        [randomUUID(), userId, 'unauthorized_random_event', '127.0.0.1', '{}']
      )
    ).rejects.toThrow();
  });

  it('widens orders.payment_status so a partial refund can actually be recorded (regression: the 2026-12-22 prod-mode gap)', async () => {
    // 0016 created payment_status as varchar(16) while its CHECK already allowed the 18-character
    // 'partially_refunded'. Live code (billing-service partial-refund path) writes exactly that
    // value, so without this migration's widening to varchar(20) every production partial refund
    // failed with "value too long". Test/dev databases always applied 0025 and hid this; the widening
    // is pinned here directly so it cannot regress silently. (The audit CHECK half of 0025 is
    // superseded by later supersets in 0059–0119; the widening has no later equivalent.)
    const width = await client.query<{ maxLen: number }>(
      `SELECT character_maximum_length AS "maxLen" FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'payment_status'`
    );
    expect(width.rows[0]!.maxLen).toBe(20);

    const userRes = await client.query<{ id: string }>(
      `INSERT INTO users (id, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [randomUUID(), 'buyer@example.com', 'hash', 'Buyer', 'customer']
    );
    const orderRes = await client.query<{ payment_status: string }>(
      `INSERT INTO orders (id, user_id, subtotal_amount, total_amount, payment_status)
       VALUES ($1, $2, 10.00, 10.00, 'partially_refunded') RETURNING payment_status`,
      [randomUUID(), userRes.rows[0].id]
    );
    expect(orderRes.rows[0]!.payment_status).toBe('partially_refunded');
  });
});
