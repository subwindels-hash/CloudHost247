/**
 * Durable email-verification and password-recovery actions.
 *
 * A recovery link is a bearer credential, so its plaintext is deliberately never inserted into
 * Postgres. Each link token is derived as an HMAC of a random action UUID, its purpose, and the
 * application JWT secret. The database persists only SHA-256(token); the outbox keeps the action
 * UUID and derives the link only in memory immediately before calling the configured mail relay.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { Env } from '../config/env';
import type { Queryable } from '../db/types';
import { withTransaction } from '../db/transaction';
import { markAllAuthSessionsRevoked } from '../db/auth-sessions';
import { recordAudit } from '../lib/audit';
import { isUniqueViolation } from './customer-identity-service';
import { recordAuthEvent, updatePasswordHash, type UserRecord } from '../db/users';

const BACKOFF_MINUTES = [1, 5, 15, 60, 240];
const CONFIGURATION_RECHECK_MINUTES = 15;
const CLAIM_LEASE_MINUTES = 5;
const MAX_ISSUES_PER_HOUR = 3;
/** Registering someone else's address repeatedly must not fill their inbox. */
const ACCOUNT_EXISTS_NOTICE_INTERVAL = '1 hour';

export type AuthActionPurpose = 'email_verification' | 'password_reset';

