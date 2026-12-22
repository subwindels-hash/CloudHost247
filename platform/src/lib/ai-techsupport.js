/**
 * Technical & customer support automation (Phase 5).
 *
 * Two consultation agents on the task engine:
 *  · `technical-support.agent` — diagnoses from the customer's own rows: service
 *    statuses verbatim, stuck/failed deployments with their recorded errors, DNS
 *    records of zones the customer owns, and reviewed knowledge entries matched to the
 *    symptom. It never restarts, redeploys, edits DNS or touches a server — there is
 *    no write tool on its allowlist, and escalation to a human is the terminal action.
 *  · `customer-support.agent` — ticket status for the customer's own tickets and the
 *    same escalation path into the general queue.
 *
 * Classification is deterministic and ordered: explicit human/ticket requests escalate
 * immediately; "still not working" escalates only after at least one check has run
 * (before that it is a symptom to diagnose, which is the helpful order); deployments
 * are tested before generic symptoms; "how do I…" goes to reviewed knowledge before
 * symptom matching. Every answer renders stored data — statuses, error codes and
 * records exactly as recorded; an empty check says so.
 */
'use strict';

const { normalizeDomainName, isValidDomainName } = require('./domain-name');
const { KNOWN_TLDS } = require('./ai-sales');

const TECH_CAPABILITIES = [
  { intent: 'service_status', label: 'Check the status of your services' },
  { intent: 'deployments', label: 'Check for stuck or failed deployments' },
  { intent: 'dns_records', label: 'Show the DNS records of a domain you manage here' },
  { intent: 'knowledge', label: 'Find reviewed step-by-step guidance for a problem' },
  { intent: 'escalate', label: 'Open a support ticket with the checks already run attached' },
];

const CUSTOMER_CAPABILITIES = [
  { intent: 'tickets_mine', label: 'Check the status of your support tickets' },
  { intent: 'knowledge', label: 'Find reviewed guidance' },
  { intent: 'escalate', label: 'Open a support ticket' },
];

const STRONG_ESCALATE = /human|real person|open (a )?ticket|raise a ticket|create a ticket|contact support|talk to (a|someone|support)|support agent please/;
const WEAK_ESCALATE = /still (not|isn'?t|doesn'?t) work|didn'?t (work|help)|hasn'?t helped|not fixed|still broken/;
const DEPLOYMENT_RE = /deploy|provision|setup stuck|installing|stuck pending/;
const DNS_RE = /\bdns\b|nameserver|not pointing|pointing to|dns records/;
const HOWTO_RE = /^how\b|how (do|can|to)|steps to|fix (a|an|my|the)|troubleshoot/;
const SYMPTOM_RE = /down|not loading|won'?t load|unreachable|offline|broken|slow|timeout|timed out|\b502\b|\b503\b|\b504\b|\b500\b|crash|not working|doesn'?t work|\berror\b/;
const TICKETS_MINE_RE = /my tickets?|ticket status|where (is|are).*ticket|check.*ticket|ticket.*\?/;

