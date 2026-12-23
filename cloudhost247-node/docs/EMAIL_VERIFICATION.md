# Mandatory email verification and deletion of unverified accounts

Every account must verify its email address before it can be used. This applies to `customer`,
`staff`, `admin` and `super_admin` alike. Accounts that never verify are deleted five days after
registration.

## The lockout

`authenticate()` in `src/lib/require-auth.ts` loads the account row on every request and refuses it
with **403 `EMAIL_VERIFICATION_REQUIRED`** while `users.email_verified_at` is null. `requireRole()`
calls it first, so role checks still apply on top and no role skips verification.

* The decision never uses the JWT, so verifying unlocks existing sessions at once, and losing
  verification (an approved account recovery) locks them at once.
* The error is `{ "error": "EMAIL_VERIFICATION_REQUIRED", "message": … }`. The tools API uses its own
  envelope and reports it as `code`.
* Public pages with optional sign-in treat an unverified caller as a guest (`authenticateOptional`).

Routes that accept an unverified session, by passing `allowUnverified: true`:

| Route | Why |
| --- | --- |
| `GET /api/auth/me` | Lets the page see that the address has been verified |
| `POST /api/auth/logout` | Signing out |
| `POST /api/auth/email-verification/resend` | New link, to the address most recently asked for |
| `POST /api/auth/email-verification/change-email` | Correcting a mistyped address |

A test walks the whole route table and fails if any other route serves an unverified account.

**System accounts.** There are no exempt user accounts. Two callers are not user accounts and never
pass through `authenticate()`: server agents (`/api/v1/agent/*`, signed agent identity) and website
chat visitors (`/api/v1/web-chat/*`, an anonymous visitor token).