export interface AuthActionAuditContext {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface AuthActionIssueResult {
  issued: boolean;
  rateLimited: boolean;
}

interface ActionConfiguration {
  path: string;
  ttlMinutes: number;
  requestedEvent: 'email_verification_requested' | 'password_reset_requested';
}

function actionConfiguration(purpose: AuthActionPurpose): ActionConfiguration {
  switch (purpose) {
    case 'email_verification':
      return { path: 'verify-email', ttlMinutes: 24 * 60, requestedEvent: 'email_verification_requested' };
    case 'password_reset':
      return { path: 'reset-password', ttlMinutes: 30, requestedEvent: 'password_reset_requested' };
  }
}

/** A domain-separated, high-entropy bearer value which is never persisted in plaintext. */
export function deriveAuthActionToken(jwtSecret: string, purpose: AuthActionPurpose, actionId: string): string {
  return createHmac('sha256', jwtSecret).update(`cloudhost247:auth-action:v1:${purpose}:${actionId}`).digest('base64url');
}

export function hashAuthActionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function actionUrl(appUrl: string, path: string, token?: string): string {
  const base = new URL(appUrl);
  // APP_URL may be mounted under a reverse-proxy path prefix. Preserve that prefix instead of
  // assuming the application is always mounted at '/'.
  base.pathname = `${base.pathname.replace(/\/$/, '')}/${path}`.replace(/\/+/g, '/');
  base.search = token ? new URLSearchParams({ token }).toString() : '';
  base.hash = '';
  return base.toString();
}

function formatUtc(value: string | Date): string {
  const text = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(value));
  return `${text} UTC`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Table-free inline styles only: mail clients strip stylesheets. The name is customer input, so it is escaped. */
function verificationHtml(parts: {
  greeting: string; requirement: string; url: string; expiry: string; deletionNotice: string | null; ignore: string;
}): string {
  const url = escapeHtml(parts.url);
  const paragraph = (text: string, style = '') => `<p style="margin:0 0 16px;${style}">${escapeHtml(text)}</p>`;
  return `<!doctype html><html lang="en"><body style="margin:0;padding:24px;background:#f5f4ef;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#17191d">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e2ded2;border-radius:12px;overflow:hidden">
<div style="background:#17191d;padding:20px 28px;font-size:20px;font-weight:bold;color:#ffffff">Cloud<span style="color:#2fae5b">Host</span>247</div>
<div style="padding:28px">
<h1 style="margin:0 0 16px;font-size:22px">Verify your email address</h1>
${paragraph(parts.greeting)}${paragraph(`Thank you for registering with CloudHost247. ${parts.requirement}`)}
<p style="margin:0 0 20px"><a href="${url}" style="display:inline-block;background:#7a5a12;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:8px">Verify email address</a></p>
<p style="margin:0 0 16px;font-size:14px;word-break:break-all">If the button does not work, copy this link into your browser:<br>${url}</p>
${paragraph(parts.expiry, 'font-size:14px')}${parts.deletionNotice ? paragraph(parts.deletionNotice, 'font-size:14px;font-weight:bold') : ''}${paragraph(parts.ignore, 'font-size:14px;color:#5b5f68')}
</div></div></body></html>`;
}

function emailContent(row: ClaimedAuthEmailRow, env: Pick<Env, 'APP_URL' | 'JWT_SECRET'>): { subject: string; text: string; html?: string } {
  const greeting = row.recipient_name ? `Hello ${row.recipient_name},` : 'Hello,';
  if (row.email_type === 'account_exists' || !row.token_id) {
    const page = (path: string) => actionUrl(env.APP_URL, path);
    return {
      subject: 'You already have a CloudHost247 account',
      text: [
        greeting,
        'Someone asked to use this email address for a CloudHost247 account. It already belongs to your account, so nothing has been created or changed.',
        ...(row.user_status !== 'active'
          ? [`That account is closed or suspended, so signing in will not work. If it was you, contact us here:\n${page('contact')}`]
          : row.user_verified
          ? [`If it was you, sign in here:\n${page('login')}`, `If you have forgotten your password, choose a new one here:\n${page('forgot-password')}`]
          : [
              `If you created this account, it is still waiting for you to verify this address. Request a new link here:\n${page('verify-email')}`,
              `Then sign in. If you do not know the password, choose a new one here:\n${page('forgot-password')}`,
            ]),
        'If it was not you, you can ignore this email. We have not told them that you have an account.',
      ].join('\n\n'),
    };
  }
  const token = deriveAuthActionToken(env.JWT_SECRET, row.email_type, row.token_id);
  const config = actionConfiguration(row.email_type);
  const url = actionUrl(env.APP_URL, config.path, token);

  if (row.email_type === 'email_verification') {
    // Only stated when it is true: an account whose deadline is NULL is never deleted automatically.
    const deletionNotice = row.account_deletion_scheduled_at
      ? `Accounts that are not verified within five days of registration are deleted automatically. This one is due for deletion on ${formatUtc(row.account_deletion_scheduled_at)}.`
      : null;
    const requirement = 'You need to verify your email address before you can open your dashboard.';
    const expiry = 'This link expires in 24 hours and can be used once. You can request a new one from the sign-in page.';
    const ignore = 'If you did not create this account, ignore this email and do not click the link.';
    return {
      subject: 'Verify your CloudHost247 email address',
      text: [greeting, `Thank you for registering with CloudHost247. ${requirement}`, `Verify your email address:\n${url}`, expiry, deletionNotice, ignore]
        .filter(Boolean)
        .join('\n\n'),
      html: verificationHtml({ greeting, requirement, url, expiry, deletionNotice, ignore }),
    };
  }

  return {
    subject: 'Reset your CloudHost247 password',
    text: `${greeting}\n\nWe received a request to reset your CloudHost247 password. Choose a new password here:\n${url}\n\nThis link expires in 30 minutes and can be used once. If you did not request a password reset, you can ignore this email.`,
  };
}

/**
 * Creates one action and its delivery job atomically. Previous unused actions of the same kind
 * become unusable before the new row is added, so at most one email link can be redeemed.
 */
export async function issueAuthAction(
  db: Queryable,
  env: Pick<Env, 'JWT_SECRET'>,
  user: UserRecord,
  purpose: AuthActionPurpose,
  audit: AuthActionAuditContext = {}
): Promise<AuthActionIssueResult> {
  return withTransaction(db, (tx) => issueAuthActionInTransaction(tx, env, user, purpose, audit));
}

/** `issueAuthAction` for a caller that already holds the transaction. */
export async function issueAuthActionInTransaction(
  tx: Queryable,
  env: Pick<Env, 'JWT_SECRET'>,
  user: UserRecord,
  purpose: AuthActionPurpose,
  audit: AuthActionAuditContext = {},
  /**
   * `newEmail`: send the link there, and move the account to that address when it is used.
   * `deliver: false`: count and record the request like any other, but send nothing and leave no
   * usable link. For an address that turned out to belong to another account.
   */
  options: { newEmail?: string | null; deliver?: boolean } = {}
): Promise<AuthActionIssueResult> {
  const config = actionConfiguration(purpose);
  // Serialise issuing per account, so parallel requests cannot each read a count below the limit.
  await tx.query(`SELECT id FROM users WHERE id=$1 FOR UPDATE`, [user.id]);
  const recent = await tx.query<{ count: number | string }>(
    `SELECT count(*)::int AS count
       FROM auth_action_tokens
      WHERE user_id=$1 AND purpose=$2 AND created_at > now() - interval '1 hour'`,
    [user.id, purpose]
  );
  if (Number(recent.rows[0]?.count ?? 0) >= MAX_ISSUES_PER_HOUR) {
    return { issued: false, rateLimited: true };
  }

  // Expire/cancel prior live links before issuing a replacement. `used_at` doubles as the
  // terminal marker; the mail worker sees it and marks its old outbox item CANCELLED.
  await tx.query(
    `UPDATE auth_action_tokens
        SET used_at=now()
      WHERE user_id=$1 AND purpose=$2 AND used_at IS NULL`,
    [user.id, purpose]
  );

  const id = randomUUID();
  const tokenHash = hashAuthActionToken(deriveAuthActionToken(env.JWT_SECRET, purpose, id));
  const inserted = await tx.query<{ expires_at: string }>(
    `INSERT INTO auth_action_tokens (id,user_id,purpose,token_hash,expires_at,new_email,used_at)
     VALUES ($1,$2,$3,$4,now() + ($5 || ' minutes')::interval,$6,CASE WHEN $7 THEN NULL ELSE now() END)
     RETURNING expires_at`,
    [id, user.id, purpose, tokenHash, String(config.ttlMinutes), options.newEmail ?? null, options.deliver !== false]
  );
  if (!inserted.rows[0]) throw new Error('Failed to create account-recovery action');

  if (options.deliver !== false) {
    await tx.query(
      `INSERT INTO auth_email_outbox (
         id,user_id,token_id,email_type,recipient_email,recipient_name,status,attempts,next_attempt_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'PENDING',0,now())`,
      [randomUUID(), user.id, id, purpose, options.newEmail ?? user.email, user.full_name]
    );
  }
  await recordAuthEvent(tx, {
    id: randomUUID(),
    userId: user.id,
    eventType: config.requestedEvent,
    ipAddress: audit.ipAddress ?? null,
    userAgent: audit.userAgent ?? null,
  });
  return { issued: true, rateLimited: false };
}

/**
 * Tells the owner of an address that somebody, probably they themselves, tried to use it for another
 * account. The person who tried is not told. Sent at most once an hour.
 */
export async function queueAccountExistsNotice(db: Queryable, owner: UserRecord): Promise<void> {
  await db.query(
    `INSERT INTO auth_email_outbox (id,user_id,token_id,email_type,recipient_email,recipient_name,status,attempts,next_attempt_at)
     SELECT $1,$2,NULL,'account_exists',$3,$4,'PENDING',0,now()
      WHERE NOT EXISTS (
        SELECT 1 FROM auth_email_outbox
         WHERE user_id=$2 AND email_type='account_exists' AND created_at > now() - $5::interval
      )`,
    [randomUUID(), owner.id, owner.email, owner.full_name, ACCOUNT_EXISTS_NOTICE_INTERVAL]
  );
}

async function consumeAction(
  db: Queryable,
  purpose: AuthActionPurpose,
  token: string
): Promise<string | null> {
  // A SHA-256 digest is performed even for malformed or nonsense tokens. There is no early
  // lookup by user/email, so callers receive the same invalid-link outcome for every failure.
  const hash = hashAuthActionToken(token);
  return withTransaction(db, async (tx) => {
    const claimed = await tx.query<{ user_id: string }>(
      `UPDATE auth_action_tokens
          SET used_at=now()
        WHERE token_hash=$1 AND purpose=$2 AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [hash, purpose]
    );
    return claimed.rows[0]?.user_id ?? null;
  });
}

export async function confirmEmailVerification(
  db: Queryable,
  token: string,
  audit: AuthActionAuditContext = {}
): Promise<boolean> {
  try {
    return await withTransaction(db, (tx) => confirmEmailVerificationInTransaction(tx, token, audit));
  } catch (error) {
    // Somebody else verified the new address first. For this link that is the same as being invalid.
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

async function confirmEmailVerificationInTransaction(tx: Queryable, token: string, audit: AuthActionAuditContext): Promise<boolean> {
  const hash = hashAuthActionToken(token);
  // Lock the account before its token, in the same order as issuing a link and as the cleanup job,
  // so those can wait for each other but never deadlock.
  await tx.query(
    `SELECT id FROM users WHERE id = (SELECT user_id FROM auth_action_tokens WHERE token_hash=$1) FOR UPDATE`,
    [hash]
  );
  // The token must be live, and must have been sent to the address the account has NOW, unless it was
  // issued to move the account to another one. Without the second condition, a link mailed to an old
  // address could verify a new one nobody has proved.
  const claimed = await tx.query<{ user_id: string; new_email: string | null }>(
    `UPDATE auth_action_tokens t
        SET used_at=now()
       FROM auth_email_outbox o, users u
      WHERE t.token_hash=$1 AND t.purpose='email_verification' AND t.used_at IS NULL AND t.expires_at > now()
        AND o.token_id=t.id AND u.id=t.user_id
        AND lower(o.recipient_email)=lower(coalesce(t.new_email,u.email))
        AND (t.new_email IS NULL OR u.email_verified_at IS NULL)
      RETURNING t.user_id,t.new_email`,
    [hash]
  );
  const userId = claimed.rows[0]?.user_id;
  if (!userId) return false;
  const newEmail = claimed.rows[0]?.new_email ?? null;
  // Clearing the deadline is what takes the account out of the cleanup job's reach. If that job
  // deleted the account first, this matches nothing and the link is reported as no longer valid.
  const verified = await tx.query<{ id: string; customer_id: string | null }>(
    `UPDATE users
        SET email=coalesce($2::text,email),auth_session_version=auth_session_version+(CASE WHEN $2::text IS NULL THEN 0 ELSE 1 END),
            email_verified_at=coalesce(email_verified_at,now()),account_deletion_scheduled_at=NULL,updated_at=now()
      WHERE id=$1 AND deleted_at IS NULL
      RETURNING id,customer_id`,
    [userId, newEmail]
  );
  if (!verified.rows[0]) return false;
  if (newEmail) {
    // The old address may belong to a stranger, who could have used a password-reset link sent there.
    // So no other link and no session survives the move; the owner signs in again.
    await markAllAuthSessionsRevoked(tx, { userId, reason: 'email_changed' });
    await tx.query(`UPDATE auth_action_tokens SET used_at=now() WHERE user_id=$1 AND used_at IS NULL`, [userId]);
    await recordAudit(tx, {
      actorId: userId,
      action: 'unverified_email_changed',
      resourceType: 'user',
      resourceId: userId,
      metadata: { customerId: verified.rows[0].customer_id },
    }, audit);
  }
  await recordAuthEvent(tx, {
    id: randomUUID(),
    userId,
    eventType: 'email_verified',
    ipAddress: audit.ipAddress ?? null,
    userAgent: audit.userAgent ?? null,
  });
  return true;
}

export async function completePasswordReset(
  db: Queryable,
  token: string,
  passwordHash: string,
  audit: AuthActionAuditContext = {}
): Promise<boolean> {
  const hash = hashAuthActionToken(token);
  return withTransaction(db, async (tx) => {
    const claimed = await tx.query<{ user_id: string }>(
      `UPDATE auth_action_tokens
          SET used_at=now()
        WHERE token_hash=$1 AND purpose='password_reset' AND used_at IS NULL AND expires_at > now()
        RETURNING user_id`,
      [hash]
    );
    const userId = claimed.rows[0]?.user_id;
    if (!userId) return false;
    const user = await updatePasswordHash(tx, userId, passwordHash);
    if (!user) throw new Error('Password-reset action belongs to a missing user');
    await recordAuthEvent(tx, {
      id: randomUUID(),
      userId,
      eventType: 'password_reset_completed',
      ipAddress: audit.ipAddress ?? null,
      userAgent: audit.userAgent ?? null,
    });
    return true;
  });
}

export interface AuthEmailOutboxDeliveryOptions {
  env: Pick<Env, 'APP_URL' | 'JWT_SECRET'>;
  source?: Pick<NodeJS.ProcessEnv, 'NOTIFICATION_EMAIL_WEBHOOK_URL' | 'NOTIFICATION_EMAIL_WEBHOOK_TOKEN'>;
  limit?: number;
  fetchImpl?: typeof fetch;
}

export interface AuthEmailOutboxDeliveryReport {
  claimed: number;
  delivered: number;
  retrying: number;
  failed: number;
  configurationRequired: number;
  cancelled: number;
}

interface ClaimedAuthEmailRow {
  id: string;
  /** Null exactly when email_type is 'account_exists': that message has no link token. */
  token_id: string | null;
  email_type: AuthActionPurpose | 'account_exists';
  user_verified: boolean;
  user_status: string;
  recipient_email: string;
  recipient_name: string | null;
  account_deletion_scheduled_at: string | null;
  attempts: number;
  max_attempts: number;
  token_hash: string | null;
  token_expires_at: string;
  token_used_at: string | null;
}

function backoffMinutes(attempts: number): number {
  return BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length - 1)] ?? 240;
}

async function rescheduleAuthEmail(
  db: Queryable,
  id: string,
  minutes: number,
  status: 'PENDING' | 'CONFIGURATION_REQUIRED',
  error: string | null
): Promise<void> {
  await db.query(
    `UPDATE auth_email_outbox
        SET status=$2,next_attempt_at=now() + ($3 || ' minutes')::interval,last_error=$4,updated_at=now()
      WHERE id=$1`,
    [id, status, String(minutes), error?.slice(0, 500) ?? null]
  );
}

/**
 * Sends due verification/recovery mail through the already-configured operator webhook. This is
 * intentionally separate from notification_outbox: recovery mail is security-sensitive and has
 * no matching in-app notification row. It never logs or persists the raw link token.
 */
export async function deliverAuthEmailOutbox(
  db: Queryable,
  options: AuthEmailOutboxDeliveryOptions
): Promise<AuthEmailOutboxDeliveryReport> {
  const source = options.source ?? process.env;
  const doFetch = options.fetchImpl ?? fetch;
  const limit = options.limit ?? 25;
  const report: AuthEmailOutboxDeliveryReport = {
    claimed: 0,
    delivered: 0,
    retrying: 0,
    failed: 0,
    configurationRequired: 0,
    cancelled: 0,
  };

  const claimed = await db.query<ClaimedAuthEmailRow>(
    `UPDATE auth_email_outbox o
        SET next_attempt_at=now() + ($2 || ' minutes')::interval,updated_at=now()
       FROM (
         SELECT id FROM auth_email_outbox
          WHERE status IN ('PENDING','CONFIGURATION_REQUIRED') AND next_attempt_at <= now()
          ORDER BY next_attempt_at
          LIMIT $1
          FOR UPDATE SKIP LOCKED
       ) due
      WHERE o.id=due.id
      RETURNING o.id,o.token_id,o.email_type,o.recipient_email,o.recipient_name,o.attempts,o.max_attempts,
        (SELECT account_deletion_scheduled_at FROM users u WHERE u.id=o.user_id) account_deletion_scheduled_at,
        (SELECT email_verified FROM users u WHERE u.id=o.user_id) user_verified,
        (SELECT status FROM users u WHERE u.id=o.user_id) user_status,
        (SELECT token_hash FROM auth_action_tokens t WHERE t.id=o.token_id) token_hash,
        (SELECT expires_at FROM auth_action_tokens t WHERE t.id=o.token_id) token_expires_at,
        (SELECT used_at FROM auth_action_tokens t WHERE t.id=o.token_id) token_used_at`,
    [limit, String(CLAIM_LEASE_MINUTES)]
  );
  report.claimed = claimed.rows.length;

  const url = source.NOTIFICATION_EMAIL_WEBHOOK_URL;
  const webhookToken = source.NOTIFICATION_EMAIL_WEBHOOK_TOKEN;
  for (const row of claimed.rows) {
    // Do not deliver a link already superseded, redeemed, or expired while it waited in the
    // queue. The CANCELLED record is deliberate operator-visible evidence, not a silent delete.
    if (row.token_id && (row.token_used_at || !row.token_expires_at || new Date(row.token_expires_at).getTime() <= Date.now())) {
      await db.query(
        `UPDATE auth_email_outbox SET status='CANCELLED',last_error=$2,updated_at=now() WHERE id=$1`,
        [row.id, 'Authentication action expired, was superseded, or was already consumed']
      );
      report.cancelled += 1;
      continue;
    }
    // A JWT signing-key rotation intentionally invalidates outstanding action links. Do not
    // derive and send a different, non-redeemable token under the new key; retain a visible
    // cancellation record instead.
    if (row.token_id && row.email_type !== 'account_exists'
      && row.token_hash !== hashAuthActionToken(deriveAuthActionToken(options.env.JWT_SECRET, row.email_type, row.token_id))) {
      await db.query(
        `UPDATE auth_email_outbox SET status='CANCELLED',last_error=$2,updated_at=now() WHERE id=$1`,
        [row.id, 'Authentication action was invalidated by signing-key rotation']
      );
      report.cancelled += 1;
      continue;
    }
    if (!url || !webhookToken) {
      await rescheduleAuthEmail(
        db,
        row.id,
        CONFIGURATION_RECHECK_MINUTES,
        'CONFIGURATION_REQUIRED',
        'Email delivery webhook is not configured'
      );
      report.configurationRequired += 1;
      continue;
    }

    const attempts = row.attempts + 1;
    try {
      const content = emailContent(row, options.env);
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${webhookToken}` },
        body: JSON.stringify({
          to: row.recipient_email,
          name: row.recipient_name,
          template: `auth_${row.email_type}`,
          subject: content.subject,
          text: content.text,
          ...(content.html ? { html: content.html } : {}),
        }),
      });
      if (response.ok) {
        await db.query(
          `UPDATE auth_email_outbox
              SET status='DELIVERED',attempts=$2,delivered_at=now(),last_error=NULL,updated_at=now()
            WHERE id=$1`,
          [row.id, attempts]
        );
        report.delivered += 1;
        continue;
      }
      await db.query(`UPDATE auth_email_outbox SET attempts=$2 WHERE id=$1`, [row.id, attempts]);
      if (response.status === 401 || response.status === 403) {
        await rescheduleAuthEmail(
          db,
          row.id,
          CONFIGURATION_RECHECK_MINUTES,
          'CONFIGURATION_REQUIRED',
          `Email webhook rejected our credentials (HTTP ${response.status})`
        );
        report.configurationRequired += 1;
        continue;
      }
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      if (!retryable || attempts >= row.max_attempts) {
        await db.query(
          `UPDATE auth_email_outbox SET status='FAILED',last_error=$2,updated_at=now() WHERE id=$1`,
          [row.id, `Email webhook returned HTTP ${response.status}`]
        );
        report.failed += 1;
        continue;
      }
      await rescheduleAuthEmail(
        db,
        row.id,
        backoffMinutes(attempts),
        'PENDING',
        `Email webhook returned HTTP ${response.status}`
      );
      report.retrying += 1;
    } catch (error) {
      await db.query(`UPDATE auth_email_outbox SET attempts=$2 WHERE id=$1`, [row.id, attempts]);
      const message = error instanceof Error ? error.message : 'Email webhook request failed';
      if (attempts >= row.max_attempts) {
        await db.query(
          `UPDATE auth_email_outbox SET status='FAILED',last_error=$2,updated_at=now() WHERE id=$1`,
          [row.id, message.slice(0, 500)]
        );
        report.failed += 1;
        continue;
      }
      await rescheduleAuthEmail(db, row.id, backoffMinutes(attempts), 'PENDING', message);
      report.retrying += 1;
    }
  }
  return report;
}

/** Kept for focused tests and internal callers that need one generic consumption primitive. */
export const __private__ = { consumeAction, actionUrl, emailContent };
