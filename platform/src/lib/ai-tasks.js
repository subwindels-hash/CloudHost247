/**
 * AI agent task engine (Phase 2 of the autonomous-assistant program).
 *
 * One durable lifecycle every specialized agent works through:
 *
 *   UNDERSTANDING -> INFORMATION_GATHERING -> AVAILABILITY_CHECK -> RECOMMENDATION
 *     -> AWAITING_APPROVAL -> EXECUTION -> VERIFICATION -> COMPLETED
 *
 * with AWAITING_INFORMATION (either side may pause for input), ESCALATED (human queue or
 * admin resume), FAILED, CANCELLED, OUTCOME_UNKNOWN and RECONCILIATION_REQUIRED for the
 * paths where an execution's result cannot be proven — the states a later phase's executor
 * needs in order to never claim success it cannot verify.
 *
 * Rules enforced here, server-side, before any route sees a task:
 *  · Transitions are validated against TRANSITIONS. An impossible move is impossible —
 *    no route can write past this table.
 *  · EXECUTION is in the table only so the approval endpoint can use it; the generic
 *    transition route refuses it (approval is customer authority, and only the approve
 *    endpoint may carry a task across, unexpired, with an approval timestamp).
 *  · AWAITING_APPROVAL carries an expiry. An approval that lapses returns the task to
 *    RECOMMENDATION with an APPROVAL_EXPIRED event — the customer re-confirms against the
 *    same recommendation instead of approving stale terms.
 *  · Tools run through one boundary (`runAgentTool`): the tool must exist in the registry,
 *    must be on the agent's allowlist, and the task must be in a tool-ready status. Every
 *    run, allowed or failed at the tool layer, is recorded as a TOOL_RUN event.
 *
 * This phase ships read-only tools only. Mutating tools (purchasing, provisioning) arrive
 * with the executor in Phase 6 and will register here with `kind: 'write'`; nothing in
 * this layer can move money or change an account today.
 *
 * Events store concise summaries and outcomes — never chain-of-thought, never secrets,
 * never raw tool payloads beyond a count/outcome marker.
 */
'use strict';

const { uuidv7 } = require('./ids');
const {
  searchKnowledge, listInvoices, listCustomerSubscriptions, listExpiringDomains,
  listFailedPayments, listExpiringSsl, getCustomerProfile,
  listStuckDeployments, listFailedDeployments,
} = require('./ai-copilot-data');
const { listOwnServices, listOwnDnsRecords, listOwnTickets } = require('./ai-techsupport');
const { findCatalogOptions, checkDomainAvailability, SALES_KINDS } = require('./ai-sales');

const TASK_STATUSES = [
  'UNDERSTANDING', 'INFORMATION_GATHERING', 'AWAITING_INFORMATION', 'AVAILABILITY_CHECK',
  'RECOMMENDATION', 'AWAITING_APPROVAL', 'EXECUTION', 'VERIFICATION', 'COMPLETED',
  'FAILED', 'CANCELLED', 'ESCALATED', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED',
];

const TERMINAL_STATUSES = ['COMPLETED', 'CANCELLED', 'FAILED'];

