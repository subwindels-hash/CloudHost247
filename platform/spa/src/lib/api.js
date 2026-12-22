/**
 * API client for the public site.
 *
 * Dependency-free: fetch + a small token store. The same client shape is used by the React SPA
 * (spa/src/lib/api.js) so both frontends talk to the backend identically.
 *
 * Tokens live in localStorage rather than a cookie because the SPA and the Capacitor apps share
 * this code path, and native WebViews do not always give us a usable cookie jar. The trade-off
 * (XSS can read the token) is mitigated by the strict CSP the server sends on every response.
 */

const TOKEN_KEY = 'ch247.accessToken';
const REFRESH_KEY = 'ch247.refreshToken';
const USER_KEY = 'ch247.user';

export const store = {
  get token() {
    try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
  },
  get refreshToken() {
    try { return localStorage.getItem(REFRESH_KEY); } catch { return null; }
  },
  get user() {
    try { return JSON.parse(localStorage.getItem(USER_KEY) || 'null'); } catch { return null; }
  },
  save({ accessToken, refreshToken, user }) {
    try {
      if (accessToken) localStorage.setItem(TOKEN_KEY, accessToken);
      if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    } catch {
      // Private browsing can throw on write; the session simply will not persist.
    }
  },
  clear() {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(REFRESH_KEY);
      localStorage.removeItem(USER_KEY);
    } catch { /* nothing to clear */ }
  },
};

/** Error carrying the API's structured error body. */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * Where the platform API lives. The empty string (the default) means "same origin as the page" —
 * the web deployment, where nothing changes. A Capacitor shell that serves the bundle from local
 * assets is not on the platform's origin, so it must name one: the mobile bootstrap reads it from
 * the Capacitor config (`plugins.CloudHost247.apiOrigin`) and assigns `window.__CH247_API_ORIGIN__`
 * before the app renders; an operator can also override it via `localStorage['ch247.apiOrigin']`.
 *
 * Invalid origins are refused — a wrong base would half-work at best, so the resolver falls back to
 * same-origin and the misconfiguration shows up immediately in testing instead of in production.
 * https is required except for loopback (http://localhost and friends), mirroring the platform's
 * own provider `apiBaseUrl` rule.
 */
export function resolveApiOrigin({ win, storage } = {}) {
  const w = win ?? (typeof window !== 'undefined' ? window : undefined);
  const s = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
  const candidates = [
    w?.__CH247_API_ORIGIN__,
    (() => { try { return s?.getItem?.('ch247.apiOrigin'); } catch { return null; } })(),
  ];
  for (const raw of candidates) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) continue;
    try {
      const parsed = new URL(value);
      const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname);
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) continue;
      return `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '')}`;
    } catch {
      // Not an absolute URL — refuse and keep looking.
    }
  }
  return '';
}

/** Set (or clear, with a falsy value) the runtime API origin override. Returns what will be used. */
export function configureApiOrigin(origin, { win } = {}) {
  const w = win ?? (typeof window !== 'undefined' ? window : undefined);
  if (w) {
    if (origin) w.__CH247_API_ORIGIN__ = origin;
    else delete w.__CH247_API_ORIGIN__;
  }
  return resolveApiOrigin({ win: w });
}

/** Absolute URL for an API path under the resolved origin ('' origin = today's same-origin fetch). */
export function apiUrl(path, options) {
  return `${resolveApiOrigin(options)}${path}`;
}

/**
 * Make a request to the platform API.
 *
 * On a 401 with a stored refresh token it attempts exactly one refresh and retries, so an expired
 * access token does not silently sign the user out mid-session.
 */
export async function api(path, options = {}) {
  const { method = 'GET', body, auth = true, retry = true, headers = {} } = options;

  const finalHeaders = { Accept: 'application/json', ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (auth && store.token) finalHeaders.Authorization = `Bearer ${store.token}`;

  const response = await fetch(apiUrl(path), {
    method,
    headers: finalHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 401 && auth && store.refreshToken && retry) {
    const refreshed = await tryRefresh();
    if (refreshed) return api(path, { ...options, retry: false });
    store.clear();
  }

  if (response.status === 204) return null;

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(response.status, payload.error ?? 'ERROR', payload.message ?? response.statusText, payload.details);
  }
  return payload;
}

async function tryRefresh() {
  try {
    const response = await fetch(apiUrl('/api/v1/auth/refresh'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ refreshToken: store.refreshToken }),
    });
    if (!response.ok) return false;
    const data = await response.json();
    store.save(data);
    return true;
  } catch {
    return false;
  }
}

// --- auth helpers ---------------------------------------------------------

