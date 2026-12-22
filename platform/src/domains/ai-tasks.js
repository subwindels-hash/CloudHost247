/**
 * AI agent tasks — customer and admin routes over the Phase 2 task engine
 * (`lib/ai-tasks.js`).
 *
 * Customer surface (`/api/v1/account/ai/tasks`): create a resumable task for a canonical
 * specialized agent, walk it through the validated lifecycle, approve or reject at the
 * approval gate, run allowlisted read tools, cancel, and read back the concise event
 * history. Every read and write is scoped to the authenticated user — another customer's
 * task id answers 404, exactly as if it did not exist.
 *
 * Admin surface (`/api/v1/admin/ai/agent-tasks`): the oversight view — list and inspect any
 * task, and move tasks along the same validated edges (resume an escalated task, close
 * out a reconciled one). Admins cannot approve on a customer's behalf: EXECUTION is
 * reachable only through the customer's approve endpoint, unexpired.
 *
 * Creation is idempotent when the caller supplies an idempotency key: a retried create
 * returns the original task instead of minting a duplicate. Approval expiry is applied on
 * every read and action, so a lapsed approval can never be acted on.
 */
'use strict';

const { v } = require('../core/validate');
const { uuidv7 } = require('../lib/ids');
const { authenticate, asAdmin } = require('../lib/auth');
const { rateLimit, userOrIp } = require('../core/ratelimit');
const {
  TASK_STATUSES, TERMINAL_STATUSES, canTransition, resolveAgent, applyApprovalExpiry,
  recordEvent, transitionTask, listEvents, runAgentTool,
} = require('../lib/ai-tasks');
const {
  EXECUTION_NEXT_STEPS, executeApprovedTask, reconcileTask,
} = require('../lib/ai-executor');
const { computeOverview, listAttention, ATTENTION_STATUSES } = require('../lib/ai-ops');

const name = 'ai-tasks';

const CUSTOMER = '/api/v1/account/ai/tasks';
// NOTE: /api/v1/admin/ai/tasks already belongs to the AI OS control plane's generic
// registry tasks (domains/ai-os.js, registered earlier). The durable engine's admin
// surface therefore lives under agent-tasks to avoid shadowing either route.
const ADMIN = '/api/v1/admin/ai/agent-tasks';
// Phase 7 oversight surfaces. Distinct prefix: ai-os already owns /admin/ai/overview
// and /admin/ai/observability, and agent-tasks/:id owns the per-task views.
const ADMIN_OPS = '/api/v1/admin/ai/agent-ops';

function publicTask(row) {
  return {
    id: row.id,
    agent: row.agent_slug,
    status: row.status,
    title: row.title ?? null,
    summary: row.summary ?? null,
    intent: row.intent ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.approval_expires_at ? { approvalExpiresAt: row.approval_expires_at } : {}),
    ...(row.approved_at ? { approvedAt: row.approved_at } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
    ...(row.context?.recommendation ? { recommendation: row.context.recommendation } : {}),
    ...(row.context?.order ? { order: row.context.order } : {}),
    ...(row.context?.ticketReference ? { ticketReference: row.context.ticketReference } : {}),
  };
}

function publicEvent(row) {
  return {
    id: row.id,
    actor: row.actor,
    type: row.type,
    summary: row.summary ?? null,
    createdAt: row.created_at,
  };
}

