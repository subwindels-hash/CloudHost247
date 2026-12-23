-- Migration: 0139_hide_registered_emails.sql
-- Purpose: let registration and the change-address form answer the same way whether or not an email
-- address already has an account (docs/EMAIL_VERIFICATION.md, "Not revealing who has an account").
--
-- Runs inside the migration runner's own transaction — no BEGIN/COMMIT.

-- The person who really owns the address is told by email instead. That message carries no link token.
ALTER TABLE auth_email_outbox ALTER COLUMN token_id DROP NOT NULL;
ALTER TABLE auth_email_outbox DROP CONSTRAINT IF EXISTS auth_email_outbox_type_check;
ALTER TABLE auth_email_outbox ADD CONSTRAINT auth_email_outbox_type_check
  CHECK (email_type IN ('email_verification', 'password_reset', 'account_exists'));
ALTER TABLE auth_email_outbox DROP CONSTRAINT IF EXISTS auth_email_outbox_token_check;
ALTER TABLE auth_email_outbox ADD CONSTRAINT auth_email_outbox_token_check
  CHECK ((token_id IS NULL) = (email_type = 'account_exists'));
CREATE INDEX IF NOT EXISTS auth_email_outbox_account_exists_idx
  ON auth_email_outbox (user_id, created_at DESC) WHERE email_type = 'account_exists';

-- A changed address takes effect when its link is opened, so asking for one that is in use looks no
-- different from asking for one that is free.
ALTER TABLE auth_action_tokens ADD COLUMN IF NOT EXISTS new_email varchar(320) NULL;
ALTER TABLE auth_action_tokens DROP CONSTRAINT IF EXISTS auth_action_tokens_new_email_check;
ALTER TABLE auth_action_tokens ADD CONSTRAINT auth_action_tokens_new_email_check
  CHECK (new_email IS NULL OR purpose = 'email_verification');

-- A real registration makes its username unavailable. One for an address that already has an account
-- must do the same, or the public availability check would tell the two apart.
CREATE TABLE IF NOT EXISTS username_holds (
  username varchar(32) PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  CONSTRAINT username_holds_lowercase_check CHECK (username = lower(username))
);

COMMENT ON COLUMN auth_action_tokens.new_email IS
  'Address the account moves to when this verification link is used. NULL = verifies the current address.';
COMMENT ON TABLE username_holds IS
  'Usernames asked for in registrations that created no account. Holds no link to any person or address.';