export const authApi = {
  register: (payload) => api('/api/v1/auth/register', { method: 'POST', body: payload, auth: false }),
  login: (payload) => api('/api/v1/auth/login', { method: 'POST', body: payload, auth: false }),
  logout: () => api('/api/v1/auth/logout', { method: 'POST' }),
  me: () => api('/api/v1/auth/me'),
  forgot: (email) => api('/api/v1/auth/password/forgot', { method: 'POST', body: { email }, auth: false }),
  reset: (token, password) => api('/api/v1/auth/password/reset', { method: 'POST', body: { token, password }, auth: false }),
  changePassword: (currentPassword, newPassword) =>
    api('/api/v1/auth/password/change', { method: 'POST', body: { currentPassword, newPassword } }),
  mfaStatus: () => api('/api/v1/auth/mfa/status'),
  mfaEnroll: () => api('/api/v1/auth/mfa/totp/enroll', { method: 'POST', body: {} }),
  mfaConfirm: (code) => api('/api/v1/auth/mfa/totp/confirm', { method: 'POST', body: { code } }),
  mfaDisable: (password) => api('/api/v1/auth/mfa/disable', { method: 'POST', body: { password } }),

  // Passkeys (WebAuthn). The ceremony itself (navigator.credentials) is run by the shared browser
  // helper, public/assets/js/webauthn.js; these methods only carry the options and responses.
  passkeys: () => api('/api/v1/auth/passkeys'),
  passkeyRegisterOptions: (password) => api('/api/v1/auth/passkeys/register/options', { method: 'POST', body: { password } }),
  passkeyRegisterVerify: (challengeId, response, name) => api('/api/v1/auth/passkeys/register/verify', { method: 'POST', body: { challengeId, response, name } }),
  passkeyRename: (id, name) => api(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } }),
  passkeyRemove: (id, password) => api(`/api/v1/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE', body: { password } }),
  passkeyLoginOptions: (email) => api('/api/v1/auth/passkeys/login/options', {
    method: 'POST', body: email ? { email } : {}, auth: false,
  }),
  passkeyLoginVerify: (challengeId, response) => api('/api/v1/auth/passkeys/login/verify', {
    method: 'POST', body: { challengeId, response }, auth: false,
  }),
};

export const catalogApi = {
  all: () => api('/api/v1/catalog', { auth: false }),
  products: (category) => api(`/api/v1/catalog/products${category ? `?category=${encodeURIComponent(category)}` : ''}`, { auth: false }),
  plans: (slug) => api(`/api/v1/catalog/products/${encodeURIComponent(slug)}/plans`, { auth: false }),
};

export const cartApi = {
  /**
   * The caller's open cart. Signed-in callers get their own cart; the server creates one on first
   * request, so this is safe to call on page load.
   */
  get: () => api('/api/v1/cart'),
  addItem: (planSlug, { billingCycle = 'monthly', quantity = 1, domain } = {}) => api('/api/v1/cart/items', {
    method: 'POST',
    body: { planSlug, billingCycle, quantity, ...(domain ? { domain } : {}) },
  }),
  /**
   * PATCH answers `{ cart }` while GET/POST answer the cart itself (the ported original is
   * inconsistent here); unwrap so callers always get a cart.
   */
  updateItem: async (id, quantity) => {
    const res = await api(`/api/v1/cart/items/${encodeURIComponent(id)}`, { method: 'PATCH', body: { quantity } });
    return res?.cart ?? res;
  },
  removeItem: (id) => api(`/api/v1/cart/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Turns the cart into an order + invoice + ledger charge, atomically, server-side. */
  checkout: () => api('/api/v1/orders', { method: 'POST', body: {} }),
};