/** The lifecycle, as edges. Anything not listed here is not a legal move. */
const TRANSITIONS = Object.freeze({
  UNDERSTANDING: ['INFORMATION_GATHERING', 'AWAITING_INFORMATION', 'CANCELLED', 'ESCALATED'],
  // IG -> COMPLETED exists for read-only consultation tasks (account.agent) that conclude
  // with everything answered; the transition routes refuse it for transactional agents,
  // which must pass approval and verification to complete (see domains/ai-tasks.js).
  INFORMATION_GATHERING: ['AVAILABILITY_CHECK', 'AWAITING_INFORMATION', 'COMPLETED', 'CANCELLED', 'ESCALATED'],
  AWAITING_INFORMATION: ['UNDERSTANDING', 'INFORMATION_GATHERING', 'CANCELLED', 'ESCALATED'],
  AVAILABILITY_CHECK: ['RECOMMENDATION', 'AWAITING_INFORMATION', 'FAILED', 'CANCELLED', 'ESCALATED'],
  RECOMMENDATION: ['AWAITING_APPROVAL', 'AWAITING_INFORMATION', 'CANCELLED', 'ESCALATED'],
  AWAITING_APPROVAL: ['EXECUTION', 'RECOMMENDATION', 'CANCELLED', 'ESCALATED'],
  EXECUTION: ['VERIFICATION', 'OUTCOME_UNKNOWN', 'FAILED', 'ESCALATED'],
  VERIFICATION: ['COMPLETED', 'FAILED', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED', 'ESCALATED'],
  OUTCOME_UNKNOWN: ['RECONCILIATION_REQUIRED', 'FAILED', 'ESCALATED'],
  RECONCILIATION_REQUIRED: ['COMPLETED', 'FAILED', 'ESCALATED'],
  ESCALATED: ['UNDERSTANDING', 'CANCELLED', 'FAILED'],
  FAILED: ['ESCALATED'],
  COMPLETED: [],
  CANCELLED: [],
});

function canTransition(from, to) {
  return (TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Canonical specialized agents and their default tool allowlists. A registry row
 * (kind 'agent', same slug) overrides the allowlist via `metadata.tools` and can disable
 * the agent outright; an agent with no preset and no row does not exist. Agents without
 * a preset are staff-only by default (`customerFacing: false`): being creatable in the
 * control plane never silently makes an agent customer-reachable.
 */
const AGENTS = Object.freeze({
  'sales.agent': { name: 'Sales Agent', customerFacing: true, tools: ['knowledge.search', 'catalog.options', 'domain.check'] },
  'purchasing.agent': { name: 'Purchasing Agent', customerFacing: true, tools: ['knowledge.search', 'catalog.options', 'domain.check'] },
  'account.agent': {
    name: 'Account Agent',
    customerFacing: true,
    tools: [
      'knowledge.search', 'account.invoices.list', 'account.subscriptions.list', 'account.domains.list',
      'account.payments.failed', 'account.ssl.expiring', 'account.profile',
    ],
  },
  'technical-support.agent': { name: 'Technical Support Agent', customerFacing: true, tools: ['knowledge.search', 'support.service.status', 'support.deployments.check', 'support.dns.records'] },
  'customer-support.agent': { name: 'Customer Support Agent', customerFacing: true, tools: ['knowledge.search', 'support.tickets.mine'] },
  'administrative.agent': { name: 'Administrative Agent', customerFacing: false, tools: ['knowledge.search'] },
});

/** Read-only tool registry. Handlers receive the store and server-derived identity only. */
const TOOLS = Object.freeze({
  'knowledge.search': {
    kind: 'read',
    run: (store, { params }) => searchKnowledge(store, { query: params.query, limit: params.limit }),
  },
  'account.invoices.list': {
    kind: 'read',
    run: (store, { userId, params }) => listInvoices(store, { userId, limit: params.limit }),
  },
  'account.subscriptions.list': {
    kind: 'read',
    run: (store, { userId, params }) => listCustomerSubscriptions(store, { userId, limit: params.limit }),
  },
  'account.domains.list': {
    kind: 'read',
    // Scoped by userId in the data layer: a customer sees only their own domains.
    run: (store, { userId, params }) => listExpiringDomains(store, { userId, days: params.days }),
  },
  'account.payments.failed': {
    kind: 'read',
    // Scoped by userId (Phase 4 added the filter; the admin copilot keeps the unscoped path).
    run: (store, { userId, params }) => listFailedPayments(store, { userId, days: params.days }),
  },
  'account.ssl.expiring': {
    kind: 'read',
    run: (store, { userId, params }) => listExpiringSsl(store, { userId, days: params.days }),
  },
  'account.profile': {
    kind: 'read',
    // Counts only — the profile projection carries no policy-bearing fields.
    run: (store, { userId }) => getCustomerProfile(store, { userId }),
  },
  'support.service.status': {
    kind: 'read',
    // The customer's own services with their stored statuses — verbatim, no inference.
    run: async (store, { userId }) => {
      try {
        return { status: 'executed', data: await listOwnServices(store, userId) };
      } catch (error) {
        return { status: 'failed', error: String(error?.message ?? error) };
      }
    },
  },
  'support.deployments.check': {
    kind: 'read',
    // Owner-scoped stuck + recently failed deployments (7-day failure window).
    run: async (store, { userId }) => {
      const [stuck, failed] = await Promise.all([
        listStuckDeployments(store, { userId, minutes: 60 }),
        listFailedDeployments(store, { userId, days: 7 }),
      ]);
      if (stuck.status !== 'executed' || failed.status !== 'executed') {
        return { status: 'failed', error: 'QUERY_FAILED' };
      }
      return { status: 'executed', data: { stuck: stuck.data, failed: failed.data } };
    },
  },
  'support.dns.records': {
    kind: 'read',
    // Records of a zone the caller owns (dns_zones.user_id) — another customer's zone
    // simply does not resolve, exactly like a zone that does not exist.
    run: async (store, { userId, params }) => {
      try {
        const data = await listOwnDnsRecords(store, userId, params.domain);
        if (!data) return { status: 'failed', error: 'invalid_domain' };
        return { status: 'executed', data };
      } catch (error) {
        return { status: 'failed', error: String(error?.message ?? error) };
      }
    },
  },
  'support.tickets.mine': {
    kind: 'read',
    run: async (store, { userId }) => {
      try {
        return { status: 'executed', data: await listOwnTickets(store, userId) };
      } catch (error) {
        return { status: 'failed', error: String(error?.message ?? error) };
      }
    },
  },
  'catalog.options': {
    kind: 'read',
    // Live catalog only — active products/plans with published pricing. Whatever the
    // catalog does not contain simply is not offered; nothing is priced by invention.
    run: async (store, { params }) => {
      if (!SALES_KINDS.includes(params.kind)) return { status: 'failed', error: 'invalid_kind' };
      const options = await findCatalogOptions(store, params.kind, { cycle: params.cycle || null });
      return { status: 'executed', data: { kind: params.kind, options } };
    },
  },
  'domain.check': {
    kind: 'read',
    // The platform's real availability path (connected registrar, else RDAP registry).
    // 'unknown' is returned as 'unknown' — a failed lookup is never dressed as available.
    run: async (store, { params }) => {
      const data = await checkDomainAvailability(store, params.domain);
      if (!data) return { status: 'failed', error: 'invalid_domain' };
      return { status: 'executed', data };
    },
  },
});

/** Statuses in which read tools may run: gathering facts, never during a frozen decision
 *  (AWAITING_APPROVAL) or an execution whose writes do not exist yet (Phase 6). */
const TOOL_READY_STATUSES = ['UNDERSTANDING', 'INFORMATION_GATHERING', 'AVAILABILITY_CHECK', 'RECOMMENDATION'];

async function resolveAgent(store, slug) {
  const preset = AGENTS[slug];
  const row = await store.table('ai_registry').findOne({ kind: 'agent', slug });
  if (!preset && !row) return null;
  const metaTools = row?.metadata?.tools;
  return {
    slug,
    name: row?.name ?? preset?.name ?? slug,
    enabled: !row || row.status !== 'disabled',
    customerFacing: preset ? preset.customerFacing : false,
    tools: Array.isArray(metaTools) ? metaTools.filter((t) => typeof t === 'string') : (preset?.tools ?? []),
  };
}

async function recordEvent(store, task, { actor = 'customer', type, summary = null, metadata = {} }) {
  return store.table('ai_agent_task_events').insert({
    id: uuidv7(), task_id: task.id, user_id: task.user_id, actor, type, summary, metadata,
  });
}

/**
 * A lapsed approval is not an approval. Whenever a task in AWAITING_APPROVAL is read or
 * acted on past its expiry, it returns to RECOMMENDATION (terms can be re-confirmed) and
 * the lapse is recorded. Callers must run this before approve/transition decisions.
 */
async function applyApprovalExpiry(store, task) {
  if (!task || task.status !== 'AWAITING_APPROVAL' || !task.approval_expires_at) return task;
  if (new Date(task.approval_expires_at).getTime() >= Date.now()) return task;
  const patch = {
    status: 'RECOMMENDATION', approval_expires_at: null, updated_at: new Date().toISOString(),
  };
  await store.table('ai_agent_tasks').updateById(task.id, patch);
  const updated = { ...task, ...patch };
  await recordEvent(store, updated, {
    actor: 'system',
    type: 'APPROVAL_EXPIRED',
    summary: 'Approval window expired; task returned to RECOMMENDATION for re-confirmation.',
  });
  return updated;
}

/**
 * Move a task along one validated edge. Callers apply expiry first and check
 * `canTransition`; this function records the move and its concise summary. Entering
 * AWAITING_APPROVAL stamps the expiry and an APPROVAL_REQUESTED event; leaving it clears
 * the stamp. A note on FAILED becomes the failure reason, on COMPLETED the outcome —
 * stored as the concise summary, never as a transcript.
 */
async function transitionTask(store, task, to, { actor = 'customer', note = null, approvalTtlMinutes = 30 } = {}) {
  const from = task.status;
  const patch = { status: to, updated_at: new Date().toISOString() };
  if (to === 'AWAITING_APPROVAL') {
    patch.approval_expires_at = new Date(Date.now() + approvalTtlMinutes * 60_000).toISOString();
  } else if (from === 'AWAITING_APPROVAL') {
    patch.approval_expires_at = null;
  }
  if (to === 'FAILED' && note) patch.failure_reason = String(note).slice(0, 500);
  if (to === 'COMPLETED' && note) patch.outcome = String(note).slice(0, 500);

  await store.table('ai_agent_tasks').updateById(task.id, patch);
  const updated = { ...task, ...patch };
  await recordEvent(store, updated, {
    actor,
    type: 'STATUS_CHANGED',
    summary: note ? String(note).slice(0, 500) : `${from} -> ${to}`,
    metadata: { from, to },
  });
  if (to === 'AWAITING_APPROVAL') {
    await recordEvent(store, updated, {
      actor: 'system',
      type: 'APPROVAL_REQUESTED',
      summary: 'Awaiting customer approval.',
      metadata: { expiresAt: patch.approval_expires_at },
    });
  }
  return updated;
}

async function listEvents(store, taskId) {
  const { rows } = await store.table('ai_agent_task_events').find({ task_id: taskId });
  // uuidv7 ids are time-ordered, so (created_at, id) is a stable chronological order
  // even for events written inside the same millisecond.
  return rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
}

/**
 * The single tool-execution boundary. Order matters: existence, then allowlist, then
 * task-state readiness — a denied call reveals nothing about registry contents beyond
 * what the caller already named. Tool failures surface as failures (502); no outcome is
 * ever rewritten into a success, and every attempt at the tool layer is evented.
 */
async function runAgentTool(store, { agent, task, userId, toolSlug, params = {} }) {
  const tool = TOOLS[toolSlug];
  if (!tool) return { ok: false, code: 'tool_not_found', status: 404 };
  if (!agent.tools.includes(toolSlug)) return { ok: false, code: 'tool_not_allowed', status: 403 };
  if (!TOOL_READY_STATUSES.includes(task.status)) return { ok: false, code: 'task_not_tool_ready', status: 409 };

  const outcome = await tool.run(store, { userId, params });
  const executed = Boolean(outcome) && outcome.status === 'executed';
  await recordEvent(store, task, {
    actor: 'customer',
    type: 'TOOL_RUN',
    summary: `${toolSlug} ${executed ? 'completed' : 'failed'}`,
    metadata: { tool: toolSlug, kind: tool.kind, outcome: executed ? 'executed' : 'failed' },
  });
  if (!executed) {
    return { ok: false, code: 'tool_failed', status: 502, error: outcome?.error ?? 'unknown' };
  }
  return { ok: true, tool: toolSlug, kind: tool.kind, data: outcome.data };
}

module.exports = {
  TASK_STATUSES,
  TERMINAL_STATUSES,
  TRANSITIONS,
  TOOL_READY_STATUSES,
  AGENTS,
  TOOLS,
  canTransition,
  resolveAgent,
  recordEvent,
  applyApprovalExpiry,
  transitionTask,
  listEvents,
  runAgentTool,
};
