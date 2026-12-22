/**
 * AI operations monitoring (Phase 7).
 *
 * Super-admin oversight over the task engine built in Phases 2–6, computed from the
 * task and event rows themselves — no separate metrics store to drift from reality:
 *
 *  · `computeOverview` — totals by status (zero-filled for all 14), per-agent volumes
 *    with completion/failure/escalation counts and a completion rate that is null
 *    (not 0%) when nothing has concluded, the attention count, stale executions
 *    (approved longer ago than the execution window — they will escalate on execute
 *    rather than spend old consent), approvals expiring within the hour, per-tool
 *    run outcomes from TOOL_RUN events, and 24h creation volume.
 *  · `listAttention` — the review queues: FAILED, OUTCOME_UNKNOWN,
 *    RECONCILIATION_REQUIRED and ESCALATED tasks, each with a human-readable reason
 *    derived from its own row (failure reason, linked ticket reference).
 *
 * Approval expiry is applied on load (the same read-path rule every other surface
 * uses), so an approval that lapsed an hour ago counts as RECOMMENDATION here, not
 * as pending forever.
 */
'use strict';

const { TASK_STATUSES, TERMINAL_STATUSES, applyApprovalExpiry } = require('./ai-tasks');

const ATTENTION_STATUSES = ['FAILED', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED', 'ESCALATED'];

async function loadTasks(store) {
  const rows = await store.table('ai_agent_tasks').all();
  const out = [];
  for (const row of rows) out.push(await applyApprovalExpiry(store, row));
  return out;
}

async function computeOverview(store, { executionWindowMinutes = 1440, now = Date.now() } = {}) {
  const tasks = await loadTasks(store);
  const events = await store.table('ai_agent_task_events').all();

  const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  const perAgent = new Map();
  let attentionCount = 0;
  let escalatedWithTicket = 0;
  let approvalsExpiringSoon = 0;
  let staleExecutions = 0;
  let createdLast24h = 0;
  const dayAgo = now - 86_400_000;
  const hourAhead = now + 3_600_000;
  const staleBefore = now - executionWindowMinutes * 60_000;

  for (const t of tasks) {
    if (byStatus[t.status] !== undefined) byStatus[t.status] += 1;
    const a = perAgent.get(t.agent_slug) ?? {
      agent: t.agent_slug, total: 0, completed: 0, failed: 0,
      cancelled: 0, escalated: 0, inFlight: 0, lastActivityAt: null,
    };
    a.total += 1;
    if (t.status === 'COMPLETED') a.completed += 1;
    else if (t.status === 'FAILED') a.failed += 1;
    else if (t.status === 'CANCELLED') a.cancelled += 1;
    else if (t.status === 'ESCALATED') a.escalated += 1;
    else if (!TERMINAL_STATUSES.includes(t.status)) a.inFlight += 1;
    const stamp = String(t.updated_at ?? t.created_at ?? '');
    if (!a.lastActivityAt || stamp > a.lastActivityAt) a.lastActivityAt = stamp || null;
    perAgent.set(t.agent_slug, a);

    if (ATTENTION_STATUSES.includes(t.status)) attentionCount += 1;
    if (t.status === 'ESCALATED' && t.context?.ticketReference) escalatedWithTicket += 1;
    if (t.status === 'AWAITING_APPROVAL' && t.approval_expires_at) {
      const exp = new Date(t.approval_expires_at).getTime();
      if (exp >= now && exp <= hourAhead) approvalsExpiringSoon += 1;
    }
    if (t.status === 'EXECUTION' && t.approved_at
      && new Date(t.approved_at).getTime() < staleBefore) staleExecutions += 1;
    if (t.created_at && new Date(t.created_at).getTime() >= dayAgo) createdLast24h += 1;
  }

  const toolMap = new Map();
  let toolRunsLast24h = 0;
  for (const e of events) {
    if (e.type !== 'TOOL_RUN') continue;
    const tool = e.metadata?.tool ?? 'unknown';
    const row = toolMap.get(tool) ?? { tool, executed: 0, failed: 0, denied: 0, total: 0 };
    if (e.metadata?.outcome === 'executed') row.executed += 1;
    else if (e.metadata?.outcome === 'failed') row.failed += 1;
    else row.denied += 1;
    row.total += 1;
    toolMap.set(tool, row);
    if (e.created_at && new Date(e.created_at).getTime() >= dayAgo) toolRunsLast24h += 1;
  }

  const agents = [...perAgent.values()]
    .map((a) => {
      const concluded = a.completed + a.failed;
      return {
        ...a,
        completionRate: concluded > 0 ? Math.round((a.completed / concluded) * 1000) / 10 : null,
      };
    })
    .sort((x, y) => y.total - x.total);

  return {
    generatedAt: new Date(now).toISOString(),
    totals: {
      tasks: tasks.length,
      byStatus,
      attentionCount,
      escalatedWithTicket,
      approvalsExpiringSoon,
      staleExecutions,
      createdLast24h,
      toolRunsLast24h,
    },
    agents,
    tools: [...toolMap.values()].sort((x, y) => y.total - x.total),
  };
}

function attentionReason(task) {
  switch (task.status) {
    case 'ESCALATED':
      return task.context?.ticketReference
        ? `Escalated — support ticket ${task.context.ticketReference}`
        : 'Escalated to the human queue';
    case 'FAILED':
      return task.failure_reason ? `Failed — ${task.failure_reason}` : 'Failed';
    case 'OUTCOME_UNKNOWN':
      return 'Outcome unknown — execution could not be verified';
    case 'RECONCILIATION_REQUIRED':
      return 'Reconciliation required before completion can be claimed';
    default:
      return task.status;
  }
}

async function listAttention(store, { status = null, limit = 100 } = {}) {
  const tasks = await loadTasks(store);
  const wanted = status ? [status] : ATTENTION_STATUSES;
  return tasks
    .filter((t) => wanted.includes(t.status))
    .sort((a, b) => String(b.updated_at ?? b.created_at).localeCompare(String(a.updated_at ?? a.created_at)))
    .slice(0, limit)
    .map((t) => ({
      ...t,
      attentionReason: attentionReason(t),
      ticketReference: t.context?.ticketReference ?? null,
    }));
}

module.exports = {
  ATTENTION_STATUSES,
  computeOverview,
  listAttention,
  attentionReason,
};