**When these pages are reached.** Registering does not sign anybody in, and an account nobody has ever
signed in to cannot be signed in to until its link has been opened (see "Not revealing who has an
account"). The lockout therefore covers accounts that were signed in before, accounts whose
verification was withdrawn, and any session obtained another way.

**Other sign-in methods.** Passkey and MFA sign-in issue the same session and meet the same check.
There is no OAuth sign-in. If one is added, create the account with `emailVerifiedAt` set only after
validating the provider's signed ID token (signature, issuer, audience, nonce) and its
`email_verified` claim. Otherwise leave it out, and the account verifies like any other.

**Support mode.** An administrator cannot switch into an unverified customer's account.

## Data

| Field | Where |
| --- | --- |
| `email_verified_at` | `users`, the only authority |
| `email_verified` | `users`, generated from `email_verified_at`; cannot be written |
| `account_deletion_scheduled_at` | `users`; null means never |
| `deletion_hold_reason`, `_at`, `_by` | `users`; legal or security hold |
| Token hash and expiry | `auth_action_tokens` (existing); SHA-256 only |

## Links

Random, single-use, valid for 24 hours, and stored only as a hash. A new link cancels the previous
one. A link only works while the account still has the address it was sent to, unless it was sent to
move the account to a new one. Each account can request three links an hour; the routes also limit
requests per IP address.

Changing the address requires the password. The account moves when the link sent to the new address is
opened, and not before. Opening it also ends every session and cancels all other links, including
password-reset links, because the old address may belong to somebody else. The deletion date does not
move. A verified address cannot be changed this way.

## Not revealing who has an account

Nobody can find out from the site whether an email address is registered. The person asking always gets
the same answer, and only the owner of the address is told, by email.

| Action | Answer, whether or not the address has an account |
| --- | --- |
| Register | 202 "check your inbox". No session, account details or Security Number |
| Log in before the first link is opened | 401, the same as a wrong password |
| Request another link | 202 with the same message |
| Change address | 202 with the same message, and the same share of the hourly limit |
| Password reset | 202 with the same message |
| Start a passkey login | A challenge. An address without a passkey gets an invented one that stays the same |

What registering an address that already has an account does:

* It creates and changes nothing.
* The owner is sent "You already have a CloudHost247 account", with links to log in, reset the password
  or verify, at most once an hour. It has no sign-in token in it.
* The username asked for becomes unavailable for five days (`username_holds`), because a real
  registration would make it unavailable, and the username check is public.
* The password is hashed before the address is looked up, so the reply takes about as long either way.

Things to know:

* Usernames are public. A taken username is still refused with 409.
* Administrators creating a user are still told when the address is taken.
* The reason an unverified login was refused is in `auth_audit_log` as `email_not_verified`, for support.
* The registration conversion event is recorded by the server only, and only for accounts really created.
  A browser event would reveal which they were.

## Automatic deletion

The worker runs the cleanup hourly (`sweepUnverifiedAccounts`). An account is deleted when **all** of
these are true, checked again under a row lock at the moment of deletion:

* never verified, and not already deleted
* registered at least five full days ago, and past `account_deletion_scheduled_at` (UTC)
* no hold
* status `active`; an account an administrator suspended or disabled is a security matter in progress

An account that verified once and must verify again after a recovery has no deadline and is never
deleted automatically.

**What deletion does.** It is always a soft delete. Sessions and links are revoked, and the row and
its Customer ID remain.

| Account | Identity on the row | Address reusable | Restorable |
| --- | --- | --- | --- |
| No business records | Erased | Yes | No |
| Any record in `RETAINED_RECORDS` (orders, invoices, payments, ledger, services, tickets, …) | Kept | No | Yes, by a super administrator |

Nothing removes the retained rows permanently. That needs your retention policy.

**Audit.** `audit_logs` gets one `unverified_account_deleted` row per account, in the same transaction
as the deletion, without the email address or name. Verification is recorded in `auth_audit_log` as
`email_verification_requested` and `email_verified`. Address changes and holds are in `audit_logs` as
`unverified_email_change_requested`, `unverified_email_changed`, `account_deletion_hold_set` and `account_deletion_hold_released`.

**Holds.** Super administrators only: `PUT /api/v1/admin/users/:id/deletion-hold` with
`{ "reason": "…" }`, and `DELETE` to release it. A hold prevents deletion; it does not give access.

## Before deploying

1. **Configure outbound email first** (`NOTIFICATION_EMAIL_WEBHOOK_URL` and `_TOKEN`). Without it no
   link can be sent, so nobody unverified can get in, administrators included. The relay receives
   `to`, `name`, `template`, `subject`, `text` and, for verification, `html`.
2. **Check that a super administrator is verified** before applying `0138`:
   `SELECT email, role FROM users WHERE email_verified_at IS NULL AND role <> 'customer' AND deleted_at IS NULL;`
3. **Tell existing unverified customers.** They get five days from the migration, not from
   registration. Nothing emails them automatically; they see the notice when they next sign in.

While email is not configured the cleanup deletes nothing and keeps moving deadlines forward, so
switching email on gives everyone at least four days. The worker logs that it is paused.

## Local development

`npm run dev:api` has no mail relay, so it writes each verification or reset message to `.dev-mail/`
and logs the file name.

## Tests

`tests/integration/email-verification-enforcement.test.ts`,
`frontend/tests/unit/verify-email-page.test.tsx` and `frontend/tests/unit/RequireAuth.test.tsx`.

| # | Requirement | # | Requirement |
| --- | --- | --- | --- |
| 1 | No dashboard before verification | 8 | Verified accounts are never deleted |
| 2 | No protected API before verification | 9 | Nothing is deleted before five days |
| 3 | Direct URLs are blocked | 10 | Unverified accounts are deleted after five days |
| 4 | Edited frontend state gains nothing | 11 | Retries cause no errors or duplicate events |
| 5 | Expired links are rejected | 12 | Role restrictions still apply |
| 6 | Used links are rejected | 13 | Other sign-up paths start unverified |
| 7 | Verifying opens the right dashboard | 14 | Existing sessions are locked too |
