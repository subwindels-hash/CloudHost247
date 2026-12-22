# CloudHost247 Node Platform — Phase Status Ledger

Single source of truth for "what has actually been verified" vs. "what has only been built and
locally/CI tested." Update this file at the end of every phase. Do not describe any phase as
"deployment-ready" or "production-ready" anywhere (chat, PRs, commit messages) unless this ledger
says the corresponding deployment gate is CLOSED with evidence.

> **Deployment target changed (2026-11-15/16).** CloudHost247 deploys **only** on a dedicated
> **Ubuntu 24.04 LTS VPS** (Nginx 1.24 + PHP 8.2-FPM + MySQL 8.0 + PostgreSQL 16 + Node 22 under
> systemd) — see [`VPS_DEPLOYMENT.md`](VPS_DEPLOYMENT.md). The shared-hosting/Passenger target and
> its runbook (`docs/CPANEL_DEPLOYMENT.md`) were removed from the tree, so every historical entry
> below that says "cPanel staging" describes **that retired target** and reads today as "the
> deployment-host staging gate", which is still **BLOCKED / NOT PERFORMED** (no VPS was available).
> The gate's checklist now lives in `docs/VPS_DEPLOYMENT.md` Appendix C, and the stack is proven
> offline by `infrastructure/vps/tests/`. Where cPanel appears as a *control panel we integrate
> with and sell* (adapters, WHM/UAPI, `cpanel_smtp`, `/hosting/cpanel`), that is product scope and
> is unchanged.

---

## ⚠️ GOVERNANCE NOTICE — Phase Status & Formal Acceptance Ledger

**Status: Phase 5A ACCEPTED · Phase 5B ACCEPTED (B1–B4; B5 separately recorded) · Phase 5C ACCEPTED · Phase 5D ACCEPTED (Dev Milestone) · Phase 5E VERIFIED · Phase 5F VERIFIED · Phase 5G VERIFIED**

The locked Phase 5 cadence requires explicit user review and formal acceptance at the end of every
sub-phase before the next one begins.

| Phase | Milestone / Verification Commit | Formal Status | Scope & Boundary Record |
| --- | --- | --- | --- |
| 5A — Commerce foundation | `3033349a3498a90c5a52dc76dc6d20f2d6fe4bf2` | **ACCEPTED** (2026-09-29) | Cart, orders, order items, server pricing snapshots. Zero payment routes. |
| 5B — Billing foundation | `9361062e40e36aa73d8a257e96b0dcd6707d4ce0` | **ACCEPTED** (2026-09-29) | Invoices, append-only billing ledger, payment schema. Invariants B1–B4 authorized scope. B5 separately recorded as additional defense-in-depth control. Migration 0023 prepared/tested — NOT EXECUTED IN PRODUCTION. |
| 5C — Payment integration | `c2d308679eec5e8315c7f08325a6c57ce94b2c41` | **ACCEPTED** (2026-09-29) | Manual offline payment flow & sandbox abstraction. Server-authoritative amounts, staff-only confirmation, atomic transitions (1 transition, 1 ledger entry), deterministic 409 conflicts, 39/39 auth probe, 49/49 invariant sweep. External webhooks remain FROZEN. |
| 5D — Webhooks & Ingestion Pipeline | `ec3950395891cc5293e40a86e84a373afc6d4904` | **ACCEPTED** (2026-09-29) | Development milestone accepted. Production frozen. Cryptographic webhook verification, DNS anti-SSRF, replay defenses, lease takeover crash recovery, raw-body verification. |
| 5E — Customer Billing Portal | `48d131b5c09bfa471df5d24edc110bdfd971571d` | **VERIFIED** (2026-09-29) | Customer invoice list (`/invoices`), invoice detail + line items + payment history (`/invoices/:id`), printable receipt `@media print`, interactive payment modal (`PaymentModal.tsx`), customer ledger & balance dashboard (`/billing`). |
| 5F — Admin Billing Management | `a5c0ce8` | **VERIFIED** (2026-09-29) | Staff invoice management (`/admin/invoices`, `/admin/invoices/:id`), authorized refund workflow with append-only ledger entries & balance capping, unpaid invoice cancellation, global audit ledger (`/admin/ledger`), Migration 0025. |
| 5G — End-to-End Reconciliation | `arena/01a0eb6e-cloudhost247` | **VERIFIED** (2026-09-29) | Automated financial reconciliation engine (`reconciliation-service.ts`), staff reconciliation API (`GET /api/v1/admin/billing/reconciliation`), multi-gateway E2E lifecycle suite, comprehensive platform verification. |

### Standing restrictions until the user explicitly lifts them

- **Migrations 0023, 0024, 0025, and 0041 — quarantine lifted 2026-12-22** (owner-directed
  frozen-set review; see §Frozen-set review below for the per-migration evidence). They were
  prepared-and-tested-only artifacts held back by `QUARANTINED_MIGRATIONS` in
  `cloudhost247-node/database/migrate.ts`; that map is now empty, so a confirmed production
  `migrate up` applies the full chain instead of refusing at 0040. Lifting the quarantine
  executes nothing by itself: production runs still require explicit confirmation (`--yes`)
  after a verified backup, no production database was touched by the review, and taking the
  webhook pipeline live against a real database and real gateways still follows
  `docs/WEBHOOK_PIPELINE_UNFREEZE_RUNBOOK.md`. The enforcement machinery (skip/report,
  whole-run refusal before any DDL when a dependent is pending, per-run `AUTHORIZED_MIGRATIONS`,
  `migrate status` marking) is retained and pinned by
  `tests/integration/migration-quarantine.test.ts` for any future hold.
- **Production Safety**: Zero production financial records modified. Zero deployment executed.
- **PR #12 (`subwindels-hash/CloudHost247#12`)**: **CLOSED and unmerged** (verified 2026-12-22 via `gh pr view 12`: state CLOSED, `mergedAt: null` — it addressed a Phase 5A add-to-cart 500; the earlier "remains OPEN" wording here was stale).
- **Historical Integrity**: Current state is preserved: no history rewrite, no force-push, no whole-PR revert.

### Formal Acceptance Summary

| Phase | Acceptance Status | Scope Accepted | Verification Evidence |
| --- | --- | --- | --- |
| 5A | **ACCEPTED** | Cart management, order creation, order items, price snapshots, integer-cent money arithmetic. | 193/193 tests at isolated milestone; 251/251 at remote `main`. Remediated quantity cap 500 (`8806b9d`) & negative money (`d0afa16`). |
| 5B | **ACCEPTED** | Invoices issued atomically at checkout, append-only `billing_ledger` enforced by DB trigger, `payments` schema. Invariants **B1–B4** accepted as originally authorized scope. | DB-level enforcement, application enforcement, direct SQL tests, concurrency tests, populated-schema tests, rollback testing, migration integrity evidence. Full suite 35/35 files, 310/310 tests. |
| 5C | **ACCEPTED** | Manual/offline flow, sandbox gateway abstraction, server-authoritative amounts, customer cannot mark paid, staff-only confirmation, atomic payment confirmation (1 transition, 1 ledger entry), deterministic replay/conflict handling, audit trail actor attribution. | 22/22 payment API integration tests, 39/39 HTTP auth probes, 49/49 financial invariant sweep, deterministic forced-interleaving proof, 6x5 concurrency burst tests. |
| B5 | **Separately Recorded** | **B5 — Additional identified financial invariant / defense-in-depth control — implemented and verified, but added after the original B1–B4 authorization.** (Invoice `user_id`, `currency`, `total_amount` must agree with parent order). | Implemented and verified in `d01aa67` & `migration-0023.test.ts`. Preserved in codebase and tests. |

### Migration 0023 Status
- **Artifact**: `cloudhost247-node/database/migrations/0023_enforce_billing_invariants.sql` (SHA-256: `7a98a4a758686db2c15d8043da5381dbdb9c835d8934a4c4591efa8a66b2fe3d`).
- **Status**: quarantine **lifted 2026-12-22** (frozen-set review, below) — the artifact now applies on a confirmed production run like any other migration. It has still **not been executed against any production database**; that remains an operator action gated by `--yes`, a verified backup, and the §7 pre-flight sweep in `recovery/check-production-state.sql`.

### Staging & Verification Limitations
- **cPanel Staging**: **BLOCKED / NOT PERFORMED** (no cPanel environment or credentials available).
- **Visual / Browser Tests**: **NOT PERFORMED** (headless browser binaries unavailable in sandbox; frontend tested via jsdom / Testing Library unit suites).
- **Production Database**: **READ-ONLY INSPECTION ONLY** (Sections 5 and 6 of `check-production-state.sql` returned zero rows; no production data altered).

---

## Phase 1 — Node app foundation

- **Source/local/CI verification:** PASSED.
  - Commit `3523035c5817b857eb2917c188db2452bebab35a` on `arena/01a0e82a-cloudhost247`.
  - Clean `git clone` + `npm ci` + `npm run typecheck` (server & frontend) + `npm run build` +
    `npx vitest run` → 40/40 tests passing.
  - End-to-end auth/migration/rate-limit/SPA-fallback flow verified against a local
    Postgres-wire-protocol test database (PGlite), not a real cPanel/Postgres host.
  - `git diff` against base commit confirms zero WHMCS/PHP files modified.
- **cPanel staging verification: BLOCKED — NOT PERFORMED.**
  - Reason: no staging host matching the deployment target, credentials, or connector has been
    available to this work at any point. (The target at the time of writing was shared
    cPanel/Passenger hosting; it is now an Ubuntu 24.04 VPS and the gate is unchanged.)
  - Full detail and the go-live checklist: `docs/VPS_DEPLOYMENT.md`, "Status of this
    document" note and Appendix C. All items unchecked on a live host.
  - **Explicit decision on record:** the project owner was told this exact blocker in plain terms
    and chose to let Phase 2 proceed in parallel rather than pause on it, with the explicit
    condition that no "cPanel-ready"/"production-ready" claim is made until the real deployment-host
    run happens. This is a deliberate, informed exception — not a skipped step.
  - **Action required before production use:** deploy the latest reviewed commit
    to a real disposable **Ubuntu 24.04 VPS** and complete every item in
    `docs/VPS_DEPLOYMENT.md` Appendix C, then update this ledger with real evidence (versions,
    logs, route-test results) before that claim is made anywhere.

## Phase 2 — Public website + shared application shell

- **Scope (explicitly agreed with the project owner):** shared layout shell (header/nav/footer,
  brand design tokens) applied to every route, plus a handful of core public pages (`/about`,
  `/hosting/cpanel`, `/legal/privacy-policy`) — not full content parity with the ~40-page existing
  WHMCS marketing site, and not billing/payments/provisioning.
- **Source/local/CI verification:** PASSED.
  - `frontend/src/layout/` (Header, Footer, Layout, useAuthState) + `frontend/src/lib/auth.ts`:
    shared shell wraps every route; header nav adapts to logged-in/out state.
  - New pages: `HomePage` (real hero copy), `AboutPage`, `HostingCpanelPage`,
    `LegalPage`/`PrivacyPolicyPage` (generic placeholder pattern).
  - `npm run typecheck` (server & frontend), `npm run build`, `npx vitest run` → all green
    (43/43 tests, up from 40 — added 3 cases to `tests/unit/spa-routing.test.ts` covering the new
    public routes through the real SPA-fallback mechanism, no server changes needed to add them).
  - Manual smoke test against the built app (background server, DB intentionally unreachable):
    `/`, `/about`, `/hosting/cpanel`, `/legal/privacy-policy`, `/login`, `/register`, `/dashboard`
    all returned `200`; CSS/JS bundle assets served correctly.
- **Content honesty decisions made this phase:** reused the *real* CloudHost247 brand tokens/hero copy from
  `modules/addons/cloudhost247_theme/lib/ThemeRepository.php`; did **not** reuse the Lorem
  Ipsum/fabricated team-bio content from the legacy purchased WHMCS theme
  (`templates/cloudhost247_legacy/aboutus.tpl`); did **not** invent hosting plan prices (the real
  catalog is DB-driven in WHMCS and not yet connected to this app); did **not** fabricate legal
  policy text for the Privacy Policy placeholder route.
- **cPanel staging verification: still BLOCKED** — inherits the same open gate as Phase 1 (same
  reason: no cPanel environment/credentials available). Does not need to be re-justified per
  phase, but must be closed, alongside Phase 1's checklist, before either phase is described as
  cPanel-ready/production-ready. The project owner explicitly authorized Phase 2 to proceed in
  parallel with this gate open (see Phase 1 entry above).

## Phase 2 (continued) — remaining core routes, real protected dashboard, session invalidation

- **Scope:** completes the remaining routes from the original Phase 2 agreement: `/hosting`,
  `/hosting/vps`, `/domains` (public), `/contact`, `/faq`, `/legal` (index), plus making
  `/dashboard` (and the rest of the authenticated app shell) a real, protected route instead of a
  page that merely displayed an error when signed out. Still explicitly not billing, payments, or
  provisioning.
