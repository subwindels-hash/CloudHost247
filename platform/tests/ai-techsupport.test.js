/**
 * Technical & customer support automation (Phase 5).
 *
 *  · The technical agent diagnoses from the customer's own rows: service statuses
 *    verbatim, stuck/failed deployments with recorded errors, DNS records of zones the
 *    customer owns, reviewed knowledge matched to the symptom.
 *  · Classification order matters: "still not working" diagnoses first and escalates
 *    only after a check has run; explicit ticket requests escalate immediately.
 *  · Escalation creates a real ticket in the existing queue with the diagnostic
 *    history attached, assigns an available agent when one exists (and says so only
 *    then), moves the task to ESCALATED, and cannot be repeated from the same task.
 *  · The customer-support agent answers ticket status for the caller's own tickets
 *    and refuses diagnostics routing with a direction, not a guess.
 *  · No write tool exists on either allowlist: nothing here can restart, redeploy or
 *    edit DNS.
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

const say = (base, token, body) => jsonFetch(base, {
  path: '/api/v1/account/ai/techsupport/message', method: 'POST', body,
}, token);

const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

async function seed(app, { aliceId, bobId, staffId }) {
  const now = new Date().toISOString();

  await app.store.table('support_agent_presence').insert({
    id: uuidv7(), user_id: staffId, status: 'ONLINE', capacity: 3,
  });

  await app.store.table('customer_services').insert({
    id: uuidv7(), user_id: aliceId, label: 'Main Website', package: 'Shared Starter',
    domain: 'example.com', hostname: 'srv1', status: 'active', created_at: now,
  });
  await app.store.table('customer_services').insert({
    id: uuidv7(), user_id: aliceId, label: 'Old VPS', package: 'VPS Basic',
    domain: 'old.example.com', hostname: null, status: 'suspended', created_at: now,
  });
  await app.store.table('customer_services').insert({
    id: uuidv7(), user_id: bobId, label: 'Bob Secret Service', package: 'Secret',
    domain: 'bob-secret.com', hostname: null, status: 'active', created_at: now,
  });

  await app.store.table('deployments').insert({
    id: uuidv7(), ref: 'DEP-FAIL', user_id: aliceId, action: 'provision', status: 'failed',
    error_code: 'UPSTREAM_TIMEOUT', error_message: 'provider timed out', attempts: 3,
    created_at: minsAgo(200), completed_at: minsAgo(120), updated_at: minsAgo(120),
  });
  await app.store.table('deployments').insert({
    id: uuidv7(), ref: 'DEP-STUCK', user_id: aliceId, action: 'deploy', status: 'running',
    attempts: 2, created_at: minsAgo(180), updated_at: minsAgo(180),
  });
  await app.store.table('deployments').insert({
    id: uuidv7(), ref: 'DEP-BOB', user_id: bobId, action: 'provision', status: 'failed',
    error_code: 'BOB_SECRET_ERR', error_message: 'bob secret failure', attempts: 1,
    created_at: minsAgo(60), completed_at: minsAgo(30), updated_at: minsAgo(30),
  });

  const zone = await app.store.table('dns_zones').insert({
    id: uuidv7(), user_id: aliceId, domain: 'example.com', provider: 'internal', status: 'active',
  });
  await app.store.table('dns_records').insert({
    id: uuidv7(), zone_id: zone.id, type: 'A', name: 'example.com', content: '203.0.113.10', ttl: 3600, created_at: now,
  });
  await app.store.table('dns_records').insert({
    id: uuidv7(), zone_id: zone.id, type: 'MX', name: 'example.com', content: 'mail.example.com', ttl: 3600, priority: 10, created_at: now,
  });
  const bobZone = await app.store.table('dns_zones').insert({
    id: uuidv7(), user_id: bobId, domain: 'bob-secret.com', provider: 'internal', status: 'active',
  });
  await app.store.table('dns_records').insert({
    id: uuidv7(), zone_id: bobZone.id, type: 'A', name: 'bob-secret.com', content: '198.51.100.99', ttl: 300, created_at: now,
  });

  await app.store.table('ai_support_knowledge').insert({
    id: uuidv7(), title: 'Website shows a 503 error',
    body: 'A 503 error means the upstream server did not respond. Check that the origin server is running, then review recent deployments.',
  });
}

test('ai techsupport: diagnose from own rows, escalate with history attached', async (t) => {
  const { base, app, close } = await startServer({ RATE_LIMIT_AUTH_MAX: '1000' });
  try {
    const { token: alice, userId: aliceId } = await tokenFor(base, app, 'tech-alice@example.com');
    const { userId: bobId, token: bob } = await tokenFor(base, app, 'tech-bob@example.com');
    const { userId: staffId } = await tokenFor(base, app, 'tech-staff@example.com', 'staff');
    await seed(app, { aliceId, bobId, staffId });

    let taskId;
    let ticketReference;
    await t.test('symptom message runs the service-status check, verbatim statuses', async () => {
      const reply = await say(base, alice, { message: 'my website is down' });
      assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
      taskId = reply.data.task.id;
      assert.strictEqual(reply.data.intent, 'service_status');
      const joined = reply.data.answer.lines.join('\n');
      assert.ok(joined.includes('Main Website') && joined.includes('status: active'));
      assert.ok(joined.includes('Old VPS') && joined.includes('status: suspended'), 'suspension reported as recorded, not explained away');
      assert.ok(!joined.includes('Bob Secret Service'), "another customer's service never surfaces");
    });

    await t.test('how-to goes to reviewed knowledge', async () => {
      const reply = await say(base, alice, { taskId, message: 'how do I fix a 503 error on my website?' });
      assert.strictEqual(reply.data.intent, 'knowledge');
      assert.ok(reply.data.answer.lines.join(' ').includes('503'), 'the seeded reviewed entry is quoted');
    });

    await t.test('deployment check reports stuck and failed with recorded errors, scoped', async () => {
      const reply = await say(base, alice, { taskId, message: 'is my deployment stuck?' });
      assert.strictEqual(reply.data.intent, 'deployments');
      const joined = reply.data.answer.lines.join('\n');
      assert.ok(joined.includes('DEP-STUCK'), joined);
      assert.ok(joined.includes('UPSTREAM_TIMEOUT'), 'recorded error code verbatim');
      assert.ok(!joined.includes('BOB_SECRET_ERR'), "another customer's failure never surfaces");
    });

    await t.test('DNS records come from the caller\'s own zone only', async () => {
      const reply = await say(base, alice, { taskId, message: 'show me the DNS records for example.com' });
      assert.strictEqual(reply.data.intent, 'dns_records');
      const joined = reply.data.answer.lines.join('\n');
      assert.ok(joined.includes('203.0.113.10'), joined);
      assert.ok(joined.includes('MX'), 'priority record listed');

      const foreign = await say(base, alice, { message: 'show me the DNS records for bob-secret.com' });
      assert.match(foreign.data.answer.headline, /no DNS zone/i);
      assert.ok(!foreign.data.answer.lines.join(' ').includes('198.51.100.99'), "another customer's zone does not resolve");
    });

    await t.test('explicit ticket request escalates with diagnostics attached and assignment', async () => {
      const reply = await say(base, alice, { taskId, message: 'please open a ticket, my site is down and still not working' });
      assert.strictEqual(reply.status, 200, JSON.stringify(reply.data));
      assert.strictEqual(reply.data.stage, 'ESCALATED');
      assert.strictEqual(reply.data.escalated, true);
      ticketReference = reply.data.ticket.reference;
      assert.match(ticketReference, /^TCK-/);
      assert.strictEqual(reply.data.ticket.assigned, true, 'an ONLINE agent was available and assigned');
      assert.match(reply.data.message, /representative has been assigned/);

      const ticket = await app.store.table('support_tickets').findOne({ reference: ticketReference });
      assert.ok(ticket, 'a real ticket row exists');
      assert.strictEqual(ticket.user_id, aliceId);
      assert.strictEqual(ticket.department, 'technical');
      assert.strictEqual(ticket.priority, 'high', '"down" in the escalating message sets high priority');
      assert.strictEqual(ticket.assigned_to, staffId);

      const { rows } = await app.store.table('support_ticket_messages').find({ ticket_id: ticket.id });
      assert.strictEqual(rows.length, 1);
      assert.ok(rows[0].body.includes('UPSTREAM_TIMEOUT'), 'the diagnostic history rode along into the ticket');
      assert.ok(rows[0].body.includes('Customer said:'));

      const again = await say(base, alice, { taskId, message: 'any update?' });
      assert.strictEqual(again.status, 409);
      assert.strictEqual(again.data.error, 'task_escalated', 'an escalated task cannot mint a second ticket');
    });

    await t.test('"still not working" diagnoses first, escalates after a check has run', async () => {
      const first = await say(base, alice, { message: 'my site is still not working' });
      assert.strictEqual(first.data.intent, 'service_status', 'no check yet — diagnose, do not escalate blindly');
      assert.strictEqual(first.data.stage, 'INFORMATION_GATHERING');

      const second = await say(base, alice, { taskId: first.data.task.id, message: "it's still not working" });
      assert.strictEqual(second.data.stage, 'ESCALATED', 'a check has run, so the weak form now escalates');
      assert.strictEqual(second.data.escalated, true);
    });

    await t.test('customer-support agent answers ticket status, refuses diagnostics routing', async () => {
      const mine = await say(base, alice, { agent: 'customer-support.agent', message: 'where is my ticket?' });
      assert.strictEqual(mine.status, 200, JSON.stringify(mine.data));
      assert.strictEqual(mine.data.intent, 'tickets_mine');
      assert.ok(mine.data.answer.lines.join(' ').includes(ticketReference), 'the escalated ticket is visible to its owner');

      const bobMine = await say(base, bob, { agent: 'customer-support.agent', message: 'where is my ticket?' });
      assert.match(bobMine.data.answer.headline, /no support tickets/i, "bob sees none of alice's tickets");

      const wrong = await say(base, alice, { agent: 'customer-support.agent', message: 'my website is down' });
      assert.strictEqual(wrong.data.answer, null);
      assert.match(wrong.data.message, /other support agent/);
    });

    await t.test('DNS question without a domain asks for it instead of guessing', async () => {
      const reply = await say(base, alice, { message: 'show me my DNS records' });
      assert.strictEqual(reply.data.intent, 'dns_records');
      assert.strictEqual(reply.data.answer, null);
      assert.match(reply.data.message, /Which domain/);
    });

    await t.test('consultations conclude; the generic endpoint allows it for support agents', async () => {
      const created = await say(base, alice, { message: 'my website is down' });
      const id = created.data.task.id;
      const done = await say(base, alice, { taskId: id, message: 'thanks, that is all I needed' });
      assert.strictEqual(done.data.task.status, 'COMPLETED');

      const viaApi = await jsonFetch(base, {
        path: '/api/v1/account/ai/tasks', method: 'POST',
        body: { agent: 'technical-support.agent' },
      }, alice);
      const vid = viaApi.data.task.id;
      await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${vid}/transition`, method: 'POST', body: { to: 'INFORMATION_GATHERING' },
      }, alice);
      const completed = await jsonFetch(base, {
        path: `/api/v1/account/ai/tasks/${vid}/transition`, method: 'POST', body: { to: 'COMPLETED' },
      }, alice);
      assert.strictEqual(completed.status, 200, JSON.stringify(completed.data));
    });
  } finally {
    await close();
  }
});
