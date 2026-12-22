/**
 * Technical & customer support conversations (Phase 5).
 *
 *   POST /api/v1/account/ai/techsupport/message   { taskId?, agent?, message }
 *
 * `technical-support.agent` diagnoses from the customer's own rows (service statuses,
 * stuck/failed deployments, owned-zone DNS records, reviewed knowledge) and
 * `customer-support.agent` reports the customer's own ticket statuses — both through
 * the task engine's allowlisted, owner-scoped read tools. Neither agent can change
 * anything: no write tool exists on either allowlist.
 *
 * Escalation is the terminal action and it is real: a support ticket is created in the
 * existing queue (department/priority from the agent and the customer's words), the
 * checks already performed are attached from the task's event history so the human
 * never starts cold, an available agent is assigned via the same availability the
 * support widget uses (and notified), and the task moves to ESCALATED. The reply says
 * "assigned" only when someone actually was assigned.
 */
'use strict';

const { v } = require('../core/validate');
const { uuidv7 } = require('../lib/ids');
const { authenticate } = require('../lib/auth');
const { rateLimit, userOrIp } = require('../core/ratelimit');
const { supportAvailability } = require('../lib/support-operator');
const {
  TRANSITIONS, canTransition, resolveAgent, applyApprovalExpiry, recordEvent,
  transitionTask, runAgentTool, listEvents, TERMINAL_STATUSES,
} = require('../lib/ai-tasks');
const {
  TECH_CAPABILITIES, CUSTOMER_CAPABILITIES, classifySupportIntent, composeTechAnswer,
} = require('../lib/ai-techsupport');