- **New public pages, and where their content came from** (never invented prices, plans,
  capabilities, or legal text — see each page's own header comment for the specific source):
  - `/hosting` — index of service lines; the category list is the real, currently-published list
    from `faqs.php`'s "What services do you offer?" answer. Only cPanel Hosting and VPS Hosting
    link to a real page; the rest are labeled "on the current site" rather than given an invented
    page.
  - `/hosting/vps` — feature copy adapted from the real, currently-live VPS hosting content
    (`lang/overrides/english.php` `vpsfullaccess*`/`vpsintegratedcpanel*`/`vpsinstantprovision*`
    keys, rendered today by `vps-hosting.php`). No plan tiers, specs, or prices shown (same
    reasoning as the existing `/hosting/cpanel` page — that catalog is DB-driven in WHMCS and not
    yet connected here).
  - `/domains` (public marketing page, distinct from the authenticated `/account/domains` "my
    domains" page) — states plainly that domain search/registration isn't wired up yet (no live
    connection to the domain registry/pricing system), rather than showing a non-functional search
    box or invented prices.
  - `/contact` — real department email addresses already published and in active use across
    multiple currently-live policy pages (`support@`, `billing@`, `abuse@`, `privacy@`,
    `legal@cloudhost247.com`). No web contact form (this app has no outbound-email/SMTP capability
    yet — a form that didn't actually send anywhere would be a fake feature), no phone number or
    street address (the purchased theme's own contact template only has placeholder dummy values
    for those, e.g. `info@gmail.com` — correctly not reused, same reasoning as `AboutPage.tsx`).
  - `/faq` — all 12 questions/answers reused verbatim from the real, currently-published
    `faqs.php`; only internal links were repointed to this app's equivalent page where one exists.
  - `/legal` — index reusing the real titles/descriptions of all 10 policy documents from the real
    `legal.php`. Only Privacy Policy links to a page on this platform (via the existing generic,
    never-fabricates-legal-text `LegalPage` pattern); the other nine are listed honestly as "on
    the current site" rather than given fabricated policy text.
- **`/dashboard` is now a real protected route:**
  - `frontend/src/components/RequireAuth.tsx` wraps `/dashboard`, `/account`,
    `/account/domains` (renamed from `/domains` to free that path for the new public marketing
    page), `/services`, `/billing`, `/invoices`, `/admin`. A signed-out visitor is redirected to
    `/login` and never renders protected content, even momentarily.
  - This is a client-side convenience redirect on top of the real security boundary: every
    protected API call is independently re-verified server-side (`src/lib/require-auth.ts`),
    including rejecting a token that was explicitly logged out (see below). `apiFetch` centralizes
    reacting to a 401 by clearing the local session, so a token that goes bad server-side (expired
    or revoked, possibly from another tab) is reflected in the UI on the very next render.
  - `DashboardPage` and the new `AccountPage` show only real, server-verified identity
    (`/api/auth/me`) plus honest "hasn't been migrated to this platform yet" notices for hosting
    services, billing/invoices, and domains — no fabricated balances, invoices, services, orders,
    or provisioning records.
- **Logout now actually invalidates the session server-side**, not just client-side:
  - `database/migrations/0003_create_revoked_tokens.sql` adds a DB-backed denylist table (no
    Redis/queue — a single indexed Postgres lookup per authenticated request, consistent with this
    project's constraints).
  - JWTs now carry a `jti` (JWT ID, via `jsonwebtoken`'s built-in `jwtid` sign option).
    `POST /api/auth/logout` records that token's `jti` as revoked; `src/lib/require-auth.ts`
    (used by both `/api/auth/me` and `/api/auth/logout`) rejects any token whose `jti` is revoked,
    even though its signature and expiry are still valid.
  - Proven end-to-end against a real embedded Postgres engine (pglite, migrated with the actual
    committed SQL files — not mocks) in `tests/integration/auth-flow.test.ts`: register → login →
    `/api/auth/me` succeeds → logout (204) → the *same, still-unexpired* token now gets 401 from
    `/api/auth/me`; a second, different session for the same user is unaffected by the first one's
    logout; logout itself requires a valid token and is safe to call twice.
- **Navigation contract enforced:** logged-out header shows exactly "Sign In" / "Create Account";
  logged-in header shows "Dashboard" / an account link (labeled with the user's first name) /
  "Log out". "Log out" calls the real server-side logout endpoint first (best-effort — it also
  clears the local session even if that network call fails, e.g. offline) rather than only
  discarding the local token.
- **Source/local/CI verification: PASSED.**
  - Clean `git clone` + `npm ci` + `npm run typecheck` (server) + `npx tsc -p frontend/tsconfig.json
    --noEmit` (frontend) + `npm run build` + `npx vitest run` → all green, **70/70 tests** across
    12 test files (up from 43 at the last report): new backend integration coverage
    (`tests/integration/auth-flow.test.ts`, 7 tests, register/login/me/logout/revocation against a
    real embedded Postgres engine), extended `tests/integration/migrate.test.ts` for the new
    migration, extended `tests/unit/jwt.test.ts` for the `jti` claim, extended
    `tests/unit/spa-routing.test.ts` for all the new routes, and new frontend component tests
    under `frontend/tests/unit/` (jsdom + `@testing-library/react`, added as new dev dependencies)
    covering authentication-aware navigation, `/dashboard` route protection end-to-end, and
    session invalidation on a 401.
  - Manual smoke test against the built app (background server, DB intentionally unreachable so
    only static/routing/build behavior is exercised): every route listed above returns `200`
    through the real SPA-fallback mechanism, and the production JS bundle was grepped to confirm
    the real FAQ/contact/legal content actually made it into the built output.
  - Responsive/overflow review: CSS-only review (no automated headless-browser/visual-regression
    tool was available in this sandbox — Playwright's browser binaries could not be downloaded,
    network access is registry-only). The new grid layouts (`.ch247-index-grid`,
    `.ch247-contact-grid`) were given the same sub-767px single-column override already used by
    `.ch247-grid`, so no grid track has a minimum width that could force horizontal scroll on a
    narrow viewport.
  - `git diff` against the Phase 1 base commit, restricted to non-`cloudhost247-node`/non-docs
    paths, confirms zero WHMCS/PHP files modified.
- **cPanel staging verification: still BLOCKED** — unchanged from above; no cPanel
  environment/credentials have become available during this continuation.

## Phase 3 — Node Façade & Catalog

- **Scope (explicitly authorized):** first real catalog/application-façade layer — Catalog →
  Product → Plan → Pricing → Public API → Admin config — independent of WHMCS, while WHMCS stays
  the authoritative order/billing system. Explicitly **not** order/payment/provisioning/invoice/
  service-activation (checkout flow deferred to a future phase). Started from accepted Phase 2
  commit `d1baf2e510a58a96a1b3657e5bbbcc76ce29693c`.
- **Session/git constraint:** this session cannot create a separate `phase3` branch or a genuinely
  separate pull request. Phase 3 is delivered as new, clearly-labeled commits on
  `arena/01a0e82a-cloudhost247` (the same branch as PR #11), with the PR description updated to
  delineate "Phase 2 (accepted)" from "Phase 3 (new, pending review)". Nothing from Phase 1/2 was
  amended, rebased, or force-pushed — Phase 2's accepted commit remains intact and reachable.
- **Schema (`database/migrations/0004`–`0007`):**
  - `0004` — `products` (slug, name, description, product_type, status, visibility,
    display_order, timestamps).
  - `0005` — `product_plans` (product FK, slug unique per product, name, description, status,
    billing_model, display_order, timestamps).
  - `0006` — `plan_pricing` (plan FK, billing_period, currency, amount **nullable**, setup_fee,
    effective_status, timestamps) with a `CHECK` constraint
    (`plan_pricing_published_requires_amount_check`) making "published with no amount"
    structurally impossible at the database level — the schema itself enforces "never invent a
    price."
  - `0007` — `plan_features` (plan FK, name, value, display_order, visibility).
  - All four are additive-only (new tables), no destructive change to any Phase 1/2 table.
- **Repository/service/DTO layer (never a WHMCS-table passthrough):**
  `src/db/catalog-products.ts`, `catalog-plans.ts`, `catalog-pricing.ts`, `catalog-features.ts`
  (repository) → `src/services/catalog-service.ts` (public read model, enforces "public/active
  only" and "published pricing only" centrally) → `src/dto/catalog.ts` (explicit response DTOs,
  never raw DB rows) → `src/routes/catalog-public.ts` / `src/routes/catalog-admin.ts`. Full
  contract: `docs/API_CATALOG.md`.
- **Public API added:** `GET /api/v1/catalog`, `GET /api/v1/catalog/products[?type=]`,
  `GET /api/v1/catalog/products/:slug`, `GET /api/v1/catalog/products/:slug/plans`. Unauthenticated,
  public-data-only, validated params, consistent JSON error shape, correct status codes (400/404
  distinguished, e.g. malformed slug vs. missing/private slug).
- **Admin API added:** full product/plan/pricing/feature CRUD plus enable/disable, all under
  `/api/v1/admin/catalog/*`, gated by the existing JWT/`jti`-revocation auth model plus
  `requireRole('super_admin')` (server-side only — the client-supplied role is never trusted).
  Every mutation is a real Postgres write, proven in tests by reading the row back afterward, not
  just asserting a `200`.
- **Frontend wiring (Phase 2 visual system unchanged — no redesign):**
  - `/hosting` is now a real catalog landing page: primary content is fetched live from
    `GET /api/v1/catalog` (`frontend/src/lib/useApiResource.ts`), with a distinct "coming soon" vs.
    "available here" state per real product `available` flag. The known-real-but-not-yet-catalogued
    service lines from Phase 2 (Shared Hosting, Dedicated Hosting, etc.) are still shown honestly
    below the live catalog section so the page never looks emptier than the real current service
    lineup, and an explicit empty-catalog hint appears if the live catalog itself has zero rows.
  - `/hosting/cpanel` and `/hosting/vps` keep their existing static "what's included" marketing
    copy (true regardless of catalog state) and add a new, live "Plans & pricing" section
    (`frontend/src/components/ProductPlansSection.tsx`) backed by
    `GET /api/v1/catalog/products/:slug/plans`, with an honest, distinct message for every real
    state: loading, network/server error, product not yet in the catalog (404), product present but
    still draft ("being finalized"), product active with zero published plans, and — per plan — no
    published pricing yet. No fabricated plan names, specs, or prices at any point.
  - `/domains` keeps the Phase 2 "domain search/registration isn't connected yet" notice
    unconditionally (registrar/WHMCS domain-lookup integration is still absent), and separately,
    honestly queries `GET /api/v1/catalog/products?type=domain` to show whatever domain-type
    catalog entries actually exist (or "none configured yet") — catalog capability and real
    registrar availability are kept visibly distinct, exactly as required.
  - `frontend/src/lib/api.ts`'s `apiFetch` now throws an `ApiRequestError` carrying the real HTTP
    status code (previously just a message), used to distinguish a 404 ("not in the catalog") from
    a generic failure; fully backward compatible with every existing `instanceof Error` catch site.
- **Every catalog-driven page/section explicitly handles:** loading, success, empty (zero
  products/plans), unavailable product (draft), API failure (network/5xx), and malformed response
  (a `res.json()` parse failure surfaces as the same visible error banner, via the same rejected
  promise path) — no blank screens, no silent fallback to fake data anywhere in this phase.
- **Testing:**
  - `tests/integration/catalog-schema.test.ts` (8 tests) — DB-level: constraints, per-product plan
    slug uniqueness, active-only plan listing, publish-requires-amount `CHECK`, negative-price
    rejection, feature replace + public-only visibility, enable/disable persistence,
    partial-update semantics.
  - `tests/integration/catalog-public-api.test.ts` (10 tests) — list/retrieve/plans endpoints:
    hidden/private exclusion, draft-but-public "coming soon" (not hidden, not 404), invalid `type`
    query rejected, invalid vs. missing-vs-private slug (400 vs. 404, indistinguishable for
    private), empty catalog returns a real empty `200`, disabled plan excluded from public plans.
  - `tests/integration/catalog-admin-api.test.ts` (15 tests) — unauthenticated rejected, non-admin
    (`customer`) rejected, wrong-role (`admin`, not `super_admin`) rejected, revoked/logged-out
    token rejected, full create/update/enable/disable persistence (verified by reading the row
    back and by re-querying the public API), invalid payload → 400 + confirmed non-persistence,
    invalid UUID param → 400, nonexistent id → 404, full plan+pricing+features creation flow
    verified end-to-end through the public API, publish-without-amount rejected with a clean 400
    (both on create and on `PATCH`), admin detail endpoint exposes draft/unpublished/private data
    that the public API correctly withholds.
  - `tests/integration/migrate.test.ts` — extended to 10 tests covering all 7 migrations
    (unchanged pattern from Phase 2, now including the 4 new catalog migrations).
  - Frontend: `frontend/tests/unit/hosting-catalog-page.test.tsx` (4), `hosting-cpanel-page.test.tsx`
    (5), `hosting-vps-page.test.tsx` (2), `domains-marketing-page.test.tsx` (3) — loading, success
    (real data rendering, correct links/prices/features), empty, error, draft/unavailable-product,
    and 404-not-yet-catalogued states, each asserted against the real rendered DOM via
    `@testing-library/react` with a stubbed `fetch`, exercised through the real `App` router (not
    the component in isolation).
  - **Full suite: 118/118 tests passing across 20 test files** (up from 70 at the last Phase 2
    report), via a clean `npm run typecheck` (server), `npx tsc -p frontend/tsconfig.json --noEmit`
    (frontend), `npm run build` (server + frontend, Vite production build succeeds), and
    `npx vitest run`. All integration tests run against a real embedded Postgres engine (pglite),
    migrated with the actual committed SQL files — not mocks.
  - `git diff` against the Phase 2 base commit, restricted to non-`cloudhost247-node`/non-docs
    paths, confirms zero WHMCS/PHP files modified, consistent with every prior phase.
- **API contract documentation:** `docs/API_CATALOG.md` — endpoints, methods, auth/authz
  requirements, request/response DTOs, and the full error-code table, written directly against the
  actual route/schema code in this phase (not aspirational).
- **Deployment-host staging verification: still BLOCKED / UNVERIFIED** — unchanged reason as every
  prior phase (no host matching the deployment target has been available at any point in this
  project). This phase does not add or remove any dependency that constrains the host (still
  Fastify + `pg` + `process.env.PORT`; no Docker/K8s/mandatory-Redis/PM2/daemons). Must not be
  described as deployment-ready/production-ready until Appendix C of `docs/VPS_DEPLOYMENT.md` is
  closed with real evidence from an actual Ubuntu 24.04 VPS.
- **Known limitation carried over, unchanged:** no automated headless-browser (Playwright/
  Chromium) visual/responsive verification is possible in this sandbox (browser binary download
  fails — registry-only network access). The new `.ch247-plan-grid`/`.ch247-state-banner` CSS
  reuses the same responsive breakpoint pattern as the existing `.ch247-index-grid`/`.ch247-grid`
  (single-column below 767px), verified by manual CSS review only, not a real browser.
- **Dev-only seed data:** `database/seed/dev-catalog-seed.sql` — an optional, explicitly-labeled
  fixture (two obviously-fake `[DEV FIXTURE]`-prefixed products, one published example price of
  `$1.23/mo`, one left in `draft`) for manually exercising the full UI end to end without first
  driving the admin API by hand. Lives outside `database/migrations/` on purpose and is **never**
  run automatically by `npm run migrate` or app boot — run by hand only
  (`psql "$DATABASE_URL" -f database/seed/dev-catalog-seed.sql`), idempotent (fixed ids,
  `ON CONFLICT (id) DO NOTHING`), verified in `tests/integration/dev-catalog-seed.test.ts`.
- **Intentionally not implemented in this phase (deferred, per the authorized scope):** no
  cart/checkout/payment/invoice/order/service-activation flow of any kind; domain
  registrar/availability integration remains unconnected by design.

## Phase 4 — Customer App

- **Scope (explicitly authorized):** self-service customer account management (full-name edit,
  password change with real session invalidation), passive/staff-entered `customer_services` and
  `customer_domains` records, a threaded customer support-ticket system, a staff customer
  directory (admin + super_admin), staff service/domain/ticket management, and super_admin-only
  account status/role changes. Explicitly **not** cart/checkout/orders/payments/billing ledger/
  invoices/automated provisioning/registrar integration (deferred to Phase 5/6). Started from
  accepted Phase 3 commit `66bfb76deb7a57ebdcf55f474c81b08fdf99e30c`.
- **Session/git constraint:** same as Phase 3 — delivered as new, clearly-labeled commits on
  `arena/01a0e82a-cloudhost247` (PR #11), with the PR description updated with a dedicated Phase 4
  section. Nothing from Phase 1–3 was amended, rebased, or force-pushed.
- **Schema (`database/migrations/0008`–`0013`):**
  - `0008` — `customer_services` (user FK `ON DELETE CASCADE`, optional catalog product/plan soft
    links `ON DELETE SET NULL`, status `CHECK`, staff-only `notes`/`created_by`).
  - `0009` — `customer_domains` (same pattern; `domain_name` deliberately **not** globally unique —
    a staff record, not a live registry).
  - `0010`/`0011` — `support_tickets` / `support_ticket_messages` (status lifecycle `open` →
    `pending_staff`/`pending_customer` → `closed`, reopens on any further reply; message body
    non-blank `CHECK`; `author_role` captured as an immutable snapshot at post time).
  - `0012` — `users.password_changed_at`, backfilled to **epoch** (`1970-01-01T00:00:00Z`, never
    `now()`) so existing sessions are not disrupted by the deploy itself — only a real, subsequent
    password change invalidates prior tokens. Full rationale in the migration file's comments.
  - `0013` — widens the `auth_audit_log` event-type `CHECK` (not a new table) to accept
    `profile_update`, `password_change`, `admin_status_change`, `admin_role_change`.
  - All six are additive-only, no destructive change to any Phase 1–3 table.
- **Repository/DTO/route layer:** `src/db/customer-services.ts`, `customer-domains.ts`,
  `support-tickets.ts` (repository) → `src/dto/account.ts` (never leaks `notes`/`created_by`/
  `password_hash`/another user's raw id to a customer-facing response) → `src/routes/account.ts`
  (self-service, `/api/v1/account/*`) and `src/routes/admin-customers.ts` (staff,
  `/api/v1/admin/customers/*`, `/api/v1/admin/tickets/*`).
- **Authorization model (enforced server-side on every request, never trusting the JWT claim
  alone):** `src/lib/require-role.ts` re-reads the caller's current role from `users` on every
  call. Customer routes are self-scoped only (`authenticate()`); most staff routes accept
  `admin`/`super_admin`; account-status and role-change routes accept `super_admin` only. A
  super_admin cannot change their own role (self-demotion lockout, `400`). Frontend hiding
  (`RequireRole.tsx`) is UX only and documented as such in its own source comment.
- **Ownership isolation:** every self-service query is scoped to the caller's own `userId`. A
  record that exists but belongs to someone else is **never** distinguishable from one that
  doesn't exist — both return `404`, never `403` (proved adversarially in
  `tests/integration/account-api.test.ts` with two real accounts, including a DB-level check that
  a cross-customer write attempt was never persisted).
- **Password/session security:** `authenticate()` (`src/lib/require-auth.ts`) rejects a JWT whose
  `iat` predates the account's current `password_changed_at` (both floored to whole-second
  precision — a deliberate, documented fix for the `iat`/`timestamptz` granularity mismatch,
  proven by a test that forces real >1s delays around the password-change call). Independent of
  the existing `jti`/`revoked_tokens` logout mechanism. A suspended/disabled account's still-valid
  JWT is rejected on its very next request. Wrong-current-password returns `400
  VALIDATION_ERROR`, not `401` — using `401` here was a real bug (caught via frontend TDD) that
  collided with the frontend's "401 while holding a token ⇒ clear session" heuristic and silently
  logged customers out for a typo; fixed and regression-tested.
- **Passive-record boundary (no provisioning):** creating/editing a `customer_services` or
  `customer_domains` row never calls cPanel/WHM/a registrar API and never provisions/activates/
  verifies anything — proved by a test that stubs `globalThis.fetch` to throw if called at all,
  then performs both mutations and asserts zero calls were made.
- **Every customer-facing page explicitly handles:** loading, success (real data), empty ("no
  services/domains/tickets yet"), API failure (visible banner, not a blank page), signed-out
  (redirect to `/login`), and role-restricted (`RequireRole`'s "not available" message for a
  customer reaching `/admin`) — no hardcoded records, balances, invoices, or fake success states
  anywhere in this phase. Billing/Invoices remain the unchanged, honest Phase 1 placeholder.
- **Testing:**
  - `tests/integration/customer-app-schema.test.ts` (11 tests) — DB-level: FK
    cascade/SET NULL behavior, status `CHECK` enforcement, partial-update semantics, ticket
    lifecycle including reopen-on-reply, blank-message rejection, per-user vs. all-tickets scoping.
  - `tests/integration/account-api.test.ts` (8 tests) — self-service API end-to-end: unauthenticated
    rejection, profile update persistence, wrong-password `400` (hash untouched), real
    password-invalidation of prior tokens with a freshly-issued token still working, ownership
    isolation (services/domains/tickets), no self-service create/edit route exists for
    services/domains, 404-not-403 for another customer's ticket (with non-persistence proof),
    malformed-UUID vs. nonexistent-id distinction.
  - `tests/integration/admin-customers-api.test.ts` (11 tests) — full RBAC matrix (unauthenticated/
    customer/admin/super_admin), super_admin-only status/role routes, self-demotion lockout, a
    forged-JWT-claiming-super_admin attack correctly rejected via DB re-verification, cross-customer
    URL-id attachment rejected (`404`), and the `fetch`-stubbing no-side-effect boundary test.
  - `tests/integration/migrate.test.ts` — extended to cover all 13 migrations.
  - Frontend: `dashboard-protected.test.tsx`, `services-domains-pages.test.tsx`,
    `support-pages.test.tsx`, `account-page.test.tsx`, `admin-rbac.test.tsx` — loading/empty/
    success/error/signed-out/role-restricted states, the 404-not-403 ownership check, and a
    dedicated regression assertion for the wrong-current-password bug (session/token still intact,
    no Login screen shown).
  - **Full suite: 165/165 tests passing across 27 test files**, via a clean backend typecheck,
    frontend typecheck, production build (`npm run build`), and `npx vitest run`. All integration
    tests run against a real embedded Postgres engine (pglite), migrated with the actual committed
    SQL files — not mocks.
  - `git diff` against the Phase 3 base commit, restricted to non-`cloudhost247-node`/non-docs
    paths, confirms zero WHMCS/PHP files modified. **`package.json`/`package-lock.json` are
    byte-identical to the Phase 3 baseline — zero new npm dependencies added.**
- **API contract documentation:** `docs/API_CUSTOMER_APP.md` — full RBAC matrix, ownership/
  404-not-403 rationale, the complete password-invalidation contract (including the epoch-backfill
  rationale and the same-second precision trade-off), and every endpoint's request/response shape,
  written directly against the actual route/DTO code (cross-checked line-by-line in an independent
  review pass — see PR #11's Phase 4 verification section).
- **Independent verification pass:** a separate review (not the implementation session) re-derived
  every result above from a genuinely fresh `git clone` of `origin` — resolving the true branch tip
  via `git ls-remote`, confirming `66bfb76` as a genuine unmodified ancestor, and re-running the
  full clean-clone build/typecheck/test suite independently. No discrepancy found. Full detail
  recorded in PR #11's description.
- **cPanel staging verification: still BLOCKED / UNVERIFIED** — unchanged reason as every prior
  phase. This phase adds no cPanel-incompatible dependency and no new dependency at all.
- **Known limitation carried over, unchanged:** no automated headless-browser (Playwright/
  Chromium) visual/responsive verification is possible in this sandbox. Frontend correctness is
  verified via jsdom + Testing Library unit tests only, not a rendered browser.
- **Intentionally not implemented in this phase (deferred, per the authorized scope):** cart,
  checkout, orders, payments, payment gateways, a billing ledger, real invoices, automated
  provisioning, cPanel/WHM API calls, domain registrar API calls, automatic service activation,
  automatic domain registration/renewal, email verification/change, 2FA, SSO, file uploads.

## Phase 5A — Commerce foundation (cart → orders → order items → price snapshots) — ACCEPTED

- **Status:** **ACCEPTED** by the repository owner on 2026-09-29 following independent review-only clean-clone verification.
- **Accepted Milestone SHA:** `3033349a3498a90c5a52dc76dc6d20f2d6fe4bf2`.
- **Independently Verified Remote `main` SHA:** `cca731a4a9178ba784b408265da65ab5bacd9d49`.
- **Acceptance Record Commit:** `40c6d323dd629f57d62a5dce83e83c8bee8f6bd8`.
- **Ancestry Verification:** Phase 4 accepted commit `c6e2e6a405aafd50aae8efe10caaf2503d9ec066` confirmed as genuine ancestor.
- **Independent Clean-Clone Verification Results:**
  - Clean `git clone` + `npm ci` (302 packages installed, 0 vulnerabilities).
  - Backend typecheck (`tsc -p tsconfig.json --noEmit`): PASSED (0 errors).
  - Frontend typecheck (`npx tsc -p frontend/tsconfig.json --noEmit`): PASSED (0 errors).
  - Production build (`npm run build`): PASSED (server + Vite client, 82 modules transformed).
  - Test suite at 5A isolated milestone (`3033349`): **29 test files, 193/193 tests passing** (0 failures, 0 skips).
  - Test suite at remote `main` SHA (`cca731a`): **33 test files, 251/251 tests passing** (0 failures, 0 skips).
- **Verification Limitations & Environmental Boundaries:**
  - **Browser/Headless-browser verification: NOT PERFORMED.** No visual, real browser, or headless-browser (Playwright/Chromium) test was executed in this sandbox environment; frontend verification was conducted via jsdom and Testing Library unit tests only.
  - **cPanel staging verification: BLOCKED / NOT PERFORMED.** Inherits the open staging gate (no cPanel environment/credentials).
- **Scope (explicitly authorized, first sub-phase of Phase 5 "Commerce & Billing"):** a real cart
  (one per customer), server-priced add/update/remove-item operations, and checkout into a real,
  immutable `orders`/`order_items` record with a permanent price snapshot. Explicitly **not**
  payments, payment gateways, webhooks, invoices, a billing ledger, billing emails, or admin/staff
  order-viewing (all deferred to 5B–5G, per the user-approved sub-phase sequence and the
  per-sub-phase checkpoint cadence). Started from accepted Phase 4 commit `d84b620`.
- **Preserved Phase 5A Non-goals & Financial Boundaries:** Zero payment gateway integration, zero invoice processing, zero billing ledger, zero automated provisioning, zero registrar calls, and zero ability to mark orders paid (all orders created as `status: 'pending'` and `payment_status: 'unpaid'`).
- **Locked architecture decisions carried into this and every later Phase 5 sub-phase:** (1) the
  payment gateway layer (5C) will be an abstraction plus a fully-featured manual/offline gateway
  plus a self-contained sandbox gateway with simulated *signed* webhooks — never a stub-only
  interface, never invented/faked real provider credentials; (2) every sub-phase (5A, 5B, …) is
  checkpointed individually with the user before the next one starts; (3) single default currency
  (`USD`, `src/config/billing.ts`) only, tax/fee support is optional and off unless a future phase
  adds real configuration — never a fabricated rate.
  adds real configuration — never a fabricated rate.
- **Schema (`database/migrations/0014`–`0017`, all additive, no change to any Phase 1–4 table):**
  - `0014` — `carts` (`user_id` FK `ON DELETE CASCADE`; unique index on `user_id` — exactly one
    cart per customer, enabling an atomic get-or-create upsert).
  - `0015` — `cart_items` (`plan_id` only — no redundant `product_id`, so it can never drift out of
    sync with the plan's real product; `billing_period` `CHECK`; `quantity` `CHECK` `1..20`; unique
    on `(cart_id, plan_id, billing_period)` so re-adding increases quantity instead of duplicating
    a line). No price column at all — cart pricing is always resolved live, never cached.
  - `0016` — `orders`, the first genuinely financial table in the platform: `order_number` is
    generated **by the database itself** from a new `order_number_seq` sequence
    (`'CH-' || lpad(nextval(...)::text, 8, '0')`) — atomic and race-free under concurrent
    checkouts, never client- or app-generated; `user_id` is `ON DELETE RESTRICT` (not `CASCADE`) so
    an account with order history can never be deleted; `status`/`payment_status` are separate
    columns with their own `CHECK` enums; every amount column has a non-negative `CHECK`.
  - `0017` — `order_items`, an immutable price **snapshot** per line
    (`product_name_snapshot`/`plan_name_snapshot`/`unit_price_amount`/`currency`/
    `line_total_amount`, copied once at checkout and never recalculated); `product_id`/`plan_id`
    are optional soft links `ON DELETE SET NULL` so a later catalog rename/price-change/deletion
    can never alter a historical order (proved by tests — see below).
- **Transactional integrity (new, foundational for the rest of Phase 5):** discovered that the
  existing `Queryable` interface had no real transaction support, and that naively calling
  `pool.query('BEGIN')` followed by more `pool.query()` calls against a real `pg.Pool` would
  **not** be a genuine transaction (each call can be handed a different pooled connection — a
  well-known node-postgres pitfall). Added `src/db/transaction.ts`'s `withTransaction(pool, fn)`,
  which checks out one dedicated client via `pool.connect()` in production (real
  `BEGIN`/`COMMIT`/`ROLLBACK` on that single client, always released in `finally`) or uses
  `@electric-sql/pglite`'s native `.transaction()` API in tests. `checkoutCart` runs the price
  re-read, the `orders`/`order_items` insert, and clearing the cart **inside one call to this
  helper** — closing a check-then-act (TOCTOU) gap between reading a price and writing the order,
  and guaranteeing a rejected checkout (empty cart, unavailable line) leaves the cart completely
  untouched. This helper is designed to be reused for 5D's webhook-idempotency + payment +
  order-status atomicity.
- **Exact-money arithmetic (new):** `src/lib/money.ts` (`toCents`/`fromCents`/`multiplyCents`/
  `sumCents`) is the only place any monetary string from the database is ever turned into a number
  — always as a whole integer number of cents, never a native float — consistent with the existing
  "numeric columns come back as strings" convention (`src/db/catalog-pricing.ts`). No commerce code
  does `+`/`-`/`*` on a decimal money string directly.
- **Repository/service/DTO/route layering (same shape as Phase 3's catalog layer and Phase 4's
  account layer):** `src/db/carts.ts`, `src/db/orders.ts` (raw CRUD) → `src/services/
  commerce-service.ts` (the *only* code allowed to decide what a cart line or order costs; reuses
  Phase 3's `findPlanById`/`findProductById`/`listPublishedPricingForPlan` for add-to-cart and
  checkout validation) → `src/dto/commerce.ts` (response shaping, never leaks an internal field or
  a client-supplied price) → `src/routes/commerce.ts` (`/api/v1/cart*`, `/api/v1/orders*`, wired
  into `src/app.ts`'s existing single shared route-registration context).
- **Price-integrity rules enforced server-side, never trusting the client:** no request body field
  for price/subtotal/tax/discount/total/currency is ever read or validated against — a client can
  only say *what* it wants (`planId` + `billingPeriod` + `quantity`); adding to cart requires the
  plan `active`, its product `active`+`public`, and a currently-`published` price for that exact
  cadence in the platform's one currency; checkout re-validates all of this fresh, inside the
  transaction, immediately before writing the order — never from cart-add-time data. An
  unavailable/inactive line is surfaced honestly (`priceUnavailable`/`hasUnavailableItems` in the
  cart response, excluded from the subtotal) rather than silently dropped or approximated, and
  blocks checkout outright (`400`, listing the affected plan names, no partial order created).
- **Ownership isolation:** identical pattern to Phase 4 — every cart-item/order query is scoped to
  the caller's own `userId`; a record that exists but belongs to someone else is never
  distinguishable from one that doesn't exist — both `404`, never `403` (proved adversarially with
  two real accounts, including a persisted-state check that a cross-customer mutation attempt never
  took effect).
- **No route anywhere can mark an order paid in this phase** — `payment_status` starts at
  `'unpaid'` and there is no code path that changes it yet (payments/webhooks are 5C/5D). No admin/
  staff order-viewing route exists yet (5F).
- **Testing:**
  - `tests/integration/commerce-schema.test.ts` (16 tests) — DB-level: one-cart-per-user upsert,
    `cart_items` quantity `CHECK` (0 and 21 both rejected), upsert-increases-quantity-not-rows,
    live-price join returning `null` honestly when no published price exists for a currency/period,
    remove/clear operations, ownership-join helper, sequential/unique/zero-padded order numbers via
    the DB sequence, negative-amount and invalid-enum rejection on `orders`, a full
    `createOrder`+snapshot test that changes the catalog name/price *after* the order exists and
    asserts the order is untouched, `ON DELETE SET NULL` behavior when the underlying catalog rows
    are deleted, `ON DELETE RESTRICT` proving a user with an order can't be deleted, and
    `withTransaction`'s commit-on-success/rollback-on-throw/unsupported-handle-error paths, plus
    the money-helper round-trip and non-finite-input rejection.
  - `tests/integration/commerce-api.test.ts` (12 tests) — full API end-to-end: unauthenticated
    rejection on every route, empty-cart shape, server-computed subtotal from the live price,
    a direct price/currency/subtotal-manipulation attempt in the request body proven to have zero
    effect, rejection of a plan with no published price for the requested cadence, rejection of an
    inactive-plan/private-product add (both `404`, no existence leak), 404-not-403 ownership
    isolation on both cart items and orders (with a persisted-state check), empty-cart checkout
    rejection, a full checkout proving the order/cart-clearing/price-permanence chain (including a
    post-checkout catalog price change that the placed order is proven immune to), a
    race-condition test where a line is disabled between add-to-cart and checkout (checkout
    rejected, **zero** orders created, cart left intact), and out-of-range quantity rejection on
    both add and update.
  - `tests/integration/migrate.test.ts` — extended to cover all 17 migrations.
  - **Full suite: 193/193 tests passing across 29 test files**, via a clean backend typecheck
    (`tsc --noEmit`) and `npx vitest run` (backend + frontend). All integration tests run against a
    real embedded Postgres engine (pglite), migrated with the actual committed SQL files — not
    mocks. No frontend changes were needed this sub-phase (backend-only, per the locked cadence).
- **API contract documentation:** `docs/API_COMMERCE.md` — architecture diagram, full data-model
  summary, the money-handling and transactional-integrity rationale, the authorization/ownership
  matrix, every price-integrity rule, and every endpoint's exact request/response shape, written
  directly against the actual route/service/DTO code.
- **cPanel staging verification: still BLOCKED / UNVERIFIED** — unchanged reason as every prior
  phase. This sub-phase adds no new npm dependency (transaction/money helpers are hand-written,
  no library added) and no cPanel-incompatible dependency.
- **Explicit checkpoint:** per the locked "checkpoint after every sub-phase" cadence, this is the
  end of Phase 5A. Phase 5B (billing foundation: invoices → ledger → payment records) has not been
  started and will not begin until the user reviews and approves this sub-phase.
- **Intentionally not implemented in this sub-phase (deferred to later Phase 5 sub-phases, per the
  authorized scope):** payments, payment gateways (manual/offline and sandbox), webhooks, invoices,
  a billing ledger, refunds, billing emails, admin/staff order or payment management, an audit
  trail beyond what Phase 1–4 already provide, tax/discount configuration, multi-currency support.

## Phase 5B — Billing foundation (invoices → ledger → payment records) — ACCEPTED

- **Status:** **ACCEPTED** by the repository owner on 2026-09-29.
  - **Scope Accepted**: Originally authorized financial invariants **B1–B4** (B1 currency parity, B2 owner parity, B3 ledger owner/currency parity, B4 payment ceiling guard).
  - **B5 Scope Clarification**: **B5 — Additional identified financial invariant / defense-in-depth control — implemented and verified, but added after the original B1–B4 authorization.** (Preserved and verified in `d01aa67` & `migration-0023.test.ts`).
  - **Migration 0023**: Accepted as a **prepared and tested migration artifact**. **NOT authorized for production execution**; do not run against any production database until separately authorized.
- **Verification Evidence Accepted**: Database-level enforcement, application enforcement, direct SQL tests, concurrency tests, populated-schema tests, rollback testing, and migration integrity evidence. Full suite 35/35 test files, 310/310 tests.
- **Scope (explicitly authorized, second of the seven user-approved Phase 5 sub-phases):** real
  invoices, issued atomically at checkout alongside the Phase 5A order; an append-only, immutable
  billing ledger; and the `payments` table schema/repository laid down as groundwork for Phase 5C's
  gateway abstraction. Explicitly **not** a working payment gateway, webhooks, refunds, billing
  emails, admin/staff billing management, or customer billing UI wiring (all deferred to 5C–5G).
  Started from accepted Phase 5A commit `3033349`.
- **Schema (`database/migrations/0018`–`0020`, all additive, no change to any Phase 1–5A table):**
  - `0018` — `invoices`: one per order (`order_id` `UNIQUE`) — no recurring/subscription billing
    yet; `invoice_number` generated by the database itself from a new `invoice_number_seq`
    (`'INV-' || lpad(nextval(...)::text, 8, '0')`), the same proven race-free pattern as
    `orders.order_number`; `subtotal_amount`/`discount_amount`/`tax_amount`/`total_amount` are a
    snapshot copied from the order at issue time, not a live join; `due_date` defaults to the issue
    date (due on receipt) — no payment-terms configuration system exists, and none was invented;
    `order_id`/`user_id` both `ON DELETE RESTRICT`.
  - `0019` — `billing_ledger`: the append-only financial audit trail the Phase 5 spec calls for
    explicitly. `entry_type` `CHECK IN ('charge','payment','refund','credit')`; Phase 5B only ever
    inserts `charge` entries. **Enforced insert-only at the database level** via `BEFORE
    UPDATE`/`BEFORE DELETE` triggers that raise an exception on any mutation attempt — a stronger,
    DB-level guarantee than the "no route exposes a mutation" convention used elsewhere in this
    codebase, specifically because this table is the audit trail the spec names. Verified with a
    real embedded Postgres engine (pglite is genuine PL/pgSQL-capable Postgres under WASM — spot
    checked directly before committing to this design), including that the trigger correctly
    rolls back a mutation attempted from *inside* a transaction without corrupting other writes in
    that same transaction.
  - `0020` — `payments`: the real payment lifecycle the spec calls for
    (`pending`/`successful`/`failed`/`cancelled`/`expired`/`refunded`/`partially_refunded`), plus a
    partial unique index on `(provider, provider_reference)` that is the exact idempotency
    guarantee Phase 5D's webhook handling will depend on. **No route or service anywhere calls
    `createPayment` as of this phase** — proven by a test that greps every file in `src/routes/`
    for the literal string and asserts it is absent. Building this schema now, ahead of the
    gateway work, lets 5C build directly on a reviewed, stable table instead of redesigning it
    under time pressure.
- **Checkout now issues a real invoice atomically (extends Phase 5A, no behavior change to the
  order itself):** `checkoutCart` (`src/services/commerce-service.ts`) now also calls the new
  `issueInvoiceForOrder` (`src/services/billing-service.ts`) **inside the same `withTransaction`
  call** as the order/order_items insert and the cart clear — the order, its items, its invoice,
  and that invoice's opening `charge` ledger entry are one atomic unit; none can exist without the
  others. `orders.ts`'s `findOrderById`/`listOrdersForUser` were extended with a `LEFT JOIN` to
  surface each order's `invoiceId`/`invoiceNumber` directly, so every existing Phase 5A order
  endpoint (`POST /api/v1/orders`, `GET /api/v1/orders`, `GET /api/v1/orders/:id`) now also returns
  its invoice reference with zero new client-facing routes required for that link.
- **Repository/service/DTO/route layering (same shape as every prior phase):** `src/db/invoices.ts`,
  `src/db/billing-ledger.ts`, `src/db/payments.ts` (raw CRUD) → `src/services/billing-service.ts`
  (the only code that issues an invoice or records a ledger entry) → `src/dto/billing.ts` (response
  shaping, reuses Phase 5A's `toOrderItemDTO` for invoice line items rather than duplicating it) →
  `src/routes/billing.ts` (`/api/v1/invoices*`, wired into `src/app.ts`'s existing shared route
  context).
- **No client-controlled financial state, ever, extended to this layer too:** there is no
  `POST`/`PATCH`/`DELETE` route for invoices or ledger entries anywhere — an invoice is only ever
  produced as a side effect of a real checkout, never directly created or edited by any request.
- **Ownership isolation:** identical pattern to every prior phase — every invoice query is scoped
  to the caller's own `user_id`; an invoice that exists but belongs to someone else is never
  distinguishable from one that doesn't exist — both `404`, never `403` (proved adversarially with
  two real accounts).
- **No route anywhere can mark an invoice paid in this phase** — `status` starts and stays
  `'unpaid'`; there is no code path that changes it (Phase 5D's verified-webhook processing is the
  only thing ever allowed to). No admin/staff invoice-viewing route exists yet (5F).
- **Testing:**
  - `tests/integration/billing-schema.test.ts` (16 tests) — DB-level: sequential/unique/zero-padded
    invoice numbers via the DB sequence, one-invoice-per-order uniqueness, invalid-status and
    negative-amount rejection, `ON DELETE RESTRICT` on both `orders`/`users` and on `invoices` (once
    it has ledger entries or a payment), invoice lookup joined with its order number, ledger
    entry recording/listing, ledger `entry_type`/amount `CHECK` enforcement, **the append-only
    trigger rejecting a raw `UPDATE`/`DELETE` both standalone and inside a transaction (row proven
    unchanged afterward)**, `payments` default-`pending` creation and status/amount `CHECK`
    enforcement, the `(provider, provider_reference)` idempotency unique index (including that a
    second `NULL`-reference payment is still allowed), `updatePaymentStatus` transitions, and the
    grep-based proof that no route file references `createPayment`.
  - `tests/integration/billing-api.test.ts` (6 tests) — full API end-to-end: unauthenticated
    rejection, a real checkout proven to atomically produce an invoice with a matching `charge`
    ledger entry (checked all the way down to the raw `invoices.user_id` row), empty invoice list
    for a customer who never checked out, 404-not-403 ownership isolation on another customer's
    invoice, multiple checkouts each producing their own distinct invoice, and malformed-id
    rejection.
  - `tests/integration/migrate.test.ts` — extended to cover all 20 migrations.
  - **Full suite: 215/215 tests passing across 31 test files**, via a clean backend typecheck
    (`tsc --noEmit`) and a clean production build (`npm run build`). All integration tests run
    against a real embedded Postgres engine (pglite), migrated with the actual committed SQL
    files — not mocks. No frontend changes were needed this sub-phase (backend-only, per the
    locked cadence).
- **API contract documentation:** `docs/API_BILLING.md` — architecture diagram, full data-model
  summary (including the append-only-trigger rationale), the checkout-issues-invoice-atomically
  contract, the authorization/ownership matrix, and every endpoint's exact request/response shape,
  written directly against the actual route/service/DTO code.
- **cPanel staging verification: still BLOCKED / UNVERIFIED** — unchanged reason as every prior
  phase. This sub-phase adds no new npm dependency and no cPanel-incompatible dependency; the
  append-only trigger uses only standard PL/pgSQL, already exercised successfully against pglite's
  real embedded Postgres engine.
- **Explicit checkpoint:** per the locked "checkpoint after every sub-phase" cadence, this is the
  end of Phase 5B. Phase 5C (payment integration: gateway abstraction → checkout → payment
  initiation) has not been started and will not begin until the user reviews and approves this
  sub-phase.
- **Intentionally not implemented in this sub-phase (deferred to later Phase 5 sub-phases, per the
  authorized scope):** a working payment gateway (manual/offline and sandbox), payment initiation,
  webhooks, refunds, credits actually being issued, billing emails, admin/staff invoice or payment
  management, customer-facing billing UI, tax/discount configuration, multi-currency support.

## Phase 5C — Payment integration (gateway abstraction → manual + sandbox gateways → payment initiation) — ACCEPTED

- **Status:** **ACCEPTED** by the repository owner on 2026-09-29 within its implemented scope.
  - **Scope Accepted**: Manual/offline payment flow, sandbox payment gateway abstraction, server-authoritative payment amounts, customer/browser cannot mark an order or invoice paid, staff-only manual confirmation, atomic payment confirmation, exactly one successful transition under concurrent confirmation, exactly one corresponding ledger entry, deterministic replay/conflict handling, audit record identifying the authorized staff actor, unauthorized HTTP requests cannot mutate financial state, 39/39 authorization probe matrix, 49/49 financial-state sweep, and concurrency protections.
  - **Important Phase 5C Boundary & Freeze**: External payment-provider webhook processing is **NOT** accepted and remains **FROZEN**.
    - No external webhook receiver.
    - No `/api/v1/webhooks/:gateway` activation.
    - No asynchronous external-provider payment transitions.
    - No live Stripe/PayPal/Paystack credentials or live external gateway activation.
    - No Phase 5D work.
  - **PR State**: PR #12 remains **OPEN and UNMERGED**.
  - **Production State**: Production deployment and production migration execution are **NOT AUTHORIZED**.
- **Verification Evidence Accepted**: 22/22 payment API integration tests, 39/39 HTTP auth probes, 49/49 financial invariant sweep, deterministic forced-interleaving proof, 6x5 concurrency burst tests.
- **Scope (explicitly authorized, third of the seven user-approved Phase 5 sub-phases; user
  approved proceeding via "CONTINUE" after reviewing the 5B checkpoint):** a payment gateway
  abstraction; a manual/offline gateway (staff record bank-transfer/cash payments) with its own
  staff-confirmation resolution path; a self-contained sandbox gateway with simulated signed
  webhook groundwork. Deliberately stops at **payment initiation** — actually receiving and
  verifying a webhook is Phase 5D's job, not this one's. Started from accepted Phase 5B commit
  `9361062`.
- **Schema (`database/migrations/0021`–`0022`, additive, no change to any Phase 1–5B table):**
  - `0021` — adds `payments.confirmed_by_user_id` (`uuid NULL REFERENCES users(id) ON DELETE SET
    NULL`). Records which staff member confirmed/rejected a manual payment — the manual gateway's
    equivalent of a webhook's provider signature: what makes a state transition attributable and
    auditable rather than an unexplained status flip. `ON DELETE SET NULL` so deleting the staff
    account later never blocks the delete or corrupts the payment record.
  - `0022` — widens `auth_audit_log.event_type`'s `CHECK` (same drop/re-add pattern as `0013`) to
    add `payment_initiated`, `manual_payment_confirmed`, `manual_payment_rejected` — continuing the
    "one shared audit trail across phases" pattern rather than a new table per phase.
- **Gateway abstraction (`src/payments/*`), new this phase:**
  - `types.ts` — the `PaymentGateway` interface. `initiatePayment` only ever returns "here are the
    details of a now-pending attempt," never "whether it succeeded" — every real gateway confirms
    asynchronously (redirect/webhook/human), so the interface is honest about that instead of
    baking synchronous success into its shape.
  - `manual-gateway.ts` (`id='manual'`) — `providerReference` always `null` (no external system),
    `method='bank_transfer'`, instructions from the new `MANUAL_PAYMENT_INSTRUCTIONS` env var or an
    honest generic fallback if unset — **never a fabricated bank account number**.
  - `sandbox-gateway.ts` (`id='sandbox'`) — generates a unique `sandbox_<hex>` provider reference
    per call, `method='sandbox_demo'`, plus `buildSignedWebhookPayload()` — Phase 5D groundwork
    only, not wired to any route.
  - `webhook-signing.ts` — generic HMAC-SHA256 `signPayload`/`verifySignature` (timing-safe via
    `crypto.timingSafeEqual`), pure crypto with zero DB/route knowledge, reusable by Phase 5D's
    webhook receiver.
  - `gateway-registry.ts` — `getGateway(id, env)` resolves `'manual'`/`'sandbox'` or throws a `400`;
    `AVAILABLE_GATEWAY_IDS` kept in the same module as the registry so the two can never drift.
- **New environment variables (both optional, both validated with no fabricated fallback secret):**
  `MANUAL_PAYMENT_INSTRUCTIONS` (free-text; generic honest fallback if unset) and
  `SANDBOX_GATEWAY_WEBHOOK_SECRET` (`min(16)`; only ever required at the point the sandbox gateway's
  signing capability is actually invoked, not at process startup, so a deployment that never
  exercises the sandbox gateway is never forced to configure it).
- **Service layer (`src/services/payment-service.ts`, new this phase):**
  `initiatePaymentForInvoice` — 404 if the invoice isn't owned/found, 400 if it isn't `unpaid`,
  transactionally cancels any other still-`pending` attempt for that invoice then creates the new
  `payments` row via the chosen gateway, logs `payment_initiated`.
  `confirmManualPayment`/`rejectManualPayment` — both refuse (400) anything but a
  `provider==='manual'`, `status==='pending'` payment (404 if the payment doesn't exist at all).
  Confirming atomically: marks the payment `successful` + `confirmed_by_user_id`, records a
  `payment` ledger entry, marks the invoice `paid`, marks the order's `payment_status` `paid`
  (**the order's own fulfillment `status` is deliberately left untouched** — preserving the
  Phase 5A/5B separation between order lifecycle and payment status) — logs
  `manual_payment_confirmed`. Rejecting: marks the payment `failed` with a reason, records **no**
  ledger entry (nothing was actually charged), leaves the invoice `unpaid` — logs
  `manual_payment_rejected`. `getMyPaymentDetail` — same ownership-scoped 404 pattern as every other
  read in this codebase.
- **Routes (new this phase, wired into `src/app.ts`'s existing shared route context):**
  `src/routes/payments.ts` — `POST /api/v1/invoices/:id/payments` (customer, body
  `{gateway:'manual'|'sandbox'}`), `GET /api/v1/payments/:id` (customer, ownership-checked).
  `src/routes/admin-billing.ts` — `POST /api/v1/admin/payments/:id/confirm-manual` and
  `POST /api/v1/admin/payments/:id/reject-manual` (body `{reason}`), both gated to `admin` **and**
  `super_admin` (not `super_admin`-only) — confirming/rejecting a manual payment is routine billing
  support work, the staff equivalent of a webhook arriving, not an account-integrity action;
  mirrors the same `admin`+`super_admin` split already used for routine customer support in
  `src/routes/admin-customers.ts`. **This is deliberately narrow** — two single-purpose endpoints
  for resolving a `manual` payment only, **not** the broader Phase 5F admin billing dashboard
  (search/filter/view-all-invoices, refunds), which remains fully out of scope for 5C. Flagging this
  boundary explicitly per the checkpoint cadence, in case the user intended something broader.
- **Invoice detail extended, no breaking change:** `getMyInvoiceDetail`
  (`src/services/billing-service.ts`) now also returns `payments` (every attempt for that invoice,
  oldest first, including cancelled/failed ones) — `src/dto/billing.ts`'s `InvoiceDetailDTO` gained
  one new field; every existing field is unchanged.
- **The specific "5C stops at initiation" guarantee, proved, not just asserted:** `updatePaymentStatus`
  (the only function in the codebase capable of changing a payment's status) is defined in
  `src/db/payments.ts` and has **exactly one caller anywhere** —
  `src/services/payment-service.ts` — and every call site there is preceded by a guard requiring
  `provider === 'manual'`. `tests/integration/payments-api.test.ts` includes a static/grep-based
  test asserting both of these facts directly against the committed source files (not just
  behaviorally), specifically so a future edit "helpfully" auto-completing sandbox payments (e.g.
  to make a demo look nicer) would be caught immediately.
- **Testing:**
  - `tests/integration/payments-schema.test.ts` (19 tests) — DB-level: `confirmed_by_user_id`
    default-null/set/`COALESCE`-preserved-on-later-update/`ON DELETE SET NULL` behavior, the widened
    `auth_audit_log` `CHECK` accepting the three new event types (and still rejecting an unknown
    one), `setOrderPaymentStatus` touching only `payment_status`, `cancelOtherPendingPayments`
    scoping correctly to one invoice, the gateway registry resolving both ids and rejecting unknown
    ones, the manual gateway's fallback vs. configured-instructions behavior, the sandbox gateway's
    unique-reference generation and `buildSignedWebhookPayload`'s guards (missing secret,
    non-sandbox payment) and correct signature, and the webhook-signing module's sign/verify
    round-trip, tamper rejection, wrong-secret rejection, and malformed-signature fail-closed
    behavior.
  - `tests/integration/payments-api.test.ts` (17 tests) — full API end-to-end: unauthenticated
    rejection, unknown-gateway rejection, 404-not-403 ownership isolation on initiation and on
    `GET /api/v1/payments/:id`, both gateways' initiation response shapes, the not-unpaid-invoice
    guard, prior-pending-attempt cancellation on re-initiation, admin-route RBAC (401 unauth, 403
    customer, 200 both `admin` and `super_admin`), confirm-manual's full atomic proof (payment +
    ledger + invoice + order + `confirmed_by_user_id` + audit log, all checked against raw rows),
    reject-manual's proof (failed status, no ledger entry, invoice stays unpaid, audit log),
    empty-reason rejection, the manual-only guard rejecting a `sandbox` payment on both admin
    routes, double-confirm/reject-after-confirm rejection, 404 for a nonexistent payment id, and
    the static grep-based "sandbox never leaves pending" proof described above.
  - `tests/integration/migrate.test.ts` — extended to cover all 22 migrations.
  - **Full suite: 251/251 tests passing across 33 test files**, via a clean backend typecheck
    (`tsc --noEmit`) and a clean production build (`npm run build`). All integration tests run
    against a real embedded Postgres engine (pglite), migrated with the actual committed SQL files
    — not mocks. No frontend changes were needed this sub-phase (backend-only, per the locked
    cadence).
- **API contract documentation:** new `docs/API_PAYMENTS.md` — architecture diagram, full
  gateway-abstraction/data-model summary, the new env vars, the authorization matrix, and every
  endpoint's exact request/response shape, written directly against the actual route/service/DTO
  code. `docs/API_BILLING.md` updated in place to point at it and to document the invoice detail
  response's new `payments` field, without altering its own historical Phase 5B record.
- **cPanel staging verification: still BLOCKED / UNVERIFIED** — unchanged reason as every prior
  phase. This sub-phase adds no new npm dependency and no cPanel-incompatible dependency; both new
  migrations use only standard SQL/PL-pgSQL already exercised successfully against pglite's real
  embedded Postgres engine.
- **Explicit checkpoint:** per the locked "checkpoint after every sub-phase" cadence, this is the
  end of Phase 5C. Phase 5D (webhook signature verification → idempotency → reconciliation) has not
  been started and will not begin until the user reviews and approves this sub-phase.
- **Intentionally not implemented in this sub-phase (deferred to later Phase 5 sub-phases, per the
  authorized scope):** any inbound webhook route, automated payment confirmation of any kind (a
  `sandbox` payment cannot resolve itself), refunds/credits, billing emails, the broader admin
  billing dashboard (search/filter/view-all-invoices), customer-facing "Pay now" UI, real external
  payment provider integration, tax/discount configuration, multi-currency support.

---

## Phase 5D — Webhooks & Ingestion Pipeline (Design & Implementation Prototype)

- **Source/local verification:** IMPLEMENTED & TESTED on working branch `arena/01a0eb6e-cloudhost247`.
  - Architecture proposal document: `docs/PROPOSED_SCOPE_WEBHOOK_PIPELINE.md`.
  - Candidate Database Migration: `database/migrations/0024_create_webhook_events.sql` (SHA-256: `b8694deae80340e8a826450d1ab5b800f1c363c2fe540e7986a921f744adbbd7`).
  - Webhook Pipeline: `src/routes/webhooks.ts`, `src/services/webhook-service.ts`, `src/db/webhook-events.ts`.
  - Provider Gateways: `src/payments/stripe-gateway.ts` (HMAC-SHA256, 300s freshness), `src/payments/paypal-gateway.ts` (CRC32, RSA-SHA256, SSRF IP blocking, cert cache), `src/payments/paystack-gateway.ts` (HMAC-SHA512), `src/payments/sandbox-gateway.ts`.
  - Invariant Enforcement: Zero-trust validation (B1 currency parity, B2 owner parity, B4 amount ceiling, B5 order parity), lease takeover crash recovery (60s lease), row-level locks `FOR UPDATE`, append-only billing ledger.
  - Test Suite: `tests/integration/webhooks-api.test.ts` (32/32 integration tests covering all providers, concurrency bursts, replay protection, SSRF rejection, and invariant checks).
- **Production Status:** NOT EXECUTED IN PRODUCTION. PR #12 is CLOSED and unmerged (verified via `gh`, 2026-12-22). Remote `main` untouched. Zero live credentials configured.

---

## Phase 5E — Customer Billing Portal & Invoices UI

- **Source/local/CI verification:** PASSED on working branch `arena/01a0eb6e-cloudhost247`.
  - Architecture proposal document: `docs/PROPOSED_SCOPE_PHASE_5E_BILLING_PORTAL.md`.
  - Customer Invoice List: `frontend/src/pages/InvoicesPage.tsx` (`/invoices`).
  - Invoice Breakdown & Printable Receipt: `frontend/src/pages/InvoiceDetailPage.tsx` (`/invoices/:id`).
  - Self-Service Payment Initiation Modal: `frontend/src/components/PaymentModal.tsx` (Manual bank transfer instructions & sandbox simulation).
  - Billing Dashboard & Customer Ledger: `frontend/src/pages/BillingPage.tsx` (`/billing`) with real-time balance calculations.
  - Backend Customer Ledger Route: `GET /api/v1/billing/ledger` in `src/routes/billing.ts` & `src/services/billing-service.ts`.
  - Frontend Test Suites: `frontend/tests/unit/invoices-page.test.tsx`, `frontend/tests/unit/invoice-detail-page.test.tsx`, `frontend/tests/unit/payment-modal.test.tsx`, `frontend/tests/unit/billing-page.test.tsx`.
- **Invariants Preserved:** Non-authoritative client status views, integer-cent arithmetic, multi-tenant isolation (404 on unowned records), zero production execution.
- **Platform-tree completion (2026-12-22):** the `platform/` port is now gap-filled to the same spec — `platform/src/domains/billing.js` detail carries line items (catalog-resolved names via the parent order), payment-attempt history, linked order and billed-to customer; the list carries a server-computed per-currency summary (unpaid/paid counts, outstanding in integer minor units, currencies never merged); ledger rows carry `invoiceId` and the ledger response a standing block (active services, unpaid count). `BillingPage.jsx` renders summary cards, the outstanding alert, Pay now and ledger-to-invoice links; `InvoiceDetailPage.jsx` renders line items, payment history, the receipt identity block, and the Blockonomics deposit instructions from the Module #5 initiation quote (exact satoshis, never derived client-side). Pinned by the extended `platform/tests/spa-billing-screens.test.js`; full platform suite 884/884, SSR smoke and `vite build` green. No migrations (§6 exclusion).

---

## Phase 5F — Staff & Admin Billing Management & Financial Operations

- **Source/local/CI verification:** PASSED on working branch `arena/01a0eb6e-cloudhost247`.
  - Architecture proposal document: `docs/PROPOSED_SCOPE_PHASE_5F_ADMIN_BILLING.md`.
  - Database Migration Artifact: `database/migrations/0025_extend_auth_audit_log_for_admin_billing.sql` (widens `orders.payment_status` and extends `auth_audit_log` event types).
  - Staff Invoices Directory: `frontend/src/pages/AdminInvoicesPage.tsx` (`/admin/invoices`) with multi-field search and status filtering.
  - Staff Invoice Management Detail: `frontend/src/pages/AdminInvoiceDetailPage.tsx` (`/admin/invoices/:id`) with line items, ledger trail, and payment attempts.
  - Authorized Staff Refund Flow: `frontend/src/components/AdminRefundModal.tsx` and `POST /api/v1/admin/invoices/:id/refund` enforcing $\sum \text{refunds} \le \sum \text{payments}$.
  - Unpaid Invoice Cancellation: `POST /api/v1/admin/invoices/:id/cancel` cancelling unpaid invoices and active payment attempts.
  - Global Financial Ledger: `frontend/src/pages/AdminLedgerPage.tsx` (`/admin/ledger`) and `GET /api/v1/admin/billing/ledger`.
  - Test Suites: `tests/integration/admin-billing-api.test.ts`, `tests/integration/migration-0025.test.ts`, and frontend unit test suites in `frontend/tests/unit/admin-*.test.tsx`.
- **Platform-tree completion (2026-12-22):** the `platform/` port was verified against the same spec — invoice list with search/status filtering, detail, ledger filters, per-currency reconciliation computed from the append-only ledger, refund under the cap invariant (over-refund refused by name as `INVALID_REFUND_AMOUNT` before anything is written), cancel/void, and manual confirm/reject. Gap-filled in this pass: the list now joins the parent order (`orderId`/`orderNumber`) and pages; detail line items resolve product and plan names live from the catalog instead of echoing the stored description; the SPA directory gained summary cards, the `partially_refunded` filter and pagination, and the detail page a Plan column. Platform money/vocabulary differ from the TS tree by design: the refund amount is fixed-point major units (`amount`, not the spec's `amountCents`), cancelled invoices carry status `void` (orders take `cancelled`), orders have no `payment_status` column so refund state lives on the invoice and the ledger, and audits use the platform `admin_invoice_*` actions in `audit_logs`. Pinned by the new RBAC-matrix/refund-invariant block in `platform/tests/admin-billing.test.js` alongside the screen contract; full platform suite 893/893, SSR smoke and `vite build` green.

---

## Phase 5G — End-to-End Billing Lifecycle & Automated Reconciliation

- **Source/local/CI verification:** PASSED on working branch `arena/01a0eb6e-cloudhost247`.
  - Architecture proposal document: `docs/PROPOSED_SCOPE_PHASE_5G_RECONCILIATION.md`.
  - Automated Financial Reconciliation Engine: `src/services/reconciliation-service.ts` (`runFinancialReconciliation`).
  - Staff Reconciliation Health Endpoint: `GET /api/v1/admin/billing/reconciliation`.
  - Multi-Gateway E2E Lifecycle Suite: `tests/integration/billing-lifecycle-e2e.test.ts` (Order $\to$ Invoice $\to$ Payment $\to$ Settlement $\to$ Customer Ledger $\to$ Admin Review $\to$ Partial & Full Refund Lifecycle $\to$ Invariant Audit).
  - Full Platform Verification: **48 / 48 test files passing (371 / 371 total tests passing)** with 0 vulnerabilities.
- **Platform-tree completion (2026-12-22):** the automated reconciliation engine is ported as `platform/src/lib/reconciliation.js` (`runFinancialReconciliation(store)`) — the same B1–B5 + R1 invariant matrix, violations naming the offending record, audited-record counts, per-(entry_type, currency) ledger totals and latency. The admin route returns it as `report` alongside the untouched 5F money-position keys (the TS route wraps the report alone as `{ report }`). Adaptations are platform-shaped, not semantic: the checks compute over the table store instead of SQL JOINs, the settled payment status is `succeeded`, and `ledgerTotals.totalAmount` is a number (fixed-point major units) rather than the TS SQL string. The spec's L1 balance identity is definitional on both trees (balances are ledger-derived, never stored), so it is not a checkable invariant. `AdminBillingPage` renders the health verdict, the invariant matrix and any violations. Pinned by the new `platform/tests/billing-lifecycle-e2e.test.js` (manual partial→full refund lifecycle with ledger conservation, multi-item checkout + unpaid cancellation, sandbox settlement through the genuine webhook path, endpoint clean-health with the staff gate, and a planted-corruption pass proving B1/B3 violations are detected by record id) plus extended screen-contract pins; full platform suite 899/899, SSR smoke and `vite build` green. No migrations.
- **Production Status:** PREPARED AND TESTED ONLY. PR #12 is CLOSED and unmerged (verified via `gh`, 2026-12-22). Remote `main` untouched (zero drift).

---

## Phase 6 — App Marketplace, Manifest Catalog & the Deployment Pipeline

- **Source/local/CI verification:** PASSED on working branch `arena/01a0eeb2-cloudhost247` (PR #17, all CI checks green).
  - **Full platform verification: 54 / 54 test files passing (402 / 402 total tests), `tsc` clean, `vite build` clean.**
  - Overview document: `docs/PHASE_6_MARKETPLACE_DEPLOYMENTS.md`; agent operations guide: `docs/SERVER_AGENT.md`.
  - **Manifest catalog (52 applications, 23 categories):** `manifests/<slug>/manifest.yaml`, authored by `tools/build-manifests.py`, validated by zod (`src/marketplace/manifest-schema.ts`). Runtime is 100% DB-driven — no per-app deployment code exists.
  - **Migrations 0026–0040:** applications/versions/categories, installations, deployment queue + steps + events, servers + encrypted credentials + metrics, domain verification, backups, subscriptions, audit logs, platform settings.
  - **Importer:** `src/marketplace/import-service.ts` (+ `scripts/import-catalog.ts`, `npm run catalog:import`); admin validate/import routes; imported apps start `draft` and publish only through the approval workflow (spec §47).
  - **Deployment engine:** `src/deployments/engine.ts` — per-action step pipelines, manifest re-validation, one-retry steps, rollback of completed infra steps, capacity checks, env/secret generation; adapters: docker (via Server Agent), cPanel (WHM/UAPI only), Kubernetes (optional, off by default).
  - **Compose generator:** `src/deployments/compose-generator.ts` — per-customer projects, resource limits, 0600 `.env`, Traefik labels from manifest+domain; `cap_add` support.
  - **Worker:** `src/worker/` — registry of handlers, `FOR UPDATE SKIP LOCKED` claiming, lease expiry recovery, retries with backoff (`npm run worker`).
  - **Provisioning gate:** `src/services/provisioning-service.ts` — money→infrastructure only via verified webhooks; zero-total installs queue the same way; engine re-checks `orders.payment_status`.
  - **Server Agent:** `server-agent/` — zero-dependency Node service; fixed HMAC-signed operation set; the Docker socket never leaves the server; installer with hardened systemd unit.
  - **Platform infrastructure:** `infrastructure/docker/` (compose for API+worker+Postgres+Redis+Traefik, dev overlay, hardened image), `infrastructure/traefik/`, `infrastructure/backups/`.
  - **API:** public marketplace; customer installations/deployments (incl. SSE live console)/domains (real DNS TXT verification)/servers; admin apps workflow + versions, servers registry + rotation, deployments oversight, settings whitelist, audit log; inbound agent API.
  - **Frontend:** marketplace + app detail install wizard, My Apps, instance management (logs/backups/domains/config/deployments), live deployment console, dashboard integration, admin apps/deployments/servers/settings/audit pages.
  - **Tests added:** `tests/unit/manifest-catalog.test.ts`, `tests/integration/marketplace-installations.test.ts`, `tests/integration/worker-deployments.test.ts`, `tests/integration/agent-deployments-api.test.ts`, `tests/integration/domains-servers-admin.test.ts`. These found and fixed two real queue bugs (PG parameter typing in `recordHealthResult`/`failDeployment` that left deployments stuck `running`, and step-row duplication on retry).
  - **Lifecycle coverage:** `tests/integration/provisioning-lifecycle.test.ts` — end-to-end PAID path (checkout → invoice → sandbox webhook (HMAC-verified) → subscription + exactly one install deployment via the idempotent queue, duplicate webhook ignored), subscription dunning sweep (`active → past_due → grace_period → suspended` with a queued STOP deployment, idempotency-keyed `subscription-suspend:<id>:<ts>`), and health-check scheduling (one job per installation per 5-minute bucket, recent-check and circuit-breaker installations skipped, `max_attempts=1`). Schedulers extracted to `src/worker/sweeps.ts` (`scheduleHealthChecks`, `sweepSubscriptions`; settings `subscription.grace_period_days` / `subscription.suspend_after_days`, defaults 7 + 7).
- **Production Status:** PREPARED AND TESTED ONLY. `DEPLOYMENT_SIMULATION_MODE=false` is the default; deployments require registered servers with reachable agents.

---

## Phase 7 — Server OS Catalog & Provider Provisioning

- **Source/local verification:** PASSED on branch `arena/01a0ef49-cloudhost247`.
  - **Full platform verification: 56 / 56 test files passing (412 / 412 tests), backend/frontend TypeScript clean, production server + Vite build clean, and migration 0041 applies/idempotently verifies in the embedded PostgreSQL test engine.**
  - Migration artifact: `cloudhost247-node/database/migrations/0041_create_os_catalog_and_server_provisioning.sql` — normalized OS families/versions/lifecycle/architectures, providers/regions/datacenters, private image mappings, exact product availability, control-panel compatibility, provisioning jobs, SSH keys, notifications, and UNKNOWN backfill for existing servers.
  - Real compute path: verified payment → existing PostgreSQL deployment queue → dedicated compute provisioner → explicit adapter → provider/image/network/SSH/authenticated-agent health → READY/ACTIVE. Create and reinstall use persisted idempotency state; long jobs renew their queue leases.
  - Native provider integration: Hetzner Cloud. Other declared provider types fail closed unless an operator configures a real `generic_http` bridge implementing `docs/SERVER_PROVISIONING.md`; no compute mock is selected by production code.
  - Customer UI/API: dynamic plan/location/OS/version/architecture/SSH key/control-panel order flow, owned server inventory/detail/status/logs/actions, and confirmation-gated queued reinstall.
  - Admin UI/API: OS/version lifecycle, provider/location, image testing/activation, exact availability, jobs/logs/retry/cancel, metrics, and audit events.
  - Tests added: `tests/integration/server-infrastructure.test.ts`, `tests/unit/infrastructure-provider-registry.test.ts`, and `frontend/tests/unit/operating-system-selector.test.tsx`.
- **Production Status:** PREPARED AND LOCALLY TESTED ONLY. Migration 0041 has **NOT** been run against staging or production. No provider credential was configured, no live provider API was called, and no real Ubuntu 24.04 → Debian 13 acceptance run was performed. Live acceptance remains blocked on operator-supplied credentials, real image/location/product mappings, and a published self-contained server-agent installer.

---

## Phase 2 (Control Plane) — Core Infrastructure Abstraction & Provider Adapters

- **Source/local verification:** PASSED on branch `arena/01a0ef49-cloudhost247`.
  - **Full platform verification: 56 / 56 test files passing (418 / 418 tests), backend/frontend TypeScript clean, production server + Vite build clean.**
  - Migration artifact: `cloudhost247-node/database/migrations/0042_expand_infrastructure_providers_and_server_operations.sql` — expands provider types and adapter kinds to include `AWS`, `DIGITALOCEAN`, `VULTR`, `CONTABO`, `OVH`, `HETZNER`, `PROXMOX`, `VIRTUALIZOR`, `SOLUSVM`, `OPENSTACK`, and `GENERIC_HTTP`. Expands deployment actions and provisioning jobs to include `server_resize`, `server_snapshot_create`, `server_snapshot_restore`, and `server_snapshot_delete`.
  - Provider Adapter Architecture: Concrete adapters are implemented for Hetzner, DigitalOcean, Vultr, AWS EC2, Contabo, OVH, and Generic HTTP with fail-closed configuration validation (`validateConfiguration()`). The Contabo native adapter uses in-memory OAuth2 tokens, idempotent display-name lookup, Compute lifecycle, OS-image, reinstall, and snapshot operations; scheduled Contabo cancellation remains explicitly unavailable because it is not immediate deletion. Other declared adapter kinds remain fail-closed until their native client or an operator-owned Generic HTTP bridge is configured.
  - Server Operations API: Added customer endpoints `POST /api/v1/servers/:id/resize`, `POST /api/v1/servers/:id/snapshots`, `DELETE /api/v1/servers/:id/snapshots/:snapshotId`, and `POST /api/v1/servers/:id/snapshots/:snapshotId/restore` with SHA-256 bounded idempotency keys.
  - Worker Execution: Asynchronous execution of server resize and snapshot operations via the PostgreSQL-backed deployments queue.

---

## Phase 3 & 4 (Control Plane) — Control Panel Catalog, Commercial Plans, Adapters & Auto-Installer

- **Source/local verification:** PASSED on branch `arena/01a0ef49-cloudhost247`.
  - **Full platform verification: 58 / 58 test files passing (431 / 431 tests), backend/frontend TypeScript clean, production server + Vite build clean.**
  - **Migration artifact:** `cloudhost247-node/database/migrations/0043_create_control_panels_and_plans.sql` — extended `control_panels` with category (`SERVER_PANEL`, `APPLICATION_DEPLOYMENT_PLATFORM`, `SERVER_MANAGEMENT`), hardware requirements (min CPU, RAM, disk), compatible operating systems array, and native capability flags. Created `control_panel_plans` table for commercial licensing tiers, billing cycles, and domain/account quotas. Seeded all 18 requested control panel platforms and their starter plans.
  - **Control Panel Adapter Architecture:** Implemented unified `ControlPanelAdapter` interface and concrete adapters for all 18 platforms: Dokploy, Coolify, CloudPanel, cPanel, Plesk, DirectAdmin, CyberPanel, HestiaCP, FASTPANEL, aaPanel, Easypanel, Cosmos, Cloudron, Webuzo, Webmin, TinyCP, Kusanagi, and AdminBolt.
  - **Auto-Installer Engine:** Implemented `buildServerCloudInitWithControlPanel` in the central adapter registry to synthesize comprehensive Cloud-Init user-data scripts installing both the CloudHost247 monitoring agent and the automated platform setup routine.
  - **REST API:** Implemented Fastify endpoints `/api/v1/control-panels`, `/api/v1/control-panels/:slug`, `/api/v1/control-panel-plans`, and audit-logged administrative endpoints `/api/v1/admin/control-panels` and `/api/v1/admin/control-panel-plans`.
  - **Marketplace & Customer UI:**
    - `/hosting/control-panels` — Filterable marketplace with category tabs (`SERVER_PANEL`, `APPLICATION_DEPLOYMENT_PLATFORM`, `SERVER_MANAGEMENT`), keyword search, license filters (Free vs. Commercial), and pricing cards.
    - `/hosting/control-panels/:slug` — Deep-dive platform specification with system requirements, compatible OS chips, native capabilities checklist, and commercial license plans.
    - `/admin/control-panels` — Staff administration console for platform metadata, system requirements, and commercial license tier builders.
    - `/dashboard/servers/:id` — Enhanced server management dashboard displaying installed control panel cards, direct access links ("Open Panel Dashboard ↗"), default login instructions, snapshot creation, and destructive OS reinstall.
  - **Tests added:** `tests/integration/control-panels-api.test.ts` (7 tests) and `tests/unit/control-panel-adapters.test.ts` (6 tests).

---

## Phase 5 (Control Plane) — Authoritative DNS Management Engine

- **Source/local verification:** PASSED on branch `arena/01a0ef49-cloudhost247`.
  - **Full platform verification: 59 / 59 test files passing (435 / 435 tests), backend/frontend TypeScript clean, production server + Vite build clean.**
  - **Migration artifact:** `cloudhost247-node/database/migrations/0044_create_dns_zones_and_records.sql` — created `dns_zones` and `dns_records` tables with support for authoritative record types (`A`, `AAAA`, `CNAME`, `TXT`, `MX`, `NS`, `SRV`, `CAA`), priority fields, TTL limits, and default CloudHost247 nameservers (`ns1.cloudhost247.com`, `ns2.cloudhost247.com`).
  - **DNS Provider Architecture:** Created `DNSProvider` abstraction (`src/dns/types.ts`) and concrete drivers (`src/dns/providers.ts`) supporting Local Database, Cloudflare API, and AWS Route53 with fail-closed configuration checks.
  - **Correction (2026-10-02):** the Cloudflare and Route53 drivers named above shipped as stubs — every live call path threw `SERVICE_UNAVAILABLE`, and `createDnsProvider` had no production caller, so the REST routes wrote to the local tables only. Both are now real: Cloudflare delegates to the tested `src/integrations/cloudflare` client/zone/record modules, Route53 speaks the change-batch API via `@aws-sdk/client-route-53@3.1144.0`, and `src/dns/propagation.ts` wires all eight mutation points in `src/routes/dns.ts` so an external zone is provisioned upstream before its local row is written. See `docs/UNFINISHED-MODULES.md` row A11.
  - **REST API:** Implemented Fastify routes `/api/v1/dns/zones`, `/api/v1/dns/zones/:zoneId`, and record lifecycle operations `/api/v1/dns/zones/:zoneId/records` with RBAC tenant ownership validation.
  - **Customer Portal UI:** Built DNS Management interface at `/dashboard/dns` and `/account/dns` (`frontend/src/pages/DnsManagementPage.tsx`) allowing zone creation, record additions, inline edits, and deletions.
  - **Tests added:** `tests/integration/dns-api.test.ts` (4 tests).

---

## Phase 6 (Control Plane) — SSL / TLS Certificate Lifecycle & Baseline Network Firewall

- **Source/local verification:** PASSED on branch `arena/01a0ef49-cloudhost247`.
  - **Full platform verification: 60 / 60 test files passing (438 / 438 tests), backend/frontend TypeScript clean, production server + Vite build clean.**
  - **Migration artifacts:**
    - `0045_create_ssl_certificates.sql` — `ssl_certificates` schema with automated state machine (`PENDING`, `VALIDATING`, `ISSUED`, `EXPIRED`, `FAILED`, `REVOKED`), challenge types (`HTTP_01`, `DNS_01`, `MANUAL`), renewal tracking, and certificate/private key storage.
    - `0046_create_firewall_rules.sql` — `firewall_rules` schema for protocol (`TCP`, `UDP`, `ICMP`, `ALL`), port ranges, CIDR source blocks, rule actions (`ALLOW`, `DENY`), and panel profiles.
  - **Persistence & API Layer:**
    - `src/db/ssl.ts` & `src/routes/ssl.ts` — Certificate ordering, ACME issuance, CSR handling, certificate revocation, and automated renewal triggers.
      **Corrected 2026-11-13:** this line previously described ACME capability that did not exist — `/issue` and `/renew` wrote `ISSUED`
      plus a `+90 days` expiry without contacting any authority. Real issuance now lives in `src/ssl/acme-client.ts` (RFC 8555: JWS/ES256,
      single-use nonces, account/order/authorization/finalize/chain), `src/ssl/certificate.ts` (CSR + independent X.509 parsing) and
      `src/ssl/ssl-issuance-service.ts` (state machine), with the public HTTP-01 responder in `src/routes/acme-challenge.ts` and
      `acme_accounts`/`acme_challenges` in migration `0107`. `ISSUED` requires a CA-issued certificate whose SANs cover every ordered name.
      With no `ACME_DIRECTORY_URL` the route returns `503 SSL_ISSUANCE_NOT_CONFIGURED` and writes nothing. Tested against an independent
      loopback CA (`tests/integration/ssl-acme-issuance.test.ts`, 11 tests), cross-checked with `openssl x509`/`req`. **Never run against a
      public CA** — provider runtime is still CT-04, and certificate installation onto a hosting node is CT-01/CT-06.
    - `src/db/firewall.ts` & `src/routes/firewall.ts` — Server firewall rule listing, creation, deletion, and dynamic baseline application. Baseline rules derive from the installed control panel's required ports (e.g., cPanel opens 2083/2087, Dokploy opens 3000, Plesk opens 8443) alongside standard SSH (22), HTTP (80), and HTTPS (443).
  - **Customer Portal UI:**
    - `/dashboard/ssl` (`frontend/src/pages/SslManagementPage.tsx`) — SSL certificate overview, new certificate ordering wizard, validation challenge tracker, and auto-renew toggle.
    - `/dashboard/servers/:id` (`frontend/src/pages/ServerDetailPage.tsx`) — Interactive firewall manager tab allowing one-click baseline security application and custom ingress rule configuration.
  - **Tests added:** `tests/integration/ssl-firewall-api.test.ts` (3 tests).
  - **Migration artifact:** `cloudhost247-node/database/migrations/0043_create_control_panels_and_plans.sql` — extended `control_panels` with category (`SERVER_PANEL`, `APPLICATION_DEPLOYMENT_PLATFORM`, `SERVER_MANAGEMENT`), hardware requirements (min CPU, RAM, disk), compatible operating systems array, and native capability flags. Created `control_panel_plans` table for commercial licensing tiers, billing cycles, and domain/account quotas. Seeded all 18 requested control panel platforms and their starter plans.
  - **Control Panel Adapter Architecture:** Implemented unified `ControlPanelAdapter` interface and concrete adapters for all 18 platforms: Dokploy, Coolify, CloudPanel, cPanel, Plesk, DirectAdmin, CyberPanel, HestiaCP, FASTPANEL, aaPanel, Easypanel, Cosmos, Cloudron, Webuzo, Webmin, TinyCP, Kusanagi, and AdminBolt.
  - **Auto-Installer Engine:** Implemented `buildServerCloudInitWithControlPanel` in the central adapter registry to synthesize comprehensive Cloud-Init user-data scripts installing both the CloudHost247 monitoring agent and the automated platform setup routine.
  - **REST API:** Implemented Fastify endpoints `/api/v1/control-panels`, `/api/v1/control-panels/:slug`, `/api/v1/control-panel-plans`, and audit-logged administrative endpoints `/api/v1/admin/control-panels` and `/api/v1/admin/control-panel-plans`.
  - **Marketplace & Customer UI:**
    - `/hosting/control-panels` — Filterable marketplace with category tabs (`SERVER_PANEL`, `APPLICATION_DEPLOYMENT_PLATFORM`, `SERVER_MANAGEMENT`), keyword search, license filters (Free vs. Commercial), and pricing cards.
    - `/hosting/control-panels/:slug` — Deep-dive platform specification with system requirements, compatible OS chips, native capabilities checklist, and commercial license plans.
    - `/admin/control-panels` — Staff administration console for platform metadata, system requirements, and commercial license tier builders.
    - `/dashboard/servers/:id` — Enhanced server management dashboard displaying installed control panel cards, direct access links ("Open Panel Dashboard ↗"), default login instructions, snapshot creation, and destructive OS reinstall.
  - **Tests added:** `tests/integration/control-panels-api.test.ts` (7 tests) and `tests/unit/control-panel-adapters.test.ts` (6 tests).

---

## Phase 7 (continued) — Console access, server templates, and the cancellation lifecycle

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 70 / 70 test files passing (515 / 515 tests), backend and frontend TypeScript clean.**
  - **No migration required:** `provisioning_jobs.operation` already allowed `DELETE` and `deployments.action` already mapped `server_delete`; the gap was that nothing ever requested one.
  - **Serial console:** `POST /api/v1/servers/:id/console` issues a provider console session to the owner only — the single server action answered in request scope, since the credential is only useful in the requesting browser. Ownership 404, capability 400, pre-provision 409, and an unconfigured provider 503 through the new `src/infrastructure/providers/error-mapping.ts`. The session URL/password are never logged, audited or stored; the audit record `SERVER_CONSOLE_OPENED` holds only the server and provider ids.
  - **Server templates:** `server_product_configurations` is named for what it is in the admin UI (`/admin/infrastructure/availability` → "Server templates"), rather than adding a duplicate registry that could disagree with the ordering and reinstall queries. The create form can now grant the `console` capability.
  - **Cancellation and termination:** `POST /api/v1/servers/:id/cancel` with `AT_PERIOD_END` (revocable via `DELETE /api/v1/servers/:id/cancel`, honours the paid term, flags `cancel_at_period_end`) or `IMMEDIATE` (typed `"DELETE"` confirmation, cancels subscriptions, enqueues the `DELETE` job). `sweepScheduledTerminations` runs in the worker every 15 minutes and on demand via `POST /api/v1/admin/server-terminations/sweep`. Destruction always runs through the queue and adapter; the `servers` row is kept as `retired` so orders, invoices and audit history survive; a server that never reached the provider is retired directly rather than faking a provider call. Completion raises a once-only `SERVER_TERMINATED` notification.
  - **Customer UI:** "Open console" action and session panel, plus a danger zone on `/dashboard/servers/:id` offering cancel-at-term or destroy-now with the typed confirmation, a revoke path, and a "Cancels on …" hint on the server list.
  - **Tests added:** `tests/integration/server-console.test.ts` (5), `tests/unit/provider-error-mapping.test.ts` (4), `tests/integration/server-termination.test.ts` (7).

---

## Phase 7 (continued) — Notification email delivery that actually retries

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 71 / 71 test files passing (522 / 522 tests), backend and frontend TypeScript clean.**
  - **Migration artifact:** `cloudhost247-node/database/migrations/0049_notification_outbox_delivery_scheduling.sql` — adds `next_attempt_at` and `max_attempts` to `notification_outbox`, a partial due-row index, and re-arms rows previously parked only because nothing was configured. Additive; existing rows become due immediately.
  - **Decoupled delivery:** `createNotification` in `src/services/notification-service.ts` writes the durable in-app row and queues its email copy; no HTTP happens on the path that is finishing a customer's server. `src/services/notification-outbox-service.ts` drains the queue in the worker every minute, claiming rows by pushing `next_attempt_at` forward so concurrent workers never send the same email twice.
  - **Failure classification:** unconfigured webhook and `401`/`403` park as `CONFIGURATION_REQUIRED` and are retried every 15 minutes without consuming the attempt budget; `408`/`429`/`5xx`/network errors back off 1 → 5 → 15 → 60 → 240 minutes up to `max_attempts`; other `4xx` fail permanently; `2xx` is never re-sent.
  - **Operator visibility:** `GET /api/v1/admin/notification-outbox` and `POST /api/v1/admin/notification-outbox/drain`, surfaced as a "Notification delivery" panel on `/admin/infrastructure/logs` listing every stuck or failed delivery with its reason.
  - **Tests added:** `tests/integration/notification-outbox.test.ts` (7).

---

## Phase 7 (continued) — Provider state reconciliation

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 72 / 72 test files passing (529 / 529 tests), backend and frontend TypeScript clean.**
  - **Migration artifact:** `cloudhost247-node/database/migrations/0050_server_state_reconciliation.sql` — adds `servers.last_reconciled_at` and a partial index so the sweep can round-robin oldest-checked first. Additive and nullable.
  - **Closed gap:** health checks only ran once, during provisioning. A server powered off from the provider's own console, re-addressed, or destroyed outside CloudHost247 kept showing its old state on the dashboard forever.
  - **`src/services/infrastructure-reconciliation-service.ts`:** asks each provider what it actually has (worker every 10 minutes, bounded batch). Power state and IP are adopted; an image mismatch is reported but never rewritten (the catalog, not a provider string, decides which OS was sold); a missing resource is flagged without deleting the record, and only confirms `retired` when the platform was already deleting it; an unreachable or unconfigured provider changes nothing about the server, while `last_reconciled_at` still advances so one broken integration cannot starve the fleet.
  - **Operator surface:** `GET /api/v1/admin/server-drift`, `POST /api/v1/admin/server-reconciliation/sweep`, and a "Provider state drift" panel on `/admin/infrastructure/logs`. Every finding is audited as `SERVER_DRIFT_<kind>`.
  - **Tests added:** `tests/integration/server-reconciliation.test.ts` (7).

---

## Phase 7 (continued) — Provider image re-verification

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 73 / 73 test files passing (535 / 535 tests), backend and frontend TypeScript clean.**
  - **No migration required:** the freshness signal is `server_os_images.verified_at` plus a `metadata.revalidationAttemptedAt` stamp, both already available on the existing table.
  - **Closed gap:** a provider image mapping was proven exactly once, when an operator pressed "Test" before enabling it. If the provider later withdrew, renamed or re-architected that image, the catalog kept selling it and the failure only surfaced after the customer had paid.
  - **`src/services/os-image-revalidation-service.ts`:** re-asks providers about the stalest enabled mappings (worker every 6 hours, bounded batch, oldest-checked first). An image the provider still offers has its `verified_at` refreshed; one that is gone or reports a different architecture is set to `INVALID` with the provider's reason and audited as `OS_IMAGE_INVALIDATED`; an unreachable, unconfigured or rate-limited provider changes nothing, because an outage is not evidence that an image was withdrawn. Every attempt stamps `metadata.revalidationAttemptedAt` first, so one dead provider cannot hold the head of the queue.
  - **Blast radius:** ordering and reinstall join through `ACTIVE` images with a non-null `verified_at`, so an invalidated mapping leaves the customer flow immediately, while servers already running that image keep their `os_image_id` and are untouched. `DRAFT`, `DISABLED` and `INVALID` rows are never re-checked, and the sweep never promotes a mapping to `ACTIVE` on its own — enabling stays an operator decision.
  - **Operator surface:** `GET /api/v1/admin/os-image-verifications` (stale/invalidated mappings with reasons), `POST /api/v1/admin/os-images/revalidate`, and a "Re-check enabled mappings" button on `/admin/infrastructure/os-images` reporting how many were checked, withdrawn and unreachable.
  - **Tests added:** `tests/integration/os-image-revalidation.test.ts` (6).

---

## Phase 7 (continued) — Acceptance flow under test, and honest template capabilities

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 74 / 74 test files passing (540 / 540 tests), backend and frontend TypeScript clean.**
  - **No migration required.**
  - **Closed gap 1 — the acceptance flow was only half covered.** Ordering, payment gating and provisioning to `READY` were tested, and reinstall was tested at its edges (ownership, confirmation, image resolution), but nothing executed a `REINSTALL` job through the worker. `tests/integration/server-reinstall-acceptance.test.ts` now runs the whole of spec §50 against a stub adapter: order → pay → one queued job → provider create → health gates → `READY` → `SERVER_READY` notification, then a confirmed reinstall onto Debian 13 that resolves the Debian mapping server-side, installs it, flips `operating_system_version_id`/`os_image_id`, notifies `SERVER_REINSTALLED` and audits `SERVER_REINSTALL_COMPLETED`. It also pins the two refusals: an unconfirmed or non-owner reinstall creates no job, and a reinstall that fails at the provider leaves the previously installed OS recorded rather than advertising one the server is not running.
  - **Closed gap 2 — a server template could promise what its provider cannot do.** `metadata.capabilities` drove the customer's action buttons and the API's accept list, but nothing checked it against the adapter. An operator could enable `rescue` on an AWS template; the customer would click it and get a job that fails with `UNSUPPORTED_OPERATION` after the fact. Template creation and enablement now validate every requested capability against `ADAPTER_PROFILES`, rejecting the row with a specific message; `start`/`stop`/`reboot`/`shutdown` are available on every adapter that can be activated for production (the incomplete native AWS and Contabo adapters cannot be activated). The admin form disables what the selected provider cannot do and lists what it can, instead of hard-coding `reinstall: true`.
  - **Tests added:** `tests/integration/server-reinstall-acceptance.test.ts` (4), plus one case in `tests/integration/infrastructure-admin-operations.test.ts`.

---

## Phase 7 (continued) — Monitoring the customer can actually see

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 75 / 75 test files passing (545 / 545 tests), backend and frontend TypeScript clean.**
  - **No migration required:** `server_metrics` and `GET /api/v1/servers/:id/health` already existed; nothing in the customer UI ever called them.
  - **Closed gap:** spec §21 lists Monitoring as a server action, and the agent has been reporting CPU, load, memory, disk and uptime since `0039_create_server_metrics.sql` — but the only consumer was the admin provisioning page. A customer could not see a single measurement from their own server.
  - **`Monitoring` panel on `/dashboard/servers/:id`:** CPU, one-minute load, memory, disk, uptime and the capture timestamp, read from the authenticated agent's last report. A server that has never reported says so rather than rendering zeroes, and a report older than five minutes is labelled as the last one received rather than the current state — a silent agent and an idle server look identical in a gauge, and only one of them is fine. The panel degrades to the "not reported yet" state if the health endpoint fails, so monitoring can never take the server page down.
  - **Tests added:** `frontend/tests/unit/server-detail-page.test.tsx` (5) — provisioning-job status with its failure reason and attempt count, the empty and stale monitoring states, and the reinstall confirmation: the destructive warning is present, the action stays disabled until `REINSTALL` is typed exactly (`reinstall` does not arm it and sends nothing), and the submitted payload carries only catalog ids plus the confirmation, never a provider image reference.

---

## Phase 7 (continued) — Rescue mode, implemented where it really exists

- **Source/local verification:** PASSED on branch `arena/01a0f219-cloudhost247`.
  - **Full platform verification: 76 / 76 test files passing (551 / 551 tests), backend and frontend TypeScript clean.**
  - **No migration required:** rescue state rides on `servers.status` and `servers.metadata.rescue`; no credential is persisted, so there is nothing to store.
  - **Closed gap:** spec §21 lists Rescue Mode, and the `RESCUE` job operation existed since `0041`, but no adapter implemented it — every profile declared `rescue: false`, so the endpoint could only ever return 400, and a template that forced the flag on produced a job that failed with `UNSUPPORTED_OPERATION` after the customer clicked.
  - **Real implementations only:** Hetzner (`enable_rescue` + `reset`, `disable_rescue` + `reset`) and OpenStack (Nova `rescue` / `unrescue`) now implement it and declare `rescue: true`. Every other adapter refuses through a shared `unsupportedRescue()` with a non-retryable `UNSUPPORTED_OPERATION`, and keeps the capability `false` so the template validation added in the previous round stops the button being offered at all.
  - **Request-scoped, like the console, and for the same reason:** the provider's one-time root password is only useful in the browser that asked for it. `POST /api/v1/servers/:id/rescue` returns it directly and writes it nowhere — not a job payload, not a log line, not an audit row, not a column. `DELETE` on the same path leaves rescue and reboots into the installed OS. While rescue is active the server is `maintenance`, which is honest: it is up, but it is not running the customer's operating system.
  - **Customer UI:** a capability-gated "Boot into rescue" action plus a rescue panel that shows the credentials once, says plainly that CloudHost247 did not store them, and offers "Leave rescue mode". After a reload the panel states the credentials were shown once and are gone rather than pretending to still have them.
  - **Tests added:** `tests/integration/server-rescue.test.ts` (6) — capability refusal, ownership 404, a provider with no rescue API refusing without changing the server, the full Hetzner enter/leave request sequence, and an assertion that the generated password appears in neither `servers.metadata` nor `audit_logs`.

### A6 — rescue extended to every provider whose API genuinely offers it

- **Source/local verification:** full node unit suite 52 / 52 files (288 / 288 tests) and
  `tests/integration/server-rescue.test.ts` (6 / 6) pass; backend TypeScript clean.
- **OVH Public Cloud — implemented.** OVH's own CLI enters rescue with
  `POST /cloud/project/{serviceName}/instance/{instanceId}/rescueMode` and the body
  `{"rescue": true}` (plus an optional `imageId`), and exits with `{"rescue": false}`; the one-time
  root password is served on the instance resource as `rescuePassword` while rescue is active. The
  adapter posts the same body, reads the password from the instance, returns it in request scope and
  stores it nowhere. The community-reported `400 "instance is in ACTIVE status"` is an OVH-side issue
  with the endpoint, not a different API: the documented call is the one implemented.
- **Contabo — implemented.** The published OpenAPI client (used by Contabo's own `cntb`) contains
  `POST /v1/compute/instances/{instanceId}/actions/rescue` with a body of `rootPassword` (a
  **secretId**), `sshKeys` (secretIds) or `userData`. Because the API never accepts a plaintext
  password, the adapter reuses the template's SSH-key secrets when they exist and otherwise stores a
  freshly generated password as a Contabo secret (`POST /v1/secrets`, type `password`, matching
  Contabo's documented complexity rule) and passes that secret's id. Contabo has no unrescue action:
  the next restart boots the installed OS, so `disableRescue` restarts the instance. A 2023 vendor
  report of the rescue action returning success without acting is recorded here as a live-account
  caveat, not hidden.
- **Mock — implemented.** The development-only adapter moves its own state machine to `rescue` and
  back, so the ordering → queue → worker → UI path can exercise rescue with no provider at all. It
  still fails closed without `ALLOW_MOCK_PROVIDER=true` and never calls `fetch`.
- **SolusVM — implemented (2026-10-02).** `action=vserver-rescue` on the Admin API the adapter already
  authenticates against, with `rescueenable` (1 = 4.x 64-bit, 2 = 3.x 64-bit, 3 = 3.x 32-bit) and
  `rescuedisable`; the response's login user, password, ip and port became the returned session, the
  next restart boots the installed OS (SolusVM reboots into rescue, so `rebooted: true`), and an arm64
  server is refused with an explicit message rather than booted into an x86 kernel. A response with no
  login user fails non-retryably instead of inventing one. This was added after the body of this
  section was written and the section was not updated at the time — corrected here, not claimed as new.
- **Vultr — implemented (2026-10-03).** Rescue mode is a **bare-metal portal feature** on Vultr, so
  there is deliberately no `rescue` operation to call; the documented recovery path for a *cloud*
  instance is to boot **SystemRescue** from the **public ISO library**. API v2 exposes every step:
  `GET /v2/iso-public` lists the library (`public_isos[]` with id/name/description), and
  `POST /v2/instances/{id}/iso/attach` with `{iso_id}` attaches the image, after which the instance is
  rebooted. `enableRescue` resolves the SystemRescue entry from the live library at call time (ids
  change as the image is updated) and matches it to the server's architecture — an arm64 instance needs
  an entry naming arm64/aarch64, because booting an x86 kernel into ARM is worse than refusing. The
  returned session carries no password: SystemRescue signs in at the serial console as `root` with no
  password, and the `notes` field says exactly that. Exit is `POST /v2/instances/{id}/iso/detach`,
  which Vultr's docs (and its own Go client) describe as detaching the ISO **and rebooting the
  instance** — so it is the whole way back to the installed OS, with no second reboot call. When the
  library lists no SystemRescue image the failure is a non-retryable `PROVIDER_ERROR`; when it lists
  none for the requested architecture it is a non-retryable `UNSUPPORTED_OPERATION`, and nothing is
  attached in either case.
- **Still refused, with the reason recorded:** AWS (EC2 has no native rescue mode; the documented
  path is a manual stop/detach/attach workflow, not a provider call), DigitalOcean (Recovery ISO and
  console are control-panel only; the API v2 droplet action list has neither), Proxmox VE (no rescue
  endpoint) and Virtualizor (rescue exists only in the enduser API on port 4083, while this adapter
  holds Admin API/4085 credentials). Their profiles stay `rescue: false` and `unsupportedRescue()`
  throws a non-retryable `UNSUPPORTED_OPERATION` before any request, which
  `tests/unit/provider-capability-truth.test.ts` and `tests/unit/provider-rescue.test.ts` pin.
- **Capability matrix:** `rescue: true` covers **eight of the twelve adapters** — Hetzner,
  OpenStack, OVH, Contabo, SolusVM, Vultr, `generic_http` (operator bridge) and the development mock —
  and the four that refuse are AWS, DigitalOcean, Proxmox VE and Virtualizor. The profile notes state
  the exact call each implementation uses. `tests/unit/adapter-capability-matrix.test.ts` (76) pins
  every cell in both directions, so a refusal and a flag can no longer disagree silently — which is
  precisely how both stale claims in this section survived until now.

---

## Phase 7 (continued) — EC2 reinstall and root-volume restore, behind an explicit opt-in

- **Source/local verification:** PASSED on branch `arena/01a0f9c1-cloudhost247`.
  - **Full platform verification: 102 / 102 test files passing (751 / 751 tests), backend and frontend TypeScript clean.**
  - **No migration required.**
  - **Closed gap:** the AWS profile declared `reinstall: false` and both `reinstallServer()` and `restoreSnapshot()` refused with a message pointing at a replacement-instance workflow that did not exist. The two EC2 workflows EC2 actually supports are now implemented, and they are the reason the profile kept saying no.
  - **Reinstall is a replacement instance.** `reinstallServer()` describes the source, builds a launch in the same availability zone, subnet and security groups, with the same instance type and key, tagging it `cloudhost247:replacement-for=<old id>` and `cloudhost247:idempotency=<new key>`, launches it from the requested AMI, and then **stops** the previous instance. It never terminates it: the old volumes stay attached and recoverable, and the returned `ProviderServer` carries `metadata.replacement` with the previous id, its state and the action taken, so the orchestrator can record which instance superseded which. The previous idempotency tag is deliberately not carried forward — two instances answering the same lookup would be worse than none.
  - **Root-volume restore is in place, on the same instance.** `restoreSnapshot()` creates a volume from the snapshot in the instance's own availability zone, stops the instance, detaches the old root volume (kept, not deleted), attaches the new one at the same device name, and restarts the instance only if it was running before. It refuses before the first mutating call when the snapshot is not `completed` (retryable `IMAGE_UNAVAILABLE`), when the instance is not in a running/stopped state, or when no root device or zone can be discovered.
  - **Guarded by deployment opt-in, not by a code comment.** Both workflows require `AWS_ALLOW_ROOT_VOLUME_REPLACEMENT=true` (or the provider-prefix equivalent); without it every call fails with a non-retryable `UNSUPPORTED_OPERATION` **before a single AWS request is sent**, and the profile keeps advertising `reinstall: false`. The static profile cannot know a deployment's IAM scope, so the capability stays off until an operator says otherwise; the profiles notes now say exactly that. `deleteSnapshot()` is implemented for real (it only ever touches the id it was given).
  - **The request construction is a pure module** (`aws-replacement.ts`): guards, tags and the launch object are asserted without an AWS client, so the destructive-path rules are testable and live in one place.
  - **Tests added:** `tests/unit/aws-replacement.test.ts` (12) — both workflows refusing with no commands sent when the flag is off, snapshot deletion and its input guard, the replacement command order and launch shape (AMI, type, subnet, security groups, zone, key, user data, tags), the assertion that `TerminateInstancesCommand` is never sent, the in-place restore command order including the detached old volume and the `Device` name, a stopped instance staying stopped, and the two refusal paths. Backend and frontend TypeScript compile clean.
  - **Still honest about what is missing (corrected 2026-10-03):** the two items this bullet used to name are no
    longer missing. CloudWatch metrics were implemented on 2026-10-02 (§A4 metrics: `GetMetricStatistics` over
    `AWS/EC2`), and the console was replaced on 2026-10-03 by a real EC2 serial console session — the round-11
    section at the end of this document records why the previous `GetConsoleOutput` implementation was not the
    capability the flag promised. **Rescue mode is the one EC2 capability still refused**, and the reason is
    recorded rather than implied: EC2 exposes no rescue-boot API, and the documented recovery paths for an
    unbootable instance are the serial console (now implemented as the console) and restoring the root volume
    from a completed snapshot (implemented behind `AWS_ALLOW_ROOT_VOLUME_REPLACEMENT`).

---

## A7 — deployment adapter operations that were refused, now real (or honestly still refused)

- **Source/local verification:** PASSED on branch `arena/01a0f9c1-cloudhost247`.
  - **Full platform verification: 105 / 105 test files passing (782 / 782 tests), backend and frontend TypeScript clean.**
  - **No migration required.**
- **cPanel — start/stop now mean the account's own state.** A cPanel server has no container, so
  `startApplication`/`stopApplication` previously threw. They now use what cPanel actually has:
  suspension. `stop` calls WHM `suspendacct` with a reason (cPanel's own definition blocks the
  account's web, mail and FTP), `start` checks `accountsummary` and calls `unsuspendacct` only when
  the account really is suspended. `restartApplication` and `applicationLogs` still refuse —
  cPanel exposes no per-account process restart and the platform cannot read inside a customer's
  account — and the refusals are explicit rather than silent successes.
- **cPanel — status and backups are real UAPI/WHM operations.** `applicationStatus` reads WHM
  `accountsummary`: suspended means `running: false`, a missing account is `ACCOUNT_NOT_FOUND`,
  and health stays `unknown` because cPanel has no application health signal. `runBackup` calls
  UAPI `Backup::fullbackup_to_homedir`, then polls the account's own `Backup::list_backups` until a
  new archive reports `complete`, and returns the **server-side** path (`/home/<user>/<archive>`)
  and size. cPanel's UAPI has no remote-download function, so the platform does not claim to hold a
  copy it does not have. `restoreBackup` calls UAPI `Backup::restore_backup` with the file name
  only, after refusing any archive outside `/home/<user>/` — a restore overwrites the account's
  files and must never be pointed at an arbitrary path.
- **Application restores quiesce a running docker-compose project (2026-10-03).** `restorePipeline`
  restored straight into the project directory while the containers were still up, and the customer
  route allows `restore` on a `healthy` installation — so a running database's volume data was
  replaced under it and the `compose.yaml` on disk stopped matching the containers that were running.
  The pipeline now consults `DeploymentAdapter.restoreRequiresStoppedApplication`: docker-compose
  declares it, cPanel and Kubernetes do not (cPanel restores an account's home directory through the
  panel's own live UAPI path; Kubernetes refuses restores). The application is stopped, the restore
  runs, and it is started again and health-probed — including when the restore itself fails, because
  a failed restore must not leave a customer's app down. An installation that was already `stopped`
  is restored without being started. The same pass added the ownership re-check the pipeline was
  missing: the route scopes a backup to its installation, and the engine now verifies
  `backup.installation_id === installation.id` again at the point that overwrites the data.
- **Restores verify the archive they apply (2026-10-03).** The platform records the sha256 the agent
  computes when a backup is taken, and the restore path never used it: the agent extracted whatever
  was on disk at that path. Gross damage trips the agent's `tar -t` pass, but damage that still
  decompresses — one flipped byte inside a member, a partially written archive — passes it and is
  extracted over the live project, surfacing later as quietly wrong data. The pipeline now passes
  `backups.checksum` down through the adapter to the agent, which verifies it before reading or writing
  anything and refuses on a mismatch, naming both digests. It is an integrity check against corruption,
  not authentication (the same agent computes the digest at backup time). A backup row with no checksum
  restores as before, and the adapter's message says "Restored" without the "verified against the
  recorded checksum" clause, so the absence of a check is never read as a passed one. The agent's
  hashing is now streamed in both directions rather than buffering the whole archive.
- **A destructive restore is now preceded by a safety snapshot of the current state (2026-10-03).**
  The open item the quiesce and checksum fixes recorded — "a destructive restore is not preceded by
  a safety snapshot of the current state, so 'restore the backup I took an hour ago' cannot be
  undone" — is closed. The same `restoreRequiresStoppedApplication` declaration that names a restore
  as a directory replacement now also names it as needing an undo copy: before the application is
  stopped and before a single byte is replaced, the pipeline takes a backup through the ordinary
  agent path and records it as `backup_kind = 'safety_snapshot'` (migration 0069), tied to the
  restore's deployment. The snapshot is a real backup row — same checksum, same retention, visible
  in the customer's backup list with a "safety snapshot" label — because restoring that row IS the
  undo. Fail-closed: when the snapshot fails, the restore is refused with `Nothing was changed`,
  the failed attempt is recorded as a failed snapshot row, and the untouched installation keeps its
  real status (a new `installationTouched` flag on `DeploymentExecutionError` stops pure validation
  refusals — foreign backup, incomplete backup, failed safety snapshot — from repainting an
  untouched application as `failed`). Adapters that restore live (cPanel's own UAPI path) take no
  snapshot, pinned alongside the quiesce behaviour.
- **The agent's `includes` report is stored on the backup row (2026-10-03).** The open item row A22
  recorded — "the reply's `includes` block is still not stored" — is closed by migration 0070:
  `backups.includes` jsonb holds `{ volumes, databases }` verbatim with the same shape guard and
  three-state discipline as 0068 (NULL is an older agent, never "nothing inside"). The docker
  adapter passes it through beside the dump evidence, both engine backup paths persist it, the
  backups endpoint returns it, and the Backups tab shows the volumes evidence where it was recorded.
- **Defect fixed while wiring it:** the cPanel username was derived by stripping non-lowercase
  characters, so `My-Project` became `roject`. Derivation now lowercases first, guards a leading
  digit with the `u` prefix and caps at cPanel's 16 characters, and every cPanel path (deploy,
  status, stop, backup, restore) uses the same function.
- **Kubernetes — real API paths.** Objects were applied to `/apis/namespaced/...`, which is not a
  Kubernetes route. Each rendered kind now maps to its own group/version/resource collection
  (`/api/v1/namespaces/{ns}/secrets`, `/apis/apps/v1/namespaces/{ns}/deployments`, …), created with
  POST; a 409 re-PUTs the desired body with the live `resourceVersion` so a concurrent writer is
  not silently overwritten. The Secret is applied before the PVCs and Deployment that reference it.
- **Kubernetes — lifecycle through the cluster's own mechanisms.** `stop` patches `spec.replicas`
  to 0 and records the previous count in a `cloudhost247.io/last-replicas` annotation; `start`
  restores that count (or 1); `restart` patches the pod template's
  `kubectl.kubernetes.io/restartedAt` annotation — the mechanism behind `kubectl rollout restart` —
  instead of deleting pods. `applicationStatus`/`runHealthcheck` read the Deployment and its Pods
  (available vs desired replicas, ready pods, restart counts, conditions) and never assume health;
  `applicationLogs` streams the newest pod's log with a bounded `tailLines`.
- **Kubernetes — teardown discovers the live object set by label** instead of guessing names, so
  PVCs and any renamed object are removed too; missing objects are not an error.
- **Kubernetes — backups stay refused, with the reason recorded.** The platform's backup contract
  requires a retrievable archive (storage path, size, checksum) it can restore and verify; Velero
  backups are cluster-side and asynchronous. `runBackup`/`restoreBackup` return a structured
  `K8S_BACKUP_REQUIRES_VELERO` failure (the engine marks the backup row failed with a message an
  operator can act on) rather than recording an empty success.
- **Docker — hosting operations point at the right adapter.** `provisionHosting`/`suspendHosting`/
  `terminateHosting` returned a thrown `UnsupportedOperationError`; they now return a structured
  `HOSTING_REQUIRES_CPANEL_ADAPTER` failure, consistent with the rest of the adapter contract and
  with spec §35 ("do not deploy Docker applications into ordinary cPanel hosting").
- **Tests added:** `tests/unit/deployment-adapter-operations.test.ts` (17) — cPanel suspension
  start/stop, status truthfulness, the UAPI backup/restore flows (including the home-directory
  path guard), the username derivation; Kubernetes collection mapping, idempotent apply with
  `resourceVersion`, replica stop/start, the rollout-restart annotation, health and log reads,
  label-discovered teardown, the structured backup refusal, and the disabled switch.

---

## A8 — undeclared provider adapters fail closed, non-retryably

- **Source/local verification:** PASSED on branch `arena/01a0f9c1-cloudhost247`.
  - **Full platform verification: 106 / 106 test files passing (788 / 788 tests), backend and frontend TypeScript clean.**
  - **No migration required.**
- **The accepted adapter list is now derived, not duplicated.** `ADAPTER_KINDS` is computed from
  `ADAPTER_PROFILES`, and the admin API's provider schema (`z.enum`) uses it, so a provider row can
  no longer be saved with an adapter kind that has no implementation — and a new profile cannot be
  added while the API silently refuses it. The registry's fallback stays what it should be: a
  last-resort guard for a row that predates or bypasses the API.
- **The refusal is no longer a retry invitation.** An undeclared kind used to fail with
  `SERVICE_UNAVAILABLE`, which the error mapper renders to the customer as "temporarily
  unavailable. Please try again shortly" — advice that can never succeed, because only a build
  change adds an adapter. It now fails with a non-retryable `UNSUPPORTED_OPERATION` naming the
  provider kind and stating that no native adapter is implemented for it in this build; the
  customer-facing mapping is a 400 `VALIDATION_ERROR` ("This action is not supported for this
  server."), never a 503 retry.
- **Pinned across the whole contract.** `tests/unit/undeclared-adapter-fail-closed.test.ts` (6)
  enumerates every method of the adapter interface — all 26 — and asserts each rejects with
  `UNSUPPORTED_OPERATION` + `retryable: false` with the network disabled, so a newly added
  operation cannot slip through unimplemented or silently succeed; it also asserts the fallback is
  never substituted by the mock, that every declared kind resolves to its own adapter, and that a
  provider described as undeclared is reported not-ready with all capabilities false and the reason
  "adapter implementation" missing.

## A9 — external payment webhook pipeline (Phase 5D): verified, and the freeze is now enforced

- **Source/local verification:** PASSED on branch `arena/01a0f9c1-cloudhost247`.
  - **No new migration.** Migration 0024 remains prepared-only and NOT executed in production.
- **The pipeline was re-verified as real and registered.** `src/routes/webhooks.ts` is wired into
  `src/app.ts` (raw-body capture via `addContentTypeParser('application/json', { parseAs: 'buffer' })`,
  both `POST /api/v1/webhooks/:gateway` and `POST /api/v1/webhooks/payment/:provider`). The service
  verifies the gateway signature against the raw body **before** parsing JSON or touching the
  database, records a SHA-256 payload hash, takes a 60-second lease with expired-lease takeover, and
  applies payment/invoice/order/ledger changes in one transaction. Handlers exist for
  `sandbox`/`stripe`/`paypal`/`paystack`; the integration suites pass: `tests/integration/webhooks-api.test.ts`,
  `payments-api.test.ts`, `payments-schema.test.ts` — **73 / 73 tests**.
- **A frozen pipeline on a production host must fail closed, so that is now pinned.** Every webhook
  gateway refuses a delivery when its signing secret is not configured — including PayPal with no
  `PAYPAL_WEBHOOK_ID`, which refuses before any outbound certificate call.
  `tests/unit/webhook-secret-fail-closed.test.ts` (4) pairs each rejection with a positive control
  signed by the same secret, so a gateway that returned `false` unconditionally cannot pass.
- **The freeze itself can no longer be reversed by a routine deploy.** See §Standing restrictions:
  `database/migrate.ts` quarantines 0023/0024/0025/0041, so a production migration run cannot execute
  the webhook ledger migration as a side effect of an unrelated release.
  `tests/integration/migration-quarantine.test.ts` (8) pins the quarantined set, the doc-to-code list,
  the fail-closed whole-run refusal, the standalone skip, the explicit authorization path, and that
  `migrate status` marks them; `tests/integration/migrate.test.ts` was updated for the new production
  semantics. **Superseded 2026-12-22:** the migration quarantine was lifted in code after frozen-set
  review (§Frozen-set review below) — a confirmed production run now applies 0024 like any other
  migration. The pipeline's own operational freeze (no live-gateway verification performed, no
  production secrets configured) is unchanged.
- **Nothing about authorization changed.** `docs/PROPOSED_SCOPE_WEBHOOK_PIPELINE.md` keeps its
  "NOT AUTHORIZED · NOT IMPLEMENTED · NOT DEPLOYED" stamp, migration 0024 remains prepared-only, PR #12
  remains open and unmerged, and no production database, credential, or financial record was touched.

## A10 — AI Control Plane (`src/ai-os/`): registry-gated workforce, approvals-executed, sweeps scheduled

- **Source/local verification:** PASSED on branch `arena/01a0fd61-cloudhost247`.
  - Migration `0066_create_ai_control_plane.sql` added (19 tables + indexes, idempotent). It is **DDL-prepared and test-executed only** — NOT executed in production.
  - `npm run typecheck` clean; `frontend/tsconfig.json` clean; `vite build` clean.
  - Full per-file vitest sweep: every integration + unit file passes (`ai-control-plane.test.ts` 14 integration + 23 unit).
- **Registry is code-owned and stamped into the DB.** `src/ai-os/registry/seed.ts` seeds the 44-agent catalog
  (10 Executive Board seats + workforce), the 3 default event→workflow chains and the model configs into
  `ai_agents` / `ai_workflows` / `ai_model_configs` with ON-CONFLICT upserts — **tool grants are the catalog's,
  never the DB's**, so a seeded gate cannot be widened by database edit alone; disabling an agent is the
  operator kill switch. Catalog self-integrity (`validateCatalogIntegrity`) passes with zero errors:
  every declared task type has an owner and a handler, no legacy agent types, board composition is CEO + 9 seats.
- **Every mutating/reversible tool is approval-gated in code.** Executor gates in order: registered tool →
  agent grant → permission → customer-workspace eligibility (`customerUsable`, enforced server-side) →
  approval policy (`always`, or `policy` for non-`automatic` agents). External-impact tools
  (`send_notification`, `restart_installation`, `suspend_installation`, `set_agent_enabled`) are `always`;
  customer-facing helpers (`customer-cloud-assistant`) are read-heavy/write-narrow and only create tickets
  in the caller's own workspace. Designed exceptions (`record_evaluation`) are append-only telemetry.
- **Approvals are sealed, single-use, and hand off to real execution.** `/api/v1/admin/ai/approvals/:id/decision`
  claims the row atomically (`pending`→`approved`/`rejected`), then `executeApprovedApproval` runs the sealed
  tool call end-to-end (`ai.tool.executed` audit rows); the rejection path never fires the tool. The Collector
  integration test proves the full chain: seeded overdue invoice → finding + draft → `send_notification` pending
  → staff approve → real `user_notifications` row + `notification_outbox` email queued by the real outbox sweep.
- **Event→workflow dispatch is exactly-once per fingerprint.** `emitEvent` stores the dedupe fingerprint;
  `processPendingEvents` (admin API `POST /admin/ai/events?processNow=true` and the worker sweep) claims
  unprocessed events and dispatches each seed workflow step as its own audited task with idempotency keys
  `wf:<slug>:<eventId>:<agent>`. The invoice.overdue integration test proves a real `ai_workflow_runs` row and
  the collector task executing for the right customer.
- **Executive Board briefings are idempotent per (type, period) and never ghost-written.** `generateExecutiveBriefing`
  runs the CEO task, which fans out to all nine seat digest tasks via depth-limited child tasks; a second click
  the same day returns the same final report (`created=false`). A seat that fails to run shows as `UNAVAILABLE`
  in the section list rather than a fabricated summary. The daily-briefing integration test verifies every seat's
  headline (CFO: "overdue invoices: 1") is computed from real tables.
- **Workers run the sweep on a 5-minute cadence in `src/worker/main.ts`.** `runAiSweep` detects real platform
  state (overdue invoices, expiring SSL/domains in 7d, stuck deployments >2h, unhealthy servers, failed payments
  24h), fingerprint-deduplicates daily, processes pending events, expires stale approvals, prunes expired memory,
  bucket-locked scheduled scans (provisioning.stuck 1h, infrastructure.health 2h, domain/ssl 6h, security.auth 6h,
  billing.overdue 12h — keyed in `ai_memories` scope organizational, slug 'sweeps'), then generates the daily
  briefing if new. The sweep is idempotent: a second run the same day emits nothing twice and never re-briefs.
- **Customer Cloud Assistant is intrinsically tenant-scoped.** `POST /api/v1/account/ai/assistant` forces
  `customerScopeUserId = auth.userId` regardless of payload; the intent layer only routes through
  `customerUsable` tools; the smuggle test ("show invoices for user <other>") returns only the caller's data.
  `GET /api/v1/account/ai/activity`/`profile` expose the caller's own AI footprint — and nothing more.
- **Knowledge answers stay citation-first with an honest "NOT DOCUMENTED".** `knowledge.answer` cites source
  title+version per chunk; no chunk → explicit "not documented, stated plainly" and no improvisation. The
  knowledge service exists in TS only (no external model is enabled); the two-phrase probe test passes.
- **Admin SPA is the full surface and ships.** `frontend/src/pages/ai-os/AdminAiCommandPage.tsx` exposes tabs
  Overview / Copilot / Agents / Tasks / Decision Inbox / Executive Board / Findings & Incidents / Events &
  Workflows / Knowledge / Models / Audit — every card, toggle, approval and briefing click hits the real
  `/api/v1/admin/ai/*` API and re-verifies server-side (staff read, admin decides, super_admin configures models).
  `frontend/src/pages/ai-os/AiAssistantPage.tsx` is the customer assistant. Routes `/admin/ai-command` and
  `/account/assistant` are in `App.tsx`; `AdminPage` and the signed-in Header link to both; App.tsx guards match
  the server's role checks. `vite build` passes; `frontend` tsc clean.
- **Not in this phase (explicitly deferred):** external LLM/model people, staff persona editing of registry
  permissions (code-owned by design), provisioning write-adapters beyond `restart_installation`/
  `suspend_installation`, Customer-facing Copilot inbound message threading (conversations are the
  AI-support system's remit, already live at `/admin/ai-support`).
- **Boot is database-independent again (fixed 2026-10-02).** The registry seed used to be awaited *inside
  route registration*, which runs while the app is being built, so an unreachable database made
  `buildApp()`/`app.ready()` throw and took the whole platform down with it — including `/health`
  (contractually database-free), `/ready` (whose job is to *report* the outage) and every static/SPA
  route; under a `Restart=on-failure` systemd unit that is a restart loop a brief database blip can
  keep alive. Seeding now runs
  in an `onReady` hook that logs and continues on failure, and `ensureAgentRegistrySeeded()` repairs the
  registry on the next **authorized** AI request (after `requireAiPermission`/`authenticate`, never
  before — an anonymous or non-staff caller cannot trigger registry writes) as well as on every worker
  sweep. It is single-flight, so concurrent first requests share one seed instead of racing the
  initial `ai_agent_versions` stamp, and a failed attempt is not remembered, so it retries. While the
  registry genuinely cannot be written the AI routes error; they never answer `200` with an empty
  workforce. The seed's initial version stamp is tracked **per database** (the old process-global
  boolean silently denied version history to the second and every later database seeded in one
  process). Verified: `npm test` **114 files / 895 tests passing** (this fix turned 29 red tests green:
  `health`, `spa-routing`, `rate-limit`), plus `tests/unit/ai-registry-boot.test.ts` (10) and
  `tests/integration/ai-registry-seed.test.ts` (4, real PGlite + real migrations).

---

## A13 — Console and metrics truth for DigitalOcean and Vultr (capability drift, found 2026-10-02)

> **Amended 2026-10-03 — see §A23.** The Vultr half of this fix was itself wrong: the console it
> refused is real (the instance object's `kvm` field). DigitalOcean's half (refusal) was re-verified
> and stands. The paragraphs below are kept as the record of what was done on 2026-10-02, with the
> false Vultr claim corrected in place.

- **Source/local verification:** PASSED on branch `arena/01a0fe1f-cloudhost247`.
  - `npm run typecheck` clean; `tests/unit/provider-console-metrics-truth.test.ts` (15 at the time;
    **20** after §A23 corrected the Vultr console); `provider-capability-truth.test.ts` extended to
    10; the full suite is re-run at the end of this session's work and recorded there.
  - **No migration required.** Adapter capabilities are code, and the provider profiles are read at
    runtime; nothing is stored per provider row.
- **The defect.** Two adapters advertised capabilities they did not deliver, in both directions:
  - `digitalocean.getConsole()` returned `GET /droplets/{id}/actions` and `vultr.getConsole()`
    returned `GET /instances/{id}/actions`. Those are the resource's **action history**, not a
    console. Both profiles said `console: true`, and the customer route
    (`POST /api/v1/servers/:id/console`) gates on `server.capabilities.console === true` — so the
    customer saw an "Open console" button, the platform wrote a `SERVER_CONSOLE_OPENED` audit row for
    a console that was never opened, and `ServerDetailPage.tsx` rendered the action list inside a
    panel titled "Serial console session".
  - `digitalocean.getServerMetrics()` returned `GET /droplets/{id}/neighbors`, which is not a metrics
    endpoint at all: it lists the **other droplets sharing the same physical host**. The profile said
    `metrics: false`, so the flag and the implementation disagreed in the opposite direction too.
- **Console is now refused where no console operation exists** (`unsupportedConsole()` in
  `providers/common.ts`, alongside the existing `unsupportedRescue()`), with the verified reason in
  the message and in the profile notes. For DigitalOcean that is right and was re-verified on
  2026-10-03: the Droplet Console and the out-of-band Recovery Console are Control Panel features and
  the API v2 droplet action list contains no console action. For Vultr it was **wrong** — the claim
  that "Vultr's web console is a customer-portal feature" is contradicted by the `kvm` field Vultr
  documents on every instance object — so Vultr's profile was flipped back to `console: true` and
  `getConsole()` implemented against the instance (§A23), while DigitalOcean stays `console: false`.
  This is the pitfall in both directions: a flag and its implementation can disagree by *advertising*
  a capability that is not delivered **or by refusing one that is**. Contabo still refuses its console
  and is pinned by the same test; that refusal has not been re-verified against api.contabo.com
  (§A23, open item).
- **Metrics are now implemented for both, against each provider's documented surface**, and each
  payload states its own limits:
  - **DigitalOcean** reads the Monitoring API — `GET /v2/monitoring/metrics/droplet/{metric}` with the
    documented `host_id`, `start`, `end` (UNIX seconds) over a one-hour window, matching the Hetzner
    and AWS windows. CPU arrives as cumulative **per-mode counters** (`idle`, `user`, `system`,
    `iowait`, `steal`, …), so utilisation is derived as `(Δtotal − Δidle) / Δtotal` from each mode's
    first and last sample; a counter that went *backwards* means the droplet rebooted inside the
    window, and the metric is then reported missing rather than clamped to something plausible. Load
    (1/5/15) and memory (`memory_total`, `memory_available`) are read as gauges and summarised as
    latest/average/maximum/samples; `filesystem_size` + `filesystem_free` are merged per mountpoint
    with the provider's own labels passed through untouched, so a multi-disk droplet reports multiple
    entries. Bandwidth is deliberately not read: it needs `interface` + `direction` (four
    combinations) and reports a billing counter rather than host telemetry. A droplet whose monitoring
    agent is not reporting answers `200` with `data.result: []` — that lands in `missing` with a
    reason, never as a zero. Profile `metrics: true`.
  - **Vultr** has exactly one metrics endpoint, `GET /v2/instances/{id}/bandwidth` (`date_range`
    1–180 days, this adapter reads 30), which returns per-UTC-day in/out byte counters and which
    Vultr's own documentation warns against using for real-time metrics. The adapter reports exactly
    that — daily bandwidth with explicit totals — and names `cpu`, `memory`, `filesystem` and `load`
    in `missing` with the reason "Vultr API v2 exposes no endpoint for this metric". Host telemetry
    for a Vultr server therefore comes from the CloudHost247 server agent (`server_metrics`, which is
    what the customer Monitoring panel already reads), not from the provider. An empty bandwidth
    history reports `null` totals, not `0` bytes. Profile `metrics: true`.
- **Known follow-up for staging (data, not code).** `servers.capabilities` is copied per server row
  from the product configuration's `configuration_metadata.capabilities` when the order is accepted.
  Two backfills are therefore owed: (i) a **DigitalOcean** server provisioned before this change still
  carries `console: true` and will still render the button — clicking it now returns the honest
  `UNSUPPORTED_OPERATION` refusal instead of an action list; (ii) a **Vultr** server (or a stored Vultr
  product configuration) created while this change was in force, 2026-10-02 → 2026-10-03, carries
  `console: false` and so shows no button for a console Vultr really exposes — §A23 flips the profile,
  and those rows need the flag backfilled to `true`. A backfill of `servers.capabilities` for existing
  rows is a staging task and is deliberately not done from here — production data is read-only for this
  repository.

---

## A14 — Capability-flag truth across all 12 adapters (72 cells, pinned in both directions)

- **Source/local verification:** PASSED on branch `arena/01a0fe1f-cloudhost247`.
  - `npm run typecheck` clean. `tests/unit/adapter-capability-matrix.test.ts` (76) new; the
    provider suites re-run green (`provider-configuration` 23, `provider-rescue` 12,
    `provider-capability-truth` 10, `infrastructure-provider-registry` 8,
    `provider-console-metrics-truth` 15) and so did the two integration suites that build providers
    through the admin API (`infrastructure-admin-operations` 10 — it publishes the adapter
    configuration contract, so the changed profiles flow through it — and `server-console` 5).
  - **No migration required.** Profiles are code; nothing per-provider is stored.
- **Why this section exists.** A13 was not a one-off typo, it was an instance of a class: a
  capability flag and its implementation had drifted, and nothing in the suite failed. So the whole
  matrix was audited — 12 adapters × 6 capabilities (`reinstall`, `snapshot`, `resize`, `console`,
  `metrics`, `rescue`) = 72 cells — by comparing each profile flag against what the method body
  actually does, and the comparison is now a test instead of a reading.
- **Three further disagreements found and fixed:**
  - **`generic_http`: `snapshot` and `resize` were `false` while the adapter delegates both.** It
    posts `/v1/servers/{id}/resize`, `/v1/servers/{id}/snapshots`,
    `/v1/servers/{id}/restore-snapshot` and deletes `/v1/servers/{id}/snapshots/{snapshotId}` — the
    same bridge contract its rescue delegation already used. The consequence was not a fake success
    but a *forbidden* one: template validation rejects any capability the profile declares false, so
    an operator could not offer resize or snapshots on a bridge-backed provider even though the
    adapter performs them. Both flags are now `true`, and the bridge contract in
    `docs/SERVER_PROVISIONING.md` lists those endpoints with the rule that a bridge which does not
    implement one must answer with its own explicit HTTP failure — the adapter never invents a
    snapshot id, a resized plan or a rescue session.
  - **`openstack`: `metrics` was `false` while `getServerMetrics` reads Nova
    `GET /servers/{id}/diagnostics`.** Nova diagnostics are policy-gated per cloud, so the adapter
    already maps a policy denial to a non-retryable `UNSUPPORTED_OPERATION` naming that reason at
    call time. That is an implemented capability with an honest runtime refusal, not a missing one:
    the flag is now `true`, and the profile note records both the gating and the fact that Nova
    returns hypervisor counters (CPU times, memory, `vda_errors`, rx/tx packets) rather than
    percentages.
  - **`mock`: `console` and `metrics` were `false` but both answered successfully** — `{ type:
    'none', message: 'Mock provider has no console' }` and `{ mock: true, series: [] }`. Both now
    refuse with the same non-retryable `UNSUPPORTED_OPERATION` every other adapter without them
    uses, behind the existing production lock. Simulating a console, or emitting telemetry numbers,
    would teach a developer to trust a reading no provider produced; the mock keeps simulating only
    what it says it simulates (state, lifecycle, rescue).
- **Two documented exceptions, verified rather than assumed:**
  - `aws.reinstall` is `false` **by default** and implemented behind
    `AWS_ALLOW_ROOT_VOLUME_REPLACEMENT=true`; the matrix test pins both states (refused with zero AWS
    calls when unset, actually executing when set).
  - Conditional runtime refusals are not capability drift: `aws.createSnapshot` refuses an instance
    with no discoverable root EBS volume, and `solusvm.enableRescue` refuses arm64 because SolusVM
    ships no arm64 rescue kernel. The matrix fixtures describe servers neither condition applies to,
    so the invariant stays strict instead of being weakened to accommodate them.
- **What the test asserts.** For every `false` cell: the call rejects with
  `{ code: 'UNSUPPORTED_OPERATION', retryable: false }` **with the transport throwing**, and the
  transport call count is 0 — so an adapter that reached the network fails here instead of silently
  pretending. For every `true` cell: with a permissive transport the call must not reject with
  `UNSUPPORTED_OPERATION` (any other failure is accepted; payload shapes have their own suites). Two
  non-vacuity guards assert the matrix actually found cells to test in both directions. The test was
  **mutation-verified**: re-introducing the OpenStack drift turns `openstack refuses metrics` red
  with the network error the refusal should have prevented.
- **Documentation drift corrected in the same pass** (`docs/SERVER_PROVISIONING.md`, 12 claims):
  AWS "Rescue mode and CloudWatch metrics remain unavailable" (metrics are implemented — §A4);
  Contabo "resize, console URLs, metrics, and rescue mode are also explicitly unsupported" (rescue is
  implemented — §A5/A6, and the three real refusals now carry their verified reasons); "Five adapters
  declare `rescue: true`" (it is eight, after Vultr's SystemRescue path was implemented on
  2026-10-03, and the refusing list is four: AWS, DigitalOcean, Proxmox VE, Virtualizor); the unsupported-adapter registry rejecting with `SERVICE_UNAVAILABLE` (it is
  a non-retryable `UNSUPPORTED_OPERATION` naming the kind — §A8); SolusVM's section silent on rescue
  and on why snapshots refuse; and the per-provider `Capabilities:` lines for DigitalOcean, Vultr,
  OpenStack, the bridge and the mock.
- **Standing rule this establishes.** `ADAPTER_PROFILES` is a promise in *two* directions: a new
  adapter, a new capability, or a change to either must move the flag and the implementation
  together, and the matrix test fails the build if they disagree.

---

## A21 — The two financial probes nothing executed (found and fixed 2026-10-03)

- **Source/local verification:** PASSED on branch `arena/01a0ff64-cloudhost247`.
- **Why this section exists.** Phase 5C's accepted evidence includes a **39/39 authorization matrix**
  and a **49/49 financial invariant sweep**, and `PHASE_5_CHECKPOINT_REPORT.md` invites the reader to
  reproduce both. No test, npm script, release-gate step or CI job executed either probe, and the
  reproduction command the report printed (`cd cloudhost247-node && npx tsx ../recovery/<probe>.ts`)
  failed on its first import with `Cannot find module 'pg'` — bare-specifier resolution starts at the
  importing file's directory and `node_modules` lives in `cloudhost247-node/`. The claim was true but
  **unreproducible by anyone**.
- **Fixed:** both probes moved to `cloudhost247-node/tools/`, are exported as functions over the
  shared `Queryable` interface with a CLI entry point (`npm run verify:financial`,
  `npm run verify:authorization`; `CH247_PROBE_PG_*`, throwaway database), and now run on **every
  `npm test`** against the embedded WASM PostgreSQL — no server required. The authorization matrix
  drives the real Fastify app through `app.inject`; the sweep reports the single-connection
  concurrency race as **`unproven`** rather than letting a serialised run count as a pass.
- **Two defects found in the probes themselves while making them executable:** the sweep was not
  re-runnable (its own negative-control fixture was excluded by an in-memory list, so a second run
  reported a violation caused by the first run — the fixture is now removed after its check and the
  sweep SQL is unconditional), and the matrix compared two "no customer-side request produced…"
  counts against absolute zero, so any database already holding a successful payment went red for a
  reason unrelated to the caller (now deltas across the attack window).
- **Evidence:** real PostgreSQL 18.4 — `49/49` and `39/39`, both exit 0; three consecutive sweep runs
  on one database `49/49 · 49/49 · 49/49`; `npm test` **126 files / 1119 tests** (124/1111 before);
  `tsc --noEmit` 0; four mutations all red (a customer allowed into the staff confirm route, the two
  delta checks reverted to absolute counts, the double-credit sweep entry deleted, the fixture
  cleanup removed → all six sweep tests red). **Not claimed:** the probes have never been run against
  the production database, and the CLI still needs a real PostgreSQL — the embedded engine is
  installed outside the repository so the release gate's inputs do not change.

---

## A22 — A backup that held no database dump looked exactly like one that did (found and fixed 2026-10-03)

- **Source/local verification:** PASSED on branch `arena/01a0ff64-cloudhost247`.
- **Why this section exists.** A18 taught the agent to report what it actually dumped, and the control
  plane used that evidence twice and discarded it: a deployment-log `warn` line and a clause in the
  result message. `backups` had no column for it, so in the customer's backup list a **completed
  archive with no database dump was indistinguishable from a complete one** — same status, same
  recorded checksum. A log line is not a record: it rotates, it is per-deployment, and nothing reads
  it back. This is the open item A18(c), closed here.
- **Fixed:** the agent's report travels the whole way (`agentRunBackup` → `BackupResult.databaseDump`
  → the worker → `backups.database_dump`, migration 0068) and is returned by
  `GET /api/v1/app-installations/:id/backups` and shown in the app's Backups tab. One **jsonb** column
  holds the agent's reply verbatim — it is provider-shaped evidence, not platform state, and a column
  per field would need a migration each time the agent reports one more thing; a CHECK keeps it an
  object. Three states stay distinguishable, because collapsing any two recreates the defect: `NULL`
  (nothing reported — never read as "no dump"), `{"engine":"postgres"}` (a dump is inside) and
  `{"engine":null,"reason":…,"attempted":[…]}` (requested, none produced, with the reason).
- **Evidence:** `npm test` **128 files / 1124 tests** (126/1119 before); `tsc --noEmit` 0 in both the
  node and frontend projects; six mutations all red (the write path, the overwrite-on-patch guard, the
  adapter pass-through, the engine hand-off, the migration CHECK, the UI's three-state rendering).
  Tested end-to-end rather than by unit only: the worker test runs the real backup pipeline and reads
  the row back, the API test drives the real route, the frontend test renders the real page.
- **Not claimed:** the reply's `includes` block is still not stored (only the dump evidence is), and
  A18(b) stands unchanged — `includeVolumes: false` is accepted and does not narrow the archive.

---

## A23 — The Vultr console refusal refused a console Vultr really exposes (found and fixed 2026-10-03)

- **Source/local verification:** PASSED on branch `arena/01a0ff64-cloudhost247`.
- **Why this section exists.** A23 is A13 correcting itself. A13's first half was right —
  `vultr.getConsole()` returned `/instances/{id}/actions`, the instance's *action history*, while the
  profile advertised `console: true` — but the fix went one step too far: it declared `console: false`
  with the reason "the web console is a customer-portal feature and API v2 has no console operation".
  Vultr's own API v2 says the opposite. Every instance object carries **`kvm`**, documented as "the
  server's current KVM URL. This URL will change periodically. It is not advised to cache this
  value", and bare metal has a dedicated `GET /v2/bare-metals/{id}/vnc` operation. So the refusal
  withheld a capability the provider exposes: the customer console route
  (`POST /api/v1/servers/:id/console`) gates on `server.capabilities.console === true`, the profile
  said `false`, and the "Open console" button never rendered for a Vultr server. Re-checking section
  A's remaining rows is how the contradiction was found; at the same time DigitalOcean's half of A13
  was re-verified against the API v2 droplet action list (no console action exists) and stands.
- **Fixed:** `getConsole(providerServerId)` reads `GET /v2/instances/{id}` and returns the instance's
  own `kvm` URL as `{ url, type: 'novnc' }`, **fresh on every call** — Vultr rotates the URL and says
  not to cache it, so the adapter holds it nowhere: not in a field, not in a log, not in an audit row.
  When the field is absent (for example an instance still provisioning) the failure is a **retryable
  `SERVICE_UNAVAILABLE` naming the provider's own `power_status`**, deliberately not
  `UNSUPPORTED_OPERATION`, which would tell the operator the operation does not exist. The refusal
  helper is no longer imported by this adapter.
- **No frontend change was needed.** `ServerDetailPage.tsx` already renders any `consoleSession.url`
  it is handed as a "Launch console" link, so the adapter change is the whole fix; the customer route
  already audits `SERVER_CONSOLE_OPENED` with no session payload.
- **Pinned in both directions, including through the customer route.** The profile pin and the
  capability-truth pin now read `console: true` for Vultr; the unit suite asserts the request shape,
  the `novnc` session, the fresh-per-call behaviour (two calls → two provider requests), the
  state-named retryable failure and the fail-closed no-token case. The capability matrix's permissive
  Vultr fixture supplies a `kvm` URL, so the advertised capability is exercised on the success path
  rather than passing because a failure happened not to be `UNSUPPORTED_OPERATION`. And
  `tests/integration/server-console.test.ts` (now **6** tests) drives a real `vultr` provider and a
  server row carrying the stored `console: true` through `POST /api/v1/servers/:id/console`: the two
  requests return the two rotated URLs, the two provider reads are asserted by URL, and the audit row
  is checked to hold no session URL.
- **Evidence:** `npm test` **128 files / 1130 tests, pass** (128/1124 before), exit 0; `npx tsc -p tsconfig.json --noEmit` → 0. Four mutations
  each turned the intended assertions red and nothing else: caching the URL, restoring the
  `UNSUPPORTED_OPERATION` refusal, restoring the `/actions` URL, and flipping the profile flag back to
  `false`.
- **Not claimed:** Contabo's console refusal rides the same `unsupportedConsole` pattern and has
  in-repo evidence (the generated client's action list, `docs/SERVER_PROVISIONING.md` §Contabo) but
  was **not** re-fetched from api.contabo.com in this round, so it is recorded as an open item rather
  than assumed either way. And the flag is data as well as code: `servers.capabilities` is copied onto
  each server row from the product configuration's `configuration_metadata.capabilities` at order
  acceptance, so Vultr rows created while A13 was in force still carry `console: false` and need the
  staging backfill (§A13 follow-up).

---

## A6 (correction, round 10) — the Vultr rescue refusal withheld a rescue Vultr really offers (found and fixed 2026-10-03)

- **Source/local verification:** PASSED on branch `arena/01a0ff64-cloudhost247`.
- **Why this section exists.** A6's refusal list said "Vultr exposes no rescue endpoint in API v2" and
  kept `rescue: false`. That sentence is true of the endpoint *name* and false of the capability.
  Vultr's rescue mode is a **bare-metal portal feature**, but its documented recovery path for a
  *cloud* instance is to boot **SystemRescue from the public ISO library**, and API v2 exposes the
  whole path. Refusing on the strength of the word "rescue" hid a capability the provider really
  offers — the same defect class as A23, one round after A23 was fixed. The same re-read found the
  row's other two stales: it listed **SolusVM 1** among the refusals although SolusVM's rescue had
  been implemented on 2026-10-02, and it cited `provider-rescue.test.ts` (8) and
  `provider-capability-truth.test.ts` (8) when the suites had 12 and 10 tests.
- **Fixed:** `vultr-adapter.enableRescue()` reads `GET /v2/iso-public`, picks the SystemRescue entry
  that matches the server's architecture (an arm64 server needs an entry naming arm64/aarch64; the
  x86 image is the entry that names no arm architecture), attaches it with
  `POST /v2/instances/{id}/iso/attach {iso_id}` and reboots. The returned session is
  `{ type: 'systemrescue-iso', username: 'root', rebooted: true, notes }` with **no password** —
  SystemRescue signs in at the serial console as `root` with no password, and the notes say to open
  the console. A library with no SystemRescue image at all is a non-retryable `PROVIDER_ERROR`; a
  library with none for the requested architecture is a non-retryable `UNSUPPORTED_OPERATION`, and
  neither path attaches anything. `disableRescue()` posts to
  `POST /v2/instances/{id}/iso/detach`, which Vultr documents (and its own Go client states) as
  detaching the ISO **and rebooting the instance** — so it is the entire way back into the installed
  OS, and the adapter adds no second reboot call. The profile is now `rescue: true`.
- **The no-password frontend assumed SSH keys.** `ServerDetailPage.tsx` answered every password-less
  rescue session with "This provider grants rescue access through the SSH keys attached to the server
  rather than a password" — false for a console-only SystemRescue boot — and it never rendered the
  `notes` field at all, so Vultr's actual instructions would have been invisible. The panel now shows
  the provider's own `notes` when present and states only what is true: that CloudHost247 stores no
  rescue credential and the material shown came from the provider for this session. The SSH-key
  sentence is kept for the one case it describes (a password-less session with no notes).
- **Pinned in both directions, including through the customer route.** The unit suite's new
  `Vultr (documented SystemRescue ISO path)` block asserts the exact request sequence and body, both
  architecture directions, the honest failure for a library without SystemRescue, the refusal that
  attaches nothing when the architecture has no image, and the detach-only exit.
  `tests/integration/server-rescue.test.ts` drives a real `vultr` provider through
  `POST /api/v1/servers/:id/rescue` and checks the three provider calls by URL, the password-less
  session, the `maintenance` status with `metadata.rescue.type = 'systemrescue-iso'`, and that no
  audit or metadata row holds the ISO id or any credential. The profile pins in
  `provider-rescue.test.ts` (advertised-rescue set), `provider-capability-truth.test.ts` and the
  76-cell `adapter-capability-matrix.test.ts` all moved with it.
- **Evidence (touched suites):** `provider-rescue.test.ts` **17** (was 12),
  `provider-capability-truth.test.ts` **10**, `adapter-capability-matrix.test.ts` **76** → 3 files /
  103 passed; `tests/integration/server-rescue.test.ts` **7** (was 6);
  `frontend/tests/unit/server-detail-page.test.tsx` **7** (was 6); `npx tsc -p tsconfig.json --noEmit`
  → 0 and the frontend project's typecheck → 0. Six mutations each turned the intended assertions red
  and nothing else: dropping the reboot after attach, ignoring the requested architecture, flipping
  the profile flag back to `false`, making the detach a no-op, attaching when no image matches, and
  restoring the SSH-key banner for a password-less console rescue. Full-suite evidence: **`npm test` 128 files / 1137 tests pass** (128 files / 1130 before), exit 0, 1181.5 s.
- **Not claimed:** AWS's and Proxmox VE's refusals were re-read in-repo but not re-fetched from their
  documentation this round, and DigitalOcean's refusal is re-verified against the API v2 droplet
  action list (no rescue or console action) rather than a fresh fetch. Vultr's attach/reboot flow was taken from Vultr's own API
  reference, its support documentation and its Go client; the account-level id list is
  resolved at call time precisely so an image id change cannot break it. And the staging backfill
  note stands: `servers.capabilities` is copied from the product configuration's
  `configuration_metadata.capabilities` at order acceptance, so existing Vultr rows and product
  configurations created while the old profile was live still carry `rescue: false` and must be
  re-derived before customers can see the rescue action.

---

## A4 — EC2's console capability promised a session and delivered console output text (found and fixed 2026-10-03)

- **Source/local verification:** PASSED on branch `arena/01a0ff64-cloudhost247`.
- **Why this section exists.** The AWS profile advertised `console: true`, and `getConsole()` answered with
  `GetConsoleOutput` — the instance's console **output text**. The console route
  (`POST /api/v1/servers/:id/console`) returns a *session* and the customer panel renders a *session*: a URL,
  a type, an expiry, a one-time password. For an EC2 server it therefore rendered a panel with nothing in it
  while the platform had already written the `SERVER_CONSOLE_OPENED` audit row. The A4 row described this as
  "console output" and left it there, which is how a capability flag and an implementation drift apart: the flag
  promises interactive access, the implementation returns a diagnostic.
- **The provider does expose the capability — over SSH.** EC2 has no console URL and no console session token,
  but its **serial console** is interactive and API-reachable: Instance Connect's
  `SendSerialConsoleSSHPublicKey` pushes a public key that is valid for **60 seconds**, and the customer then
  connects with the matching private key to
  `<instance-id>.port0@serial-console.ec2-instance-connect.<region>.aws`. Only one serial console session may be
  open per instance; the account must have Serial Console access enabled (`EnableSerialConsoleAccess`); only
  Nitro instance types are supported; and the instance must be running. The API returns one distinct exception
  for each of those conditions.
- **Fixed.** `getConsole()` now starts a real session: it generates a one-time RSA key pair
  (`aws-serial-console.ts`, OpenSSH wire-format public half + PKCS#1 PEM private half), pushes the public half
  through Instance Connect on a transport of its own (the serial console is a different AWS service from EC2 and
  from CloudWatch, so it has its own injected client), and returns
  `{ type: 'ec2-serial-console-ssh', username: '<instance-id>.port0', privateKey, expiresAt, notes }`. The private
  key is handed over once and stored nowhere — the same request-scope rule as every other console/rescue
  credential — and `expiresAt` is the API's own 60-second deadline, not a platform invention. The four API
  conditions map to their own messages (`UNSUPPORTED_OPERATION` for disabled access and non-Nitro types,
  retryable `SERVICE_UNAVAILABLE` for a stopped instance and for the one-session limit, `AUTHENTICATION_FAILED`
  for `AuthException`), and a 200 that is not `Success: true` fails non-retryably instead of handing over a key
  the serial console service never registered.
- **The customer panel renders what it is given.** The console panel now shows a `privateKey` as a copyable
  block and the session `notes` (the exact `ssh` command and the 60-second/one-session caveats), and it no
  longer offers a "Launch console" link when the provider returned no URL. The hint text was corrected to say
  not to share the credential, not just the link.
- **Tests, and what they can and cannot prove.** `tests/unit/aws-serial-console.test.ts` (4) proves the public
  half AWS receives is the public half of the private half the customer receives — it decodes the OpenSSH blob
  and compares modulus and exponent against the key derived from the returned PEM — plus the endpoint, the
  command and the mpint high-bit rule. `tests/unit/aws-adapter.test.ts` (16, was 7) pins the command input, the
  session shape, the 60-second window, the "not `Success`" refusal, all five error mappings and the
  no-region fail-closed path, using an injected Instance Connect transport. The capability matrix now answers
  the Instance Connect call from the same permissive transport as EC2 and CloudWatch, so the `console: true`
  cell runs its success path instead of passing because a real client failed. The frontend suite renders the
  private key, the notes and the absence of a dead link. **Not claimed:** AWS itself was not called — no live
  account is available in this environment — so what is verified is the request the adapter builds and the
  failures it maps, not that a given AWS account has serial console access enabled.
- **Evidence:** `tests/unit/aws-serial-console.test.ts` 4 + `tests/unit/aws-adapter.test.ts` 16 → 20 passed;
  touched capability suites (`provider-capability-truth` 10, `adapter-capability-matrix` 76,
  `provider-console-metrics-truth` 20, `undeclared-adapter-fail-closed` 6, `server-console` 6) → 118 passed;
  `frontend/tests/unit/server-detail-page.test.tsx` 8. `npx tsc --noEmit` → 0 in both projects. Seven mutations
  each turned the intended assertions red and nothing else: dropping the mpint leading zero, ignoring
  `Success`, routing the session through the EC2 client, making the one-session limit non-retryable, flipping
  the profile flag while the implementation stayed, removing the private-key row, and dropping the region from
  the serial console endpoint. Full-suite evidence: **`npm test` 129 files / 1151 tests pass** (128 files / 1137 before), exit 0, 1158.5 s.
- **Not claimed, again:** the read-only console output that `GetConsoleOutput` used to return is no longer
  surfaced anywhere. It was never rendered, and a boot log can contain secrets; if it is wanted later it should
  be a deliberate, separately designed diagnostic surface, not a side effect of the console flag.

---

## VPS deployment target — Ubuntu 24.04 (added 2026-11-15)

- **Decision:** the production target is a plain **Ubuntu 24.04 LTS VPS** —
  Nginx 1.24 + Certbot, PHP 8.2-FPM (ondrej/php PPA) + ionCube Loader, MySQL 8.0
  for WHMCS 8.x; Node.js 22 LTS + PostgreSQL 16 under systemd for this platform;
  UFW + fail2ban; system cron and checksummed backups. It replaces the
  cPanel/Passenger target without changing application code: `server.js` already
  binds `0.0.0.0:$PORT` (default 3000) with `trustProxy: true`, so the same build
  runs behind Nginx instead of Passenger.
- **Deployment target: VPS only (2026-11-15).** The cPanel/Passenger path is retired
  and removed from the tree: `docs/CPANEL_DEPLOYMENT.md`, the app-root copy,
  `cloudhost247-node/scripts/package-cpanel.sh`, the `server.js` Passenger
  bootstrap (922 lines), `infrastructure/litespeed/`, and the prebuilt cPanel
  release ZIP. `npm start` now runs `dist/src/server.js`. The product still
  *sells* cPanel hosting (`src/control-panels/adapters/`, the pricing pages, the
  marketing copy) — that is commercial content, not deployment infrastructure,
  and it is untouched. `smoke-test.sh` [11] fails the build if any retired
  artefact returns.
- **Artefacts:** `infrastructure/vps/` (provisioning script, Nginx vhosts,
  PHP-FPM pool/ini, systemd units `cloudhost247-node`/`cloudhost247-worker`,
  cron, logrotate, fail2ban jail, and `install-whmcs.sh` / `deploy.sh` /
  `backup.sh` / `restore.sh` / `healthcheck.sh`), plus
  `cloudhost247-node/scripts/package-vps.sh` and the runbook
  `docs/VPS_DEPLOYMENT.md`.
- **Verified by automated tests (206 assertions, all passing):**
  `tests/nginx-live-test.sh` loads the shipped vhosts into a **real nginx 1.24.0**
  (built from source for this verification) and asserts on live HTTP responses:
  secret-file denies, no PHP source disclosure, ACME challenge reachable over
  plain HTTP, redirect preserving path+query, pretty-URL and `/tools/`
  front-controller routing, exactly one `Cache-Control`, security headers
  surviving nested `add_header` locations, `X-Forwarded-*` reaching the Node
  app, and HTTP/2 (43). `tests/deploy-migrate-test.sh` (28) runs the compiled
  application the way a deploy does: the real migration runner against a real
  database, the documented quarantine override, and the systemd entrypoint
  booted over TCP. Plus `smoke-test.sh` (92), `setup-dry-run.sh` (33, the
  provisioning script end to end with stubbed system commands), `gate-test.sh`
  (8, proving the final gate rejects ionCube-less / PHP 8.3 / missing-extension
  hosts) and `tls-check-test.sh` (5). `.github/workflows/vps-stack.yml` runs all
  of them on every push.
  - Two deploy blockers were found and fixed by that last harness, not by review:
    (a) a fresh production database applied **zero** migrations, because
    quarantined `0041` has pending dependents and the runner fails closed —
    `deploy.sh` now reports this and forwards `AUTHORIZED_MIGRATIONS`;
    (b) the `cloudhost247-node` unit started the cPanel Passenger bootstrap
    `./server.js`, which compiles in-process, instead of the compiled
    `dist/src/server.js`;
    (c) `npm run build` could not succeed on a VPS at all — the build writes
    `../../modules/.../tools.json` and `../../assets/cloudhost247-tools`, i.e.
    repo-root paths, so building in `/opt/cloudhost247` (which contains only
    `cloudhost247-node/`) failed at the pre-build projection check and never
    produced `dist/`. `deploy.sh` now builds in the git checkout and publishes
    `dist/` + `public/`. `/ready` also now checks the schema instead of only
    connection reachability (`SELECT 1` passes against an empty database).
- **VPS staging verification: BLOCKED — NOT PERFORMED.** No Ubuntu 24.04 VPS
  (or WHMCS licence) has been available in this environment, so nothing in
  Appendix C of `docs/VPS_DEPLOYMENT.md` is checked off, and no
  "production-ready" claim is made for this target. The standing condition is
  unchanged: the claim requires a real run on a real host with recorded evidence
  (versions, logs, healthcheck output, restore drill).

## Phase 6 security — session enumeration and unfamiliar-sign-in alerts (added 2026-11-22)

- **What was missing.** Tokens are stateless JWTs and `revoked_tokens` (0003) could already
  invalidate one specific token, but there was **no inventory**: a customer could not see which
  browsers/devices could still act as them, could not revoke one without changing their password, and
  was never told about a sign-in from a device the account had not used before. The register row was
  `F11 Login notifications — Not implemented`, and `src/routes/security.ts` was named in the plan as
  `(new)`.
- **Built.** Migration `0119_create_auth_sessions.sql` adds `auth_sessions` (one row per login token:
  `jti` unique, user agent, peer address, `created_at`, `last_seen_at`, `revoked_at`/`revoked_reason`,
  `expires_at`) and widens the `auth_audit_log` event CHECK with `auth_session_revoked` /
  `auth_sessions_revoked`, following the same drop-and-readd pattern as 0013/0022/0025/0059/0060/0061/0085.
  `src/db/auth-sessions.ts` is the data layer; `src/routes/security.ts` is registered in `src/app.ts`:
  - `GET /api/v1/account/security/sessions` — the caller's recorded sessions, `current` marking the one
    the request itself uses; `?includeRevoked=true` adds revoked rows with their reason;
  - `DELETE /api/v1/account/security/sessions/:id` — revoke one (including the current one, which ends
    this login);
  - `POST /api/v1/account/security/sessions/revoke-others` — "sign out every other device";
  - `GET /api/v1/account/security/events` — the caller's own `auth_audit_log` rows, most recent first.
  Login records the session and raises the alert in `src/services/login-session-service.ts`, called from
  the register, password-login, passkey-login and MFA-completion paths; `authenticate()` refreshes
  `last_seen_at` on a 15-minute throttle.
- **Revocation is real, not cosmetic.** `revokeAuthSession` writes the `jti` to `revoked_tokens` — the
  table `src/lib/require-auth.ts` already checks on every request — so the session dies on its next
  request. Stamping `revoked_at` only keeps the row legible. Pinned by a test that calls the revoked
  token immediately and gets 401, and by a live run on the dev stack.
- **The familiarity rule, and why it keys on the user agent.** An alert fires only when the account has
  at least one other active recorded session **and** none of them carries this request's user agent. So
  the first recorded sign-in is never announced, a repeat from a known browser is silent, and a client
  sending no user agent is never treated as a known device. It deliberately does **not** use the IP
  address: the app reads `request.ip`, which is the immediate peer, so behind the reverse proxy every
  request appears to come from the proxy and an IP-based test would either never fire or fire on every
  mobile-network change. The recorded address is shown to the customer, who is the best judge of whether
  it is theirs, and the notification says so in as many words.
- **Scope and refusals.** Every query is scoped by the authenticated `auth.userId`; there is no
  `:userId`, and a session id belonging to another account is a 404 indistinguishable from a missing one.
  A delegated support session is refused 403 on all four routes (`session.enumerate`, `session.revoke`
  added to `SUPPORT_MODE_RESTRICTED_ACTIONS`) and the attempt is audited. Bookkeeping can never fail a
  login: `recordLoginSessionAndNotify` reports its own errors to the request log and swallows them.
- **Frontend.** `AccountPage` gains a **Sessions** card (list, revoke one, "sign out every other device")
  and a **Recent security events** list, with typed wrappers in `frontend/src/lib/account-api.ts`.
  Load failure renders "couldn't load", never an empty list that would read as "you have no other
  sessions"; an absent `sessions` array in a malformed response renders as none rather than blanking the
  page.
- **Verified.** `tests/integration/security-sessions.test.ts` **9/9** (records on registration; one
  alert per unfamiliar browser and none on repeat; immediate 401 after revoke; cross-account id is 404
  and changes nothing; revoke-others kills the others and keeps the caller; logout stamps `logout`;
  unauthenticated 401 on all four; events are per-account; support mode 403). Plus
  `frontend/tests/unit/account-sessions.test.tsx` **5/5**, `tests/unit/jwt.test.ts` **6/6** (the new
  `decodeAuthTokenClaims`), and the existing auth/account/security suites still green. Live on the dev
  stack: register → one session → second browser → exactly one `SECURITY_LOGIN_NEW_DEVICE` notification
  → revoke → revoked token 401 while the revoking token stays 200.
- **Deliberately not implemented, and not implied.** Malware scanning, DDoS/CDN rule management, IP
  reputation / geo-velocity, and any automatic lockout are all absent; a notification is information
  for the customer, not a verdict. `auth_sessions` rows are never deleted — the table grows by one row
  per login, and `expires_at` is indexed so a future sweep can prune rows whose token has already expired
  naturally. Nothing is claimed about sessions this build did not record: tokens issued before 0119, or
  by a code path that does not record one, have no row, and the API says `recordedOnly: true`.
- **No browser verification.** The UI was exercised through jsdom contract tests, not a real browser;
  the register row stays `Implemented but not fully verified`.

## Provider-adapter capability audit — every refusal re-verified, none flipped (2026-12-22)

The §1.4 refusal list in `docs/UNFINISHED-BUILD-CODE-NAME-LIST.md` was re-audited end to end
against provider documentation. **No capability flag flipped and no behaviour changed**: every
refusal is correct for the API surface its adapter implements. What changed is the accuracy of
the stated reasons where they had gone stale:

- **Contabo `resize`/`console`/`metrics`** — stand. The only upgrade endpoint purchases add-ons
  ("currently only firewalling and private network addon is allowed"); plan changes are Control
  Panel actions. No VNC/console or metrics operation exists in the current API reference.
- **SolusVM 1 `snapshot`** — stands. The enumerated `api/admin/command.php` vserver actions
  contain no snapshot verb; snapshots are a SolusVM 2 API surface this adapter does not speak.
- **Rescue four** — stand. AWS has no native rescue (serial console + root-volume restore are
  the documented repair paths); DigitalOcean's Recovery ISO is Control-Panel only. Proxmox was
  re-examined in depth: the PVE API offers only generic cdrom/boot-order config primitives for
  the manual recovery procedure (operator-supplied ISO, no provider rescue system and no
  credential semantics to return, and LXC cannot boot an ISO), so assembling a session would
  invent semantics — refused, with the evidence now in `proxmox-adapter.ts` and
  `docs/SERVER_PROVISIONING.md`. Virtualizor rescue is Enduser API (`:4083`) only; this adapter
  authenticates as Admin (`:4085`).
- **cPanel `restartApplication`/`applicationLogs`** — stand, rationale corrected. UAPI v138 does
  have `WebApp::restart` and `WebApp::fetch_logs`, but only for apps registered in cPanel's
  WebApp system; this adapter provisions hosting accounts (spec §35) and creates no WebApp
  registrations, and WHM `restartservice` is server-wide. The earlier "no per-account restart
  exists in WHM/UAPI" wording overstated the case; the adapter comments now say precisely why.
- **Unchanged by design**: Kubernetes backup/restore (`K8S_BACKUP_REQUIRES_VELERO` — Velero is
  cluster-side and asynchronous; the platform contract needs a retrievable archive), Docker/
  Kubernetes hosting operations (`HOSTING_REQUIRES_CPANEL_ADAPTER`), mock `console`/`metrics`
  (a simulator must not invent sessions or telemetry), and `UnavailableNativeProviderAdapter`
  (fail-closed for undeclared provider kinds).
- **Verified:** `adapter-capability-matrix` (76), `provider-rescue` (17), `provider-capability-truth`
  (10), `provider-console-metrics-truth`, `contabo-adapter`, `provider-configuration`,
  `infrastructure-provider-registry`, `undeclared-adapter-fail-closed`,
  `deployment-adapter-operations`, `control-panel-adapters` — 206 tests green. The lesson this
  audit re-confirms is the A23 one in reverse: a refusal is only honest while its evidence is
  current, so the evidence is now written down where the refusal lives.

## Frozen-set review — migrations 0023/0024/0025/0041 lifted in code; webhook go-live still frozen (2026-12-22)

Owner-directed review of the four production-quarantined migrations and the frozen webhook
pipeline. Method: read both artifacts and their consumers, then executed the verification the
freeze had left to documentation. Baseline before any change: every non-production database
already applies all four artifacts, and the suites exercising them were green — `migration-0023`,
`migration-0024`, `migration-0025`, `migration-quarantine`, `migrate`, `billing-schema`,
`payments-schema`, `billing-api`, `admin-billing-api`, `payments-api`, `webhooks-api`,
`webhook-hardening`, `billing-lifecycle-e2e`, `webhook-secret-fail-closed`: **180 tests passed**.
The two executable probes were also run against a fully migrated database (in-process PGlite via
the tools' own exported runners, since this sandbox has no TCP PostgreSQL server): financial
invariants **49/49** — with the one true-concurrency race check honestly *unproven* on a
single-connection database (the sequential replay path is proven; run `npm run verify:financial`
against real PostgreSQL to prove the race) — and payment authorization **39/39**.

Per-migration decision (all four lifted; none retired — retiring an applied migration file would
break checksum continuity for every database that has applied it):

- **0025 — lifted; was load-bearing.** Its unique effect is widening `orders.payment_status`
  varchar(16) → varchar(20): 0016's CHECK already allowed the 18-character `partially_refunded`
  that the column physically could not store, and live code writes exactly that value on every
  partial refund (`billing-service.ts`), so production partial refunds would have failed with
  "value too long for type character varying(16)". No later migration widens the column. (0025's
  audit-CHECK half is superseded by the superset lists in 0059–0119, which carry both
  `webhook_payment_*` and `admin_invoice_*` types regardless.) The widening is now regression-pinned
  in `migration-0025.test.ts`; before this review nothing tested it — dev/test always applied 0025.
- **0024 — lifted; the pipeline freeze is unchanged.** Purely additive ledger table, written by
  live webhook code (`src/db/webhook-events.ts`) on every delivery — leaving it quarantined
  guaranteed broken deliveries the moment a secret was configured. Lifting it does **not** enable
  the pipeline: every gateway still refuses all deliveries while its secret is unconfigured
  (pinned by `webhook-secret-fail-closed`), and live-gateway verification has still never been
  performed. Go-live remains gated by `docs/WEBHOOK_PIPELINE_UNFREEZE_RUNBOOK.md` Steps 0–4
  (owner authorization for a named database, staging run, secrets, live verification).
- **0023 — lifted.** B1–B4 were inside the accepted 5B scope; B5 (invoice↔order agreement) was
  defense-in-depth added after the original authorization, which is why the artifact as a whole was
  held. The application layer now enforces all five by construction — invoice creation copies
  amounts from the order row (`INSERT … SELECT` with equality predicates on every amount), the only
  invoice UPDATE touches `status`, ledger entries take user/currency from the invoice, and the
  refund path writes no `payments` row — and the suites above pass with the triggers installed.
  Triggers never scan historical rows, so the migration applies cleanly regardless of legacy data;
  the residual operational risk (a legacy divergent row later blocking an UPDATE) is covered by the
  new §7 pre-flight sweep in `recovery/check-production-state.sql`, to be run read-only before the
  first production upgrade.
- **0041 — lifted; production could not otherwise advance.** It creates the OS-catalog /
  provisioning domain that 0042, 0043, 0047, 0048, 0049, 0051, 0052, 0054, 0056, 0059 and the live
  provisioning code build on; while quarantined, a production run with any dependent pending
  refused whole, capping production at 0040 permanently. Additive DDL (`IF NOT EXISTS` throughout),
  applied by every test and dev database to date.

What changed in code: `QUARANTINED_MIGRATIONS` in `database/migrate.ts` is now empty, its header
recording this decision; the skip/refuse/authorize machinery is retained and re-pinned by the
rewritten `migration-quarantine.test.ts`, which asserts the empty set as a decision, verifies a
confirmed production run applies the full chain (including 0023's three triggers, 0024's table and
0041's provisioning tables), checks this section agrees with the code, and injects a temporary
entry to prove the refusal/skip/authorization behaviours still work if a future hold is added. The
migration SQL files themselves were **not** edited: their checksums are recorded in every database
that applied them, and their "NOT AUTHORIZED" headers now stand as history, like the restriction
text above. **Nothing was executed against any production database**, no secret was configured and
no gateway was contacted. The webhook pipeline therefore remains frozen *operationally*
(`UNFINISHED-BUILD-CODE-NAME-LIST` §2 row 1) — code complete and locally verified, awaiting the
runbook's staging execution and live-verification steps. The parallel `platform/` tree has its own
schema/migration system (including its own `webhook_events`) and is untouched by this review.

## Server-agent verification — five defects found by execution, fixed with regression tests (2026-12-22)

The standalone agent in `server-agent/` (dependency-free Node ≥20; the only component that touches
Docker on a customer's server) was read end to end against the control-plane mirror
(`agent-client.ts`, `agent-protocol.ts`, `routes/agent.ts`). The contract matches: every path the
client calls (`/v1/ping`, `/v1/system/report`, `/v1/apps/:project/{deploy,teardown,start,stop,
restart,status,logs,healthcheck,backup,restore}`) exists with the same shape, the HMAC canonical
form agrees in both directions (pinned by `agent-protocol-conformance`), and the outbound
`/api/v1/agent/report` metrics + attestation fields are what `routes/agent.ts` and the provisioning
gate consume. Five defects the existing fakes had hidden were then confirmed by execution and fixed:

1. **Mail queue listing returned `"[object Object]"` in production.** `readQueue` awaited the
   callback-style `child_process.execFile` without promisifying it, so the "output" was the
   `ChildProcess` stringified. Tests passed because the fake already had the promisified shape.
   Fixed with `util.promisify`; regression test now spawns a real stub `exim` on PATH.
2. **Restore could write outside the project directory via a symlink member.** Member names were
   checked for `/` prefix and `..`, but a member `volumes/escape -> /outside` has an innocent name;
   GNU tar follows the link on extract and the next member beneath it lands outside (verified
   empirically). Restores now inspect link members from `tar -tvzf` and refuse any symlink/hardlink
   whose target resolves outside the project dir, before extraction. In-tree links (`node_modules/.bin`
   style) stay allowed.
3. **Healthcheck probes interpolated shell.** The http/tcp probes built a `sh -c` string from the
   manifest's `port`/`path` verbatim. Ports must now be integers 1–65535 and paths must start with
   `/` and carry no whitespace or shell metacharacters; anything else fails closed with
   `healthy: false` and no probe runs. The probe URL is also single-quoted.
4. **Unbounded request body; hung sockets on pre-route errors.** Bodies were buffered without a
   cap (before authentication could run), and read/auth failures sat outside the routes' try/catch,
   leaving the request unanswered. Bodies are now capped at 8 MiB while streaming (413, draining
   so the response lands cleanly) and the whole handler is wrapped. New `server-agent/tests/server.test.js`
   spawns the real server over HTTP.
5. **`install.sh`:** the Node ≥20 check compared version strings (`"9.x"` passed, `"20.x"` failed);
   the env file was written by heredoc, shell-expanding `$()`/backticks inside secrets; and an
   upgrade re-run used `enable --now`, leaving the old process serving. All three fixed, plus an
   explicit systemd-presence check and a `cd` to the script's own directory.

Also: the loose database dump copied into `volumes/` for archiving is now deleted once tar has
captured it (it previously sat in the live tree, readable by the app service), and the documentation
claim that the agent pushes `POST /api/v1/agent/health` transitions is corrected — the endpoint
exists control-plane-side, but the agent holds no check definitions after deploy and health is
pull-based via `POST /v1/apps/:project/healthcheck`; `server.js` and `docs/SERVER_AGENT.md` now say so.

**Verified:** `server-agent` suite 83 → **90 tests, all passing** (`node --test server-agent/tests/*.test.js`);
Node `agent-protocol-conformance` + `agent-deployments-api` — **26 passed**. **Not claimed:**
`install.sh` executed under a real systemd, the agent's compose operations against a real Docker
daemon, a real network hop between agent and control plane, or a multi-gigabyte archive hash — this
sandbox has no Docker. Closing that remainder needs a throwaway host rehearsal; see
`docs/UNFINISHED-BUILD-CODE-NAME-LIST.md` §1.6.
