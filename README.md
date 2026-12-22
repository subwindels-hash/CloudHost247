# CloudHost247 — WHMCS Platform Customizations

This repository contains the CloudHost247 WHMCS customizations **and** a separate
Node.js platform. WHMCS core (`init.php`, `includes/`, `vendor/`, licence and database)
is not included. Do **not** copy the whole checkout or production ZIP directly into
the webroot: the archive also contains Node files, internal documentation, tests and
release scripts.

### Deployment target: Ubuntu 24.04 VPS (primary)

The supported production target is a **plain Ubuntu 24.04 LTS VPS** running
Nginx + PHP 8.2-FPM + MySQL 8.0 (WHMCS 8.x) and Node.js 22 + PostgreSQL 16
(Node platform), with systemd units, UFW/fail2ban, cron and backups.

- **Start here:** [`docs/VPS_DEPLOYMENT.md`](docs/VPS_DEPLOYMENT.md) — full runbook
  (provision → WHMCS install → Node deploy → modules → cron/backups → checklist).
- **Provisioning stack:** [`infrastructure/vps/`](infrastructure/vps/) —
  `setup-ubuntu-24.04.sh` plus Nginx vhosts, PHP-FPM pool/ini, systemd units,
  cron, logrotate, fail2ban, and the install/deploy/backup/restore/healthcheck scripts.
- **File selection / staging-first packaging:** [`docs/DEPLOYMENT-GUIDE.md`](docs/DEPLOYMENT-GUIDE.md),
  then [`docs/INSTALLATION-GUIDE.md`](docs/INSTALLATION-GUIDE.md) for WHMCS
  activation/configuration.

**Deployment target: Ubuntu 24.04 VPS.** The cPanel/Passenger deployment path was
retired on 2026-11-15 — the runbooks, the `package-cpanel.sh` release script and
the `server.js` Passenger bootstrap have been removed. The only supported target
is [`docs/VPS_DEPLOYMENT.md`](docs/VPS_DEPLOYMENT.md) (Nginx + PHP 8.2-FPM +
MySQL 8 + PostgreSQL 16 under systemd). "cPanel hosting" still appears throughout
the product catalogue and control-panel adapters: CloudHost247 *sells* cPanel
hosting, it just does not *run on* it.

The site customizations are arranged to match WHMCS paths, but every overlay must be
reviewed against the target's existing files and operator-owned content. WHMCS core
remains supplied by the licensed WHMCS installation. See `docs/RESTRUCTURING.md` for
the history of the repository reorganization.

## Directory structure

