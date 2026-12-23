/** Verification mail for an account that has not verified yet, including to a corrected address. */
import type { Env } from '../config/env';
import type { Queryable } from '../db/types';
import { withTransaction } from '../db/transaction';
import { findUserByEmail, findUserById, type UserRecord } from '../db/users';
import { recordAudit, type AuditContext } from '../lib/audit';
import { ConflictError, TooManyRequestsError } from '../lib/errors';
import { issueAuthActionInTransaction, queueAccountExistsNotice, type AuthActionIssueResult } from './auth-recovery-service';

/**
 * Sends a verification link to `email`. If that is not the account's own address, the account moves to
 * it when the link is opened and not before, so an address that is already in use can be answered
 * exactly like a free one: same reply, same effect on this account, same share of the hourly limit.
 * Its owner gets an email instead.
 */
async function sendLink(tx: Queryable, env: Pick<Env, 'JWT_SECRET'>, user: UserRecord, email: string, audit: AuditContext): Promise<AuthActionIssueResult> {
  const owner = await findUserByEmail(tx, email);
  const isOwn = owner?.id === user.id;
  const taken = Boolean(owner) && !isOwn;
  const issued = await issueAuthActionInTransaction(tx, env, user, 'email_verification', audit, {
    newEmail: isOwn ? null : email,
    deliver: !taken,
  });
  if (issued.issued && taken) await queueAccountExistsNotice(tx, owner!);
  return issued;
}

/** The caller must already have checked the password. The deletion deadline does not move. */
export async function requestUnverifiedEmailChange(
  db: Queryable, env: Pick<Env, 'JWT_SECRET'>, userId: string, email: string, audit: AuditContext
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const user = await findUserById(tx, userId);
    if (!user || user.email_verified_at) throw new ConflictError('This email address is already verified');
    if (!(await sendLink(tx, env, user, email, audit)).issued) {
      throw new TooManyRequestsError('Too many verification emails were requested. Please wait an hour and try again.');
    }
    await recordAudit(tx, {
      actorId: user.id,
      action: 'unverified_email_change_requested',
      resourceType: 'user',
      resourceId: user.id,
      metadata: { customerId: user.customer_id },
    }, audit);
  });
}

/** Another link, to the address most recently asked for: the account's own, or a pending new one. */
export async function resendVerification(
  db: Queryable, env: Pick<Env, 'JWT_SECRET'>, user: UserRecord, audit: AuditContext
): Promise<AuthActionIssueResult> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.query<{ new_email: string | null }>(
      `SELECT new_email FROM auth_action_tokens WHERE user_id = $1 AND purpose = 'email_verification'
        ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );
    return sendLink(tx, env, user, rows[0]?.new_email ?? user.email, audit);
  });
}
