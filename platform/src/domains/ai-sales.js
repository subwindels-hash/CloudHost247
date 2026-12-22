/**
 * Sales & Purchasing conversations (Phase 3).
 *
 * One customer surface over the Phase 2 task engine:
 *
 *   POST /api/v1/account/ai/sales/message            { taskId?, agent?, message }
 *   POST /api/v1/account/ai/sales/tasks/:id/prepare-checkout
 *
 * A message either opens a sales/purchasing task or continues one. Requirements are
 * parsed into slots (`lib/ai-sales.js`); missing slots become questions and the task
 * waits in AWAITING_INFORMATION. Complete requirements run the availability step —
 * live catalog options and a real domain lookup — and land in AWAITING_APPROVAL with
 * the recommendation stored on the task. The customer then approves or rejects through
 * the task engine's own endpoints; approval is never inferred from a chat message.
 *
 * After approval, `prepare-checkout` puts the approved selection into the customer's
 * real cart (the same cart the storefront checks out from), re-reading current catalog
 * pricing at preparation time and reporting any change. The assistant does not take
 * payment, place the order, or claim provisioning — completing checkout stays with the
 * customer in the storefront, and order verification is the Phase 6 executor's work.
 */
'use strict';

const { v } = require('../core/validate');
const { uuidv7 } = require('../lib/ids');
const { authenticate } = require('../lib/auth');
const { rateLimit, userOrIp } = require('../core/ratelimit');
const { getOrCreateCart, resolvePlan } = require('./commerce');
const {
  TRANSITIONS, canTransition, resolveAgent, applyApprovalExpiry, recordEvent, transitionTask,
  TERMINAL_STATUSES,
} = require('../lib/ai-tasks');
const {
  parseRequirements, missingQuestions, slotSummary, buildRecommendation,
} = require('../lib/ai-sales');

const name = 'ai-sales';
const SALES = '/api/v1/account/ai/sales';
const SALES_AGENTS = ['sales.agent', 'purchasing.agent'];