```
/                                   ← WHMCS document root (/var/www/whmcs on VPS)
├── *.php                           ← 86 root routes (75 published, 11 internal)
│   │                                  (legacy theme pages: aboutus, vps-hosting,
│   │                                   cpanel-hosting, blog, ssl-certificate, …
│   │                                   + the CloudHost247 legal/policy pages:
│   │                                   refund-policy, privacy-policy, terms-of-service,
│   │                                   faqs, help-center, legal, …
│   │                                   + utilities: robots, sitemaps, notfound)
│   │                                  Counted by docs/website-rebuild/page-inventory.json.
├── crons/                          ← SoYouStart/OVH automation cron scripts
│   ├── emailSend.php
│   ├── getIpStatus.php
│   ├── getServer.php
│   └── priceSync.php
├── lang/overrides/                 ← 27 language override files
│   └── english.php                    (legacy theme strings + OVH order-form strings)
├── modules/
│   ├── addons/                     ← Addon modules (WHMCS → System Settings → Addon Modules)
│   │   ├── the-retired-brand/                     Legacy theme helper module — REQUIRED by the legacy theme.
│   │   │                                All 63 PHP files are ionCube-encoded vendor bytecode, so the
│   │   │                                directory name (which is the WHMCS addon id) cannot be
│   │   │                                rebranded here: see docs/BRANDING-COMPATIBILITY.md §1
│   │   ├── cloudhost247_tools/               CloudHost247 Tools Platform v2.2.7 (79 online tools, hardened:
│   │   │                              TLS-verified APIs, no shell execution, REST API + tests)
│   │   ├── cloudhost247_domain_lookup/       CloudHost247 Domain Lookup (4-tool WHOIS/IP/DNS/availability build,
│   │   │                              renamed from a second "cloudhost247_tools" build — see module README)
│   │   ├── tools_center/              WHMCS Tools Center (UI addon + external-api backend —
│   │   │                              deploy external-api/ separately per its INSTALL.md)
│   │   ├── dnschecker/                DNS Checker client-area tool
│   │   ├── customaffiliate/           Custom affiliate commission engine
│   │   ├── digitalproducts/           Digital products marketplace / secure downloads
│   │   ├── phoneservices/             Phone number platform (Twilio/Telnyx style)
│   │   ├── cloudhost247_smm/          CloudHost247 SMM marketplace (multi-provider). Supersedes the
│   │   │                              removed single-provider prototype; the only SMM implementation.
│   │   ├── soyoustart/                OVH/SoYouStart admin suite (WGS-OVH v8.0.8)
│   │   └── xtreme_currency_rates/     Xtreme Currency Rates (ionCube)
│   ├── gateways/                   ← Payment gateway modules
│   │   ├── blockonomics.php           Bitcoin/USDT gateway (official plugin v1.9.8)
│   │   ├── blockonomics/              Blockonomics library, payment page, templates
│   │   └── callback/blockonomics.php  Payment callback endpoint
│   └── servers/                    ← Provisioning (server) modules
│       ├── cloudhost247_lteproxy/     CloudHost247 LTE Proxy reseller module
│       ├── Smtphosting/               SMTP hosting provisioning (ModulesGarden v3)
│       ├── soyoustart/                SoYouStart dedicated server provisioning
│       ├── soyoustart_vps/            SoYouStart VPS provisioning
│       ├── cloudhost247_email_hosting/  **CloudHost247 Email Hosting** (M365 / Google Workspace /
│       │                                Professional Email; renamed off the vendor module id —
│       │                                run scripts/migrate-legacy-names-to-cloudhost247.sql)
│       └── cloudhost247_smm/          CloudHost247 SMM marketplace provisioning (payment-gated, idempotent)
├── templates/
│   ├── cloudhost247/                ← CloudHost247 independent theme (child of twenty-one)
│   ├── cloudhost247_legacy/         ← CloudHost247 legacy theme (WHMCS Global Services)
│   │   ├── *.tpl                      ~130 theme pages (incl. 18 policy pages)
│   │   ├── includes/                  shared partials + blocks (70+ layout blocks)
│   │   ├── cloudhost247_legacy_includes/            mega-menu, side-menu, SEO, live-chat partials
│   │   ├── css/ js/ fonts/ webfonts/  theme assets
│   │   ├── images/ img/ flags/        theme graphics, sprites, country flags
│   │   ├── domain_icons/ banners/ caticons/ og_images/ testimonial_images/
│   │   ├── error/                     WHMCS 8.8+ error pages
│   │   ├── store/ oauth/ payment/     MarketConnect store, OAuth, payment partials
│   │   └── marketconnect/             MarketConnect product artwork
│   └── orderforms/                 ← Order form templates (WHMCS → Setup → Order Forms)
│       ├── cloudhost247/              CloudHost247 order form (new build)
│       ├── cloudhost247_legacy/       CloudHost247 legacy order form (primary today)
│       └── ovh_cart/                  OVH order form (standard_cart child, for SoYouStart)
└── docs/                           ← All documentation
    ├── RESTRUCTURING.md               full old→new mapping of this cleanup
    ├── policies/                      19 legal policy source PDFs + install notes
    ├── announcement-bar/              announcement bar usage docs + CloudHost247 variant
    └── build-notes/                   build/install notes per module
```

## Modules & activation quick reference

