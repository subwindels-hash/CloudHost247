/** Accept only local application paths for post-authentication navigation. */
export function safeReturnTo(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, 'https://local.invalid');
    if (url.origin !== 'https://local.invalid' || ['/login', '/register', '/verify-email'].includes(url.pathname)) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

/** Where an account starts after signing in. The API still checks the role on every request. */
export function landingPathFor(role: string): string {
  if (role === 'admin' || role === 'super_admin') return '/admin';
  return '/dashboard';
}

export function authLink(path: '/login' | '/register', destination: string | null): string {
  return destination ? `${path}?next=${encodeURIComponent(destination)}` : path;
}

const AFTER_VERIFICATION_KEY = 'ch247_after_verification';

/** The emailed link opens in a new tab, which has no navigation history to carry the destination. */
export function rememberAfterVerification(destination: string | null): void {
  try {
    if (destination) localStorage.setItem(AFTER_VERIFICATION_KEY, destination);
    else localStorage.removeItem(AFTER_VERIFICATION_KEY);
  } catch {
    // Storage is blocked. The customer lands on the dashboard instead.
  }
}

export function takeAfterVerification(): string | null {
  try {
    const value = localStorage.getItem(AFTER_VERIFICATION_KEY);
    localStorage.removeItem(AFTER_VERIFICATION_KEY);
    return safeReturnTo(value);
  } catch {
    return null;
  }
}