export const billingApi = {
  invoices: () => api('/api/v1/invoices'),
  invoice: (id) => api(`/api/v1/invoices/${encodeURIComponent(id)}`),
  ledger: () => api('/api/v1/billing/ledger'),
  subscriptions: () => api('/api/v1/billing/subscriptions'),
  cancelSubscription: (id) =>
    api(`/api/v1/billing/subscriptions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  /**
   * Request a plan change. Accepts either the plan's id or its slug: the public catalog is keyed by
   * slug and never publishes plan ids, so a customer client can only name a slug.
   */
  changePlan: (id, { planId, planSlug } = {}) =>
    api(`/api/v1/billing/subscriptions/${encodeURIComponent(id)}/change-plan`, {
      method: 'POST',
      body: planId ? { planId } : { planSlug },
    }),
  paymentMethods: (invoiceId) =>
    api(`/api/v1/billing/invoices/${encodeURIComponent(invoiceId)}/payment-methods`),
  /**
   * Starts a payment for an invoice. Uses POST /payments rather than the invoice-scoped route
   * because only this one answers with the sandbox token (or the manual gateway's instructions)
   * that the pay button needs. Real gateways are refused by the server with a named reason.
   * The invoice-scoped equivalent, which returns the { payment } DTO, is startInvoicePayment.
   */
  startPayment: (invoiceId, gateway) =>
    api('/api/v1/payments', { method: 'POST', body: { invoiceId, gateway } }),
  startInvoicePayment: (invoiceId, gateway) =>
    api(`/api/v1/invoices/${encodeURIComponent(invoiceId)}/payments`, { method: 'POST', body: { gateway } }),
  payments: () => api('/api/v1/payments'),
  payment: (id) => api(`/api/v1/payments/${encodeURIComponent(id)}`),
  /**
   * Sandbox only: completes the simulated provider flow through the genuine webhook receiver, so
   * the invoice is settled by the same code path a real provider would drive.
   */
  completeSandboxPayment: (id) =>
    api(`/api/v1/payments/${encodeURIComponent(id)}/sandbox/complete`, { method: 'POST', body: {} }),
};

export const accountApi = {
  profile: () => api('/api/v1/account/profile'),
  updateProfile: (patch) => api('/api/v1/account/profile', { method: 'PATCH', body: patch }),
  services: () => api('/api/v1/account/services'),
  domains: () => api('/api/v1/account/domains'),
  tickets: () => api('/api/v1/account/tickets'),
  ticket: (id) => api(`/api/v1/account/tickets/${encodeURIComponent(id)}`),
  createTicket: (payload) => api('/api/v1/account/tickets', { method: 'POST', body: payload }),
  reply: (id, body) => api(`/api/v1/account/tickets/${encodeURIComponent(id)}/replies`, { method: 'POST', body: { body } }),
};

/**
 * Staff-side API (the admin console).
 *
 * The server decides who may do what — these methods only carry the request. Role boundaries are
 * asserted in tests/spa-admin.test.js: staff may work the directory, tickets and the passive
 * service/domain records; only admins may delegate into a customer's session; only super_admins may
 * change an account's status or role, and never their own role.
 */
const queryString = (params) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
};

export const aiApi = {
  tasks: (params = {}) => api(`/api/v1/account/ai/tasks${queryString(params)}`),
  task: (id) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}`),
  taskApprove: (id) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}/approve`, { method: 'POST', body: {} }),
  taskReject: (id, note) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}/reject`, { method: 'POST', body: { ...(note ? { note } : {}) } }),
  taskCancel: (id) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  taskExecute: (id) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}/execute`, { method: 'POST', body: {} }),
  taskReconcile: (id) => api(`/api/v1/account/ai/tasks/${encodeURIComponent(id)}/reconcile`, { method: 'POST', body: {} }),
  salesMessage: (payload) => api('/api/v1/account/ai/sales/message', { method: 'POST', body: payload }),
  prepareCheckout: (id) => api(`/api/v1/account/ai/sales/tasks/${encodeURIComponent(id)}/prepare-checkout`, { method: 'POST', body: {} }),
  accountMessage: (payload) => api('/api/v1/account/ai/account/message', { method: 'POST', body: payload }),
  techsupportMessage: (payload) => api('/api/v1/account/ai/techsupport/message', { method: 'POST', body: payload }),
};

export const dnsApi = {
  zones: () => api('/api/v1/dns/zones'),
  zone: (id) => api(`/api/v1/dns/zones/${encodeURIComponent(id)}`),
  createZone: (domain) => api('/api/v1/dns/zones', { method: 'POST', body: { domain } }),
  deleteZone: (id) => api(`/api/v1/dns/zones/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  records: (zoneId) => api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/records`),
  createRecord: (zoneId, payload) =>
    api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/records`, { method: 'POST', body: payload }),
  updateRecord: (zoneId, recordId, patch) =>
    api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/records/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: patch }),
  deleteRecord: (zoneId, recordId) =>
    api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
  exportZone: (zoneId) => api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/export`),
  checkRecord: (zoneId, recordId) =>
    api(`/api/v1/dns/zones/${encodeURIComponent(zoneId)}/records/${encodeURIComponent(recordId)}/check`, { method: 'POST' }),
};

export const cloudflareApi = {
  services: () => api('/api/v1/cloudflare/services'),
  service: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}`),
  sync: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/sync`, { method: 'POST' }),
  activity: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/activity`),
  dns: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dns`),
  createDns: (id, payload) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dns`, { method: 'POST', body: payload }),
  updateDns: (id, recordId, patch) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dns/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: patch }),
  deleteDns: (id, recordId) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dns/${encodeURIComponent(recordId)}`, { method: 'DELETE' }),
  dnssec: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dnssec`),
  dnssecAction: (id, action) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/dnssec/${encodeURIComponent(action)}`, { method: 'POST' }),
  analytics: (id, range = 7) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/analytics?range=${encodeURIComponent(range)}`),
  settings: (id, tab) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/${encodeURIComponent(tab)}`),
  updateSettings: (id, tab, patch) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/${encodeURIComponent(tab)}`, { method: 'PATCH', body: patch }),
  createFirewallRule: (id, payload) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/firewall/rules`, { method: 'POST', body: payload }),
  updateFirewallRule: (id, ruleId, patch) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/firewall/rules/${encodeURIComponent(ruleId)}`, { method: 'PATCH', body: patch }),
  deleteFirewallRule: (id, ruleId) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/firewall/rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' }),
  purge: (id, payload) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/caching/purge`, { method: 'POST', body: payload }),
  plan: (id) => api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/plan`),
  changePlan: (id, payload) =>
    api(`/api/v1/cloudflare/services/${encodeURIComponent(id)}/plan/change`, { method: 'POST', body: payload }),
};