| Module | Type | Location |
|---|---|---|
| CloudHost247 (theme helper) | addon | `modules/addons/[retired-addon]/` — ionCube-encoded vendor addon; the directory name is the WHMCS addon id and cannot be rebranded in source (`docs/BRANDING-COMPATIBILITY.md` §1) |
| CloudHost247 Tools Platform v2.2.7 (hardened) | addon | `modules/addons/cloudhost247_tools/` |
| CloudHost247 Domain Lookup | addon | `modules/addons/cloudhost247_domain_lookup/` |
| Tools Center (+ external API) | addon | `modules/addons/tools_center/` |
| DNS Checker | addon | `modules/addons/dnschecker/` |
| Custom Affiliate | addon | `modules/addons/customaffiliate/` |
| Digital Products Marketplace | addon | `modules/addons/digitalproducts/` |
| Phone Number Platform | addon | `modules/addons/phoneservices/` |
| CloudHost247 SMM Marketplace | addon + server | `modules/addons/cloudhost247_smm/` + `modules/servers/cloudhost247_smm/` (multi-provider, cron `crons/cloudhost247_smm.php`) |
| SoYouStart admin suite | addon | `modules/addons/soyoustart/` |
| Xtreme Currency Rates 6.0 | addon | `modules/addons/xtreme_currency_rates/` |
| Blockonomics | gateway | `modules/gateways/blockonomics.php` (+ `blockonomics/`, `callback/`) |
| CloudHost247 LTE Proxy | server | `modules/servers/cloudhost247_lteproxy/` |
| Smtphosting v3 | server | `modules/servers/Smtphosting/` |
| SoYouStart (dedicated) | server | `modules/servers/soyoustart/` |
| SoYouStart VPS | server | `modules/servers/soyoustart_vps/` |
| **CloudHost247 Email Hosting** | server | `modules/servers/cloudhost247_email_hosting/` (module id `cloudhost247_email_hosting`) — the only email provisioning module; the earlier inactive build was removed |

**Notes**
- The duplicate `CloudHost247_tools` (capital C) module was removed in the v2.2.7
  hardening pass — `cloudhost247_tools` is the single tools platform; its REST API
  (`modules/addons/cloudhost247_tools/api/index.php`) is disabled until an admin
  sets an API token in the module configuration.
- `tools_center/external-api/` is a standalone PHP API backend. For security it
  must be deployed **outside** the WHMCS webroot (its own subdomain/server) —
  follow `modules/addons/tools_center/INSTALL.md`.
- The SoYouStart cron scripts in `crons/` need a `crons/config.php` defining
  `$whmcspath` if WHMCS is not reachable via `../init.php`.

## CloudHost247 independent rebuild modules

These are the first-party modules built for this repository. They are documented
under `docs/independent-rebuild/` and covered by the release gate
(`scripts/release-candidate-check.sh`).

| Module | Type | Location |
|---|---|---|
| CloudHost247 Foundation (audit log, capability policy, migrations) | addon | `modules/addons/cloudhost247_core/` |
| **CloudHost247 API & Integrations** | addon | `modules/addons/cloudhost247_integrations/` |
| **CloudHost247 Module Manager** | addon | `modules/addons/cloudhost247_modules/` |
| **CloudHost247 Website Builder** | addon | `modules/addons/cloudhost247_builder/` |
| **CloudHost247 Domain Brokerage** | addon | `modules/addons/cloudhost247_broker/` (provider-agnostic acquisition brokerage; domain-search “Broker This Domain” CTA via `cloudhost247_domain_lookup`; Page Builder widgets in `cloudhost247_builder`; docs: `docs/independent-rebuild/DOMAIN-BROKER.md`) |
| **CloudHost247 Marketing** | addon | `modules/addons/cloudhost247_marketing/` (native email marketing: campaigns, subscribers, segments, visual builder, queue-based cPanel SMTP delivery, tracking, suppression, automation; cPanel SMTP credentials live in API & Integrations as `cpanel_smtp`; docs: `docs/independent-rebuild/EMAIL-MARKETING.md`) |
| CloudHost247 Currency | addon | `modules/addons/cloudhost247_currency/` |
| CloudHost247 OVH | addon / server | `modules/addons/cloudhost247_ovh/`, `modules/servers/cloudhost247_ovh/` |
| CloudHost247 Theme | addon | `modules/addons/cloudhost247_theme/` |
| RDP provisioning | server | `modules/servers/RDP/` (**staging-blocked**: secure rebuild restored 2026-12-22 and source-complete; provider API authorization, licence position and live staging verification outstanding — see `docs/independent-rebuild/RDP-SECURE-REBUILD-WORK-ITEM.md`) |

