/**
 * Deletes accounts whose email address was never verified, five days after registration
 * (docs/EMAIL_VERIFICATION.md).
 *
 * "Delete" is always a soft delete: the `users` row and its Customer ID stay, so every invoice,
 * payment, ledger, ticket and audit row that references them keeps resolving. What differs is the
 * personal data on the row:
 *   - no business records: identity fields are erased, which also frees the email address and
 *     username so the person can simply register again;
 *   - any business record (RETAINED_RECORDS): identity is kept, because it is part of the record.
 *     A super administrator can restore the account.
 *
 * Safe to run at any frequency, concurrently, and after a crash. Each account is its own
 * transaction: the row is locked, every condition is re-checked on the locked row, and the deletion,
 * token revocation and audit entry commit together. A repeat run no longer matches the row, so it
 * can neither fail nor write a second audit entry.
 */
import type { Queryable } from '../db/types';
import { withTransaction } from '../db/transaction';
import { UNVERIFIED_ACCOUNT_LIFETIME_DAYS } from '../db/users';
import { markAllAuthSessionsRevoked } from '../db/auth-sessions';
import { recordAudit } from '../lib/audit';

/** An address in a reserved TLD (RFC 2606): it can never receive mail or belong to anyone. */
export const ERASED_EMAIL_DOMAIN = 'deleted.invalid';

/**
 * Tables whose rows are financial, contractual or compliance records about a customer. Every table
 * that references `users` with ON DELETE RESTRICT must be here; a test compares this list with the
 * database catalogue. The rest cascade, but still describe something the customer bought or was told.
 */
export const RETAINED_RECORDS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['ai_knowledge_sources', 'approved_by'],
  ['billing_ledger', 'user_id'],
  ['cloudflare_services', 'customer_id'],
  ['domain_appraisals', 'user_id'],
  ['domain_bids', 'user_id'],
  ['domain_broker_assignments', 'assigned_by'],
  ['domain_broker_assignments', 'broker_id'],
  ['domain_broker_cases', 'user_id'],
  ['domain_broker_transfers', 'destination_account'],
  ['domain_club_memberships', 'user_id'],
  ['domain_contacts', 'user_id'],
  ['domain_registrations', 'user_id'],
  ['domain_transactions', 'user_id'],
  ['domain_transfers', 'user_id'],
  ['invoices', 'user_id'],
  ['orders', 'user_id'],
  ['payments', 'user_id'],
  ['revenue_guardian_recovery_cases', 'customer_id'],
  ['servers', 'customer_id'],
  ['customer_domains', 'user_id'],
  ['customer_services', 'user_id'],
  ['licenses', 'customer_id'],
  ['subscriptions', 'customer_id'],
  ['support_tickets', 'user_id'],
  ['whmcs_client_links', 'user_id'],
];

const RETAINED_RECORDS_SQL = `ARRAY_REMOVE(ARRAY[${RETAINED_RECORDS.map(
  ([table, column]) => `CASE WHEN EXISTS (SELECT 1 FROM ${table} r WHERE r.${column} = $1) THEN '${table}' END`
).join(', ')}], NULL)`;

/**
 * The only definition of "may be deleted". `status = 'active'` excludes accounts an administrator
 * has suspended or disabled: that is a security decision in progress, and erasing the account would
 * destroy its evidence. `created_at` is checked as well as the deadline, so a wrongly early deadline
 * can never shorten the five days.
 */
const ELIGIBLE = `email_verified_at IS NULL
  AND deleted_at IS NULL
  AND status = 'active'
  AND deletion_hold_reason IS NULL
  AND account_deletion_scheduled_at <= now()
  AND created_at <= now() - interval '${UNVERIFIED_ACCOUNT_LIFETIME_DAYS} days'`;

export interface UnverifiedCleanupResult {
  deleted: number;
  /** Accounts left for the next run because their transaction failed. */
  failed: number;
}

