/**
 * AI safety foundation (Phase 1 of the autonomous-assistant program).
 *
 * Pins the controls the audit found decorative or missing:
 *  · canonical agent kill-switches actually gate their surfaces, and absence of the row
 *    preserves today's behavior (absence = enabled, explicit disable = off, honestly said);
 *  · agent enable/disable is admin authority, never plain staff;
 *  · the one customer mutation (open ticket) is idempotent under repetition;
 *  · AI surfaces sit under the auth rate-limit bucket keyed per user.
 *
 * The deterministic engines themselves (no invented figures, tenant isolation) are pinned by
 * ai-copilot.test.js; this suite pins the switches around them.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');

async function tokenFor(base, app, email, role) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  if (role) await app.store.table('users').updateById(user.id, { role });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return { token: login.data.accessToken, userId: user.id };
}

const tell = (base, token, message) => jsonFetch(base, {
  path: '/api/v1/account/ai/assistant', method: 'POST', body: { message },
}, token);
const ask = (base, token, prompt) => jsonFetch(base, {
  path: '/api/v1/admin/ai/copilot', method: 'POST', body: { prompt },
}, token);

async function setAgentEnabled(base, token, slug, enabled) {
  const created = await jsonFetch(base, {
    path: '/api/v1/admin/ai/agents', method: 'POST', body: { name: slug, slug },
  }, token);
  const agentId = created.data.agent.id;
  const toggled = await jsonFetch(base, {
    path: `/api/v1/admin/ai/agents/${agentId}/enabled`, method: 'POST', body: { enabled },
  }, token);
  return { agentId, toggled };
}

test('ai safety: kill switches gate their surfaces, absence preserves behavior', async (t) => {
  const { base, app, close } = await startServer({});
  try {
    const { token: admin } = await tokenFor(base, app, 'safety-admin@example.com', 'admin');
    const { token: staff } = await tokenFor(base, app, 'safety-staff@example.com', 'staff');
    const { token: customer, userId: customerId } = await tokenFor(base, app, 'safety-customer@example.com');

    await t.test('with no canonical agent rows, every surface behaves as today', async () => {
      const answer = await tell(base, customer, 'my invoices');
      assert.notStrictEqual(answer.data.intent, 'customer.assistant_unavailable');

      const copilot = await ask(base, staff, 'revenue summary');
      assert.notStrictEqual(copilot.data.intent, 'admin.copilot_unavailable');
    });

    let customerAgentId;
    await t.test('disabling assistant.customer turns the customer assistant off, honestly', async () => {
      const created = await jsonFetch(base, {
        path: '/api/v1/admin/ai/agents', method: 'POST', body: { name: 'Customer Assistant', slug: 'assistant.customer' },
      }, admin);
      assert.strictEqual(created.status, 201, JSON.stringify(created.data));
      customerAgentId = created.data.agent.id;

      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${customerAgentId}/enabled`, method: 'POST', body: { enabled: false },
      }, admin);

      const answer = await tell(base, customer, 'my invoices');
      assert.strictEqual(answer.status, 200);
      assert.strictEqual(answer.data.intent, 'customer.assistant_unavailable');
      assert.match(answer.data.reply, /temporarily unavailable/);
      assert.ok(!/INV-/.test(answer.data.reply), 'no account data leaks through the off-switch reply');

      const { rows } = await app.store.table('ai_registry').find({ kind: 'event' });
      assert.ok(rows.some((r) => r.metadata?.intent === 'customer.assistant_unavailable'), 'the refusal is recorded');

      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${customerAgentId}/enabled`, method: 'POST', body: { enabled: true },
      }, admin);
      const back = await tell(base, customer, 'my invoices');
      assert.notStrictEqual(back.data.intent, 'customer.assistant_unavailable', 're-enabling restores the surface');
    });

    await t.test('agent enable/disable is admin authority, never plain staff', async () => {
      const asStaffAttempt = await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${customerAgentId}/enabled`, method: 'POST', body: { enabled: false },
      }, staff);
      assert.strictEqual(asStaffAttempt.status, 403);

      const asCustomerAttempt = await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${customerAgentId}/enabled`, method: 'POST', body: { enabled: false },
      }, customer);
      assert.strictEqual(asCustomerAttempt.status, 403);
    });

    await t.test('disabling copilot.admin turns the staff copilot off without figures', async () => {
      const { agentId } = await setAgentEnabled(base, admin, 'copilot.admin', false);
      const answer = await ask(base, staff, 'revenue summary');
      assert.strictEqual(answer.data.intent, 'admin.copilot_unavailable');
      assert.ok(!/\d{2,}/.test(answer.data.reply), 'the off-reply carries no figures at all');

      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${agentId}/enabled`, method: 'POST', body: { enabled: true },
      }, admin);
    });

    await t.test('disabling support.auto-answer hands conversations to the human queue', async () => {
      const { agentId } = await setAgentEnabled(base, admin, 'support.auto-answer', false);

      const conv = await jsonFetch(base, {
        path: '/api/v1/ai-support/conversations', method: 'POST', body: { subject: 'SSL question' },
      }, customer);
      assert.strictEqual(conv.status, 201, JSON.stringify(conv.data));

      const sent = await jsonFetch(base, {
        path: `/api/v1/ai-support/conversations/${conv.data.conversation.id}/messages`, method: 'POST',
        body: { content: 'How do I renew my SSL certificate?' },
      }, customer);
      assert.strictEqual(sent.status, 201, JSON.stringify(sent.data));
      assert.strictEqual(sent.data.humanActive, true);
      assert.strictEqual(sent.data.assistantUnavailable, true, 'the widget is told why no assistant answered');
      assert.ok(!sent.data.reply, 'no assistant reply is invented while the surface is off');

      const stored = await app.store.table('ai_support_conversations').findById(conv.data.conversation.id);
      assert.strictEqual(stored.status, 'WAITING_FOR_HUMAN');

      await jsonFetch(base, {
        path: `/api/v1/admin/ai/agents/${agentId}/enabled`, method: 'POST', body: { enabled: true },
      }, admin);

      const conv2 = await jsonFetch(base, {
        path: '/api/v1/ai-support/conversations', method: 'POST', body: { subject: 'Human please' },
      }, customer);
      const sent2 = await jsonFetch(base, {
        path: `/api/v1/ai-support/conversations/${conv2.data.conversation.id}/messages`, method: 'POST',
        body: { content: 'Please connect me to a human' },
      }, customer);
      assert.strictEqual(sent2.data.decision?.kind, 'ESCALATE', 'with the switch back on, the assistant decides again');
    });

    await t.test('repeated ticket requests are idempotent', async () => {
      const message = 'open ticket: cannot reach my VPS after reboot';
      const first = await tell(base, customer, message);
      assert.match(first.data.reply, /ticket is open \(reference (TCK-[\w-]+)\)/);
      const reference = first.data.reply.match(/reference (TCK-[\w-]+)/)[1];

      const second = await tell(base, customer, message);
      assert.match(second.data.reply, /already open/);
      assert.ok(second.data.reply.includes(reference), 'the same reference comes back');

      const { rows } = await app.store.table('support_tickets').find({ user_id: customerId });
      const mine = rows.filter((r) => r.subject.startsWith('cannot reach my VPS'));
      assert.strictEqual(mine.length, 1, 'exactly one ticket exists for the repeated request');
    });
  } finally {
    await close();
  }
});

test('ai safety: conversational surfaces sit under the auth rate-limit bucket', async () => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '3' });
  try {
    const { token: customer } = await tokenFor(base, app, 'safety-limited@example.com');

    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      statuses.push((await tell(base, customer, 'my invoices')).status);
    }
    assert.deepStrictEqual(statuses, [200, 200, 200, 429], 'the fourth rapid ask is rate-limited');
  } finally {
    await close();
  }
});
