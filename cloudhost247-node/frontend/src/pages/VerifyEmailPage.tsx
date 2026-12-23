import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import AuthFrame from '../components/AuthFrame';
import { apiFetch } from '../lib/api';
import { clearSession, getToken, setSession, type StoredUser } from '../lib/auth';
import { authLink, landingPathFor, safeReturnTo, takeAfterVerification } from '../lib/return-to';
import { usePageMeta } from '../lib/usePageMeta';
import { useAuthState } from '../layout/useAuthState';

/** How often the page asks whether the link was opened, possibly on another device. */
const POLL_MS = 10_000;
/** Long enough to read the confirmation before the dashboard replaces it. */
const REDIRECT_MS = 2_500;

type Me = StoredUser & { accountDeletionScheduledAt?: string | null };
type Message = { kind: 'ok' | 'error'; text: string } | null;

/** Asks the server, never local state, and records its answer so the route guard agrees with it. */
async function refreshSession(): Promise<Me | null> {
  if (!getToken()) return null;
  const { user } = await apiFetch<{ user: Me }>('/api/auth/me');
  const token = getToken();
  if (token) {
    setSession(token, {
      id: user.id, email: user.email, fullName: user.fullName, role: user.role, emailVerified: user.emailVerified,
    });
  }
  return user;
}

function StatusMessage({ message }: { message: Message }) {
  if (!message) return null;
  return (
    <p role={message.kind === 'error' ? 'alert' : 'status'} className={message.kind === 'ok' ? 'ch247-status-ok' : 'ch247-status-error'}>
      {message.text}
    </p>
  );
}

/**
 * Two jobs on one address: redeeming an emailed link (`?token=`), and the page an unverified account
 * is held on. The hold itself is enforced by the API (src/lib/require-auth.ts answers 403
 * EMAIL_VERIFICATION_REQUIRED); this page only explains it.
 */
export default function VerifyEmailPage() {
  usePageMeta('Verify Your Email Address', 'Confirm ownership of your CloudHost247 email address.');
  const location = useLocation();
  const { token: session, user } = useAuthState();
  const linkToken = useMemo(() => new URLSearchParams(location.search).get('token') ?? '', [location.search]);
  const returnTo =
    safeReturnTo((location.state as { from?: string } | null)?.from) ??
    safeReturnTo(new URLSearchParams(location.search).get('next'));
  const [verified, setVerified] = useState(false);
  const onVerified = useCallback(() => setVerified(true), []);

  if (verified && user) return <Verified destination={returnTo ?? landingPathFor(user.role)} />;
  if (linkToken) return <ConfirmLink token={linkToken} onVerified={onVerified} />;
  if (session) return <VerificationRequired email={user?.email} onVerified={onVerified} />;
  const state = location.state as { email?: string; message?: string } | null;
  return <CheckInbox registeredEmail={state?.email} notice={state?.message} returnTo={returnTo} />;
}

/**
 * Signed out: right after registering, or following "Verify your email address" from the login page.
 * It must not say whether the address has an account, so it only repeats what the server answered.
 */
function CheckInbox({ registeredEmail, notice, returnTo }: { registeredEmail?: string; notice?: string; returnTo: string | null }) {
  const [email, setEmail] = useState(registeredEmail ?? '');
  const [message, setMessage] = useState<Message>(null);
  const [busy, setBusy] = useState(false);

  async function resend(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const result = await apiFetch<{ message: string }>('/api/auth/email-verification/resend', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim() }),
      });
      setMessage({ kind: 'ok', text: result.message });
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Could not send a new verification email.' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthFrame
      title="Verify Your Email Address"
      lede={registeredEmail && notice ? notice : 'Open the verification link we emailed you. If it has expired or has not arrived, request a new one here.'}
    >
      {registeredEmail && (
        <>
          <p>
            We wrote to <strong style={{ overflowWrap: 'anywhere' }}>{registeredEmail}</strong>. Open the link in that
            email, then log in to unlock your dashboard. Check your spam folder if it has not arrived.
          </p>
          <p>
            <strong>Your account will be automatically deleted if your email address is not verified within five days of registration.</strong>
          </p>
        </>
      )}
      <StatusMessage message={message} />
      <form className="ch247-form ch247-form--auth" onSubmit={resend}>
        {!registeredEmail && (
          <div className="ch247-field">
            <label className="ch247-field-label" htmlFor="verify-email">Email address</label>
            <input id="verify-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" autoCapitalize="none" spellCheck={false} required />
          </div>
        )}
        <button type="submit" disabled={busy}>{busy ? 'Sending…' : 'Resend Verification Email'}</button>
      </form>
      <div className="ch247-auth__links">
        <Link to={authLink('/login', returnTo)}>Log in</Link>
        <Link to={authLink('/register', returnTo)}>{registeredEmail ? 'Change Email Address' : 'Create an account'}</Link>
      </div>
    </AuthFrame>
  );
}

function Verified({ destination }: { destination: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    const timer = setTimeout(() => navigate(destination, { replace: true }), REDIRECT_MS);
    return () => clearTimeout(timer);
  }, [destination, navigate]);
  return (
    <AuthFrame title="Email address verified" lede="Your account is unlocked. We are taking you to your dashboard.">
      <p role="status" className="ch247-status-ok">Your email address has been verified.</p>
      <Link className="ch247-button" to={destination} replace>Go to your dashboard</Link>
    </AuthFrame>
  );
}