/** Returns false when the account no longer qualifies, for example because it was just verified. */
export async function deleteUnverifiedAccount(db: Queryable, userId: string): Promise<boolean> {
  return withTransaction(db, async (tx) => {
    const locked = await tx.query<{
      id: string;
      customer_id: string | null;
      role: string;
      created_at: string;
      account_deletion_scheduled_at: string;
    }>(
      `SELECT id, customer_id, role, created_at, account_deletion_scheduled_at
         FROM users WHERE id = $1 AND ${ELIGIBLE} FOR UPDATE`,
      [userId]
    );
    const user = locked.rows[0];
    if (!user) return false;

    const records = await tx.query<{ tables: string[] }>(`SELECT ${RETAINED_RECORDS_SQL} AS tables`, [userId]);
    const retainedRecords = records.rows[0]?.tables ?? [];
    const eraseIdentity = retainedRecords.length === 0;

    await markAllAuthSessionsRevoked(tx, { userId, reason: 'account_deleted' });
    // Links and undelivered mail go with the account (the outbox rows cascade from the tokens).
    await tx.query(`DELETE FROM auth_action_tokens WHERE user_id = $1`, [userId]);
    if (eraseIdentity) await tx.query(`DELETE FROM user_profile_images WHERE user_id = $1`, [userId]);

    await tx.query(
      `UPDATE users
          SET status = 'deleted', deleted_at = now(), deleted_by = NULL, updated_at = now(),
              account_deletion_scheduled_at = NULL,
              auth_session_version = auth_session_version + 1,
              email = CASE WHEN $2 THEN 'deleted+' || id::text || '@${ERASED_EMAIL_DOMAIN}' ELSE email END,
              username = CASE WHEN $2 THEN 'deleted' || left(replace(id::text, '-', ''), 24) ELSE username END,
              full_name = CASE WHEN $2 THEN 'Deleted account' ELSE full_name END,
              phone = CASE WHEN $2 THEN NULL ELSE phone END,
              address_line1 = CASE WHEN $2 THEN NULL ELSE address_line1 END,
              city = CASE WHEN $2 THEN NULL ELSE city END,
              state = CASE WHEN $2 THEN NULL ELSE state END,
              postal_code = CASE WHEN $2 THEN NULL ELSE postal_code END,
              country = CASE WHEN $2 THEN NULL ELSE country END
        WHERE id = $1`,
      [userId, eraseIdentity]
    );
    // Same transaction, so there is never a deletion without its audit entry. No address or name:
    // the audit trail must not become the place where erased personal data lives on.
    await recordAudit(tx, {
      actorId: null,
      action: 'unverified_account_deleted',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        customerId: user.customer_id,
        role: user.role,
        mode: 'soft_delete',
        reason: 'email_not_verified',
        registeredAt: user.created_at,
        deadline: user.account_deletion_scheduled_at,
        identityErased: eraseIdentity,
        retainedRecords,
      },
    });
    return true;
  });
}

export async function deleteExpiredUnverifiedAccounts(
  db: Queryable,
  options: { batchSize?: number; onError?: (userId: string, error: unknown) => void } = {}
): Promise<UnverifiedCleanupResult> {
  const batchSize = options.batchSize ?? 200;
  const result: UnverifiedCleanupResult = { deleted: 0, failed: 0 };
  let after = '00000000-0000-0000-0000-000000000000';
  // Keyset paging on id: an account that fails is passed over, not retried forever in this run.
  for (;;) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM users WHERE id > $1 AND ${ELIGIBLE} ORDER BY id LIMIT $2`,
      [after, batchSize]
    );
    for (const { id } of rows) {
      after = id;
      try {
        if (await deleteUnverifiedAccount(db, id)) result.deleted += 1;
      } catch (error) {
        result.failed += 1;
        options.onError?.(id, error);
      }
    }
    if (rows.length < batchSize) return result;
  }
}

/** See sweepUnverifiedAccounts. Touches a row at most once a day; accounts without a deadline keep none. */
export async function postponeUnverifiedDeadlines(db: Queryable): Promise<void> {
  await db.query(
    `UPDATE users
        SET account_deletion_scheduled_at = now() + ($1 || ' days')::interval
      WHERE email_verified_at IS NULL AND deleted_at IS NULL
        AND account_deletion_scheduled_at < now() + (($1::int - 1) || ' days')::interval`,
    [String(UNVERIFIED_ACCOUNT_LIFETIME_DAYS)]
  );
}