### API & Integrations centre

Every external API the platform calls is configured in one place —
**Admin → Addons → CloudHost247 API & Integrations** — covering RDP,
hosting/provisioning, WHM/cPanel, domain registrars, DNS, Cloudflare, payments,
email/SMTP, SMS, WhatsApp, Telegram, notifications, AI/LLM, exchange rates,
object storage, monitoring, KYC, network and SMM providers.

- Credentials are stored AES-256-GCM encrypted, decrypted only server-side, and
  never rendered into HTML, a URL, a log or an API response.
- **Test Connection** runs server-side and returns only a sanitized
  classification (connected / auth failed / invalid endpoint / timeout /
  provider unavailable / invalid configuration / permission denied).
- Each provider is configured separately per environment
  (development / staging / production) and production changes require an
  explicit confirmation.
- Required before activation:
  `CH247_INTEGRATIONS_KEY` (32+ random bytes) and `CH247_PLATFORM_ENVIRONMENT`.

Read `docs/independent-rebuild/API-INTEGRATIONS.md` for the per-provider
credential, scope, endpoint, rotation and failure-handling reference, and
`docs/independent-rebuild/API-INVENTORY-AUDIT.md` for the repository-wide
credential audit.

### Module Manager

New modules are installed from **Admin → Addons → CloudHost247 Module Manager**,
not by unzipping over SSH or cPanel.

- A `.zip` package is validated (type, size, signature, MIME, SHA-256) and its
  archive is inspected **before** anything is written: path traversal, absolute
  paths, symlinks, executable/setuid modes, decompression bombs, forbidden file
  types and control files are rejected.
- `module.json` is validated as data. No PHP from the package is executed at
  install time.
- An installation preview shows module, version, author, type, PHP range,
  dependencies, files, database changes, configuration, permissions and
  checksum, and must be confirmed. Downgrades need a second confirmation.
- Installation is transactional: the previous version is backed up and restored
  automatically if any step fails. Modules install **disabled**.
- Uninstall lists exactly which files are removed and which tables are kept;
  tables are never dropped and customer/service data is never deleted.
- Set `CH247_MODULE_STORAGE` to a writable directory outside the document root.

Read `docs/independent-rebuild/MODULE-MANAGER-COMPLIANCE.md` for the
clause-by-clause traceability matrix (requirement → code → test), and
`docs/independent-rebuild/MODULE-MANAGER.md` for the pipeline, the
`module.json` specification and the packaging rules.

### Website Builder

The public website is designed in **Admin → Addons → CloudHost247 Website
Builder**: pages, templates, theme parts, navigation menus, global styles, a
media library, forms, SEO settings, custom CSS and revision history, all driven
by one versioned page schema.

- It is additive. No CloudHost247 template file is read, written or replaced; builder
  pages render inside the active client area theme, and the existing branding,
  navigation, cart, checkout, login and registration are untouched.
- Hosting plans, product cards, order buttons, domain search and pricing, the
  cart, checkout links and service status read WHMCS and the API & Integrations
  centre **live**. When a source cannot be read the editor says exactly what is
  missing and the published page omits the block — there is no demo price
  anywhere in the module.
- Draft and published content are separate columns. Saving never changes the
  live page, unpublishing removes the live copy, a scheduled page is not served
  early, and a draft preview needs a hashed, expiring token.
