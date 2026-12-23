import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuthState } from '../layout/useAuthState';

/**
 * Client-side route guard for the authenticated application shell (/dashboard, /account, etc.).
 *
 * This is a *convenience* redirect, not the security boundary — consistent with the rest of this
 * app's auth design (see lib/auth.ts): the server independently re-verifies the token on every
 * protected API call (src/lib/require-auth.ts), including rejecting tokens that were explicitly
 * revoked via /api/auth/logout (see database/migrations/0003_create_revoked_tokens.sql). A user
 * with no token stored locally is redirected straight to /login instead of ever rendering a page
 * that would just show "please log in" after an API call fails; a user whose token *looks* present
 * locally but has actually expired or been revoked server-side is caught by apiFetch's centralized
 * 401 handling (lib/api.ts), which clears the local session and lets this guard redirect on the
 * next render.
 *
 * An unverified account goes to /verify-email. Editing the stored flag gains nothing: the first API
 * call is refused with 403 EMAIL_VERIFICATION_REQUIRED, which sets the flag back (lib/api.ts).
 */
export default function RequireAuth() {
  const { token, user } = useAuthState();
  const location = useLocation();

  const from = `${location.pathname}${location.search}${location.hash}`;
  if (!token) {
    return <Navigate to="/login" replace state={{ from }} />;
  }
  if (user?.emailVerified === false) {
    return <Navigate to="/verify-email" replace state={{ from }} />;
  }

  return <Outlet />;
}
