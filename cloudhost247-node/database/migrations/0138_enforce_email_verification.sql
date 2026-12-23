-- Migration: 0138_enforce_email_verification.sql
-- Purpose: make email verification a condition of account access, and give every account that never
-- verifies a definite, database-owned end date (docs/EMAIL_VERIFICATION.md).
--
-- What is reused rather than duplicated:
--   * `users.email_verified_at` (0059) stays the ONLY authority for "is this address verified".
--     `email_verified` below is GENERATED from it, so the two cannot disagree and nothing can write it.
--   * Verification token hashes and expiries stay in `auth_action_tokens` (0059): SHA-256 only,
--     single-use, with a lifetime unrelated to the account-deletion deadline.
--
-- Rollout safety. The new deadline column defaults to "five days from now". For a new account that is
-- five days from registration, because created_at is written by the same statement. For an account that
-- already exists, it is five days from THIS MIGRATION: measuring from created_at would make every
-- long-standing unverified account overdue on arrival and the first cleanup would remove them all,
-- without anyone having been told verification had become mandatory.
--
-- Runs inside the migration runner's own transaction — no BEGIN/COMMIT.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS email_verified boolean
  GENERATED ALWAYS AS (email_verified_at IS NOT NULL) STORED;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS account_deletion_scheduled_at timestamptz NULL
  DEFAULT (now() + interval '5 days');

-- An approved legal/security hold. While the reason is set, automatic deletion never touches the row.
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_hold_reason text NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_hold_at timestamptz NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deletion_hold_by uuid NULL REFERENCES users (id) ON DELETE SET NULL;

-- No deadline for accounts that are verified, already deleted, or that verified at some point in the
-- past and lost the flag through an approved account recovery. The last group must re-verify to get
-- in, but "never delete an account that has verified its email" applies to them.
UPDATE users u
   SET account_deletion_scheduled_at = NULL
 WHERE u.email_verified_at IS NOT NULL
    OR u.deleted_at IS NOT NULL
    OR EXISTS (SELECT 1 FROM auth_audit_log l WHERE l.user_id = u.id AND l.event_type = 'email_verified');

CREATE INDEX IF NOT EXISTS users_unverified_deletion_due_idx
  ON users (account_deletion_scheduled_at)
  WHERE email_verified_at IS NULL AND deleted_at IS NULL;

-- Deleting an account ends its sessions; the inventory needs a truthful reason for that.
ALTER TABLE auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_revoked_reason_check;
ALTER TABLE auth_sessions ADD CONSTRAINT auth_sessions_revoked_reason_check
  CHECK (revoked_reason IN ('customer_revoked', 'customer_revoked_others', 'logout', 'email_changed', 'account_deleted'));

COMMENT ON COLUMN users.email_verified IS
  'Generated from email_verified_at. Read-only convenience; email_verified_at is the authority.';
COMMENT ON COLUMN users.account_deletion_scheduled_at IS
  'UTC instant after which an account that is still unverified is soft-deleted. NULL = never (verified, or previously verified).';
COMMENT ON COLUMN users.deletion_hold_reason IS
  'Approved legal/security hold. While set, automatic deletion skips the account.';