function extractDomain(text) {
  const tldAlt = KNOWN_TLDS.join('|');
  const match = String(text).match(new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${tldAlt})\\b`, 'i'));
  if (!match) return null;
  const normalized = normalizeDomainName(match[0]);
  return isValidDomainName(normalized) ? normalized : null;
}

/**
 * kind: 'greeting' | 'done' | 'intent' | 'escalate' | 'escalate_weak' | 'wrong_agent' | 'unknown'
 * For intents: { intent, tool, params? }. 'wrong_agent' means a diagnostics question
 * put to the customer-support agent (or a ticket question put to the technical agent).
 */
function classifySupportIntent(message, agentSlug) {
  const text = String(message ?? '').trim().toLowerCase();
  if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(text)) return { kind: 'greeting' };
  if (/^(thanks|thank you|that'?s all|thats all|done|no thanks)\b/.test(text)) return { kind: 'done' };
  if (STRONG_ESCALATE.test(text)) return { kind: 'escalate' };

  if (agentSlug === 'customer-support.agent') {
    if (TICKETS_MINE_RE.test(text)) return { kind: 'intent', intent: 'tickets_mine', tool: 'support.tickets.mine' };
    if (HOWTO_RE.test(text)) return { kind: 'intent', intent: 'knowledge', tool: 'knowledge.search', params: { query: String(message).slice(0, 200) } };
    if (WEAK_ESCALATE.test(text)) return { kind: 'escalate_weak' };
    if (SYMPTOM_RE.test(text) || DEPLOYMENT_RE.test(text) || DNS_RE.test(text)) return { kind: 'wrong_agent' };
    return { kind: 'unknown' };
  }

  // technical-support.agent
  if (DEPLOYMENT_RE.test(text)) return { kind: 'intent', intent: 'deployments', tool: 'support.deployments.check' };
  if (DNS_RE.test(text)) {
    return { kind: 'intent', intent: 'dns_records', tool: 'support.dns.records', params: { domain: extractDomain(text) } };
  }
  if (HOWTO_RE.test(text)) return { kind: 'intent', intent: 'knowledge', tool: 'knowledge.search', params: { query: String(message).slice(0, 200) } };
  // Weak escalation before symptoms: "still not working" is both. The domain layer
  // diagnoses when nothing has been checked yet and escalates once a check has run.
  if (WEAK_ESCALATE.test(text)) return { kind: 'escalate_weak' };
  if (SYMPTOM_RE.test(text)) return { kind: 'intent', intent: 'service_status', tool: 'support.service.status' };
  if (TICKETS_MINE_RE.test(text)) return { kind: 'wrong_agent' };
  return { kind: 'unknown' };
}

// ---------------------------------------------------------------------------
// Owner-scoped readers (the TOOLS registry wraps these into executed/failed)
// ---------------------------------------------------------------------------

async function listOwnServices(store, userId) {
  const rows = (await store.table('customer_services').all()).filter((r) => r.user_id === userId);
  const plans = new Map((await store.table('catalog_product_plans').all()).map((p) => [p.id, p.name]));
  return {
    services: rows.map((r) => ({
      id: r.id,
      label: r.label ?? null,
      package: r.package ?? null,
      planName: r.plan_id ? (plans.get(r.plan_id) ?? null) : null,
      domain: r.domain ?? null,
      hostname: r.hostname ?? null,
      status: r.status ?? null,
    })),
    count: rows.length,
  };
}

async function listOwnDnsRecords(store, userId, domain) {
  const normalized = normalizeDomainName(String(domain ?? ''));
  if (!isValidDomainName(normalized)) return null;
  const zone = await store.table('dns_zones').findOne({ domain: normalized, user_id: userId });
  if (!zone) return { zoneFound: false, domain: normalized, records: [], count: 0 };
  const { rows } = await store.table('dns_records').find({ zone_id: zone.id });
  return {
    zoneFound: true,
    domain: normalized,
    zoneStatus: zone.status ?? null,
    records: rows.slice(0, 20).map((r) => ({
      type: r.type, name: r.name, content: r.content,
      ttl: r.ttl ?? null, priority: r.priority ?? null, proxied: r.proxied === true,
    })),
    count: rows.length,
  };
}

async function listOwnTickets(store, userId) {
  const rows = (await store.table('support_tickets').all())
    .filter((r) => r.user_id === userId)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .slice(0, 5);
  return {
    tickets: rows.map((r) => ({
      id: r.id,
      reference: r.reference ?? null,
      subject: r.subject,
      status: r.status,
      priority: r.priority ?? null,
      department: r.department ?? null,
      createdAt: r.created_at,
    })),
    count: rows.length,
  };
}

// ---------------------------------------------------------------------------
// Answer composition — stored values only
// ---------------------------------------------------------------------------

const approx = (n) => (n === null || n === undefined || n === '' ? 'unknown' : String(n));

function composeTechAnswer(intent, data) {
  switch (intent) {
    case 'service_status': {
      const services = data?.services ?? [];
      if (services.length === 0) return { headline: 'You have no services on your account for me to check.', lines: [] };
      return {
        headline: 'Your services and their recorded statuses:',
        lines: services.map((s) => {
          const name = s.label ?? s.planName ?? s.package ?? 'Service';
          const where = [s.domain, s.hostname].filter(Boolean).join(' · ');
          return `${name}${where ? ` (${where})` : ''} — status: ${approx(s.status)}`;
        }),
      };
    }
    case 'deployments': {
      const stuck = data?.stuck?.deployments ?? [];
      const stuckJobs = data?.stuck?.jobs ?? [];
      const failed = data?.failed?.deployments ?? [];
      if (stuck.length === 0 && stuckJobs.length === 0 && failed.length === 0) {
        return { headline: 'No stuck deployments, and no deployments have failed in the last 7 days on your account.', lines: [] };
      }
      const lines = [];
      for (const d of stuck.slice(0, 3)) {
        lines.push(`${d.ref ?? d.action} has been ${d.status} for ${approx(d.ageMinutes)} min (attempts: ${approx(d.attempts)})`);
      }
      for (const j of stuckJobs.slice(0, 2)) {
        lines.push(`A ${approx(j.kind)} job has been ${j.status} for ${approx(j.ageMinutes)} min (attempts: ${approx(j.attempts)})`);
      }
      for (const d of failed.slice(0, 4)) {
        const detail = d.errorCode ?? (d.errorMessage ? 'recorded error' : 'no error detail recorded');
        lines.push(`${d.action} failed on ${approx(d.completedAt)} — ${detail}${d.errorMessage && d.errorCode ? `: ${d.errorMessage}` : ''}${d.errorMessage && !d.errorCode ? `: ${d.errorMessage}` : ''} (attempts: ${approx(d.attempts)})`);
      }
      const parts = [];
      if (stuck.length + stuckJobs.length > 0) parts.push(`${stuck.length + stuckJobs.length} stuck`);
      if (failed.length > 0) parts.push(`${failed.length} failed in the last 7 days`);
      return { headline: `Deployment check: ${parts.join(', ')}.`, lines };
    }
    case 'dns_records': {
      if (!data?.zoneFound) {
        return {
          headline: `I found no DNS zone for ${approx(data?.domain)} managed under your account here.`,
          lines: ['If the domain uses another provider’s nameservers, its records are managed there — check the provider’s panel, or tell support the domain and we will look with you.'],
        };
      }
      const records = data.records ?? [];
      if (records.length === 0) {
        return { headline: `The zone for ${data.domain} exists here but has no records yet.`, lines: [] };
      }
      return {
        headline: `DNS records for ${data.domain} (${records.length} shown):`,
        lines: records.map((r) => `${r.type} ${r.name} → ${r.content}${r.priority !== null && r.priority !== undefined ? ` (priority ${r.priority})` : ''} (TTL ${approx(r.ttl)})`),
      };
    }
    case 'knowledge': {
      const results = data?.results ?? [];
      if (results.length === 0) {
        return { headline: 'No reviewed guidance matches that yet.', lines: ['A support agent can help directly — ask me to open a ticket.'] };
      }
      return {
        headline: 'Reviewed guidance that matches:',
        lines: results.slice(0, 3).map((r) => `${r.title ?? 'Guidance'} — ${String(r.body ?? '').slice(0, 300)}`),
      };
    }
    case 'tickets_mine': {
      const tickets = data?.tickets ?? [];
      if (tickets.length === 0) return { headline: 'You have no support tickets on record.', lines: [] };
      return {
        headline: 'Your most recent support tickets:',
        lines: tickets.map((t) => `${t.reference ?? 'Ticket'} — “${String(t.subject ?? '').slice(0, 80)}” — ${approx(t.status)}${t.priority ? `, ${t.priority} priority` : ''}`),
      };
    }
    default:
      return { headline: 'I could not check that.', lines: [] };
  }
}

module.exports = {
  TECH_CAPABILITIES,
  CUSTOMER_CAPABILITIES,
  classifySupportIntent,
  extractDomain,
  listOwnServices,
  listOwnDnsRecords,
  listOwnTickets,
  composeTechAnswer,
};
