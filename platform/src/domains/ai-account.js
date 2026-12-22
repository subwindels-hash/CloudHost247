/**
 * Account intelligence conversations (Phase 4).
 *
 *   POST /api/v1/account/ai/account/message   { taskId?, message }
 *
 * One resumable `account.agent` task per consultation. Each message is classified
 * deterministically (`lib/ai-account.js`) to a single allowlisted read tool, executed
 * through the task engine's tool boundary (`runAgentTool`) with the caller's identity
 * server-derived — the data layer scopes every read to the authenticated user, so
 * another customer's rows are unreachable by construction, and a question the agent
 * cannot answer from rows gets the capabilities list instead of a guess.
 *
 * Answers are composed only from tool results. Empty checks render as honest empties
 * with their window stated; a missing payment failure reason renders as "no reason
 * recorded". The consultation concludes (COMPLETED from INFORMATION_GATHERING — the
 * one edge read-only consultation tasks may take) when the customer says thanks/done.
 *
 * The support widget's escalation policy still owns anything beyond reads: this agent
 * never changes account state, never opens tickets on a customer's behalf from chat
 * prose, and never discusses another customer's data.
 */
'use strict';

const { v } = require('../core/validate');
const { uuidv7 } = require('../lib/ids');
const { authenticate } = require('../lib/auth');
const { rateLimit, userOrIp } = require('../core/ratelimit');
const {
  TRANSITIONS, canTransition, resolveAgent, applyApprovalExpiry, recordEvent,
  transitionTask, runAgentTool, TERMINAL_STATUSES,
} = require('../lib/ai-tasks');
const { classifyAccountIntent, composeAnswer, CAPABILITIES } = require('../lib/ai-account');

const name = 'ai-account';
const ACCOUNT = '/api/v1/account/ai/account';
const AGENT_SLUG = 'account.agent';
const CHECK_DAYS = 30;