/** The verification request stays user-initiated: opening a mail-scanner URL cannot consume the
 * one-time credential before the customer consciously confirms it. */
function ConfirmLink({ token, onVerified }: { token: string; onVerified: () => void }) {
  const navigate = useNavigate();
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  async function verify() {
    setSubmitting(true);
    setMessage(null);
    try {
      const result = await apiFetch<{ message: string }>('/api/auth/email-verification/confirm', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
      // The link may have been opened where nobody, or somebody else, is signed in.
      const me = await refreshSession().catch(() => null);
      if (me?.emailVerified) {
        onVerified();
        return;
      }
      // Remove the one-time bearer credential from browser history after it is consumed.
      navigate('/login', { replace: true, state: { recoveryMessage: `${result.message} Log in to open your dashboard.`, from: takeAfterVerification() } });
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Could not verify this email address.' });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthFrame
      title="Verify Your Email Address"
      lede="Confirm that this email address belongs to you. This unlocks your dashboard."
      points={['The link works once', 'It expires 24 hours after it was sent']}
    >
      <StatusMessage message={message} />
      <button type="button" className="ch247-button" onClick={verify} disabled={submitting}>
        {submitting ? 'Verifying…' : 'Verify email address'}
      </button>
      <div className="ch247-auth__links">
        {/* Without the token this is the page that can send a new link. */}
        <Link to="/verify-email">Request a new link</Link>
        <Link to="/login">Back to login</Link>
      </div>
    </AuthFrame>
  );
}

function VerificationRequired({ email, onVerified }: { email?: string; onVerified: () => void }) {
  const [deadline, setDeadline] = useState<string | null | undefined>(undefined);
  const [message, setMessage] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const [newEmail, setNewEmail] = useState('');
  const [password, setPassword] = useState('');

  const check = useCallback(async () => {
    const me = await refreshSession().catch(() => null);
    if (me?.emailVerified) onVerified();
    else if (me) setDeadline(me.accountDeletionScheduledAt ?? null);
  }, [onVerified]);

  useEffect(() => {
    void check();
    const timer = setInterval(() => { if (!document.hidden) void check(); }, POLL_MS);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', check);
    };
  }, [check]);

  async function run(action: () => Promise<string>, fallback: string) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ kind: 'ok', text: await action() });
    } catch (err) {
      setMessage({ kind: 'error', text: err instanceof Error ? err.message : fallback });
    } finally {
      setBusy(false);
    }
  }

  const resend = () => run(async () => {
    const result = await apiFetch<{ message: string; alreadyVerified: boolean }>('/api/auth/email-verification/resend', { method: 'POST', body: '{}' });
    if (result.alreadyVerified) await check();
    return result.message;
  }, 'Could not send a new verification email.');

  const changeEmail = (event: FormEvent) => {
    event.preventDefault();
    return run(async () => {
      const result = await apiFetch<{ message: string }>('/api/auth/email-verification/change-email', {
        method: 'POST',
        body: JSON.stringify({ email: newEmail.trim(), password }),
      });
      setChanging(false);
      setNewEmail('');
      setPassword('');
      return result.message;
    }, 'Could not change the email address.');
  };

  async function signOut() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // The local session is cleared either way.
    }
    clearSession();
  }

  return (
    <AuthFrame
      title="Verify Your Email Address"
      lede="Your account has been created successfully, but your email address has not yet been verified. Please check your inbox and click the verification link to unlock your dashboard."
    >
      {/* An account that was verified before and has to verify again is never deleted, so it is not told that it will be. */}
      {deadline !== null && (
        <p>
          <strong>Your account will be automatically deleted if your email address is not verified within five days of registration.</strong>
          {deadline && ` Verify by ${new Date(deadline).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })}.`}
        </p>
      )}
      {email && <p>This account uses <strong style={{ overflowWrap: 'anywhere' }}>{email}</strong>. Check your spam folder if the link has not arrived.</p>}
      <StatusMessage message={message} />
      {changing ? (
        <form className="ch247-form ch247-form--auth" onSubmit={changeEmail}>
          <div className="ch247-field">
            <label className="ch247-field-label" htmlFor="verify-new-email">New email address</label>
            <input id="verify-new-email" type="email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} autoComplete="email" autoCapitalize="none" spellCheck={false} required autoFocus />
          </div>
          <div className="ch247-field">
            <label className="ch247-field-label" htmlFor="verify-password">Current password</label>
            <input id="verify-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
          </div>
          <button type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send a link to this address'}</button>
          <button type="button" className="ch247-button ch247-button--outline" onClick={() => setChanging(false)} disabled={busy}>Cancel</button>
        </form>
      ) : (
        <div className="ch247-actions">
          <button type="button" className="ch247-button" onClick={resend} disabled={busy}>
            {busy ? 'Sending…' : 'Resend Verification Email'}
          </button>
          <button type="button" className="ch247-button ch247-button--outline" onClick={() => { setMessage(null); setChanging(true); }} disabled={busy}>
            Change Email Address
          </button>
        </div>
      )}
      <div className="ch247-actions" style={{ marginTop: 12 }}>
        <button type="button" className="ch247-button ch247-button--outline" onClick={signOut}>Sign Out</button>
      </div>
    </AuthFrame>
  );
}
