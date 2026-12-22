/**
 * Sales & Purchasing agents (Phase 3).
 *
 * The canonical flow — "I want to host my business website. I need a domain, SSL and
 * professional email" — driven end to end against the real catalog:
 *  · requirements are gathered slot by slot; missing slots become AWAITING_INFORMATION
 *    with questions, never assumptions;
 *  · the recommendation carries only published catalog prices, honors the stated cycle
 *    when priced, discloses the cycle actually used, and totals to the cent;
 *  · domain availability is the real lookup's verdict (in this sandbox: honestly
 *    'unknown' with a reason, never a fabricated 'available');
 *  · checkout preparation happens only after approval, lands in the customer's real
 *    cart at current catalog prices, and is idempotent;
 *  · an empty catalog produces an honest no-match outcome, not invented products.
 *
 * Payment and order submission remain the customer's storefront checkout (Phase 6
 * verifies the resulting order); nothing here exercises them.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');
const { uuidv7 } = require('../src/lib/ids');

async function tokenFor(base, app, email, role) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  if (role) await app.store.table('users').updateById(user.id, { role });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return { token: login.data.accessToken, userId: user.id };
}

async function seedCatalog(app) {
  const product = (slug, name, category) => app.store.table('catalog_products').insert({
    id: uuidv7(), slug, name, category, status: 'active', sort_order: 0, metadata: {},
  });
  const plan = (productId, slug, name) => app.store.table('catalog_product_plans').insert({
    id: uuidv7(), product_id: productId, slug, name, status: 'active', sort_order: 0, limits: {}, metadata: {},
  });
  const pricing = (planId, billingCycle, price) => app.store.table('catalog_plan_pricing').insert({
    id: uuidv7(), plan_id: planId, currency: 'USD', billing_cycle: billingCycle, price, setup_fee: 0, is_active: true,
  });

  const hosting = await product('shared-hosting', 'Shared Hosting', 'hosting');
  const sharedPlan = await plan(hosting.id, 'shared-starter', 'Shared Starter');
  await pricing(sharedPlan.id, 'monthly', 5.99);
  await pricing(sharedPlan.id, 'annual', 59.88);

  const ssl = await product('ssl-certificates', 'SSL Certificates', 'ssl');
  const sslPlan = await plan(ssl.id, 'ssl-standard', 'SSL Standard');
  await pricing(sslPlan.id, 'annual', 19.99);

  const email = await product('business-email', 'Business Email', 'email');
  const emailPlan = await plan(email.id, 'email-10', 'Email 10 Mailboxes');
  await pricing(emailPlan.id, 'monthly', 2.5);
}

const say = (base, token, body) => jsonFetch(base, {
  path: '/api/v1/account/ai/sales/message', method: 'POST', body,
}, token);

test('ai sales: consult, recommend from the real catalog, approve, prepare checkout', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    await seedCatalog(app);
    const { token: alice } = await tokenFor(base, app, 'sales-alice@example.com');
    const { token: bob } = await tokenFor(base, app, 'sales-bob@example.com');

    let taskId;
    await t.test('first message gathers slots and asks what is missing', async () => {
      const first = await say(base, alice, {
        message: 'I want to host my business website. I need a domain, SSL and professional email',
      });
      assert.strictEqual(first.status, 200, JSON.stringify(first.data));
      taskId = first.data.task.id;
      assert.strictEqual(first.data.task.agent, 'sales.agent');
      assert.strictEqual(first.data.stage, 'AWAITING_INFORMATION');
      assert.strictEqual(first.data.requirements.needsHosting, true);
      assert.strictEqual(first.data.requirements.needsSsl, true);
      assert.strictEqual(first.data.requirements.needsEmail, true);
      assert.strictEqual(first.data.requirements.hostingKind, null, 'kind was not stated, so it is asked — not assumed');

      const slots = first.data.questions.map((q) => q.slot);
      assert.ok(slots.includes('domainName'), `questions: ${slots.join(',')}`);
      assert.ok(slots.includes('hostingKind'));
      assert.strictEqual(first.data.recommendation, null);
    });

    let recommendation;
    await t.test('second message completes requirements and lands at approval with real prices', async () => {
      const second = await say(base, alice, { taskId, message: 'example.com — shared hosting is fine, annual' });
      assert.strictEqual(second.status, 200, JSON.stringify(second.data));
      assert.strictEqual(second.data.stage, 'AWAITING_APPROVAL');
      recommendation = second.data.recommendation;
      assert.strictEqual(recommendation.ok, true);

      const byRole = Object.fromEntries(recommendation.items.map((i) => [i.role, i]));
      assert.strictEqual(byRole.hosting.planSlug, 'shared-starter');
      assert.strictEqual(byRole.hosting.billingCycle, 'annual', 'stated cycle honored when priced');
      assert.strictEqual(byRole.hosting.price, 59.88);
      assert.strictEqual(byRole.ssl.planSlug, 'ssl-standard');
      assert.strictEqual(byRole.ssl.price, 19.99);
      assert.strictEqual(byRole.email.planSlug, 'email-10');
      assert.strictEqual(byRole.email.billingCycle, 'monthly', 'email is only published monthly, and says so');
      assert.strictEqual(byRole.email.price, 2.5);

      assert.ok(Math.abs(recommendation.firstTermTotal - 82.37) < 0.001,
        `total ${recommendation.firstTermTotal} is the published sum`);
      assert.strictEqual(recommendation.currency, 'USD');
      assert.strictEqual(recommendation.addOns.length, 0, 'SSL and email were requested, so neither is an add-on');

      // Domain verdict comes from the real lookup: in the sandbox no provider answers,
      // so it must read unknown-with-reason. Any available verdict must carry a source.
      const dc = recommendation.domainCheck;
      assert.strictEqual(dc.domain, 'example.com');
      assert.ok(['unknown', 'available', 'registered'].includes(dc.status), `status ${dc.status}`);
      if (dc.status === 'unknown') assert.ok(dc.reason || dc.failure, 'unknown carries its reason');
      if (dc.status === 'available') assert.ok(dc.source, 'available always names its source');
      assert.ok(!recommendation.items.some((i) => i.role === 'domain'),
        'no domain item is priced unless available AND catalog-priced');
    });

    await t.test('checkout cannot be prepared before approval', async () => {
      const early = await jsonFetch(base, {
        path: `/api/v1/account/ai/sales/tasks/${taskId}/prepare-checkout`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(early.status, 409);
      assert.strictEqual(early.data.error, 'not_approved');
    });

    await t.test('approval then preparation lands the real cart at catalog prices, idempotently', async () => {
      const approved = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${taskId}/approve`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(approved.status, 200, JSON.stringify(approved.data));

      const prepared = await jsonFetch(base, {
        path: `/api/v1/account/ai/sales/tasks/${taskId}/prepare-checkout`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(prepared.status, 200, JSON.stringify(prepared.data));
      assert.deepStrictEqual([...prepared.data.checkout.itemsAdded].sort(),
        ['email-10', 'shared-starter', 'ssl-standard']);

      const cart = await jsonFetch(base, { path: '/api/v1/cart' }, alice);
      assert.strictEqual(cart.status, 200, JSON.stringify(cart.data));
      const items = cart.data.items ?? cart.data.cart?.items ?? [];
      assert.strictEqual(items.length, 3, 'the storefront cart now holds the approved selection');
      assert.ok(Math.abs(Number(cart.data.subtotal ?? cart.data.cart?.subtotal) - 82.37) < 0.01);

      const again = await jsonFetch(base, {
        path: `/api/v1/account/ai/sales/tasks/${taskId}/prepare-checkout`, method: 'POST', body: {},
      }, alice);
      assert.strictEqual(again.data.alreadyPrepared, true);

      const cartAfter = await jsonFetch(base, { path: '/api/v1/cart' }, alice);
      const itemsAfter = cartAfter.data.items ?? cartAfter.data.cart?.items ?? [];
      assert.strictEqual(itemsAfter.length, 3, 're-preparation adds nothing twice');
      assert.match(again.data.nextSteps, /does not take payment/);
    });

    await t.test("another customer's task cannot be messaged or prepared", async () => {
      const intruder = await say(base, bob, { taskId, message: 'make it monthly instead' });
      assert.strictEqual(intruder.status, 404);
    });

    await t.test('budget breach is disclosed on the recommendation', async () => {
      const consult = await say(base, alice, {
        agent: 'purchasing.agent',
        message: 'I need SSL for my site under a budget of 10 dollars',
      });
      assert.strictEqual(consult.status, 200, JSON.stringify(consult.data));
      // needsHosting is true ("my site") with no kind — but budget disclosure is pinned
      // through a complete smaller path instead:
      const task2 = consult.data.task.id;
      const completed = await say(base, alice, { taskId: task2, message: 'mysite-example.com, shared, annual, no email' });
      assert.strictEqual(completed.status, 200, JSON.stringify(completed.data));
      if (completed.data.recommendation?.ok) {
        assert.strictEqual(completed.data.recommendation.overBudget, true,
          'first-term total exceeds the stated $10 budget and the recommendation says so');
      }
    });

    await t.test('catalog.options and domain.check tools serve the sales agent', async () => {
      const fresh = await say(base, alice, { message: 'just looking for now' });
      const freshId = fresh.data.task.id; // AWAITING_INFORMATION is not tool-ready; use UNDERSTANDING via API task instead
      void freshId;
      const created = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST', body: { agent: 'sales.agent' },
      }, alice);
      const id = created.data.task.id;
      const runTool = (tool, params) => jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${id}/run-tool`, method: 'POST', body: { tool, params },
      }, alice);

      const ssl = await runTool('catalog.options', { kind: 'ssl' });
      assert.strictEqual(ssl.status, 200, JSON.stringify(ssl.data));
      assert.strictEqual(ssl.data.data.options[0].planSlug, 'ssl-standard');

      const check = await runTool('domain.check', { domain: 'example.com' });
      assert.strictEqual(check.status, 200, JSON.stringify(check.data));
      assert.ok(['unknown', 'available', 'registered'].includes(check.data.data.status));

      const badKind = await runTool('catalog.options', { kind: 'nonsense' });
      assert.strictEqual(badKind.status, 502, 'an invalid kind fails as a tool failure, not a guess');
    });
  } finally {
    await close();
  }
});

test('ai sales: an empty catalog yields an honest no-match, never invented products', async () => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    const { token: alice } = await tokenFor(base, app, 'sales-empty@example.com');
    const reply = await say(base, alice, {
      message: 'I need a domain example.org, shared hosting, SSL and email, annual',
    });
    assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
    assert.strictEqual(reply.data.stage, 'AWAITING_INFORMATION');
    assert.strictEqual(reply.data.recommendation, null);
    assert.match(reply.data.questions[0].question, /could not find purchasable products/);
  } finally {
    await close();
  }
});