function publicTask(row) {
  return {
    id: row.id, agent: row.agent_slug, status: row.status,
    title: row.title ?? null, summary: row.summary ?? null, intent: row.intent ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.approval_expires_at ? { approvalExpiresAt: row.approval_expires_at } : {}),
    ...(row.approved_at ? { approvedAt: row.approved_at } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
    ...(row.context?.recommendation ? { recommendation: row.context.recommendation } : {}),
    ...(row.context?.order ? { order: row.context.order } : {}),
    ...(row.context?.ticketReference ? { ticketReference: row.context.ticketReference } : {}),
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

  async function ownTask(auth, id) {
    const row = await store.table('ai_agent_tasks').findOne({ id });
    if (!row || row.user_id !== auth.id) return null;
    return applyApprovalExpiry(store, row);
  }

  /** Walk a validated path to `target` (EXECUTION is never a conversation target). */
  async function advanceTo(task, target) {
    let current = task;
    if (current.status === target) return current;
    const visited = new Set([current.status]);
    const queue = [[current.status, []]];
    let path = null;
    while (queue.length && !path) {
      const [status, steps] = queue.shift();
      for (const next of (TRANSITIONS[status] ?? []).filter((s) => s !== 'EXECUTION')) {
        if (next === target) { path = [...steps, next]; break; }
        if (!visited.has(next)) { visited.add(next); queue.push([next, [...steps, next]]); }
      }
    }
    if (!path) return current;
    for (const to of path) {
      if (!canTransition(current.status, to)) break;
      current = await transitionTask(store, current, to, {
        actor: 'customer', approvalTtlMinutes: approvalTtlMinutes(),
        ...(to === 'COMPLETED' ? { note: 'Consultation concluded by the customer.' } : {}),
      });
    }
    return current;
  }

  async function createAccountTask(ctx, auth) {
    const task = await store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: auth.id, agent_slug: AGENT_SLUG, status: 'UNDERSTANDING',
      title: 'Account consultation', summary: null, intent: 'account_consultation',
      idempotency_key: null, context: {},
      approval_expires_at: null, approved_at: null, outcome: null, failure_reason: null,
    });
    await recordEvent(store, task, { actor: 'customer', type: 'CREATED', summary: 'Task created.' });
    await audit(ctx, 'AI_TASK_CREATED', task.id, { agent: AGENT_SLUG, intent: 'account_consultation', via: 'ai-account' });
    return task;
  }

  router.post(`${ACCOUNT}/message`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({
      taskId: v.string().trim().max(80).optional(),
      message: v.string().trim().min(1).max(2000),
    }));
    aiLimit(ctx);

    const agent = await resolveAgent(store, AGENT_SLUG);
    if (!agent || !agent.enabled) {
      return ctx.code(503).json({ error: 'agent_disabled', message: 'The account assistant is temporarily unavailable.' });
    }

    let task = null;
    if (body.taskId) {
      task = await ownTask(auth, body.taskId);
      if (!task) return ctx.code(404).json({ error: 'task_not_found', message: 'Task not found.' });
      if (task.agent_slug !== AGENT_SLUG) {
        return ctx.code(409).json({ error: 'agent_mismatch', message: 'This task belongs to a different agent.' });
      }
    }
    if (!task) task = await createAccountTask(ctx, auth);

    if (TERMINAL_STATUSES.includes(task.status)) {
      return ctx.code(409).json({ error: 'task_terminal', message: `This consultation is ${task.status}. Start a new one any time.` });
    }
    if (task.status === 'ESCALATED') {
      return ctx.code(409).json({
        error: 'task_escalated',
        message: 'A team member is handling this request and will continue from here.',
      });
    }
    if (!['UNDERSTANDING', 'INFORMATION_GATHERING', 'AWAITING_INFORMATION'].includes(task.status)) {
      return ctx.code(409).json({ error: 'task_not_conversational', message: 'This task is not in a conversational state.' });
    }

    const classified = classifyAccountIntent(body.message);

    if (classified.kind === 'done') {
      task = await advanceTo(task, 'INFORMATION_GATHERING');
      task = await advanceTo(task, 'COMPLETED');
      await audit(ctx, 'AI_ACCOUNT_CONVERSATION', task.id, { outcome: 'completed' });
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        message: 'Thanks — this consultation is complete. You can review it any time under your AI tasks.',
      });
    }

    task = await advanceTo(task, 'INFORMATION_GATHERING');

    if (classified.kind === 'greeting' || classified.kind === 'unknown') {
      await recordEvent(store, task, {
        actor: 'customer', type: 'NOTE',
        summary: classified.kind === 'greeting' ? 'Customer greeted the account agent.' : 'Question outside the account agent’s checks.',
      });
      await audit(ctx, 'AI_ACCOUNT_CONVERSATION', task.id, { outcome: classified.kind });
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        intent: null,
        answer: null,
        capabilities: CAPABILITIES,
        message: classified.kind === 'greeting'
          ? 'Hello! I can check your own account information. Ask me about any of these:'
          : 'I can only answer from your account records, and I have no check for that. Here is what I can look up:',
      });
    }

    const result = await runAgentTool(store, {
      agent, task, userId: auth.id, toolSlug: classified.tool,
      params: { days: CHECK_DAYS, limit: 5 },
    });
    await audit(ctx, 'AI_TASK_TOOL_RUN', task.id, { tool: classified.tool, outcome: result.ok ? 'executed' : result.code });
    if (!result.ok) {
      await audit(ctx, 'AI_ACCOUNT_CONVERSATION', task.id, { intent: classified.intent, outcome: 'tool_failed' });
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        intent: classified.intent,
        toolError: result.code,
        answer: null,
        message: 'I tried to check that in your account records, but the lookup failed just now. Nothing was changed; please try again in a moment, or contact support if it persists.',
      });
    }

    const answer = composeAnswer(classified.intent, result.data, { days: CHECK_DAYS });
    await recordEvent(store, task, {
      actor: 'system', type: 'ANSWERED', summary: answer.headline,
      metadata: { intent: classified.intent, tool: classified.tool },
    });
    const patch = {
      context: {
        ...(task.context ?? {}),
        lastIntent: classified.intent,
        lastAnsweredAt: new Date().toISOString(),
      },
    };
    await store.table('ai_agent_tasks').updateById(task.id, patch);
    task = { ...task, ...patch };
    await audit(ctx, 'AI_ACCOUNT_CONVERSATION', task.id, { intent: classified.intent, outcome: 'answered' });
    return ctx.json({
      task: publicTask(task),
      stage: task.status,
      intent: classified.intent,
      answer,
      capabilities: CAPABILITIES,
    });
  });
}

module.exports = { name, register };
