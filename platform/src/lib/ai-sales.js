/**
 * Sales intelligence (Phase 3 of the autonomous-assistant program).
 *
 * Deterministic requirement gathering + live-catalog recommendations for the Sales and
 * Purchasing agents. The discipline is the same as everywhere else in this platform:
 *
 *  · Requirements are slots extracted from the customer's own words (`parseRequirements`),
 *    merged across turns. What was never said stays null and becomes a question — the
 *    assistant asks what a human salesperson would ask instead of assuming.
 *  · Prices come only from `catalog_plan_pricing` rows on active products/plans
 *    (`findCatalogOptions`). An empty catalog yields no options and no recommendation;
 *    there is no fallback price list in code and no "typical" figure to quote.
 *  · Domain availability comes from the platform's real lookup path (connected registrar,
 *    else the RDAP registry evidence). 'unknown' is reported as 'unknown' with its reason;
 *    an 'available' verdict is only ever carried with the source that gave it.
 *  · A recommendation lists exactly what was requested, with the billing cycle each price
 *    was actually published for. Unrequested products appear, if at all, as clearly
 *    labelled optional add-ons excluded from the total.
 *
 * Nothing here charges, orders, or reserves. Checkout preparation (putting the approved
 * selection into the customer's real cart) is the domain layer's job, after approval.
 */
'use strict';

const { lookupAvailability } = require('./domain-availability');
const { normalizeDomainName, isValidDomainName } = require('./domain-name');

const SALES_KINDS = ['shared', 'wordpress', 'vps', 'ssl', 'email', 'domain'];
const KNOWN_TLDS = ['com', 'net', 'org', 'io', 'co', 'ng', 'info', 'biz', 'dev', 'app', 'site', 'online', 'store', 'tech', 'ai', 'cloud'];

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function emptyRequirements() {
  return {
    domainName: null,
    domainSuggested: false,
    needsDomain: false,
    needsHosting: false,
    hostingKind: null,
    needsSsl: false,
    sslMentioned: false,
    needsEmail: false,
    emailMentioned: false,
    cycle: null,
    budget: null,
  };
}

/** true/false when the text takes a position, null when it never mentions the thing. */
function explicitNeed(text, positive, negative) {
  if (negative.test(text)) return false;
  if (positive.test(text)) return true;
  return null;
}