function register(router, deps) {
  const { store } = deps;
  const aiLimit = rateLimit({
    limiter: deps.authLimiter, max: deps.config.RATE_LIMIT_AUTH_MAX, keyGenerator: userOrIp, name: 'ai',
  });
  const approvalTtlMinutes = () => Number(deps.config.AI_TASK_APPROVAL_TTL_MINUTES) || 30;

  async function audit(ctx, action, taskId, metadata) {
    await store.table('audit_logs').insert({
      id: uuidv7(), actor_id: ctx.user.id, actor_role: ctx.user.role, action,
      entity_type: 'ai_agent_task', entity_id: taskId ?? null,
      ip_address: ctx.ip, user_agent: ctx.userAgent, after: metadata ?? null,
    });
  }

  async function getTask(id) {
    const row = await store.table('ai_agent_tasks').findOne({ id });
    return row ?? null;
  }

  /** The caller's own task, expiry applied — or null (404 at the route). */
  async function ownTask(auth, id) {
    const task = await getTask(id);
    if (!task || task.user_id !== auth.id) return null;
    return applyApprovalExpiry(store, task);
  }

  function notFound(ctx) {
    return ctx.code(404).json({ error: 'task_not_found', message: 'Task not found.' });
  }

  async function withEvents(task) {
    const events = await listEvents(store, task.id);
    return { task: publicTask(task), events: events.map(publicEvent) };
  }

  async function expirePending(tasks) {
    const out = [];
    for (const task of tasks) out.push(await applyApprovalExpiry(store, task));
    return out;
  }

  // ===========================================================================
  // Customer routes
  // ===========================================================================

  router.post(CUSTOMER, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({
      agent: v.string().trim().min(1).max(80),
      title: v.string().trim().max(200).optional(),
      intent: v.string().trim().max(120).optional(),
      idempotencyKey: v.string().trim().max(120).optional(),
    }));
    aiLimit(ctx);

    const agent = await resolveAgent(store, body.agent);
    if (!agent) {
      return ctx.code(400).json({ error: 'unknown_agent', message: `Unknown agent: ${body.agent}` });
    }
    if (!agent.customerFacing) {
      return ctx.code(403).json({ error: 'agent_not_customer_facing', message: 'This agent is not available to customers.' });
    }
    if (!agent.enabled) {
      return ctx.code(503).json({ error: 'agent_disabled', message: 'This agent is temporarily unavailable.' });
    }

    if (body.idempotencyKey) {
      const { rows } = await store.table('ai_agent_tasks').find({
        user_id: auth.id, idempotency_key: body.idempotencyKey,
      });
      if (rows.length > 0) {
        const existing = await applyApprovalExpiry(store, rows[0]);
        return ctx.json({ task: publicTask(existing), idempotentReplay: true });
      }
    }

    const task = await store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: auth.id, agent_slug: agent.slug, status: 'UNDERSTANDING',
      title: body.title ?? null, summary: null, intent: body.intent ?? null,
      idempotency_key: body.idempotencyKey ?? null, context: {},
      approval_expires_at: null, approved_at: null, outcome: null, failure_reason: null,
    });
    await recordEvent(store, task, { actor: 'customer', type: 'CREATED', summary: 'Task created.' });
    await audit(ctx, 'AI_TASK_CREATED', task.id, { agent: agent.slug, intent: body.intent ?? null });
    return ctx.code(201).json({ task: publicTask(task) });
  });

  router.get(CUSTOMER, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const status = String(ctx.query.status ?? '').trim();
    if (status && !TASK_STATUSES.includes(status)) {
      return ctx.code(400).json({ error: 'invalid_status', message: `Unknown status: ${status}`, supported: TASK_STATUSES });
    }
    const { rows } = await store.table('ai_agent_tasks').find({
      user_id: auth.id, ...(status ? { status } : {}),
    });
    const tasks = (await expirePending(rows))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, 100);
    return ctx.json({ tasks: tasks.map(publicTask), count: tasks.length });
  });

  router.get(`${CUSTOMER}/:id`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    return ctx.json(await withEvents(task));
  });

  async function handleTransition(ctx, { admin }) {
    const auth = admin ? await asAdmin(ctx, deps) : await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({
      to: v.string().trim().min(1).max(40),
      note: v.string().trim().max(500).optional(),
    }));
    if (!admin) aiLimit(ctx);

    if (!TASK_STATUSES.includes(body.to)) {
      return ctx.code(400).json({ error: 'invalid_status', message: `Unknown status: ${body.to}`, supported: TASK_STATUSES });
    }

    const task = admin
      ? await applyApprovalExpiry(store, await getTask(ctx.params.id))
      : await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);

    if (body.to === 'EXECUTION') {
      return ctx.code(409).json({
        error: 'approval_required',
        message: 'Execution requires explicit customer approval through the approve endpoint.',
      });
    }
    const consultationAgents = ['account.agent', 'technical-support.agent', 'customer-support.agent'];
    if (body.to === 'COMPLETED' && task.status === 'INFORMATION_GATHERING' && !consultationAgents.includes(task.agent_slug)) {
      return ctx.code(409).json({
        error: 'completion_not_available',
        message: 'Only read-only consultations can conclude from information gathering; this task must proceed through recommendation, approval and verification.',
      });
    }
    if (!canTransition(task.status, body.to)) {
      return ctx.code(409).json({
        error: 'invalid_transition', from: task.status, to: body.to,
        message: `Cannot move a task from ${task.status} to ${body.to}.`,
      });
    }

    const updated = await transitionTask(store, task, body.to, {
      actor: admin ? 'admin' : 'customer',
      note: body.note ?? null,
      approvalTtlMinutes: approvalTtlMinutes(),
    });
    await audit(ctx, 'AI_TASK_TRANSITIONED', updated.id, {
      from: task.status, to: body.to, actor: admin ? 'admin' : 'customer',
    });
    return ctx.json({ task: publicTask(updated) });
  }

  router.post(`${CUSTOMER}/:id/transition`, (ctx) => handleTransition(ctx, { admin: false }));

  router.post(`${CUSTOMER}/:id/approve`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    if (task.status !== 'AWAITING_APPROVAL') {
      // ownTask applied expiry: a task that just lapsed is back in RECOMMENDATION and is
      // told apart from one that was never awaiting approval at all.
      const events = await listEvents(store, task.id);
      const lastApprovalEvent = [...events].reverse()
        .find((e) => ['APPROVAL_EXPIRED', 'APPROVAL_REQUESTED', 'APPROVAL_REJECTED', 'APPROVED'].includes(e.type));
      const lapsed = lastApprovalEvent?.type === 'APPROVAL_EXPIRED';
      if (lapsed && task.status === 'RECOMMENDATION') {
        return ctx.code(409).json({
          error: 'approval_expired',
          message: 'The approval window has expired. Please re-confirm the recommendation.',
          task: publicTask(task),
        });
      }
      return ctx.code(409).json({ error: 'not_awaiting_approval', message: 'This task is not awaiting approval.' });
    }

    const patch = {
      status: 'EXECUTION', approved_at: new Date().toISOString(),
      approval_expires_at: null, updated_at: new Date().toISOString(),
    };
    await store.table('ai_agent_tasks').updateById(task.id, patch);
    const updated = { ...task, ...patch };
    await recordEvent(store, updated, { actor: 'customer', type: 'APPROVED', summary: 'Customer approved execution.' });
    await audit(ctx, 'AI_TASK_APPROVED', updated.id, { agent: updated.agent_slug });
    return ctx.json({ task: publicTask(updated) });
  });

  router.post(`${CUSTOMER}/:id/reject`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({ note: v.string().trim().max(500).optional() }));
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    if (task.status !== 'AWAITING_APPROVAL') {
      return ctx.code(409).json({ error: 'not_awaiting_approval', message: 'This task is not awaiting approval.' });
    }
    const updated = await transitionTask(store, task, 'RECOMMENDATION', {
      actor: 'customer', note: body.note ?? null, approvalTtlMinutes: approvalTtlMinutes(),
    });
    await recordEvent(store, updated, {
      actor: 'customer', type: 'APPROVAL_REJECTED',
      summary: body.note ? String(body.note).slice(0, 500) : 'Customer rejected the recommendation.',
    });
    await audit(ctx, 'AI_TASK_REJECTED', updated.id, { agent: updated.agent_slug });
    return ctx.json({ task: publicTask(updated) });
  });

  router.post(`${CUSTOMER}/:id/cancel`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    if (TERMINAL_STATUSES.includes(task.status)) {
      return ctx.code(409).json({ error: 'task_terminal', message: `A ${task.status} task cannot be cancelled.` });
    }
    const updated = await transitionTask(store, task, 'CANCELLED', {
      actor: 'customer', approvalTtlMinutes: approvalTtlMinutes(),
    });
    await audit(ctx, 'AI_TASK_CANCELLED', updated.id, { from: task.status });
    return ctx.json({ task: publicTask(updated) });
  });

  router.post(`${CUSTOMER}/:id/run-tool`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({ tool: v.string().trim().min(1).max(80) }));
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);

    const agent = await resolveAgent(store, task.agent_slug);
    if (!agent || !agent.enabled) {
      return ctx.code(503).json({ error: 'agent_disabled', message: 'This agent is temporarily unavailable.' });
    }

    // Params arrive unvalidated beyond shape: clamp every numeric and bound every string
    // here, at the boundary, before the store layer sees them.
    const rawParams = (ctx.body && typeof ctx.body === 'object' && ctx.body.params && typeof ctx.body.params === 'object')
      ? ctx.body.params : {};
    const clampInt = (value, fallback, min, max) => {
      const n = Number(value);
      return Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), min), max) : fallback;
    };
    const params = {
      query: String(rawParams.query ?? '').slice(0, 200),
      limit: clampInt(rawParams.limit, 3, 1, 10),
      days: clampInt(rawParams.days, 30, 1, 365),
      kind: String(rawParams.kind ?? '').slice(0, 20),
      cycle: String(rawParams.cycle ?? '').slice(0, 20),
      domain: String(rawParams.domain ?? '').slice(0, 253),
    };

    const result = await runAgentTool(store, {
      agent, task, userId: auth.id, toolSlug: body.tool, params,
    });
    await audit(ctx, 'AI_TASK_TOOL_RUN', task.id, {
      tool: body.tool, outcome: result.ok ? 'executed' : result.code,
    });
    if (!result.ok) {
      return ctx.code(result.status).json({
        error: result.code,
        message: result.code === 'tool_failed'
          ? 'The tool failed to complete; nothing was executed on its behalf.'
          : 'The tool call was refused.',
      });
    }
    return ctx.json({ tool: result.tool, kind: result.kind, status: 'executed', data: result.data });
  });

  // ===========================================================================
  // Controlled execution (Phase 6)
  // ===========================================================================

  const executionWindowMinutes = () => Number(deps.config.AI_TASK_EXECUTION_WINDOW_MINUTES) || 1440;

  router.post(`${CUSTOMER}/:id/execute`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    if (!['sales.agent', 'purchasing.agent'].includes(task.agent_slug)) {
      return ctx.code(409).json({
        error: 'not_transactional_agent',
        message: 'Only sales and purchasing tasks execute transactions.',
      });
    }

    // Idempotent replay: a completed execution returns its order, never a second one.
    if (task.status === 'COMPLETED' && task.context?.order?.orderId) {
      return ctx.json({
        executed: true, alreadyExecuted: true, task: publicTask(task),
        order: task.context.order, nextSteps: EXECUTION_NEXT_STEPS,
      });
    }
    if (task.status !== 'EXECUTION') {
      return ctx.code(409).json({
        error: 'not_approved',
        message: 'Execution requires an approved task (approve the recommendation first).',
      });
    }

    const result = await executeApprovedTask(store, task, { executionWindowMinutes: executionWindowMinutes() });
    if (result.ok) {
      await audit(ctx, 'AI_TASK_EXECUTED', result.task.id, {
        orderId: result.order.id, reference: result.order.reference,
        invoiceId: result.invoice.id, total: result.order.total, currency: result.order.currency,
      });
      return ctx.json({
        executed: true,
        task: publicTask(result.task),
        order: {
          orderId: result.order.id, reference: result.order.reference,
          total: result.order.total, currency: result.order.currency,
        },
        invoice: {
          id: result.invoice.id, number: result.invoice.number,
          total: result.invoice.total, status: result.invoice.status,
        },
        nextSteps: EXECUTION_NEXT_STEPS,
      });
    }
    if (result.code === 'approval_stale') {
      await audit(ctx, 'AI_TASK_EXECUTION_STALE', task.id, { approvedAt: task.approved_at });
      return ctx.code(409).json({
        error: 'approval_stale',
        message: 'This approval is too old to execute against. The task has been routed for review — please start a fresh consultation.',
        task: publicTask(result.task),
      });
    }
    if (result.code === 'verification_failed') {
      await audit(ctx, 'AI_TASK_VERIFICATION_FAILED', task.id, { failures: result.failures });
      return ctx.json({
        executed: false, verificationFailed: true,
        task: publicTask(result.task),
        order: result.task.context?.order ?? null,
        message: 'The order was submitted but could not be verified against the billing records, so the task is routed to reconciliation instead of being marked complete. No further action is needed from you yet.',
      });
    }
    await audit(ctx, 'AI_TASK_EXECUTION_FAILED', task.id, { code: result.code, detail: result.detail ?? null });
    return ctx.code(409).json({
      error: result.code,
      message: 'Execution could not proceed. Nothing was charged; the task remains approved so it can be retried once the issue is resolved.',
      detail: result.detail ?? null,
      task: publicTask(task),
    });
  });

  async function handleReconcile(ctx, { admin }) {
    const auth = admin ? await asAdmin(ctx, deps) : await authenticate(ctx, deps);
    const task = admin
      ? await applyApprovalExpiry(store, await getTask(ctx.params.id))
      : await ownTask(auth, ctx.params.id);
    if (!task) return notFound(ctx);
    if (!['VERIFICATION', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED'].includes(task.status)) {
      return ctx.code(409).json({
        error: 'not_reconcilable',
        message: 'Only tasks in VERIFICATION, OUTCOME_UNKNOWN or RECONCILIATION_REQUIRED can be reconciled.',
      });
    }
    const result = await reconcileTask(store, task);
    await audit(ctx, result.ok ? 'AI_TASK_RECONCILED' : 'AI_TASK_RECONCILIATION_FAILED', task.id, {
      code: result.code ?? null, failures: result.failures ?? null,
    });
    return ctx.json({
      task: publicTask(result.task),
      reconciled: result.ok,
      ...(result.code ? { code: result.code } : {}),
      ...(result.order ? {
        order: {
          orderId: result.order.id, reference: result.order.reference,
          total: result.order.total, currency: result.order.currency,
        },
        invoice: {
          id: result.invoice.id, number: result.invoice.number,
          total: result.invoice.total, status: result.invoice.status,
        },
        nextSteps: EXECUTION_NEXT_STEPS,
      } : {}),
    });
  }

  router.post(`${CUSTOMER}/:id/reconcile`, (ctx) => handleReconcile(ctx, { admin: false }));

  // ===========================================================================
  // Admin routes
  // ===========================================================================

  router.get(ADMIN, async (ctx) => {
    await asAdmin(ctx, deps);
    const status = String(ctx.query.status ?? '').trim();
    const agent = String(ctx.query.agent ?? '').trim();
    if (status && !TASK_STATUSES.includes(status)) {
      return ctx.code(400).json({ error: 'invalid_status', message: `Unknown status: ${status}`, supported: TASK_STATUSES });
    }
    const { rows } = await store.table('ai_agent_tasks').find({
      ...(status ? { status } : {}), ...(agent ? { agent_slug: agent } : {}),
    });
    const tasks = (await expirePending(rows))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, 100);
    return ctx.json({ tasks: tasks.map(publicTask), count: tasks.length });
  });

  router.get(`${ADMIN}/:id`, async (ctx) => {
    await asAdmin(ctx, deps);
    const task = await applyApprovalExpiry(store, await getTask(ctx.params.id));
    if (!task) return notFound(ctx);
    return ctx.json(await withEvents(task));
  });

  router.post(`${ADMIN}/:id/transition`, (ctx) => handleTransition(ctx, { admin: true }));
  router.post(`${ADMIN}/:id/reconcile`, (ctx) => handleReconcile(ctx, { admin: true }));

  // ===========================================================================
  // AI operations monitoring (Phase 7) — aggregates over the task/event rows
  // ===========================================================================

  router.get(`${ADMIN_OPS}/overview`, async (ctx) => {
    await asAdmin(ctx, deps);
    const overview = await computeOverview(store, { executionWindowMinutes: executionWindowMinutes() });
    return ctx.json(overview);
  });

  router.get(`${ADMIN_OPS}/attention`, async (ctx) => {
    await asAdmin(ctx, deps);
    const status = String(ctx.query.status ?? '').trim();
    if (status && !TASK_STATUSES.includes(status)) {
      return ctx.code(400).json({ error: 'invalid_status', message: `Unknown status: ${status}`, supported: TASK_STATUSES });
    }
    const limitRaw = Number(ctx.query.limit);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 100;
    const items = await listAttention(store, { status: status || null, limit });
    return ctx.json({
      tasks: items.map((t) => ({
        ...publicTask(t),
        attentionReason: t.attentionReason,
        ...(t.ticketReference ? { ticketReference: t.ticketReference } : {}),
      })),
      count: items.length,
      statuses: status ? [status] : ATTENTION_STATUSES,
    });
  });
}

module.exports = { name, register };
