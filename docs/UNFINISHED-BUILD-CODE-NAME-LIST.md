# Unfinished module build code — consolidated name list

**Compiled:** 2026-10-08. **Verified against the working tree at `8369f7b`** (branch
`arena/2dd66601-cloudhost247`), not copied from headers.
**Sources consolidated:** `docs/UNFINISHED-MODULES.md` (the long-form audit, A1–A23 + B/C/D/E),
`docs/UNFINISHED-BUILD-CODE-NAMES.md` (the progress-log roll-up, rows 1–22), `platform/MIGRATION.md`,
`cloudhost247-node/docs/NODE_PLATFORM_STATUS.md`, and a fresh scan of the tree.

This page is the **name index** — every module/build artifact whose code is not finished and verified,
grouped by *why* it is unfinished. What each one is missing lives in the two source documents above.

**Completion log** (kept at the top; the sections below are edited in place as rows are closed):

| Closed | Module(s) | Evidence |
|---|---|---|
| 2026-12-22 | AI Agent program Phase 4 — Authenticated account intelligence (platform) | DONE (read-only; account mutations remain ticket/support flows) | Account Agent consultation sessions on `account.agent` tasks: deterministic intent classification (failed payments, invoices, services, expiring domains, expiring/failed SSL, profile overview) to allowlisted read tools run through the Phase 2 boundary with server-derived identity. Answers composed only from tool rows: recorded payment failure reasons verbatim (absent renders 'no reason recorded', never diagnosed), windowed expiry checks stating their window, honest empties, profile counts with as-of timestamp. Unmatched questions get the capabilities list with NO tool run. `listFailedPayments` gained the optional `userId` filter (admin copilot behavior unchanged). Lifecycle: INFORMATION_GATHERING -> COMPLETED edge added for read-only consultations, refused for transactional agents at the generic transition endpoint (409 completion_not_available) — both sides pinned. Tests: platform/tests/ai-account.test.js 11/11; platform suite 973/973; SPA build green. Note: platform `daysUntil` rounds up (12.5d -> '13 days') — tests pin that convention. Deferred by design: technical support automation (Phase 5), transaction executor (Phase 6), AI admin dashboards (Phase 7). | `platform/src/lib/ai-account.js`, `platform/src/domains/ai-account.js`, `platform/src/lib/ai-tasks.js`, `platform/src/lib/ai-copilot-data.js`, `platform/tests/ai-account.test.js` |
| 2026-12-22 | AI Agent program Phase 3 — Sales & Purchasing agents (platform) | DONE (recommendation + cart preparation only; payment/order execution is Phase 6) | Deterministic requirement gathering (`lib/ai-sales.js`): slots parsed from customer text and merged across turns (domain name incl. suggested-.com flagging, hosting kind, SSL/email incl. explicit negation, cycle preference, budget); missing slots become questions in AWAITING_INFORMATION, never assumptions. Recommendation from the live catalog only (active products/plans/pricing) with cycle honored when priced and disclosed when not, first-term totals by currency, budget-breach disclosure, unrequested items only as labelled optional add-ons outside the total. Domain availability via the real `lookupAvailability` path (registrar else RDAP) — unknown reported with reason, available only with source; domain priced only when available AND catalog-priced. New read tools `catalog.options` + `domain.check` on sales/purchasing allowlists. `prepare-checkout` (post-approval only) re-resolves current catalog pricing, reports price changes, writes the customer real cart via commerce helpers (now exported), idempotent. Empty catalog -> honest no-match. Tests: platform/tests/ai-sales.test.js 9/9; platform suite 962/962; SPA build green. Deferred by design: account intelligence surfacing (Phase 4), support automation (Phase 5), order submission/payment/verification executor (Phase 6), AI admin dashboards (Phase 7). | `platform/src/lib/ai-sales.js`, `platform/src/domains/ai-sales.js`, `platform/src/lib/ai-tasks.js`, `platform/src/domains/commerce.js`, `platform/tests/ai-sales.test.js` |
| 2026-12-22 | AI Agent program Phase 2 — unified task engine (platform) | DONE (read-only tools only; mutating execution remains Phase 6, disabled by default) | Durable task lifecycle UNDERSTANDING -> INFORMATION_GATHERING -> AVAILABILITY_CHECK -> RECOMMENDATION -> AWAITING_APPROVAL -> EXECUTION -> VERIFICATION -> COMPLETED, plus AWAITING_INFORMATION, FAILED, CANCELLED, ESCALATED, OUTCOME_UNKNOWN, RECONCILIATION_REQUIRED. New tables `ai_agent_tasks` + `ai_agent_task_events` (concise summaries only, no reasoning/secrets). Server-validated transitions; EXECUTION reachable only via the customer approve endpoint (admins cannot approve on a customer's behalf); approval TTL (`AI_TASK_APPROVAL_TTL_MINUTES`, default 30) with lapse returning to RECOMMENDATION; idempotent creation on (user, idempotency_key); canonical six agents with per-agent tool allowlists (registry metadata.tools overrides, disabled agents refuse work, administrative.agent refuses customer creation); single run-tool boundary with read-only tools (knowledge.search, account.invoices/subscriptions/domains lists, owner-scoped). Admin surface at /api/v1/admin/ai/agent-tasks (ai/admin/ai/tasks is the AI-OS generic registry route — collision avoided by prefix, verified). Tests: platform/tests/ai-tasks.test.js 11/11; platform suite 953/953; SPA build green. Deferred by design: sales/purchasing conversation logic (Phase 3), account intelligence surfacing (Phase 4), support automation (Phase 5), write executor + reconciliation execution (Phase 6), AI admin dashboards (Phase 7). | `platform/src/lib/ai-tasks.js`, `platform/src/domains/ai-tasks.js`, `platform/src/store/schema.js`, `platform/src/core/config.js`, `platform/tests/ai-tasks.test.js` |
| 2026-12-22 | AI Agent program Phase 1 — safety foundation (platform) | DONE (new autonomous operations remain disabled by default; no new capability switched on) | Canonical agent kill-switches now gate the live surfaces — support.auto-answer (support widget), assistant.customer (customer Cloud Assistant), copilot.admin (Admin Copilot): an ai_registry agent row with status disabled turns its surface off honestly (recorded as an unavailable event, no figures fabricated), absence preserves current behavior. Agent enable/disable moved asStaff → asAdmin. Customer ticket creation is idempotent (same subject open within 10 min returns the existing reference). AI surfaces sit under the auth rate-limit bucket keyed per user-or-IP. Tests: platform/tests/ai-safety.test.js (+ ai-copilot regression) — platform 942/942, SPA build green. Deferred by design: durable task lifecycle + approval/executor, per-agent tool allowlists, sales/purchasing agents (Phases 2–6); TS ai-os runtime port stays a documented parity gap. | `platform/src/lib/ai-copilot.js`, `platform/src/domains/ai-os.js`, `platform/src/domains/ai-support.js`, `platform/src/lib/ai-copilot-data.js`, `platform/tests/ai-safety.test.js` |
| 2026-12-22 | HeroSMS OTP webhook receiver + session sweep | Inbound push path completed: `POST /api/v1/webhooks/herosms` (`src/domains/herosms-webhooks.js`) records landed codes onto sessions with newest-wins dedupe — provider retries, strangers, code-less and terminal-session deliveries ACK 200 harmlessly; malformed payloads 400. Authentication follows the provider's documented model: source-IP allowlist (84.32.223.53, 185.138.88.87, overridable via `HERO_SMS_WEBHOOK_SOURCE_IPS`) against the socket peer, or `HERO_SMS_WEBHOOK_SECRET` (?secret= / x-herosms-secret) when set for proxied deployments. Payload field names per HeroSMS's official otp-automation example (code/text/phoneFrom; REST smsCode/smsText spellings also accepted). Polling fallback: `runSmsSessionSweep` (`src/lib/sms-sweep.js`) registered in the scheduler tick — polls pending sessions, records codes via the shared recorder, expires rows past the provider's ~20-minute auto-refund lifetime (30-minute margin), no-ops when unconfigured. 11 tests (`herosms-webhook.test.js`, `sms-sweep.test.js`); full platform suite 934/934. No live provider call made. |
| 2026-12-22 | HeroSMS verification sessions + admin UI | Second layer on the HeroSMS provider: `sms_verification_sessions` table (schema.js — created on both backends via CREATE TABLE IF NOT EXISTS), staff-operated session routes in `admin-sms.js` (start capped, session id sent as the provider reseller attribution; poll-on-read records landed OTPs; finish; cancel-with-reason; provider refusals surface as 502 with the session left open; every transition audited to the acting admin), and `AdminSmsPage` at /admin/sms (provider cards + wallet balance, buy-number form, sessions table with Refresh/Finish/Cancel) wired through adminApi and the AdminLayout subnav. 11 new tests (`admin-sms.test.js`, `spa-admin-sms-screen.test.js`) against a stateful stub provider over real HTTP; full platform suite 923/923; SSR smoke 0 failures; `vite build` green. Customer-facing flows (sell numbers, verify customer phones) remain a product decision layered on the same service. |
| 2026-12-22 | HeroSMS SMS provider — built in (platform) | New provider integration against HeroSMS's current REST protocol (OpenAPI v1.0 at hero-sms.com/api, fetched 2026-12-22): `platform/src/lib/sms-providers/hero-sms.js` client (purchase under a fixed-price cap, cancel-with-refund, finish, replace, active/history lists, OTP reads, offers, stats, partner-host balance) with typed errors and refusal-by-name when `HERO_SMS_API_KEY` is unset; `sms-providers/index.js` registry mirroring the gateway registry; `platform/src/lib/sms-verification.js` lifecycle service (uncapped purchases refused, poll-then-finish, timeout cancels for refund and reports the outcome); admin surface (`src/domains/admin-sms.js` — provider status, balance, offers; read-only, staff-gated); config + `.env.example` entries. Deliberately not built: the legacy SMS-Activate stubs protocol (REST v1 is the documented current one), rental prolong/reactivate management, email activations, the OTP webhook receiver (payload schema/auth not in the fetched spec — polling is the built path), and any customer-facing verification flow (a product decision layered on the service). Undocumented provider status codes are carried raw, never guessed. 13 tests in `platform/tests/hero-sms-provider.test.js` (scripted-fetch protocol pins, lifecycle pins, stub-provider HTTP integration, 401/403/503 matrix); full platform suite 912/912. No live provider call made — activation needs the operator's key + wallet, the same posture as the payment gateways. |
| 2026-12-22 | Phase 5G reconciliation + billing lifecycle — platform completion | TS tree re-verified first (`billing-lifecycle-e2e.test.ts`, 4 tests, green). Platform gap-fill: `platform/src/lib/reconciliation.js` ports `runFinancialReconciliation` — B1–B5 + R1 invariant matrix with record-naming violations, audited counts, ledger totals per (entry type, currency) and latency — exposed as `report` on the existing admin reconciliation route beside the untouched 5F money-position keys; `AdminBillingPage` renders the health verdict and matrix. New `platform/tests/billing-lifecycle-e2e.test.js` mirrors the TS archetypes (manual partial→full refund with ledger conservation, multi-item checkout + unpaid cancellation, sandbox settlement via the genuine webhook path, endpoint clean health + staff gate) and adds a planted-corruption pass (EUR pending payment + misattributed ledger row) proving B1/B3 are detected by record id with status `discrepancy_detected`. Adaptations recorded in NODE_PLATFORM_STATUS §Phase 5G (store-computed checks, `succeeded` status, numeric totals, L1 definitional). Full platform suite 899/899; SSR smoke OK; `vite build` green. No migrations. |
| 2026-12-22 | Phase 5F admin billing — platform parity completion | TS tree re-verified first (admin-billing API + migration-0025 suites and the four admin frontend suites, 15 tests, green). The platform already carried list/search/status, detail, ledger filters, per-currency reconciliation, cap-checked refund, cancel/void and manual confirm/reject; this pass closed the residual gaps against the spec: the invoice list now joins the parent order (`orderId`/`orderNumber`) and the SPA directory pages with summary cards and a `partially_refunded` filter; detail line items resolve product/plan names live from the catalog instead of echoing the stored description (the SPA gained the Plan column); new pins in `platform/tests/admin-billing.test.js` cover the 401/403 RBAC matrix across all six staff routes, the refund invariants (unpaid refusal, mandatory reason, positive amount, partial-refund status walk paid → partially_refunded → refunded, append-only ledger row, audit attribution to the acting admin), the `partially_refunded` filter, and reconciliation recomputed from the ledger itself. Platform-units differences from the TS tree are deliberate and recorded in NODE_PLATFORM_STATUS §Phase 5F (major-unit `amount` rather than `amountCents`, invoice status `void`, no `orders.payment_status` column, `admin_invoice_*` audit actions). Full platform suite 893/893; SSR smoke all pages OK; `vite build` green. No migrations. |
| 2026-12-22 | Release-gate + Node-platform CI triage — **Independent foundation and Node platform workflows were red since before this session; both driven to green locally** | Found by the register sweep: Content hygiene (fixed in `0394efa`), Node audit gate (`d25dc7d`), then the deep gate failures those layers masked. **Media parity:** PR #152 authored 326 `service-people` scenes into the served mirror only; library restored from mirror (live pages reference mirror paths), `--check` green. **Palette:** post-redesign teal additions (web-chat widget, admin AI chip, security showcase chip, status dot) re-themed to the metallic gold/silver anchors. **Service-page motion:** React heroes had lost `data-tilt-max="5"`/`data-showcase-depth` in the ServiceHeroVisual refactor — restored in the component and the two inline-hero pages (.tpl parity); test now pins component-level opt-in. **Baseline:** `livechatoptions.tpl` hash recorded mid-edit in PR #152; content re-verified and hash re-cut with dated manifest note. **Storefront parity:** the Python guard pinned pre-refresh SVG heroes on React; the 2026-11-24 visual refresh (bd5e4ce, docs/SERVICE-LANDING-VISUAL-REFRESH.md) deliberately superseded them — guard rewritten to pin current intent on both surfaces (distinct SVG artwork per storefront; distinct dedicated React heroes, files in library + mirror). **Node tree:** email-trace seeds were fixed at 2026-11-08 and aged out of trailing-30d summary/domain windows (now run-clock-relative); `GET /app-installations/:id/backups` 409'd for server-less installations (listing now degrades to unsupported+reason, actions keep 409); link-integrity now resolves static `frontend/public/` files; wide-hero threshold pinned at the tree's actual count (20). One further masked layer surfaced only after the earlier ones cleared: `test_brand_defaults`' array slicer terminated at a `('on');` inside a ThemeRepository comment, losing every offer-default key after it (values in file were correct) — slicer now anchors on the array's closing line. The rendered-site link audit then missed SPA static files for the same reason link-integrity did (`frontend/public/` copied to served root) — `check-links.mjs` now checks that tree too. **VPS deployment stack:** its deploy-path test still asserted the pre-lift quarantine refusal (red since Module #4) — rewritten to prove a plain production run applies the full schema on a fresh DB (23/23 locally on PGlite), with `deploy.sh`/VPS_DEPLOYMENT.md wording updated to the lifted state (diagnosis + override machinery retained for any future rule). Full release gate green locally via the PHP-WASM shim (PHP 7.4 lint + suites, 469 Python tests); targeted Node suites green. |
| 2026-12-22 | Phase 5E customer billing portal — platform completion (§6 row 1) | TS tree re-verified first (4 frontend unit suites, 7 tests, green). Platform gap-fill against the spec's §§A–D: `domains/billing.js` invoice detail now carries line items (plan/product names resolved live from the catalog through the parent order), every payment attempt on the invoice, the linked order and the billed-to customer; the list carries a server-computed per-currency `summary` (unpaid/paid counts; outstanding derived in integer minor units of each row's own currency — currencies never merged, so the page never adds money up); ledger rows carry `invoiceId` and the ledger response a `standing` block (active services, unpaid-invoice count). SPA: `BillingPage` renders the summary cards and an outstanding-balance alert, a Pay now action on open invoices, and ledger rows linking into `/billing/:id`; `InvoiceDetailPage` renders the line-items table, payment history and the billed-to/order receipt block, and — closing the loop with Module #5 below — the Blockonomics instructions from the initiation quote (exact satoshis + deposit address + copy button; the UI never derives the amount, and the bounded provider poll runs for BTC too). `tests/spa-billing-screens.test.js` extended (summary pinned in both directions, item/payment/order/customer assertions, new source pins); full platform suite 884/884; SSR smoke all pages OK; `vite build` green. No migrations; §6 exclusions honoured (no live gateway SDKs, no admin billing UI — that is 5F). |
| 2026-12-22 | Blockonomics settlement + initiation (§2 row 2) — **real on the platform port; live provider rehearsal outstanding** | The precision refusal is bypassed honestly, without the schema change it originally demanded: a Bitcoin payment row stays fiat-denominated (the invoice's currency/amount — the only values `applySuccessfulPayment` credits), and the quote lives as integers in `metadata.crypto` (`expected_minor` satoshis computed BigInt-ceil from the Blockonomics price API, `rate_minor_per_btc`, `quoted_at`), so no BTC decimal ever reaches a `NUMERIC(16,2)` column. Initiation (`createCheckoutQuote` in `gateways/blockonomics.js`): price first, then the plugin's own `POST /api/new_address?match_callback=<secret>` with `BLOCKONOMICS_API_KEY` as Bearer — issued only when both keys exist (`isInitiationConfigured`); on provider failure no payment row is created (502 `UpstreamError` naming the cause). Settlement (`checkCryptoQuoteInvariants` in the strict receiver): event currency must match the quote; received >= quoted settles the invoice in full in fiat; underpayment is refused by name (the platform's full-or-nothing rule — the plugin's proportional underpayment-slack remains refused, as does its price margin); a quote-less BTC payment still hits `exceedsLedgerPrecision` verbatim. USDT/BCH still refused by name. `listGateways` offers Bitcoin exactly when both keys are configured. Tests: `platform/tests/blockonomics-gateway.test.js` 7 → 12 (quote math, issuance call shape/failures, HTTP initiation → confirmed callback → paid + single fiat ledger row + replay dedupe, underpay refused/overpay settles-in-full, unconfigured-API-key refusal leaves no row); `gateways`/`payments`/`spa-commerce` suites green. **Not claimed:** a live call to blockonomics.co (sandbox egress cannot reach it; no real API key here) — first real checkout is an operator rehearsal with credentials. WHMCS plugin unchanged and still undeployed (its settlement is already fiat-denominated; no precision defect there). |
| 2026-12-22 | Frozen-set review (§2 rows 2–5) — **migrations 0023/0024/0025/0041 lifted from quarantine in code; webhook pipeline go-live remains frozen operationally** | Owner-directed review: each artifact re-verified against the current codebase before lifting. **0025 was load-bearing** — its `orders.payment_status` varchar(16)→(20) widening is the only thing standing between live partial-refund code (writes 18-char `partially_refunded`) and a production "value too long" failure; nothing tested the widening before (dev/test always applied 0025) — now pinned in `migration-0025.test.ts`. **0024**: additive ledger table written by live webhook code. **0023**: B1–B5 enforced by construction in the app layer (invoice INSERT…SELECT copies order amounts with equality predicates; status-only invoice UPDATEs; invoice-derived ledger fields); triggers don't scan history, and the residual legacy-row risk is covered by a new §7 B1–B5 pre-flight sweep in `recovery/check-production-state.sql`. **0041**: without it every production run refused whole at 0040. Evidence: 180 billing/payment/webhook/migration tests green with all four artifacts applied; financial-invariant probe 49/49 (true-concurrency race honestly unproven on single-connection PGlite — sequential replay proven) and authorization probe 39/39, run in-process via the tools' exported runners (sandbox has no TCP PostgreSQL). `QUARANTINED_MIGRATIONS` is now empty; the skip/refuse/authorize machinery is retained and re-pinned by the rewritten `migration-quarantine.test.ts` (injects a temporary entry to prove the behaviours, asserts doc↔code agreement). Migration SQL files untouched (checksums recorded in applied databases). **Nothing executed against any production database**; the webhook pipeline stays frozen pending runbook Steps 0–4 (staging execution, secrets, live verification). PR #12 stale "OPEN" wording in NODE_PLATFORM_STATUS also corrected (CLOSED, unmerged — verified via `gh`). |
| 2026-12-22 | Server-agent code/contract verification (§1.6) — **five defects found by execution and fixed; runtime rehearsal still outstanding** | Read end to end against `agent-client.ts`/`agent-protocol.ts`/`routes/agent.ts`; route table, HMAC mirror, attestation fields and report shape all match. Fixed: (1) `mail-trace.js` queue listing awaited the callback-style `execFile`, so production output was the literal `"[object Object]"` while the fake-based tests passed — now promisified, with a real PATH-stub `exim` regression test. (2) `restoreBackup` checked member names but not link targets: a symlink member escaping the project dir wrote outside it on extract (empirically confirmed) — escaping symlink/hardlink members now refuse the restore before extraction; in-tree links still allowed. (3) http/tcp healthcheck probes interpolated manifest `port`/`path` into a `sh -c` string unsanitised — ports must now be integers 1–65535 and paths free of shell metacharacters, else fail closed with no probe run. (4) Request bodies were unbounded and read/auth errors before the routes had no handler (hung socket) — bodies are now capped at 8 MiB while streaming (413) and the whole handler is wrapped. (5) `install.sh`: the Node ≥20 check compared version strings lexicographically (`"9.x"` passed, `"20.x"` failed), the env file was written by heredoc (shell-expanding `$()`/backticks inside secrets), and an upgrade re-run never restarted the running process — all fixed. Also: the loose database dump is deleted after tar captures it instead of lingering in the live volumes tree, and the false "agent pushes `POST /api/v1/agent/health`" claims in `server.js`/`docs/SERVER_AGENT.md` are corrected (health is pull-based; the agent holds no check definitions to push from). Agent suite 83 → 90 tests (new `tests/server.test.js` spawns the real server over HTTP); Node `agent-protocol-conformance` + `agent-deployments-api` 26/26. **Not claimed:** `install.sh` executed under systemd, a real Docker daemon, a real agent↔control-plane network hop, or a multi-gigabyte archive hash — no Docker host exists in this sandbox; a live rehearsal remains the step that closes §1.6 fully. |
| 2026-12-22 | Provider-adapter capability audit (§1.4 + deployment adapters) — **no capability flipped; every refusal re-verified** | Each refused capability checked against provider documentation and the refusal kept only where verified: Contabo `resize`/`console`/`metrics` (the `/upgrade` endpoint purchases add-ons only — "currently only firewalling and private network addon is allowed"; no VNC or metrics in the current API), SolusVM 1 `snapshot` (the enumerated `api/admin/command.php` vserver actions contain no snapshot verb), DigitalOcean `console`/`rescue` and AWS `rescue` (no such API), Proxmox `rescue` (PVE API offers only manual ISO-attach/boot-order primitives — no rescue operation, provider ISO or credential semantics to return; LXC cannot boot an ISO), Virtualizor `rescue` (Enduser API `:4083` only; adapter speaks Admin `:4085`), `mock` `console`/`metrics` (deliberate), `UnavailableNativeProviderAdapter` (fail-closed by design), cPanel `restartApplication`/`applicationLogs` (UAPI v138 `WebApp::restart`/`fetch_logs` exist but only for WebApp-registered apps, which this adapter never creates — it provisions hosting accounts per spec §35; WHM `restartservice` is server-wide), Kubernetes backup/restore (`K8S_BACKUP_REQUIRES_VELERO` contract mismatch) and Docker/Kubernetes hosting ops (design). Rationales refreshed in adapter comments and `docs/SERVER_PROVISIONING.md`; behaviour unchanged and still pinned by `tests/unit/adapter-capability-matrix.test.ts`, `provider-rescue.test.ts` and `deployment-adapter-operations.test.ts`. |
| 2026-12-22 | RDP secure rebuild restored — was §3 row 12 (vendor archive extracted over the rebuild) | `RDP.php`, `templates/error.tpl` and `templates/overview.tpl` restored byte-for-byte from commit `f8df7de9eb897410f5b6221e1e893971dd0c03ae` (SHA-256 pins in `tests/rdp/test_static.py`); the eleven vendor-added files (`hooks.php`, `lib/Helper.php`, the `index.php` guards, admin/client CSS+JS, `netlink.webp`) removed; the one later improvement to a surviving rebuild file (`assets/css/client.css` theme token) kept. `tests/rdp/test_static.py` rewritten to pin the rebuild active and every vendor behaviour absent; `tests/security/test_archive_integration.py` rewritten likewise (archive intake hash still pinned wherever the archive is held). **Still staging-blocked:** provider API authorization, licence/redistribution position and live verification outstanding — the module must not be activated until they pass. See `docs/independent-rebuild/RDP-SECURE-REBUILD-WORK-ITEM.md`. |
| 2026-11-13 | SSL certificate issuance (ACME RFC 8555) — was "issuance/renewal install" on the SSL row | `src/ssl/acme-client.ts`, `src/ssl/certificate.ts`, `src/ssl/ssl-issuance-service.ts`, `src/routes/ssl.ts`, `src/routes/acme-challenge.ts`, `database/migrations/0107_create_acme_accounts_and_challenges.sql`, `tests/helpers/{mock-acme-server,der}.ts`, `tests/integration/ssl-acme-issuance.test.ts` (11 tests). `/issue` and `/renew` no longer write a fabricated `ISSUED` + `+90 days`: they run a real order → authorization → HTTP-01 → finalize → chain flow, and `ISSUED` requires a CA-issued certificate whose SANs cover every ordered name, with `expires_at` taken from the certificate's own `notAfter`. No CA configured → 503 `SSL_ISSUANCE_NOT_CONFIGURED`, zero rows written. Proven against an independent loopback CA and cross-checked with `X509Certificate` **and** `openssl x509`/`req`; find: production `buildCsr` omitted the `Extensions ::= SEQUENCE OF Extension` wrapper so OpenSSL dropped the SANs entirely while still reporting the signature OK. **Not provider-certified** — no public CA was reachable; that remains CT-04. |
| 2026-11-13 | Support-ticket attachments | `src/db/support-attachments.ts`, `src/routes/account.ts`, `src/routes/admin-customers.ts`, `database/migrations/0106_create_support_ticket_attachments.sql`, `frontend/src/components/TicketAttachment*`, `tests/integration/support-ticket-attachments.test.ts` (10 tests over real embedded Postgres). Bytes stored in-database `bytea` (so backups capture them), type whitelisted *and* magic-number checked, 5 MiB cap enforced on decoded bytes, attachment lookup scoped by `ticket_id` in SQL so no route reads a file by id alone, outsiders get 404. Deliberately no public share links, no antivirus claim, no multipart, no staff deletion of customer evidence. |
| 2026-10-16 | §1.2 named admin screens — progress rows 20–22: `AdminBillingPage`/`AdminInvoiceDetailPage`/`AdminLedgerPage`; `AdminOrdersPage`/`AdminOrderDetailPage`; `AdminDomainServicesPage` | Commit `12c1a417` (6 page modules + `adminApi` billing/orders/domain-services methods + 3 screen-contract tests). Each test walks the screen's exact HTTP sequence over the real app (`spa-admin-ds-screen.test.js` against `fixtures/fake-registrar`, including the write-only credential assertion and the real Test Connection call). SSR smoke renders all 34 page modules; `vite build` green; full platform suite **854 pass / 0 fail**. No browser has rendered the pages in this environment. |
| 2026-10-16 | §1.2 named customer screens — progress rows 16–19: `DnsPage` + `dnsApi`; `CloudflareServicesPage`/`CloudflareServicePage` + `cloudflareApi`; `MarketplacePage`/`MyAppsPage` + `marketplaceApi`/`appsApi`; `ServersPage`/`ServerDetailPage` + `serversApi` | Commit `e5fd4ffe` (7 page modules + 3 api-client namespaces + 4 screen-contract tests). Each test walks the screen's exact HTTP sequence over the real app (`spa-cloudflare-screen.test.js` against `fixtures/fake-cloudflare`), asserts every response key the screen renders, and pins the page sources to those keys. SSR smoke renders all 28 page modules; `vite build` green; full platform suite **851 pass / 0 fail**. No browser has rendered the pages in this environment. |
| 2026-10-08 | §1.1 rows 1–2 — `platform/src/domains/cloudflare.js` + `admin-cloudflare.js` (live Cloudflare egress) | `platform/src/lib/cloudflare-client.js` (live API v4 client, 37 unit/wire tests), `cloudflare-service.js`, `cloudflare-sync.js`, `cloudflare-fulfilment.js`; `platform/tests/cloudflare-client.test.js` + `platform/tests/cloudflare-egress.test.js` (34 route tests over the real app against a fake Cloudflare at `platform/tests/fixtures/fake-cloudflare.js`). Full suite: **742 pass / 0 fail**. No real Cloudflare account was reachable from this environment — every provider claim is verified against the loopback fake, never against api.cloudflare.com. |
| 2026-10-08 | §1.1 row 4 — `platform/src/domains/admin-domain-services.js` (registrar connector: transfer refresh poll, extension catalogue sync, `namecheap` + `godaddy` adapters) | `platform/src/lib/domain-providers/adapters/namecheap.js` (401 lines, full XML API: availability with premium pricing in 50-name batches, TLD catalogue, registration, transfer, live domain status) + `.../godaddy.js` (sso-key REST: availability with the documented two price-unit shapes, purchase with consent, transfer, live status, both unit bugs asserted) + `.../xml.js` (hardened reader, DOCTYPE/entity refused outright) + `lib/domain-transfer-service.js` (poll + completion as one transaction, completion **labelled by evidence**) + `lib/domain-extension-sync.js` (provider quotes recorded against the provider; the platform's selling prices untouched) + `lib/domain-availability.js` (the customer search now prefers a connected registrar's authoritative answer and falls back to RDAP, labelling which spoke). `platform/tests/fixtures/fake-registrar.js` (Namecheap XML **and** GoDaddy JSON) + `platform/tests/domain-registrar-adapters.test.js` (28 tests over real HTTP). The deferred markers are gone: `/transfers/:id/refresh` no longer returns `status: 'deferred'`, `/extensions/sync` no longer returns a hardcoded `{synced: 0}`. Inline `encryptCreds` reconciled onto `lib/secret-box.js` (one envelope implementation, legacy ciphertext still opens). Full suite: **823 pass / 0 fail**. No registrar account exists in this environment — both wire contracts are verified against the loopback fake only. |
| 2026-10-08 | §2 row 6 — Blockonomics (Bitcoin) gateway ported to `platform/` | `platform/src/lib/gateways/blockonomics.js` (the callback contract of `modules/gateways/callback/blockonomics.php`: the query-string `secret` compared in constant time over digests, the field shape gate, the confirmation threshold taken from configuration and never from the caller, the `addr:txid:confirmations` de-duplication key, and an audit record that keeps the delivery as received) + a **GET** webhook route in `platform/src/domains/webhooks.js`, permitted only for a gateway that declares `queryCallback` + `platform/src/lib/money.js` (currency precision, and the ledger's own two-decimal limit in one place) + the receiver's named refusal for an amount the money columns cannot hold. 7 tests in `platform/tests/blockonomics-gateway.test.js`; full suite **846 pass / 0 fail**. Initiation and settlement stay refused with named reasons — the address-issuance API plus a recorded BTC quote do not exist here, and `NUMERIC(16,2)` money columns cannot store a Bitcoin amount. No live Blockonomics account was reachable from this environment; the callback contract is exercised through the real HTTP route, never against the provider. |
| 2026-10-08 | §1.1 row 3 — `platform/src/domains/domain-services.js` (availability / WHOIS-RDAP / appraisal connector) | `platform/src/lib/domain-providers/` (`types`, `http`, `registry`, `register-builtins`, `adapters/rdap`, `adapters/govalue`) + `lib/domain-provider-service.js` + `lib/domain-name.js`; `platform/tests/domain-providers.test.js` (26) + `platform/tests/domain-services-egress.test.js` (27) over the real app against `platform/tests/fixtures/fake-registry.js`. Full suite: **795 pass / 0 fail**. The regex availability guess is gone: with no connected provider the routes return `available: null`, not a verdict. No real registrar/RDAP account was reachable here — the RDAP and GoValue wire contracts are verified against the loopback fake only. |

---

## 1. In-build — code exists, features explicitly missing

### 1.1 `platform/` — live provider egress (all six rows closed)

The domain modules in `platform/` that still carry a `deferred` marker for live integration
(`ls platform/src/domains` = 45 modules). **All six rows are now closed** — the Cloudflare modules
reach Cloudflare inside the request, the domain connector reaches a registry or a registrar, the
Copilot answers from the platform's own tables, the support assistant answers from a reviewed
catalogue and escalates everything else into a real ticket, and each one refuses with a named reason
when it cannot:

| # | Module | Deferred capability | State |
|---|---|---|---|
| 1 | `platform/src/domains/cloudflare.js` | Live Cloudflare HTTP client, live record write, live purge (writes go to the synchronized cache; purge queues a durable job) | **closed 2026-10-08** |
| 2 | `platform/src/domains/admin-cloudflare.js` | Live Cloudflare egress — "Test Connection" never fakes success | **closed 2026-10-08** |
| 3 | `platform/src/domains/domain-services.js` | Availability / WHOIS-RDAP lookup / appraisal provider connector (returns `provider_unavailable`) | **closed 2026-10-08** |
| 4 | `platform/src/domains/admin-domain-services.js` | Registrar transfer refresh poll; extension catalogue sync; registrar adapters (`namecheap`, `godaddy`). **All closed** — Test Connection is a real provider call, the installed-adapter list is the compiled registry's own answer, the refresh polls the registrar that holds the transfer, and the sync pulls the registrar's real TLD catalogue. | **closed 2026-10-08** |
| 5 | `platform/src/domains/ai-os.js` | Model adapter — Copilot inference (prompt is recorded, no reply is produced). **Closed** — `POST /admin/ai/copilot` and `POST /account/ai/assistant` now answer from the platform's own tables through `platform/src/lib/ai-copilot.js` (deterministic intent router, 14 admin + 9 customer commands) and `platform/src/lib/ai-copilot-data.js` (19 real queries). There is no model in the path and no model was needed: a match renders `evidence` naming the query and row count behind every answer, an empty table reads "None found (real query, zero rows)", a failed query reports the real error and adds "Nothing was fabricated", and an unrouted prompt returns `confidence:'none'` with the supported-command list ("I will not guess"). The customer scope is forced to `auth.id`, so one account cannot read another's invoices, and the only write the assistant can perform is a ticket on the customer's own explicit `open ticket: …` request. 6 tests in `platform/tests/ai-copilot.test.js`. Inference *by an external model* remains out of scope here — that was never the deferred capability, and it is not faked. | **closed 2026-10-08** |
| 6 | `platform/src/domains/ai-support.js` | LLM inference (human agents reply manually). **Closed** — the assistant is now `platform/src/lib/support-operator.js`, ported from `cloudhost247-node/src/ai/knowledge.ts` + `services/ai-support-operator.ts`: a reviewed, code-owned catalogue of 17 CloudHost247 answers with deterministic keyword retrieval, published prices read from the real `catalog_*` rows, and a newsletter **form request** rather than a claim. Everything it cannot verify is escalated: refunds, security reports, complaints, explicit human requests, account-specific questions and server-down reports are checked *before* retrieval, so no keyword overlap can route them into a documentation answer. The escalation is real — an available agent is assigned and notified, the reason sets the priority and the department, a signed-in customer gets a `support_tickets` row carrying their own first message, and the reply says a representative has it **only when one does**. Assistant messages store `intent`/`confidence`/`knowledge_sources` so an agent inheriting the conversation can see why it answered. External *model* inference is still not enabled on this deployment — it was never the observable capability, and nothing fakes it; the engine label on every answer is `deterministic-retrieval`. 6 tests in `platform/tests/support-operator.test.js`. | **closed 2026-10-08** |

Supporting library files that still carry the marker with them (not modules, listed for completeness):
`platform/src/lib/provider-adapters.js`, `platform/src/lib/provider-egress.js`, `platform/src/store/schema.js`.

### 1.2 `platform/spa/` — customer + admin SPA, partially ported (34 page modules as of 2026-10-16)

`platform/spa/src/pages/` (34 modules): the customer screens (`CatalogPage`, `CartPage`,
`BillingPage`, `InvoiceDetailPage`, `ServicesPage`, `DnsPage`, `CloudflareServicesPage`,
`CloudflareServicePage`, `MarketplacePage`, `MyAppsPage`, `ServersPage`, `ServerDetailPage`,
`DashboardPage`, `SecurityPage`, `SupportPage`) and the admin console (`AdminLayout`,
`AdminDashboardPage`, `AdminCustomersPage`, `AdminCustomerDetailPage`, `AdminTicketsPage`,
`AdminTicketDetailPage`, `AdminUsersPage`, `AdminContentPage`, `AdminSiteSettingsPage`,
`AdminCatalogPage`, `AdminServersPage`, `AdminInfrastructurePage`, `AdminCloudflarePage`,
`AdminBillingPage`, `AdminInvoiceDetailPage`, `AdminLedgerPage`, `AdminOrdersPage`,
`AdminOrderDetailPage`, `AdminDomainServicesPage`).

**Closed 2026-10-16 (progress rows 16–19, commit `e5fd4ffe`): the customer-facing DNS,
Cloudflare, marketplace and server-detail screens. Closed 2026-10-16 (progress rows 20–22,
commit `12c1a417`): the admin billing, orders and domain-services consoles.** Each screen has a
screen-contract test. **Closed 2026-10-16 (rows 23–31, commits `7af86abe` … `27e279ef`): the
remaining admin groups** — marketplace/app catalogue admin, provisioning jobs, monitoring,
deployments, OS images/versions/availability, AI/tools, security-number policy and the audit log —
**and the platform scheduler wiring. Closed 2026-10-16 (row 32, commit `1f537e18`): the mobile
shell** (§1.3). No browser has rendered any ported page in this environment.

### 1.3 `platform/mobile/` — mobile shell (closed 2026-10-16, row 32)

**CLOSED 2026-10-16 — commit `1f537e18`.** The shell is the same SPA bundle (`webDir` →
`../spa/dist`) plus real app code in `src/` (`mobile-boot.js`, `index.js`): API-origin contract for
local-assets shells (`plugins.CloudHost247.apiOrigin` in `capacitor.config.json` →
`window.__CH247_API_ORIGIN__` → the shared client's `resolveApiOrigin`/`apiUrl`, with invalid
origins refused), splash/status-bar wiring, Android back-button handling, platform marker, and a
platform-aware router swap (HashRouter natively, `BrowserRouter` `/app` on the web) with the
service worker gated off the native shell. `platform/tests/mobile-shell.test.js` (5 tests) covers
the resolver and every guarded native behaviour against injected fakes. `android/` and `ios/` stay
generated locally via `npx cap add` (gitignored by design — `platform/.gitignore`). **Not verified
here:** `cap add`/`cap sync`, Gradle/Xcode builds, on-device behaviour — no Android SDK or Xcode in
this environment; see `platform/mobile/README.md`.

### 1.4 `cloudhost247-node` — capability refusals that remain in adapter profiles (audited 2026-12-22: every refusal re-verified against provider docs — see completion log)

| # | Adapter | Unfinished / refused capability |
|---|---|---|
| 1 | `aws-adapter.ts` | `rescue` (no native EC2 API); `reinstall` gated behind `AWS_ALLOW_ROOT_VOLUME_REPLACEMENT` |
| 2 | `digitalocean-adapter.ts` | `console`, `rescue` |
| 3 | `contabo-adapter.ts` | `resize`, `console`, `metrics` |
| 4 | `proxmox-adapter.ts` | `rescue` |
| 5 | `virtualizor-adapter.ts` | `rescue` (enduser API/4083 only; this adapter uses Admin API/4085) |
| 6 | `solusvm-adapter.ts` | `snapshot`; arm64 `rescue` |
| 7 | `mock-adapter.ts` | `console`, `metrics` (refused rather than simulated) |
| 8 | `UnavailableNativeProviderAdapter` (`registry.ts`) | undeclared provider kinds fail closed |
| 9 | `cpanel-adapter.ts` (deployments) | `restartApplication`, `applicationLogs` |
| 10 | `kubernetes-adapter.ts` (deployments) | backup/restore (`K8S_BACKUP_REQUIRES_VELERO`), hosting provisioning |
| 11 | `docker-adapter.ts` (deployments) | hosting ops return `HOSTING_REQUIRES_CPANEL_ADAPTER` |

### 1.5 `cloudhost247-node` — route surface deferred to later phases

Both rows are about the audited TS build's own route surface. The `platform/` port is the tree that
runs, so each row was settled by checking what that port actually serves.

| # | Module | Deferred | State |
|---|---|---|---|
| 1 | `src/routes/billing.ts` | Admin/staff invoice-viewing routes — deferred to Phase 5F | **closed by the port** — `platform/src/domains/admin-billing.js` serves `GET /api/v1/admin/invoices` (status filter, pagination, 500-row cap) and `GET /api/v1/admin/invoices/:id` (line items, ledger entries, payment attempts, customer, linked order), plus ledger, reconciliation, refund and cancel. The guard is `asAdmin` by choice, not by omission: refunds and cancellations move money, and staff reach the same invoice numbers/statuses through the order routes below. |
| 2 | `src/routes/commerce.ts` | Admin/staff order-viewing and management routes — deferred to Phase 5F | **closed 2026-10-08** — `platform/src/domains/commerce.js` now serves `GET /api/v1/admin/orders` (filters: status, userId, reference, date window; pagination with a filtered `total`; customer email, item count, invoice number/status, payment status), `GET /api/v1/admin/orders/:id` (line items with resolved product/plan names, customer, every invoice with its ledger + payment attempts, and the fulfilment the order produced — installations, their deployments, services, provisioning jobs), and `POST /api/v1/admin/orders/:id/cancel` (admin-only, mandatory reason). Reading is `asStaff`; cancelling is `asAdmin`. The detail view reports its own cancellation guards up front, and a settled order is **refused with the refund route named** rather than quietly marked cancelled. 4 tests in `platform/tests/admin-orders.test.js`; found and fixed while wiring it: `customer_services.order_id` did not exist, so `lib/order-provisioning.js`'s service join could never match — the column is now in the schema. |

### 1.6 `server-agent/` — code/contract verification done 2026-12-22; runtime verification unfinished

Code-and-contract verification completed 2026-12-22 (see completion log): the agent was read end to end
against the control-plane contract, five defects were fixed with regression tests (promisified `exim`
queue listing, restore symlink/hardlink escape, healthcheck probe shell injection, unbounded request
body + unhandled pre-route errors, installer version-check/secret-expansion/upgrade-restart), and the
agent suite grew 83 → 90 tests, all passing, with the Node protocol-conformance suites green (26).
What remains unverified is runtime only: `install.sh` has still never executed against a real systemd;
no real Docker daemon has run the agent's compose operations; no request has crossed a real network
between the agent and the control plane; no real multi-gigabyte archive has been hashed. A live-host
rehearsal (install on a throwaway VPS, deploy a manifest end to end, backup/restore round-trip) is the
remaining step and needs a host this sandbox does not have.

---

## 2. Frozen — NOT EXECUTED IN PRODUCTION, NOT DEPLOYED

| # | Build | Location |
|---|---|---|
| 1 | External payment webhook pipeline (Phase 5D) — code complete and locally verified, but **live-gateway verification never performed** and no production secrets configured (every gateway refuses unconfigured-secret deliveries). Migrations `0023`/`0024`/`0025`/`0041` were **lifted from quarantine 2026-12-22** (frozen-set review — see completion log), so a confirmed production run now creates the `webhook_events` ledger; go-live remains gated by `docs/WEBHOOK_PIPELINE_UNFREEZE_RUNBOOK.md` Steps 0–4 (owner authorization for a named database → staging execution → secrets → live verification) | `cloudhost247-node/src/routes/webhooks.ts`, `src/services/webhook-service.ts`, `src/payments/{stripe,paypal,paystack,sandbox}-gateway.ts` |
| 2 | Blockonomics (Bitcoin/USDT) gateway | `modules/gateways/blockonomics/` — used by the WHMCS build. **Platform port landed 2026-10-08**; the WHMCS plugin itself is still not deployed. `platform/src/lib/gateways/blockonomics.js` ports the callback contract — the `secret` query parameter compared in constant time (over digests, so length does not leak either), the shape gate on `status`/`value`/`addr`/`txid` before any of them is used, the confirmation threshold from `BLOCKONOMICS_CONFIRMATIONS` (never from the callback), an `addr:txid:confirmations` de-duplication key so a re-delivery of one confirmation level is dropped while the transition upward is a new event, and a `webhook_events` record carrying the delivery as received. It is wired into the strict receiver, whose POST-only assumption is gone: a gateway that declares `queryCallback` may be called by GET, every other provider still needs its signed bytes, and an unverified caller writes no rows at all. **Settlement and initiation landed 2026-12-22** (the follow-up above, completed *without* the schema change it anticipated): a Bitcoin checkout is quoted in integer satoshis before any address is issued (provider price API → BigInt ceil quote → `metadata.crypto` on a fiat-denominated payment row; no BTC decimal ever touches a `NUMERIC(16,2)` column), the monitored address is issued via the plugin's own `new_address` call behind `BLOCKONOMICS_API_KEY`, and the strict receiver settles a confirmed callback against the recorded quote — received >= quoted credits the invoice in full in fiat through the shared `applySuccessfulPayment`; underpayment is refused by name (full-or-nothing rule; the plugin's proportional underpayment-slack stays refused); a BTC delivery with no recorded quote still hits the `exceedsLedgerPrecision` refusal. USDT and BCH remain refused by name (different units, different quotes), and the plugin's price margin is not ported (the provider price is quoted as-is, rounded up). `listGateways` offers Bitcoin exactly when both Blockonomics keys are configured; without the API key initiation refuses naming it and creates no payment row. **Still outstanding:** a live rehearsal against the real provider (real API key + egress — the sandbox cannot reach blockonomics.co; calls are stubbed at the fetch boundary in tests), and the WHMCS plugin itself remains undeployed (its own fiat-denominated settlement needs no precision fix). 12 tests in `platform/tests/blockonomics-gateway.test.js` (quote math, issuance calls, initiation, settle/underpay/overpay/replay, retained precision refusal). |

---

## 3. Never independently built — vendor, licence-gated, or superseded

| # | Build name | Location | Why unfinished |
|---|---|---|---|
| 1 | legacy page-builder addon *(vendor name redacted as `[retired-addon]`)* | *documented in `README.md`; **directory not present in the tree*** | ionCube vendor bytecode; "Not implemented" in the parity matrix; never committed |
| 2 | `xtreme_currency_rates` | `modules/addons/xtreme_currency_rates/` | 18 ionCube-encoded PHP files + `license_verify.php` + `security/ioncube_callback.php`; replaced by `cloudhost247_currency` |
| 3 | `soyoustart` (admin suite) | `modules/addons/soyoustart/` | vendor licence gates (`licenseNumtoactivate` / `CheckLicense()`) |
| 4 | `soyoustart` (dedicated server) | `modules/servers/soyoustart/` | vendor licence gate |
| 5 | `soyoustart_vps` | `modules/servers/soyoustart_vps/` | vendor licence gate |
| 6 | `ovh_cart` order form | `templates/orderforms/ovh_cart/` | vendor; replacement needed |
| 7 | Vendor crons `getServer.php`, `getIpStatus.php`, `priceSync.php`, `emailSend.php` | `crons/` | coupled to WGS classes; hash-locked replacements shipped (`crons/cloudhost247_ovh.php`, OVH `PricingService`, `crons/cloudhost247_marketing.php`) but the vendor files remain |
| 8 | `Smtphosting` (ModulesGarden v3) | `modules/servers/Smtphosting/` | third-party, inactive, superseded; 6 zero-byte placeholders |
| 9 | `cloudhost247_email` | ~~`modules/servers/cloudhost247_email/`~~ | **REMOVED 2026-11-14** — inactive earlier build, deleted with `tests/cloudhost247_email/`; `cloudhost247_email_hosting` is the only email provisioning module |
| 10 | `smmaddon` | ~~`modules/addons/smmaddon/`~~ | **REMOVED 2026-11-14** — superseded prototype, deleted; `cloudhost247_smm` is the only SMM implementation |
| 11 | `smmprovisioning` | ~~`modules/servers/smmprovisioning/`~~ | **REMOVED 2026-11-14** — superseded prototype, deleted |
| 12 | `RDP` (vendor archive extracted over the secure rebuild) | `modules/servers/RDP/` | vendor module was active; **rebuild restored 2026-12-22** (see completion log) — provider API authorization + licence/redistribution prerequisites still unsatisfied |

---

## 4. Stub / zero-byte artifacts — 13 files, classified (do not author)

**Third-party vendor placeholders — DO NOT AUTHOR (6), in `modules/servers/Smtphosting/`:**
`App/Config/di/services.yml` · `Core/Database/data.sql` · `Packages/Provisioning/Database/data.sql` ·
`templates/admin/pages/home/home.tpl` · `templates/assets/tpl/EasyDCIM/home.tpl` ·
`templates/client/default/pages/home/home.tpl`

**Hash-locked empty + vestigial names — superseded flows (3), in `templates/cloudhost247_legacy/`:**
`clientareacreditcard.tpl` · `creditcard.tpl` · `pwreset.tpl`

**Hash-locked empty — and empty is the correct shipped state (4):**
`templates/cloudhost247_legacy/css/overrides/override.css` (+ `override.css.new`) ·
`templates/cloudhost247_legacy/js/overrides/override.js` (+ `override.js.new`)

Classified 2026-10-02 and closed by verification, not by authoring code. Seven of the thirteen are
hash-locked by `docs/independent-rebuild/original-file-manifest.sha256`; writing a byte into any of
them turns the release candidate red.

---

## 5. Source-complete but staging-blocked — runtime verification unfinished

`RDP` · `cloudhost247_broker` · `cloudhost247_integrations` · `cloudhost247_modules` ·
`cloudhost247_builder` · `cloudhost247_passkey` · `cloudhost247_cart_recovery` · `cloudhost247_smm` ·
`cloudhost247_tools` · `phoneservices` · `digitalproducts` · `customaffiliate` · `cloudhost247_theme` ·
`cloudhost247_currency` · `cloudhost247_ovh` · `cloudhost247_marketing`
*(module complete — the `crons/cloudhost247_marketing.php` delivery worker still has to be scheduled on
the host)*

**Whole-platform gates still open:** cPanel staging verification — *BLOCKED, NOT PERFORMED*;
visual/browser tests — *NOT PERFORMED*. Production database is read-only from here.

---

## 6. Proposed only — specification written, zero code

| # | Proposal | Location |
|---|---|---|
| 1 | ~~Phase 5E — Customer Billing Portal & Invoices UI~~ | `docs/PROPOSED_SCOPE_PHASE_5E_BILLING_PORTAL.md` — **COMPLETE 2026-12-22**: TS tree verified earlier and re-run green; platform (`platform/src/domains/billing.js` + `platform/spa/src/pages/{BillingPage,InvoiceDetailPage}.jsx`) gap-filled to the same spec (summary cards, line items, payment history, `invoiceId` ledger links, Blockonomics instructions) — see completion log |
| 2 | Phase 5F — Staff & Admin Billing Management & Financial Operations | `docs/PROPOSED_SCOPE_PHASE_5F_ADMIN_BILLING.md` — **COMPLETE (platform parity) 2026-12-22**: TS suites re-verified green; platform gap-fill (order join + pagination on the list, catalog-resolved item names, `partially_refunded` filter) with RBAC/refund/reconciliation pins — platform suite 893/893. Platform-vocabulary differences vs the TS tree recorded in NODE_PLATFORM_STATUS §Phase 5F. |
| 3 | Phase 5G — End-to-End Billing Lifecycle, Reconciliation & Platform Verification | `docs/PROPOSED_SCOPE_PHASE_5G_RECONCILIATION.md` — **COMPLETE (platform parity) 2026-12-22**: invariant engine ported (`platform/src/lib/reconciliation.js`, B1–B5+R1) and exposed as `report` on the admin reconciliation route; lifecycle e2e + corruption-detection pins added — platform suite 899/899. Adaptations recorded in NODE_PLATFORM_STATUS §Phase 5G. |
| 4 | Phase 5D — External Payment Webhook Pipeline | `docs/PROPOSED_SCOPE_WEBHOOK_PIPELINE.md` — stamped *NOT AUTHORIZED · NOT IMPLEMENTED · NOT DEPLOYED* |

---

## 7. Open verification / staging items (data and runs, not code)

- Vultr `console` capability backfill on stored server/product rows — runbook written
  (`docs/VULTR_CONSOLE_BACKFILL_RUNBOOK.md`), **not executed** against staging.
- DigitalOcean servers provisioned before the A13 fix still carry stale `console: true`.
- Financial invariant sweep / authorization matrix never run against the production database.
- Webhook pipeline unfreeze — runbook written (`docs/WEBHOOK_PIPELINE_UNFREEZE_RUNBOOK.md`),
  authorization not given.
- `platform/`: no call has been made to a real provider account from any ported adapter. This now
  covers Cloudflare too: the rewritten client is verified against a loopback fake of the Cloudflare
  API v4 (`platform/tests/fixtures/fake-cloudflare.js`), never against `api.cloudflare.com`. What the
  fakes cannot settle — Cloudflare's real pagination caps, per-plan setting availability, live rate
  limits, and whether a real account's token carries every permission the client assumes — is
  unverified until someone runs the client against a staging account.
- `platform/domain-services/registrar`: the Namecheap XML API and the GoDaddy REST API are implemented
  against their published documentation and verified end-to-end against `platform/tests/fixtures/
  fake-registrar.js` over real HTTP — but **no registrar account has ever been called from this
  environment, and none exists to call**. What the fake cannot settle: whether Namecheap's real
  `getInfo` returns a `TransferStatus` element at all (the adapter reads one when present and stays
  silent when absent, so a transfer completes there only via the labelled registration-status
  fallback), whether real GoDaddy availability answers carry `prices[]` or the legacy `price` field,
  the real shopper/consent requirements on a live account, and whether a live key passes the IP
  allowlist. One further gap that is scheduling, not code: transfers are polled when an operator
  refreshes one (Admin → Domain Services → Refresh) or when anything calls
  `lib/domain-transfer-service.js#refreshTransfer`. ~~No scheduler calls it on a timer yet~~ —
  **closed 2026-10-16 (commit `27e279ef`):** `platform/src/lib/scheduler.js` runs one tick of
  every timer-driven cycle (provisioning worker, deployment cycle, paid-order sweep and the
  transfer-refresh poll over all in-flight transfers), and `platform/src/worker/cron.js`
  (`npm run cron`) is the crontab entry point — a transfer now advances on the timer as well as
  on operator action. The remaining part of this gap is live verification, not wiring.
  Run one real availability check, one real catalogue sync and one real transfer refresh through a
  staging deployment before trusting them in production.
- `platform/domain-services` pricing: a registrar's quote is recorded in
  `domain_provider_extension_offerings` and surfaced on a search row as `providerQuote`; it is **not**
  the platform's selling price. Nothing has ever set a selling price automatically — a synced
  extension starts at `register_price_cents: 0`, which the quote route refuses to price rather than
  sell for nothing. That is deliberate, and it means a fresh catalogue needs an operator to price it.
- `platform/domain-services`: the RDAP connector has **never queried the real IANA bootstrap file or a
  real registry** from this environment. `platform/tests/fixtures/fake-registry.js` reproduces the
  bootstrap format, the RFC 9082/9083 domain projection, RFC-conformant 404s and the port-43 referral
  chain, but the fakes cannot settle: whether `data.iana.org` is reachable from the production host at
  all, whether real registries agree with the fake about field casing and redaction wording, the real
  port-43 behaviour of registries that block WHOIS by source address, and GoValue's real response
  shape under its own rate limits. Run one real search and one real WHOIS through a staging deployment
  before trusting the projections in production.

---

## Quick copy/paste name list

**Platform — deferred egress:** *(none left in §1.1)*
*(All six rows — `cloudflare`, `admin-cloudflare`, the `domain-services` connector, the
`admin-domain-services` registrar work (transfer refresh, extension sync, `namecheap`/`godaddy`
adapters), the `ai-os` Copilot and the `ai-support` operator — were closed 2026-10-08; see §1.1.)*

**Platform — closed for authored code:** `platform/spa` (page modules + screen-contract tests;
customer screens rows 16–19, admin consoles rows 20–30, scheduler wiring row 31) ·
`platform/mobile` (shell app code in `src/` — row 32; native trees generated locally via `cap add`)

**Node adapters — refused capabilities:** `aws` (rescue; reinstall gated) · `digitalocean`
(console, rescue) · `contabo` (resize, console, metrics) · `proxmox` (rescue) · `virtualizor` (rescue) ·
`solusvm` (snapshot, arm64 rescue) · `mock` (console, metrics) · `UnavailableNativeProviderAdapter` ·
`cpanel-adapter` (restartApplication, applicationLogs) · `kubernetes-adapter` (backup/restore, hosting
provisioning) · `docker-adapter` (hosting ops)

**Node routes deferred:** ~~`billing.ts` (admin invoice views → 5F)~~ · ~~`commerce.ts` (admin order views → 5F)~~
*(both settled against the port — the invoice console already existed as `admin-billing.js`, and the
order surface landed 2026-10-08 in `commerce.js`; see §1.5)*

**Frozen:** webhook pipeline go-live (`routes/webhooks.ts`, `services/webhook-service.ts`,
`payments/{stripe,paypal,paystack,sandbox}-gateway.ts`) *(migrations `0023` · `0024` · `0025` · `0041`
lifted from quarantine 2026-12-22 — see §2)* ·
~~Blockonomics gateway~~ *(platform port: callback contract, quote-based settlement and initiation
behind `BLOCKONOMICS_API_KEY` implemented and tested 2026-12-22; WHMCS plugin itself still not
deployed; see §2 row 2)*

**Never independently built:** `[retired-addon]` *(not in the tree)* · `xtreme_currency_rates` ·
`soyoustart` (addon) · `soyoustart` (server) · `soyoustart_vps` · `ovh_cart` · vendor crons
`getServer.php` / `getIpStatus.php` / `priceSync.php` / `emailSend.php` · `Smtphosting` ·
~~`cloudhost247_email`~~ · ~~`smmaddon`~~ · ~~`smmprovisioning`~~ (all three removed 2026-11-14) · `RDP`

**Stubs — 13 zero-byte files:** 6 × `Smtphosting` vendor placeholders · `clientareacreditcard.tpl` ·
`creditcard.tpl` · `pwreset.tpl` · `override.css`(+`.new`) · `override.js`(+`.js.new`)

**Source-complete, staging-blocked:** `RDP` · `cloudhost247_broker` · `cloudhost247_integrations` ·
`cloudhost247_modules` · `cloudhost247_builder` · `cloudhost247_passkey` · `cloudhost247_cart_recovery` ·
`cloudhost247_smm` · `cloudhost247_tools` · `phoneservices` · `digitalproducts` · `customaffiliate` ·
`cloudhost247_theme` · `cloudhost247_currency` · `cloudhost247_ovh` · `cloudhost247_marketing`

**Proposed only:** Phase 5D webhook pipeline · Phase 5F admin billing ·
Phase 5G reconciliation *(Phase 5E billing portal completed 2026-12-22 — see §6 row 1)*