function publicTask(row) {
  return {
    id: row.id, agent: row.agent_slug, status: row.status,
    title: row.title ?? null, summary: row.summary ?? null, intent: row.intent ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(row.approval_expires_at ? { approvalExpiresAt: row.approval_expires_at } : {}),
    ...(row.approved_at ? { approvedAt: row.approved_at } : {}),
    ...(row.outcome ? { outcome: row.outcome } : {}),
    ...(row.failure_reason ? { failureReason: row.failure_reason } : {}),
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
      });
    }
    return current;
  }

  async function createSalesTask(ctx, auth, agent) {
    const task = await store.table('ai_agent_tasks').insert({
      id: uuidv7(), user_id: auth.id, agent_slug: agent.slug, status: 'UNDERSTANDING',
      title: 'Sales consultation', summary: null, intent: 'sales_consultation',
      idempotency_key: null, context: {},
      approval_expires_at: null, approved_at: null, outcome: null, failure_reason: null,
    });
    await recordEvent(store, task, { actor: 'customer', type: 'CREATED', summary: 'Task created.' });
    await audit(ctx, 'AI_TASK_CREATED', task.id, { agent: agent.slug, intent: 'sales_consultation', via: 'ai-sales' });
    return task;
  }

  router.post(`${SALES}/message`, async (ctx) => {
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
    const agentSlug = body.agent ?? task?.agent_slug ?? 'sales.agent';
    if (!SALES_AGENTS.includes(agentSlug)) {
      return ctx.code(400).json({ error: 'unknown_agent', message: `Unknown sales agent: ${agentSlug}` });
    }
    const agent = await resolveAgent(store, agentSlug);
    if (!agent) return ctx.code(400).json({ error: 'unknown_agent', message: `Unknown sales agent: ${agentSlug}` });
    if (!agent.enabled) {
      return ctx.code(503).json({ error: 'agent_disabled', message: 'This agent is temporarily unavailable.' });
    }
    if (task && task.agent_slug !== agentSlug) {
      return ctx.code(409).json({ error: 'agent_mismatch', message: 'This task belongs to a different agent.' });
    }

    if (!task) task = await createSalesTask(ctx, auth, agent);

    if (TERMINAL_STATUSES.includes(task.status)) {
      return ctx.code(409).json({ error: 'task_terminal', message: `This task is ${task.status} and cannot continue.` });
    }
    if (['EXECUTION', 'VERIFICATION', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED'].includes(task.status)) {
      return ctx.code(409).json({
        error: 'task_in_execution',
        message: 'This task has already been approved. Prepare checkout or follow its progress instead of sending requirements.',
      });
    }
    if (task.status === 'ESCALATED') {
      return ctx.code(409).json({
        error: 'task_escalated',
        message: 'A team member is handling this request and will continue from here.',
      });
    }
    if (task.status === 'AWAITING_APPROVAL') {
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        requirements: task.context?.requirements ?? null,
        recommendation: task.context?.recommendation ?? null,
        questions: [],
        message: 'Here is the recommendation as it stands — approve or reject it to continue, or start a new consultation for different requirements.',
      });
    }

    const requirements = parseRequirements(body.message, task.context?.requirements ?? {});
    const patch = { context: { ...(task.context ?? {}), requirements } };
    await store.table('ai_agent_tasks').updateById(task.id, patch);
    task = { ...task, ...patch };
    await recordEvent(store, task, {
      actor: 'customer', type: 'REQUIREMENTS_UPDATED', summary: slotSummary(requirements),
    });

    const questions = missingQuestions(requirements);
    if (questions.length > 0) {
      task = await advanceTo(task, 'AWAITING_INFORMATION');
      await audit(ctx, 'AI_SALES_CONVERSATION', task.id, { agent: agentSlug, stage: task.status, slot: questions[0].slot });
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        requirements,
        recommendation: null,
        questions,
      });
    }

    task = await advanceTo(task, 'AVAILABILITY_CHECK');
    const recommendation = await buildRecommendation(store, requirements);

    if (!recommendation.ok) {
      const patch2 = { context: { ...task.context, requirements, recommendation: null } };
      await store.table('ai_agent_tasks').updateById(task.id, patch2);
      task = { ...task, ...patch2 };
      task = await advanceTo(task, 'AWAITING_INFORMATION');
      await audit(ctx, 'AI_SALES_CONVERSATION', task.id, { agent: agentSlug, stage: task.status, outcome: 'no_matching_products' });
      return ctx.json({
        task: publicTask(task),
        stage: task.status,
        requirements,
        recommendation: null,
        domainCheck: recommendation.domainCheck,
        questions: [{
          slot: 'catalog',
          question: 'I could not find purchasable products matching those requirements in the current catalog. Tell me more about what you need, or browse the storefront catalog directly.',
        }],
      });
    }

    const patch3 = { context: { ...task.context, requirements, recommendation } };
    await store.table('ai_agent_tasks').updateById(task.id, patch3);
    task = { ...task, ...patch3 };
    await recordEvent(store, task, {
      actor: 'system',
      type: 'RECOMMENDATION_READY',
      summary: `Recommendation prepared: ${recommendation.items.map((i) => i.role).join(', ')} — ${recommendation.firstTermTotal} ${recommendation.currency} first term.`,
      metadata: { currency: recommendation.currency, firstTermTotal: recommendation.firstTermTotal },
    });
    task = await advanceTo(task, 'AWAITING_APPROVAL');
    await audit(ctx, 'AI_SALES_RECOMMENDATION', task.id, {
      agent: agentSlug, currency: recommendation.currency, firstTermTotal: recommendation.firstTermTotal,
    });
    return ctx.json({
      task: publicTask(task),
      stage: task.status,
      requirements,
      recommendation,
      questions: [],
    });
  });

  router.post(`${SALES}/tasks/:id/prepare-checkout`, async (ctx) => {
    const auth = await authenticate(ctx, deps);
    aiLimit(ctx);
    const task = await ownTask(auth, ctx.params.id);
    if (!task) return ctx.code(404).json({ error: 'task_not_found', message: 'Task not found.' });

    if (task.status !== 'EXECUTION') {
      return ctx.code(409).json({
        error: 'not_approved',
        message: 'Checkout can be prepared only after you approve the recommendation.',
      });
    }
    const recommendation = task.context?.recommendation;
    if (!recommendation?.items?.length) {
      return ctx.code(409).json({ error: 'no_recommendation', message: 'This task has no approved recommendation to prepare.' });
    }
    if (task.context?.checkout?.cartId) {
      return ctx.json({
        task: publicTask(task),
        alreadyPrepared: true,
        checkout: task.context.checkout,
        recommendation,
        nextSteps: 'Your cart is already prepared. Review it and complete checkout in the storefront — the assistant does not take payment.',
      });
    }

    // Resolve every plan against the CURRENT catalog first: if anything was changed or
    // withdrawn since the recommendation, nothing is added and the customer is told.
    const resolved = [];
    try {
      for (const item of recommendation.items) {
        if (!item.planSlug) continue;
        const { plan, pricing } = await resolvePlan(store, item.planSlug, item.billingCycle);
        resolved.push({ item, plan, pricing });
      }
    } catch (error) {
      return ctx.code(409).json({
        error: 'checkout_preparation_failed',
        message: 'A recommended product is no longer available at its published terms. Please review the recommendation with support before continuing.',
        detail: String(error?.message ?? error),
      });
    }
    if (resolved.length === 0) {
      return ctx.code(409).json({ error: 'no_recommendation', message: 'This task has no purchasable items to prepare.' });
    }

    const cart = await getOrCreateCart(store, auth.id, null);
    const { rows: existing } = await store.table('cart_items').find({ cart_id: cart.id });
    const added = [];
    const priceChanges = [];
    for (const { item, plan, pricing } of resolved) {
      const domain = item.role === 'domain' ? (item.domainName ?? null) : null;
      const alreadyThere = existing.some((row) => row.plan_id === plan.id
        && row.billing_cycle === item.billingCycle
        && (row.domain ?? null) === domain);
      if (alreadyThere) continue;
      await store.table('cart_items').insert({
        id: uuidv7(), cart_id: cart.id, plan_id: plan.id, quantity: 1,
        billing_cycle: item.billingCycle, currency: pricing.currency,
        unit_price: pricing.price, setup_fee: pricing.setup_fee, domain,
      });
      added.push(item.planSlug);
      if (Number(pricing.price) !== Number(item.price) || Number(pricing.setup_fee ?? 0) !== Number(item.setupFee ?? 0)) {
        priceChanges.push({
          planSlug: item.planSlug, was: item.price, now: Number(pricing.price),
          wasSetupFee: item.setupFee ?? 0, nowSetupFee: Number(pricing.setup_fee ?? 0),
        });
      }
    }

    const checkout = {
      cartId: cart.id,
      preparedAt: new Date().toISOString(),
      itemsAdded: added,
      priceChanges,
    };
    const patch = { context: { ...task.context, checkout } };
    await store.table('ai_agent_tasks').updateById(task.id, patch);
    const updated = { ...task, ...patch };
    await recordEvent(store, updated, {
      actor: 'system',
      type: 'CHECKOUT_PREPARED',
      summary: `Checkout prepared in cart: ${added.length} item(s) added from the approved recommendation.`,
      metadata: { cartId: cart.id, itemsAdded: added },
    });
    await audit(ctx, 'AI_SALES_CHECKOUT_PREPARED', updated.id, { cartId: cart.id, itemsAdded: added, priceChanges });
    return ctx.json({
      task: publicTask(updated),
      alreadyPrepared: false,
      checkout,
      recommendation,
      nextSteps: 'Review your cart and complete checkout in the storefront. The assistant does not take payment, and your order is confirmed only once checkout completes there.',
    });
  });
}

module.exports = { name, register };