const name = 'ai-techsupport';
const BASE = '/api/v1/account/ai/techsupport';
const SUPPORT_AGENTS = ['technical-support.agent', 'customer-support.agent'];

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
  const capabilitiesFor = (slug) => (slug === 'customer-support.agent' ? CUSTOMER_CAPABILITIES : TECH_CAPABILITIES);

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

  async function createSupportTask(ctx, auth, agentSlug) {
    const task = await store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: auth.id, agent_slug: agentSlug, status: 'UNDERSTANDING',
      title: agentSlug === 'technical-support.agent' ? 'Technical support consultation' : 'Support consultation',
      summary: null, intent: 'support_consultation',
      idempotency_key: null, context: {},
      approval_expires_at: null, approved_at: null, outcome: null, failure_reason: null,
    });
    await recordEvent(store, task, { actor: 'customer', type: 'CREATED', summary: 'Task created.' });
    await audit(ctx, 'AI_TASK_CREATED', task.id, { agent: agentSlug, intent: 'support_consultation', via: 'ai-techsupport' });
    return task;
  }

  /** Create the real ticket with the diagnostic history attached, then ESCALATED. */
  async function escalateNow(ctx, auth, task, agentSlug, customerMessage) {
    const events = await listEvents(store, task.id);
    const diagLines = [];
    for (const e of events) {
      if (e.type === 'ANSWERED') {
        diagLines.push(`- ${e.summary}`);
        for (const line of (e.metadata?.lines ?? [])) diagLines.push(`  ${line}`);
      } else if (e.type === 'TOOL_RUN') {
        diagLines.push(`- ${e.summary}`);
      }
    }
    const cappedDiagLines = diagLines.slice(-24);
    const availability = await supportAvailability(store);
    const assignedTo = availability.availableAgentIds[0] ?? null;
    const high = /down|outage|urgent|unreachable|offline|not loading/.test(customerMessage.toLowerCase());
    const department = agentSlug === 'technical-support.agent' ? 'technical' : 'general';
    const reference = `TCK-${String(Date.now()).slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;
    const subject = `${agentSlug === 'technical-support.agent' ? 'Technical support' : 'Support'} escalation${task.context?.lastIntent ? `: ${String(task.context.lastIntent).replaceAll('_', ' ')}` : ''}`.slice(0, 200);

    const ticket = await store.table('support_tickets').insert({
      id: uuidv7(), reference, user_id: auth.id, subject, department,
      priority: high ? 'high' : 'normal', status: 'open', assigned_to: assignedTo,
    });
    const body = [
      `Escalated from the CloudHost247 ${agentSlug === 'technical-support.agent' ? 'technical support' : 'customer support'} assistant.`,
      '',
      `Customer said: ${customerMessage.slice(0, 500)}`,
      '',
      ...(cappedDiagLines.length ? ['Checks performed before escalation:', ...cappedDiagLines, ''] : []),
      `AI task reference: ${task.id}`,
    ].join('\n');
    await store.table('support_ticket_messages').insert({
      id: uuidv7(), ticket_id: ticket.id, author_id: auth.id, author_role: 'customer', body,
    });
    await store.table('support_tickets').updateById(ticket.id, { last_reply_at: new Date().toISOString() });
    if (assignedTo) {
      await store.table('notifications').insert({
        id: uuidv7(), user_id: assignedTo, title: 'New AI support escalation',
        body: `A support conversation was escalated to you (${reference}).`,
      });
    }

    const patch = {
      context: {
        ...(task.context ?? {}),
        ticketId: ticket.id, ticketReference: reference, assigned: Boolean(assignedTo),
      },
    };
    await store.table('ai_agent_tasks').updateById(task.id, patch);
    task = { ...task, ...patch };
    task = await transitionTask(store, task, 'ESCALATED', {
      actor: 'customer', note: `Escalated to support ticket ${reference}.`, approvalTtlMinutes: approvalTtlMinutes(),
    });
    await audit(ctx, 'AI_TECHSUPPORT_ESCALATED', task.id, {
      ticketId: ticket.id, reference, assigned: Boolean(assignedTo), priority: high ? 'high' : 'normal', department,
    });
    return ctx.json({
      task: publicTask(task),
      stage: task.status,
      escalated: true,
      ticket: { id: ticket.id, reference, assigned: Boolean(assignedTo) },
      message: assignedTo
        ? `I have opened support ticket ${reference} and a representative has been assigned — they can see the checks performed above, so you do not need to repeat anything.`
        : `I have opened support ticket ${reference} and left it in the support queue. The team will follow up from there; the checks performed are attached.`,
    });
  }

  router.post(`${BASE}/message`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    const body = await ctx.validate(v.object({
      taskId: v.string().trim().max(80).optional(),
      agent: v.string().trim().max(80).optional(),
      message: v.string().trim().min(1).max(2000),
    }));
    aiLimit(ctx);

    let task = null;
    if (body.taskId) {
      task = await ownTask(auth, body.taskId);
      if (!task) return ctx.code(404).json({ error: 'task_not_found', message: 'Task not found.' });
    }
    const agentSlug = body.agent ?? task?.agent_slug ?? 'technical-support.agent';
    if (!SUPPORT_AGENTS.includes(agentSlug)) {
      return ctx.code(400).json({ error: 'unknown_agent', message: `Unknown support agent: ${agentSlug}` });
    }
    const agent = await resolveAgent(store, agentSlug);
    if (!agent || !agent.enabled) {
      return ctx.code(503).json({ error: 'agent_disabled', message: 'This support agent is temporarily unavailable.' });
    }
    if (task && task.agent_slug !== agentSlug) {
      return ctx.code(409).json({ error: 'agent_mismatch', message: 'This task belongs to a different agent.' });
    }
    if (!task) task = await createSupportTask(ctx, auth, agentSlug);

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

    const classified = classifySupportIntent(body.message, agentSlug);

    if (classified.kind === 'done') {
      task = await advanceTo(task, 'INFORMATION_GATHERING');
      task = await advanceTo(task, 'COMPLETED');
      await audit(ctx, 'AI_TECHSUPPORT_CONVERSATION', task.id, { agent: agentSlug, outcome: 'completed' });
      return ctx.json({
        task: publicTask(task), stage: task.status,
        message: 'Thanks — this consultation is complete. The checks performed stay on the task record.',
      });
    }

    if (classified.kind === 'escalate') {
      return escalateNow(ctx, auth, task, agentSlug, body.message);
    }

    if (classified.kind === 'escalate_weak') {
      const priorRuns = (await listEvents(store, task.id)).filter((e) => e.type === 'TOOL_RUN').length;
      if (priorRuns >= 1) return escalateNow(ctx, auth, task, agentSlug, body.message);
      // Nothing checked yet: diagnose first. The next "still not working" escalates.
      classified.kind = 'intent';
      classified.intent = agentSlug === 'customer-support.agent' ? 'tickets_mine' : 'service_status';
      classified.tool = agentSlug === 'customer-support.agent' ? 'support.tickets.mine' : 'support.service.status';
    }

    task = await advanceTo(task, 'INFORMATION_GATHERING');

    if (classified.kind === 'greeting' || classified.kind === 'unknown' || classified.kind === 'wrong_agent') {
      await recordEvent(store, task, {
        actor: 'customer', type: 'NOTE',
        summary: classified.kind === 'greeting' ? 'Customer greeted the support agent.' : 'Question outside this agent’s checks.',
      });
      await audit(ctx, 'AI_TECHSUPPORT_CONVERSATION', task.id, { agent: agentSlug, outcome: classified.kind });
      const message = classified.kind === 'greeting'
        ? 'Hello! I can run checks on your own account and services. Ask me about any of these:'
        : classified.kind === 'wrong_agent'
          ? 'That check belongs to the other support agent. Please start a new consultation with it, or ask me about:'
          : 'I can only answer from your account records and reviewed guidance, and I have no check for that. Here is what I can do:';
      return ctx.json({
        task: publicTask(task), stage: task.status, intent: null, answer: null,
        capabilities: capabilitiesFor(agentSlug), message,
      });
    }

    // classified.kind === 'intent'
    if (classified.intent === 'dns_records' && !classified.params?.domain) {
      await recordEvent(store, task, {
        actor: 'customer', type: 'NOTE', summary: 'Customer asked about DNS records without naming a domain.',
      });
      return ctx.json({
        task: publicTask(task), stage: task.status, intent: 'dns_records', answer: null,
        message: 'Which domain should I check? Give me the full name, for example example.com.',
      });
    }

    const params = classified.tool === 'knowledge.search'
      ? { query: classified.params?.query ?? String(body.message).slice(0, 200), limit: 3 }
      : classified.tool === 'support.dns.records'
        ? { domain: classified.params?.domain ?? '' }
        : {};
    const result = await runAgentTool(store, {
      agent, task, userId: auth.id, toolSlug: classified.tool, params,
    });
    await audit(ctx, 'AI_TASK_TOOL_RUN', task.id, { tool: classified.tool, outcome: result.ok ? 'executed' : result.code });
    if (!result.ok) {
      await audit(ctx, 'AI_TECHSUPPORT_CONVERSATION', task.id, { agent: agentSlug, intent: classified.intent, outcome: 'tool_failed' });
      return ctx.json({
        task: publicTask(task), stage: task.status, intent: classified.intent, toolError: result.code, answer: null,
        message: 'I tried to check that, but the lookup failed just now. Nothing was changed; please try again in a moment, or ask me to open a ticket.',
      });
    }

    const answer = composeTechAnswer(classified.intent, result.data);
    await recordEvent(store, task, {
      actor: 'system', type: 'ANSWERED', summary: answer.headline,
      // The answer lines (the customer's own check results) ride along so an escalation
      // can attach exactly what was found — capped, concise, no raw payloads.
      metadata: { intent: classified.intent, tool: classified.tool, lines: answer.lines.slice(0, 6) },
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
    await audit(ctx, 'AI_TECHSUPPORT_CONVERSATION', task.id, { agent: agentSlug, intent: classified.intent, outcome: 'answered' });
    return ctx.json({
      task: publicTask(task), stage: task.status, intent: classified.intent, answer,
      capabilities: capabilitiesFor(agentSlug),
    });
  });
}

module.exports = { name, register };