- Content cannot become code: rich text, URLs, styles, custom CSS, uploads and
  imported templates each pass a dedicated validator, and a template import
  executes nothing and writes no file.
- Publishing, deletion, settings and custom CSS default to Super Admin only.
- Served by `builder-page.php?slug=...`; the module ships inactive.

Read `docs/independent-rebuild/WEBSITE-BUILDER.md` for the page schema, the
widget library, the publishing model, the security controls and the test
inventory.

## Runtime requirements (deployment target)

- **OS:** Ubuntu 24.04 LTS (noble), root access, 2 vCPU / 4 GB RAM minimum
- **Web server:** Nginx 1.24 (Ubuntu default) + Certbot (Let's Encrypt TLS)
- **WHMCS 8.x** (order form `templates/orderforms/cloudhost247_legacy` requires WHMCS 8.1+,
  error pages `templates/cloudhost247_legacy/error/` require WHMCS 8.8+),
  served by **PHP 8.2-FPM** from the ondrej/php PPA — WHMCS 8.x supports PHP 7.4–8.2
  only, so Ubuntu's default PHP 8.3 must **not** be used
- **ionCube Loader** (the retired theme-helper addon and `xtreme_currency_rates`
  are encoded), cURL, JSON, PDO/`pdo_mysql`, OpenSSL, mbstring, GD, SOAP, ZIP, Intl
- **MySQL 8.0** (utf8mb4/InnoDB) for WHMCS
- **PostgreSQL 16** for the Node platform, **Node.js 22 LTS** (the app requires ≥ 20.9;
  Ubuntu ships 18) under systemd (`cloudhost247-node`, `cloudhost247-worker`)
- `templates/orderforms/ovh_cart/` falls back to WHMCS core `standard_cart`
  templates — a stock WHMCS installation provides them.

Installation of all of the above is automated by
`infrastructure/vps/setup-ubuntu-24.04.sh`; see
[`docs/VPS_DEPLOYMENT.md`](docs/VPS_DEPLOYMENT.md).

## Branding

Three names are used, and only these three:

| Context | Name |
|---|---|
| Legal / company presentation (policies, notices, footer copyright, `tblconfiguration.CompanyName`, the 27 language overrides) | **CloudHost247 Isc.** |
| Primary customer-facing brand (pages, emails, dashboards, product display names) | **CloudHost247** |
| Compact technical/visual label (constants, CSS/JS selectors, form fields, short identifiers) | **CH247** |

The platform was rebranded off a vendor theme and module set. No The-Retired-Brand branding
is used anywhere in the product, and the retired identifiers that survive in the
tree are runtime contracts of ionCube-encoded vendor code, migration inputs,
historical verification records, or negative test assertions — never customer
copy.

Two files make that claim checkable instead of asserted:

- `docs/BRANDING-COMPATIBILITY.md` — the human-readable register: what was
  renamed, what remains, and the exact technical reason for each survivor.
- `docs/independent-rebuild/branding-exceptions.list` — the machine-readable
  version of the same register, consumed by `scripts/branding-audit.py`.

`python3 scripts/branding-audit.py` searches every text file and every
file/directory name for every capitalisation, spacing and separator variant of
the retired vendor brand, plus the three-letter abbreviations derived from it.
The vendor theme-helper addon was retired on 2026-10-01, so the tolerated count
is zero and the register `docs/independent-rebuild/branding-exceptions.list` is
empty: any new occurrence fails the release candidate outright, so retired
branding cannot be reintroduced by accident. The audit runs in
`scripts/release-candidate-check.sh` and in the
`independent-foundation` workflow on PHP 7.4 and 8.2.

Database-side renaming lives in `scripts/migrate-legacy-names-to-cloudhost247.sql`
(guarded, idempotent, re-runnable; deploy order and rollback are recorded at the end of the script).
`scripts/audit-legacy-branding-in-database.sql` is the read-only counterpart: it
reports every The-Retired-Brand value still stored in a live database, including the block
slugs and banner filenames that decide whether the nine retained legacy theme
filenames can be renamed too.