export const marketplaceApi = {
  categories: () => api('/api/v1/marketplace/categories'),
  apps: ({ search, category } = {}) => {
    const params = new URLSearchParams();
    if (search) params.set('search', search);
    if (category) params.set('category', category);
    const qs = params.toString();
    return api(`/api/v1/marketplace/apps${qs ? `?${qs}` : ''}`);
  },
  app: (id) => api(`/api/v1/marketplace/apps/${encodeURIComponent(id)}`),
};

export const appsApi = {
  installations: () => api('/api/v1/app-installations'),
  summary: () => api('/api/v1/app-installations/summary'),
  installation: (id) => api(`/api/v1/app-installations/${encodeURIComponent(id)}`),
  install: (payload) => api('/api/v1/app-installations', { method: 'POST', body: payload }),
  action: (id, action, body) =>
    api(`/api/v1/app-installations/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST', body: body ?? {} }),
  remove: (id) => api(`/api/v1/app-installations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

export const serversApi = {
  list: () => api('/api/v1/servers'),
  server: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}`),
  create: (payload) => api('/api/v1/servers', { method: 'POST', body: payload }),
  update: (id, patch) => api(`/api/v1/servers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  remove: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  power: (id, action) => api(`/api/v1/servers/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST' }),
  resizeOptions: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/resize-options`),
  resize: (id, payload) => api(`/api/v1/servers/${encodeURIComponent(id)}/resize`, { method: 'POST', body: payload }),
  snapshots: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/snapshots`),
  createSnapshot: (id, description) =>
    api(`/api/v1/servers/${encodeURIComponent(id)}/snapshots`, { method: 'POST', body: { description } }),
  deleteSnapshot: (id, snapshotId) =>
    api(`/api/v1/servers/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}`, { method: 'DELETE' }),
  restoreSnapshot: (id, snapshotId) =>
    api(`/api/v1/servers/${encodeURIComponent(id)}/snapshots/${encodeURIComponent(snapshotId)}/restore`, { method: 'POST' }),
  reinstall: (id, osId) => api(`/api/v1/servers/${encodeURIComponent(id)}/reinstall`, { method: 'POST', body: osId ? { osId } : {} }),
  status: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/status`),
  provisioningStatus: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/provisioning-status`),
  logs: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/logs`),
  cancel: (id, reason) => api(`/api/v1/servers/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } }),
  uncancel: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/cancel`, { method: 'DELETE' }),
  console: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/console`, { method: 'POST' }),
  rescueOn: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/rescue`, { method: 'POST' }),
  rescueOff: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/rescue`, { method: 'DELETE' }),
  metrics: (id, limit = 60) => api(`/api/v1/servers/${encodeURIComponent(id)}/metrics?limit=${encodeURIComponent(limit)}`),
  health: (id) => api(`/api/v1/servers/${encodeURIComponent(id)}/health`),
};

export const adminApi = {
  // --- customer directory (staff+) ---
  customers: (params = {}) => api(`/api/v1/admin/customers${queryString(params)}`),
  customer: (id) => api(`/api/v1/admin/customers/${encodeURIComponent(id)}`),

  // --- account integrity (super_admin only) ---
  setCustomerStatus: (id, status) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/status`, { method: 'PATCH', body: { status } }),
  setCustomerRole: (id, role) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/role`, { method: 'PATCH', body: { role } }),

  // --- passive service/domain records (staff+) ---
  createCustomerService: (id, payload) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/services`, { method: 'POST', body: payload }),
  updateCustomerService: (id, recordId, patch) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/services/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: patch }),
  createCustomerDomain: (id, payload) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/domains`, { method: 'POST', body: payload }),
  updateCustomerDomain: (id, recordId, patch) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/domains/${encodeURIComponent(recordId)}`, { method: 'PATCH', body: patch }),

  // --- support sessions: act as the customer, then come back (admin+) ---
  switchToCustomer: (id, reason) =>
    api(`/api/v1/admin/customers/${encodeURIComponent(id)}/switch${queryString({ reason })}`, { method: 'POST', body: {} }),
  supportSessions: () => api('/api/v1/admin/support-sessions'),
  endSupportSession: (id) =>
    api(`/api/v1/admin/support-sessions/${encodeURIComponent(id)}/end`, { method: 'POST', body: {} }),

  // --- ticket queue (staff+) ---
  tickets: (params = {}) => api(`/api/v1/admin/tickets${queryString(params)}`),
  ticket: (id) => api(`/api/v1/admin/tickets/${encodeURIComponent(id)}`),
  replyToTicket: (id, message) =>
    api(`/api/v1/admin/tickets/${encodeURIComponent(id)}/messages`, { method: 'POST', body: { message } }),
  setTicketStatus: (id, status) =>
    api(`/api/v1/admin/tickets/${encodeURIComponent(id)}`, { method: 'PATCH', body: { status } }),

  // --- website content: knowledgebase and blog articles (admin+) ---
  articles: () => api('/api/v1/admin/articles'),
  createArticle: (payload) => api('/api/v1/admin/articles', { method: 'POST', body: payload }),
  updateArticle: (id, patch) =>
    api(`/api/v1/admin/articles/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  deleteArticle: (id) => api(`/api/v1/admin/articles/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // --- platform settings key/value store (reads admin+, writes super_admin) ---
  settings: () => api('/api/v1/admin/settings'),
  saveSetting: (key, value) =>
    api(`/api/v1/admin/settings/${encodeURIComponent(key)}`, { method: 'PUT', body: { value } }),

  // --- staff directory and the catalog ids the service form needs (admin+) ---
  users: () => api('/api/v1/admin/users'),
  catalogProducts: () => api('/api/v1/admin/catalog/products'),
  catalogProduct: (id) => api(`/api/v1/admin/catalog/products/${encodeURIComponent(id)}`),
  createCatalogProduct: (payload) => api('/api/v1/admin/catalog/products', { method: 'POST', body: payload }),
  updateCatalogProduct: (id, payload) => api(`/api/v1/admin/catalog/products/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  createCatalogPlan: (productId, payload) => api(`/api/v1/admin/catalog/products/${encodeURIComponent(productId)}/plans`, { method: 'POST', body: payload }),
  updateCatalogPlan: (id, payload) => api(`/api/v1/admin/catalog/plans/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload }),
  createCatalogPricing: (planId, payload) => api(`/api/v1/admin/catalog/plans/${encodeURIComponent(planId)}/pricing`, { method: 'POST', body: payload }),
  replaceCatalogFeatures: (planId, features) => api(`/api/v1/admin/catalog/plans/${encodeURIComponent(planId)}/features`, { method: 'PUT', body: { features } }),
  servers: () => api('/api/v1/admin/servers'),
  createServer: (payload) => api('/api/v1/admin/servers', { method: 'POST', body: payload }),
  updateServer: (id, patch) => api(`/api/v1/admin/servers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  providers: () => api('/api/v1/admin/providers'),
  createProvider: (payload) => api('/api/v1/admin/providers', { method: 'POST', body: payload }),
  updateProvider: (id, patch) => api(`/api/v1/admin/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  regions: () => api('/api/v1/admin/regions'),
  createRegion: (payload) => api('/api/v1/admin/regions', { method: 'POST', body: payload }),
  serverPlans: () => api('/api/v1/admin/server-plans'),
  createServerPlan: (payload) => api('/api/v1/admin/server-plans', { method: 'POST', body: payload }),
  cloudflareOverview: () => api('/api/v1/admin/cloudflare'),
  cloudflareServices: () => api('/api/v1/admin/cloudflare/services'),
  createCloudflareAccount: (payload) => api('/api/v1/admin/cloudflare/accounts', { method: 'POST', body: payload }),
  testCloudflareAccount: (id) => api(`/api/v1/admin/cloudflare/accounts/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  adminInvoices: (params = {}) => api(`/api/v1/admin/invoices${queryString(params)}`),
  adminInvoice: (id) => api(`/api/v1/admin/invoices/${encodeURIComponent(id)}`),
  adminCancelInvoice: (id, reason) =>
    api(`/api/v1/admin/invoices/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } }),
  adminRefundInvoice: (id, { amount, reason } = {}) =>
    api(`/api/v1/admin/invoices/${encodeURIComponent(id)}/refund`, { method: 'POST', body: { amount, reason } }),
  adminLedger: (params = {}) => api(`/api/v1/admin/billing/ledger${queryString(params)}`),
  adminReconciliation: () => api('/api/v1/admin/billing/reconciliation'),
  adminAiOpsOverview: () => api('/api/v1/admin/ai/agent-ops/overview'),
  adminAiOpsAttention: (params = {}) => api(`/api/v1/admin/ai/agent-ops/attention${queryString(params)}`),
  adminAiAgentTasks: (params = {}) => api(`/api/v1/admin/ai/agent-tasks${queryString(params)}`),
  adminAiAgentTask: (id) => api(`/api/v1/admin/ai/agent-tasks/${encodeURIComponent(id)}`),
  adminSmsProviders: () => api('/api/v1/admin/sms/providers'),
  adminSmsBalance: (id) => api(`/api/v1/admin/sms/providers/${encodeURIComponent(id)}/balance`),
  adminSmsOffers: (id, params = {}) => api(`/api/v1/admin/sms/providers/${encodeURIComponent(id)}/offers${queryString(params)}`),
  adminSmsVerifications: (params = {}) => api(`/api/v1/admin/sms/verifications${queryString(params)}`),
  adminSmsStartVerification: (payload) => api('/api/v1/admin/sms/verifications', { method: 'POST', body: payload }),
  adminSmsVerification: (id) => api(`/api/v1/admin/sms/verifications/${encodeURIComponent(id)}`),
  adminSmsFinishVerification: (id) => api(`/api/v1/admin/sms/verifications/${encodeURIComponent(id)}/finish`, { method: 'POST', body: {} }),
  adminSmsCancelVerification: (id, reason) => api(`/api/v1/admin/sms/verifications/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } }),
  confirmPayment: (id) => api(`/api/v1/admin/payments/${encodeURIComponent(id)}/confirm`, { method: 'POST', body: {} }),
  rejectPayment: (id, reason) =>
    api(`/api/v1/admin/payments/${encodeURIComponent(id)}/reject`, { method: 'POST', body: { reason } }),
  confirmManualPayment: (id) =>
    api(`/api/v1/admin/payments/${encodeURIComponent(id)}/confirm-manual`, { method: 'POST', body: {} }),
  rejectManualPayment: (id, reason) =>
    api(`/api/v1/admin/payments/${encodeURIComponent(id)}/reject-manual`, { method: 'POST', body: { reason } }),
  adminOrders: (params = {}) => api(`/api/v1/admin/orders${queryString(params)}`),
  adminOrder: (id) => api(`/api/v1/admin/orders/${encodeURIComponent(id)}`),
  adminCancelOrder: (id, reason) =>
    api(`/api/v1/admin/orders/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: { reason } }),
  dsOverview: () => api('/api/v1/admin/domain-services/overview'),
  dsProviders: () => api('/api/v1/admin/domain-services/providers'),
  dsCreateProvider: (payload) => api('/api/v1/admin/domain-services/providers', { method: 'POST', body: payload }),
  dsUpdateProvider: (id, patch) =>
    api(`/api/v1/admin/domain-services/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  dsSetProviderCredentials: (id, credentials) =>
    api(`/api/v1/admin/domain-services/providers/${encodeURIComponent(id)}/credentials`, { method: 'PUT', body: { credentials } }),
  dsTestProvider: (id) =>
    api(`/api/v1/admin/domain-services/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  dsExtensions: () => api('/api/v1/admin/domain-services/extensions'),
  dsSyncExtensions: () => api('/api/v1/admin/domain-services/extensions/sync', { method: 'POST', body: {} }),
  dsUpdateExtension: (id, patch) =>
    api(`/api/v1/admin/domain-services/extensions/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  dsRegistrations: (params = {}) => api(`/api/v1/admin/domain-services/registrations${queryString(params)}`),
  dsTransfers: (params = {}) => api(`/api/v1/admin/domain-services/transfers${queryString(params)}`),
  dsRefreshTransfer: (id) =>
    api(`/api/v1/admin/domain-services/transfers/${encodeURIComponent(id)}/refresh`, { method: 'POST', body: {} }),
  dsUpdateTransfer: (id, patch) =>
    api(`/api/v1/admin/domain-services/transfers/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  dsAuctions: () => api('/api/v1/admin/domain-services/auctions'),
  dsAuction: (id) => api(`/api/v1/admin/domain-services/auctions/${encodeURIComponent(id)}`),
  dsCreateAuction: (payload) => api('/api/v1/admin/domain-services/auctions', { method: 'POST', body: payload }),
  dsUpdateAuction: (id, patch) =>
    api(`/api/v1/admin/domain-services/auctions/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  dsAuctionAction: (id, action) =>
    api(`/api/v1/admin/domain-services/auctions/${encodeURIComponent(id)}/${encodeURIComponent(action)}`, { method: 'POST', body: {} }),
  dsClubPlans: () => api('/api/v1/admin/domain-services/club/plans'),
  dsCreateClubPlan: (payload) => api('/api/v1/admin/domain-services/club/plans', { method: 'POST', body: payload }),
  dsUpdateClubPlan: (id, patch) =>
    api(`/api/v1/admin/domain-services/club/plans/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  dsAppraisals: () => api('/api/v1/admin/domain-services/appraisals'),
  dsWhoisLookups: () => api('/api/v1/admin/domain-services/whois-lookups'),
  dsTransactions: () => api('/api/v1/admin/domain-services/transactions'),
  adminAppCategories: () => api('/api/v1/admin/app-categories'),
  adminCreateAppCategory: (payload) => api('/api/v1/admin/app-categories', { method: 'POST', body: payload }),
  adminUpdateAppCategory: (id, patch) =>
    api(`/api/v1/admin/app-categories/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  adminApps: (params = {}) => api(`/api/v1/admin/apps${queryString(params)}`),
  adminCreateApp: (payload) => api('/api/v1/admin/apps', { method: 'POST', body: payload }),
  adminApp: (id) => api(`/api/v1/admin/apps/${encodeURIComponent(id)}`),
  adminUpdateApp: (id, patch) => api(`/api/v1/admin/apps/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  adminAppStatus: (id, status) =>
    api(`/api/v1/admin/apps/${encodeURIComponent(id)}/status`, { method: 'POST', body: { status } }),
  adminAppVersion: (appId, versionId, patch) =>
    api(`/api/v1/admin/apps/${encodeURIComponent(appId)}/versions/${encodeURIComponent(versionId)}`, { method: 'PATCH', body: patch }),
  adminDeleteApp: (id) => api(`/api/v1/admin/apps/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminMarketplaceApps: () => api('/api/v1/admin/marketplace/apps'),
  adminCreateMarketplaceApp: (payload) => api('/api/v1/admin/marketplace/apps', { method: 'POST', body: payload }),
  adminUpdateMarketplaceApp: (id, patch) =>
    api(`/api/v1/admin/marketplace/apps/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  adminDeleteMarketplaceApp: (id) =>
    api(`/api/v1/admin/marketplace/apps/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  adminValidateManifest: (manifestYaml) =>
    api('/api/v1/admin/manifests/validate', { method: 'POST', body: { manifestYaml } }),
  adminImportManifests: () => api('/api/v1/admin/manifests/import', { method: 'POST', body: {} }),
  adminSeedCategories: () => api('/api/v1/admin/manifests/seed-categories', { method: 'POST', body: {} }),
  provisioningJobs: (params = {}) => api(`/api/v1/admin/provisioning/jobs${queryString(params)}`),
  provisioningJob: (id) => api(`/api/v1/admin/provisioning-jobs/${encodeURIComponent(id)}`),
  provisioningMetrics: () => api('/api/v1/admin/provisioning/metrics'),
  runProvisioningWorker: (limit) =>
    api('/api/v1/admin/provisioning/worker/run', { method: 'POST', body: limit ? { limit } : {} }),
  reconcileProvisioning: () => api('/api/v1/admin/provisioning/reconcile', { method: 'POST', body: {} }),
  retryProvisioningJob: (id) =>
    api(`/api/v1/admin/provisioning-jobs/${encodeURIComponent(id)}/retry`, { method: 'POST', body: {} }),
  cancelProvisioningJob: (id) =>
    api(`/api/v1/admin/provisioning-jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  cancelAnyProvisioningJob: (id) =>
    api(`/api/v1/admin/provisioning/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  adminServerHealth: () => api('/api/v1/admin/monitoring/server-health'),
  serverMonitoring: (id) => api(`/api/v1/monitoring/servers/${encodeURIComponent(id)}`),
  deployments: (params = {}) => api(`/api/v1/deployments${queryString(params)}`),
  deployment: (id) => api(`/api/v1/deployments/${encodeURIComponent(id)}`),
  deploymentLogs: (id) => api(`/api/v1/deployments/${encodeURIComponent(id)}/logs`),
  executeDeployment: (id) => api(`/api/v1/deployments/${encodeURIComponent(id)}/execute`, { method: 'POST', body: {} }),
  cancelDeployment: (id) => api(`/api/v1/deployments/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: {} }),
  sweepDeployments: () => api('/api/v1/admin/deployments/sweep', { method: 'POST', body: {} }),
  // --- OS registry, provider image mappings and deployable templates ---
  adminOperatingSystems: () => api('/api/v1/admin/operating-systems'),
  createOperatingSystem: (payload) => api('/api/v1/admin/operating-systems', { method: 'POST', body: payload }),
  updateOperatingSystem: (id, patch) =>
    api(`/api/v1/admin/operating-systems/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  deleteOperatingSystem: (id) =>
    api(`/api/v1/admin/operating-systems/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  osVersions: (osId) => api(`/api/v1/admin/operating-systems/${encodeURIComponent(osId)}/versions`),
  createOsVersion: (osId, payload) =>
    api(`/api/v1/admin/operating-systems/${encodeURIComponent(osId)}/versions`, { method: 'POST', body: payload }),
  updateOsVersion: (id, patch) =>
    api(`/api/v1/admin/operating-system-versions/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  adminOsImages: () => api('/api/v1/admin/os-images'),
  createOsImage: (payload) => api('/api/v1/admin/os-images', { method: 'POST', body: payload }),
  updateOsImage: (id, patch) =>
    api(`/api/v1/admin/os-images/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  testOsImage: (id) =>
    api(`/api/v1/admin/os-images/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} }),
  deleteOsImage: (id) =>
    api(`/api/v1/admin/os-images/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  osImageVerifications: (params = {}) =>
    api(`/api/v1/admin/os-image-verifications${queryString(params)}`),
  revalidateOsImages: (payload) =>
    api('/api/v1/admin/os-images/revalidate', { method: 'POST', body: payload }),
  adminConfigurations: (params = {}) =>
    api(`/api/v1/admin/server-product-configurations${queryString(params)}`),
  createConfiguration: (payload) =>
    api('/api/v1/admin/server-product-configurations', { method: 'POST', body: payload }),
  updateConfiguration: (id, patch) =>
    api(`/api/v1/admin/server-product-configurations/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  providerAdapters: () => api('/api/v1/admin/provider-adapters'),
  // --- AI support + free-tools admin ---
  aiOverview: () => api('/api/v1/admin/ai-support/overview'),
  aiAgents: () => api('/api/v1/admin/ai-support/agents'),
  aiKnowledge: () => api('/api/v1/admin/ai-support/knowledge'),
  aiConversations: (params = {}) =>
    api(`/api/v1/admin/ai-support/conversations${queryString(params)}`),
  aiConversation: (id) => api(`/api/v1/admin/ai-support/conversations/${encodeURIComponent(id)}`),
  aiReply: (id, message) =>
    api(`/api/v1/admin/ai-support/conversations/${encodeURIComponent(id)}/reply`, { method: 'POST', body: { message } }),
  updateAiConversation: (id, patch) =>
    api(`/api/v1/admin/ai-support/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  setAgentPresence: (payload) => api('/api/v1/admin/ai-support/presence', { method: 'PUT', body: payload }),
  newsletterSubscriptions: () => api('/api/v1/admin/newsletter-subscriptions'),
  adminToolReports: () => api('/api/v1/admin/tools/reports'),
  adminToolMonitors: () => api('/api/v1/admin/tools/monitors'),
  deleteToolReport: (id) =>
    api(`/api/v1/admin/tools/reports/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  mrzSettings: () => api('/api/v1/admin/tools/mrz/settings'),
  updateMrzSettings: (patch) => api('/api/v1/admin/tools/mrz/settings', { method: 'PUT', body: patch }),
  // --- security-number policy + per-user oversight (lifecycle metadata only) ---
  snPolicy: () => api('/api/v1/admin/security-number/policy'),
  updateSnPolicy: (patch) => api('/api/v1/admin/security-number/policy', { method: 'PUT', body: patch }),
  userSecurityNumber: (userId) =>
    api(`/api/v1/admin/users/${encodeURIComponent(userId)}/security-number`),
  rotateUserSecurityNumber: (userId) =>
    api(`/api/v1/admin/users/${encodeURIComponent(userId)}/security-number/rotate`, { method: 'POST', body: {} }),
  requireSnReinitialization: (userId) =>
    api(`/api/v1/admin/users/${encodeURIComponent(userId)}/security-number/require-reinitialization`, { method: 'POST', body: {} }),
  // --- audit log (append-only; this client only reads) ---
  auditLogs: (params = {}) => api(`/api/v1/audit-logs${queryString(params)}`),
  adminAuditLogs: (params = {}) => api(`/api/v1/admin/audit-logs${queryString(params)}`),
};

/** Human-readable rendering of an ApiError for form alerts. */
export function describeError(err) {
  if (err instanceof ApiError) {
    if (Array.isArray(err.details) && err.details.length > 0) {
      return err.details.map((d) => `${(d.path ?? []).join('.') || 'request'}: ${d.message}`).join('. ');
    }
    return err.message;
  }
  return err?.message ?? 'Something went wrong, please try again';
}