function parseRequirements(message, existing = {}) {
  const req = { ...emptyRequirements(), ...existing };
  const text = String(message ?? '').toLowerCase();

  // Domain: a full domain token wins; a bare label after "called/named/like" becomes a
  // .com suggestion (flagged as suggested, and still availability-checked before sale).
  const tldAlt = KNOWN_TLDS.join('|');
  const fullDomain = text.match(new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${tldAlt})\\b`));
  if (fullDomain) {
    const normalized = normalizeDomainName(fullDomain[0]);
    if (isValidDomainName(normalized)) {
      req.domainName = normalized;
      req.domainSuggested = false;
      req.needsDomain = true;
    }
  }
  if (!req.domainName) {
    const label = text.match(/\b(?:called|named|like)\s+([a-z0-9][a-z0-9-]{1,40})\b/);
    if (label && /\bdomain\b/.test(text)) {
      req.domainName = `${label[1]}.com`;
      req.domainSuggested = true;
      req.needsDomain = true;
    }
  }
  if (/\bdomain\b/.test(text)) req.needsDomain = true;

  // Hosting intent and kind.
  if (/\bhost\w*\b|\bwebsite\b|wordpress|\bvps\b|\bdedicated\b/.test(text)) req.needsHosting = true;
  if (/\bvps\b|\bdedicated\b|cloud server/.test(text)) req.hostingKind = 'vps';
  else if (/wordpress/.test(text)) req.hostingKind = 'wordpress';
  else if (/\bshared\b/.test(text)) req.hostingKind = 'shared';

  // SSL / email: explicit position or silence (silence becomes an optional add-on later).
  const ssl = explicitNeed(text, /\bssl\b|https|certificate/, /(?:\bno|\bwithout|\bnot|\bnever)\s+(?:an?\s+)?(?:ssl|https|certificate)/);
  if (ssl !== null) { req.needsSsl = ssl; req.sslMentioned = true; }
  const email = explicitNeed(text, /e-?mail|mailbox|inbox/, /(?:\bno|\bwithout|\bnot|\bnever)\s+(?:an?\s+)?(?:e-?mail|mailbox)/);
  if (email !== null) { req.needsEmail = email; req.emailMentioned = true; }

  // Billing-cycle preference (longest phrases first so "semiannual" is not read as annual).
  if (/semi-?annual|6 months/.test(text)) req.cycle = 'semiannual';
  else if (/biennial|two years|2 years/.test(text)) req.cycle = 'biennial';
  else if (/quarter/.test(text)) req.cycle = 'quarterly';
  else if (/annual|yearly|per year|12 months/.test(text)) req.cycle = 'annual';
  else if (/one-?time|\bonce\b/.test(text)) req.cycle = 'once';
  else if (/monthly|\bmonth\b/.test(text)) req.cycle = 'monthly';

  // Budget: only an amount tied to budget/under/around wording counts as a budget.
  const budgetMatch = text.match(/(?:budget|under|around|about|max(?:imum)?)\D{0,12}(\d+(?:[.,]\d+)?)/);
  if (budgetMatch) {
    const amount = Number(budgetMatch[1].replace(',', '.'));
    if (Number.isFinite(amount) && amount > 0) {
      const currency = /€|\beur\b/.test(text) ? 'EUR' : (/£|\bgbp\b/.test(text) ? 'GBP' : 'USD');
      req.budget = { amount: round2(amount), currency };
    }
  }

  return req;
}

/** Slots that block a recommendation, as the questions a salesperson would ask next. */
function missingQuestions(req) {
  const questions = [];
  if (!req.needsHosting && !req.needsDomain && !req.needsSsl && !req.needsEmail) {
    questions.push({ slot: 'intent', question: 'What are you looking to set up — hosting for a website, a domain name, SSL, or professional email?' });
    return questions;
  }
  if (req.needsDomain && !req.domainName) {
    questions.push({ slot: 'domainName', question: 'What domain name would you like? For example, yourbusiness.com — or just the name and I will check it with .com.' });
  }
  if (req.needsHosting && !req.hostingKind) {
    questions.push({ slot: 'hostingKind', question: 'Which hosting fits you: shared hosting (simple and affordable), WordPress hosting (managed WordPress), or a VPS (more control)?' });
  }
  return questions;
}

/** One-line factual slot summary for task events — slots, never the raw conversation. */
function slotSummary(req) {
  const parts = [];
  if (req.domainName) parts.push(`domain=${req.domainName}${req.domainSuggested ? ' (suggested .com)' : ''}`);
  if (req.needsHosting) parts.push(`hosting=${req.hostingKind ?? 'unspecified'}`);
  if (req.sslMentioned) parts.push(`ssl=${req.needsSsl ? 'yes' : 'no'}`);
  if (req.emailMentioned) parts.push(`email=${req.needsEmail ? 'yes' : 'no'}`);
  if (req.cycle) parts.push(`cycle=${req.cycle}`);
  if (req.budget) parts.push(`budget=${req.budget.amount} ${req.budget.currency}`);
  return parts.length ? `Requirements: ${parts.join(', ')}` : 'Requirements acknowledged.';
}

function productMatchesKind(product, kind) {
  const haystack = `${product.slug ?? ''} ${product.name ?? ''} ${product.category ?? ''}`.toLowerCase();
  switch (kind) {
    case 'ssl': return haystack.includes('ssl') || haystack.includes('certificate');
    case 'email': return haystack.includes('email') || haystack.includes('mailbox');
    case 'vps': return haystack.includes('vps') || haystack.includes('dedicated') || haystack.includes('cloud server');
    case 'wordpress': return haystack.includes('wordpress');
    case 'domain': return haystack.includes('domain');
    case 'shared':
      return (haystack.includes('hosting') || haystack.includes('shared') || haystack.includes('web host'))
        && !haystack.includes('vps') && !haystack.includes('wordpress') && !haystack.includes('dedicated');
    default: return false;
  }
}

/**
 * Priced options for a kind from the live catalog: active products and plans, active
 * pricing rows. The customer's cycle preference is honored when priced; otherwise the
 * cheapest published cycle is chosen and carries its own cycle label into the result.
 */
async function findCatalogOptions(store, kind, { cycle = null, limit = 3 } = {}) {
  const [products, plans, pricing] = await Promise.all([
    store.table('catalog_products').all(),
    store.table('catalog_product_plans').all(),
    store.table('catalog_plan_pricing').all(),
  ]);
  const productById = new Map(products.filter((r) => r.status === 'active').map((r) => [r.id, r]));
  const activePlans = plans.filter((r) => r.status === 'active' && productById.has(r.product_id) && productMatchesKind(productById.get(r.product_id), kind));
  const pricedByPlan = new Map();
  for (const row of pricing) {
    if (row.is_active === false) continue;
    const list = pricedByPlan.get(row.plan_id) ?? [];
    list.push(row);
    pricedByPlan.set(row.plan_id, list);
  }

  const options = [];
  for (const plan of activePlans) {
    const rows = pricedByPlan.get(plan.id);
    if (!rows || rows.length === 0) continue;
    const preferred = cycle ? rows.find((r) => r.billing_cycle === cycle) : null;
    const chosen = preferred ?? rows.reduce((best, r) => (Number(r.price) < Number(best.price) ? r : best), rows[0]);
    const product = productById.get(plan.product_id);
    options.push({
      kind,
      productName: product.name,
      productSlug: product.slug,
      planName: plan.name,
      planSlug: plan.slug,
      currency: chosen.currency ?? 'USD',
      billingCycle: chosen.billing_cycle,
      price: round2(chosen.price),
      setupFee: round2(chosen.setup_fee ?? 0),
    });
  }
  options.sort((a, b) => a.price - b.price);
  return options.slice(0, limit);
}

/**
 * Availability for one name through the platform's real path. Returns null for a name
 * that is not a valid domain (the caller refuses rather than querying nonsense), else
 * the provider's verdict carried with its source and reason — 'unknown' stays 'unknown'.
 */
async function checkDomainAvailability(store, domain) {
  const normalized = normalizeDomainName(String(domain ?? ''));
  if (!isValidDomainName(normalized)) return null;
  const result = await lookupAvailability(store, { names: [normalized] });
  const presence = result.presences[0] ?? { status: 'unknown' };
  return {
    domain: normalized,
    status: presence.status,
    source: presence.source ?? result.source ?? null,
    ...(presence.reason ? { reason: presence.reason } : {}),
    ...(presence.premium ? { premium: true } : {}),
    ...(presence.providerQuote ? { providerQuote: presence.providerQuote } : {}),
    ...(result.failure ? { failure: result.failure.code ?? 'PROVIDER_ERROR' } : {}),
  };
}

async function cheapestOption(store, kind, cycle) {
  const options = await findCatalogOptions(store, kind, { cycle });
  return options.length ? { chosen: options[0], alternatives: options.slice(1) } : null;
}

/**
 * Build the recommendation for complete requirements. `ok:false` means the catalog (or
 * the domain check) could not support a purchasable recommendation — the caller says so
 * plainly instead of quoting numbers that do not exist.
 */
async function buildRecommendation(store, req) {
  const items = [];
  const addOns = [];

  if (req.needsHosting && req.hostingKind) {
    const found = await cheapestOption(store, req.hostingKind, req.cycle);
    if (found) items.push({ role: 'hosting', ...found.chosen, alternatives: found.alternatives });
  }
  if (req.needsSsl) {
    const found = await cheapestOption(store, 'ssl', req.cycle);
    if (found) items.push({ role: 'ssl', ...found.chosen, alternatives: found.alternatives });
  }
  if (req.needsEmail) {
    const found = await cheapestOption(store, 'email', req.cycle);
    if (found) items.push({ role: 'email', ...found.chosen, alternatives: found.alternatives });
  }

  // Optional add-ons: only alongside a hosting purchase, only when never mentioned,
  // and never inside the total.
  if (req.needsHosting && items.some((i) => i.role === 'hosting')) {
    if (!req.sslMentioned) {
      const found = await cheapestOption(store, 'ssl', req.cycle);
      if (found) addOns.push({ role: 'ssl', optional: true, ...found.chosen });
    }
    if (!req.emailMentioned) {
      const found = await cheapestOption(store, 'email', req.cycle);
      if (found) addOns.push({ role: 'email', optional: true, ...found.chosen });
    }
  }

  let domainCheck = null;
  if (req.domainName) {
    domainCheck = await checkDomainAvailability(store, req.domainName);
    // A domain joins the purchasable items only when it is actually available AND the
    // catalog prices registrations — availability alone is reported, never priced.
    if (domainCheck && domainCheck.status === 'available') {
      const found = await cheapestOption(store, 'domain', 'once');
      if (found) {
        items.push({ role: 'domain', domainName: req.domainName, ...found.chosen, alternatives: found.alternatives });
      }
    }
  }

  if (items.length === 0) {
    return { ok: false, items: [], addOns, domainCheck, reason: 'no_matching_catalog_products' };
  }

  const totalsByCurrency = {};
  for (const item of items) {
    totalsByCurrency[item.currency] = round2((totalsByCurrency[item.currency] ?? 0) + item.price + item.setupFee);
  }
  const primaryCurrency = items.find((i) => i.role === 'hosting')?.currency ?? items[0].currency;
  const firstTermTotal = totalsByCurrency[primaryCurrency] ?? 0;
  const cyclesPresent = [...new Set(items.map((i) => i.billingCycle))];
  const overBudget = req.budget && req.budget.currency === primaryCurrency
    ? firstTermTotal > req.budget.amount
    : null;

  return {
    ok: true,
    items,
    addOns,
    domainCheck,
    currency: primaryCurrency,
    firstTermTotal,
    totalsByCurrency,
    cyclesPresent,
    overBudget,
    budget: req.budget ?? null,
    notes: [
      'Totals are the first-term subtotal from published catalog pricing (price + setup fee), before any applicable taxes.',
      'Recurring items renew at their stated billing cycle unless cancelled.',
    ],
  };
}

module.exports = {
  SALES_KINDS,
  KNOWN_TLDS,
  emptyRequirements,
  parseRequirements,
  missingQuestions,
  slotSummary,
  findCatalogOptions,
  checkDomainAvailability,
  buildRecommendation,
};
