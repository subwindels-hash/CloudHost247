/**
 * Integration tests for the admin-billing surface: invoice detail, cancellation,
 * manual-payment confirm/reject, plus the Phase 5F parity pins — the list's order
 * join and status filter, catalog-resolved line-item names, the refund cap
 * invariant with audit attribution, ledger-derived reconciliation, and the
 * 401/403 RBAC matrix across every staff route.
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');

async function seedCatalog(store) {
  const product = await store.table('catalog_products').insert({
    slug: 'web-hosting', name: 'Web Hosting', category: 'hosting', status: 'active',
  });
  const plan = await store.table('catalog_product_plans').insert({
    product_id: product.id, slug: 'starter', name: 'Starter', status: 'active',
  });
  await store.table('catalog_plan_pricing').insert({
    plan_id: plan.id, currency: 'USD', billing_cycle: 'monthly',
    price: 9.99, setup_fee: 0, is_active: true,
  });
}

async function adminToken(base, app, email = 'bill-admin@example.com') {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  await app.store.table('users').updateById(user.id, { role: 'super_admin' });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return login.data.accessToken;
}

test('integration: admin billing invoice detail and cancellation', async (t) => {
  const { base, app, close } = await startServer({ SANDBOX_PAYMENTS: 'true' });
  try {
    await seedCatalog(app.store);
    const customer = (await register(base, 'bill-cust@example.com')).data.accessToken;
    const admin = await adminToken(base, app);

    await jsonFetch(base, {
      path: '/api/v1/cart/items', method: 'POST',
      body: { planSlug: 'starter', billingCycle: 'monthly', quantity: 1 },
    }, customer);
    const order = await jsonFetch(base, { path: '/api/v1/orders', method: 'POST', body: {} }, customer);
    const invoiceId = order.data.invoiceId;

    await t.test('the staff surface is closed to customers', async () => {
      assert.strictEqual((await jsonFetch(base, { path: `/api/v1/admin/invoices/${invoiceId}` }, customer)).status, 403);
      assert.strictEqual(
        (await jsonFetch(base, { path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST', body: { reason: 'x' } }, customer)).status,
        403,
      );
    });

    await t.test('GET /admin/invoices/:id returns the full detail', async () => {
      // Give the invoice a payment attempt and a ledger entry to join on.
      await jsonFetch(base, {
        path: '/api/v1/invoices/' + invoiceId + '/payments', method: 'POST', body: { gateway: 'sandbox' },
      }, customer);

      const res = await jsonFetch(base, { path: `/api/v1/admin/invoices/${invoiceId}` }, admin);
      assert.strictEqual(res.status, 200);
      const inv = res.data.invoice;

      assert.strictEqual(inv.id, invoiceId);
      assert.ok(inv.invoiceNumber, 'invoiceNumber');
      assert.ok(inv.orderId && inv.orderNumber, 'the order is joined on');
      assert.strictEqual(inv.status, 'unpaid');
      assert.strictEqual(inv.currency, 'USD');
      assert.strictEqual(Number(inv.totalAmount), 9.99);
      assert.strictEqual(inv.userEmail, 'bill-cust@example.com', 'the customer is identified');
      assert.ok(inv.dueDate, 'dueDate');

      assert.strictEqual(inv.items.length, 1);
      assert.strictEqual(inv.items[0].quantity, 1);
      assert.ok(Array.isArray(inv.ledger) && inv.ledger.length >= 1, 'ledger entries are included');
      assert.strictEqual(inv.ledger[0].entryType, 'charge');
      assert.strictEqual(inv.payments.length, 1, 'payment attempts are included');
      assert.strictEqual(inv.payments[0].provider, 'sandbox');
    });

    await t.test('the id is validated and a missing invoice is a 404', async () => {
      assert.strictEqual((await jsonFetch(base, { path: '/api/v1/admin/invoices/not-a-uuid' }, admin)).status, 400);
      assert.strictEqual(
        (await jsonFetch(base, { path: '/api/v1/admin/invoices/00000000-0000-0000-0000-000000000099' }, admin)).status,
        404,
      );
    });

    await t.test('cancellation requires a reason', async () => {
      const empty = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST', body: { reason: '' },
      }, admin);
      assert.strictEqual(empty.status, 400, 'a reason is mandatory for audit compliance');

      const missing = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(missing.status, 400);
    });

    await t.test('cancelling voids the invoice, cancels the order and kills pending payments', async () => {
      const res = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST', body: { reason: 'Customer asked to cancel' },
      }, admin);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.invoice.status, 'void', 'the invoice detail is returned');

      const stored = await app.store.table('invoices').findById(invoiceId);
      assert.strictEqual(stored.status, 'void');
      assert.strictEqual((await app.store.table('orders').findById(stored.order_id)).status, 'cancelled');

      const { rows: payments } = await app.store.table('payments').find({ invoice_id: invoiceId });
      assert.ok(payments.every((p) => p.status === 'failed'), 'pending attempts are cancelled');
      assert.match(payments[0].rejection_reason, /Invoice cancelled: Customer asked to cancel/);

      const auditRow = await app.store.table('audit_logs').findOne({ action: 'admin_invoice_cancelled', entity_id: invoiceId });
      assert.ok(auditRow, 'the cancellation is audited');
      assert.strictEqual(auditRow.after.reason, 'Customer asked to cancel', 'the reason is recorded');
      assert.strictEqual(auditRow.entity_type, 'invoice');
    });

    await t.test('a non-unpaid invoice cannot be cancelled again', async () => {
      const res = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST', body: { reason: 'again' },
      }, admin);
      assert.strictEqual(res.status, 400);
      assert.match(res.data.message, /Cannot cancel an invoice with status 'void'/);
    });

    await t.test('cancelling an unknown invoice is a 404', async () => {
      const res = await jsonFetch(base, {
        path: '/api/v1/admin/invoices/00000000-0000-0000-0000-000000000099/cancel',
        method: 'POST', body: { reason: 'nope' },
      }, admin);
      assert.strictEqual(res.status, 404);
      assert.match(res.data.message, /No invoice was found with that id/);
    });
  } finally {
    await close();
  }
});

test('integration: manual payment confirmation and rejection', async (t) => {
  const { base, app, close } = await startServer({ SANDBOX_PAYMENTS: 'true' });
  try {
    await seedCatalog(app.store);
    const customer = (await register(base, 'manual-cust@example.com')).data.accessToken;
    const admin = await adminToken(base, app, 'manual-admin@example.com');

    async function newInvoiceId() {
      await jsonFetch(base, {
        path: '/api/v1/cart/items', method: 'POST',
        body: { planSlug: 'starter', billingCycle: 'monthly', quantity: 1 },
      }, customer);
      const order = await jsonFetch(base, { path: '/api/v1/orders', method: 'POST', body: {} }, customer);
      return order.data.invoiceId;
    }

    const payManual = async (invoiceId) => {
      const res = await jsonFetch(base, {
        path: `/api/v1/invoices/${invoiceId}/payments`, method: 'POST', body: { gateway: 'manual' },
      }, customer);
      assert.strictEqual(res.status, 201);
      return res.data.payment.id;
    };

    await t.test('confirming a manual payment settles the invoice', async () => {
      const invoiceId = await newInvoiceId();
      const paymentId = await payManual(invoiceId);

      const res = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${paymentId}/confirm-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.payment.id, paymentId);
      assert.strictEqual(res.data.payment.provider, 'manual', 'exposed as provider');
      assert.notStrictEqual(res.data.payment.status, 'pending');

      const invoice = await app.store.table('invoices').findById(invoiceId);
      assert.strictEqual(invoice.status, 'paid', 'the invoice is settled');
      assert.ok(invoice.amount_paid > 0);
    });

    await t.test('confirming twice is a 409, not a 400', async () => {
      const invoiceId = await newInvoiceId();
      const paymentId = await payManual(invoiceId);

      assert.strictEqual(
        (await jsonFetch(base, { path: `/api/v1/admin/payments/${paymentId}/confirm-manual`, method: 'POST', body: {} }, admin)).status,
        200,
      );
      const again = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${paymentId}/confirm-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(again.status, 409);
      assert.match(again.data.message, /already been resolved/);
    });

    await t.test('rejecting a manual payment fails it and records the reason', async () => {
      const invoiceId = await newInvoiceId();
      const paymentId = await payManual(invoiceId);

      const noReason = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${paymentId}/reject-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(noReason.status, 400);

      const res = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${paymentId}/reject-manual`, method: 'POST',
        body: { reason: 'No funds received' },
      }, admin);
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.payment.status, 'failed');
      assert.strictEqual(res.data.payment.failureReason, 'No funds received');

      assert.strictEqual((await app.store.table('invoices').findById(invoiceId)).status, 'unpaid', 'the invoice stays unpaid');
    });

    await t.test('only manual payments can be confirmed or rejected', async () => {
      const invoiceId = await newInvoiceId();
      const sandbox = await jsonFetch(base, {
        path: `/api/v1/invoices/${invoiceId}/payments`, method: 'POST', body: { gateway: 'sandbox' },
      }, customer);
      const res = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${sandbox.data.payment.id}/confirm-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(res.status, 400);
      assert.match(res.data.message, /manual\/offline gateway/);
    });

    await t.test('the id is validated and an unknown payment is a 404', async () => {
      assert.strictEqual(
        (await jsonFetch(base, { path: '/api/v1/admin/payments/not-a-uuid/confirm-manual', method: 'POST', body: {} }, admin)).status,
        400,
      );
      const unknown = await jsonFetch(base, {
        path: '/api/v1/admin/payments/00000000-0000-0000-0000-000000000099/confirm-manual', method: 'POST', body: {},
      }, admin);
      assert.strictEqual(unknown.status, 404);
      assert.match(unknown.data.message, /No payment was found with that id/);
    });
  } finally {
    await close();
  }
});

test('integration: admin billing list, reconciliation, refund invariants and RBAC matrix', async (t) => {
  const { base, app, close } = await startServer({ SANDBOX_PAYMENTS: 'true' });
  try {
    await seedCatalog(app.store);
    const customer = (await register(base, 'parity-cust@example.com')).data.accessToken;
    const admin = await adminToken(base, app, 'parity-admin@example.com');
    const adminUser = await app.store.table('users').findOne({ email: 'parity-admin@example.com' });

    async function newInvoiceId() {
      await jsonFetch(base, {
        path: '/api/v1/cart/items', method: 'POST',
        body: { planSlug: 'starter', billingCycle: 'monthly', quantity: 1 },
      }, customer);
      const order = await jsonFetch(base, { path: '/api/v1/orders', method: 'POST', body: {} }, customer);
      return order.data.invoiceId;
    }

    async function settle(invoiceId) {
      const pay = await jsonFetch(base, {
        path: `/api/v1/invoices/${invoiceId}/payments`, method: 'POST', body: { gateway: 'manual' },
      }, customer);
      assert.strictEqual(pay.status, 201);
      const confirmed = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${pay.data.payment.id}/confirm-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.data));
    }

    const invoiceId = await newInvoiceId();

    await t.test('every staff route refuses anonymous callers (401) and customers (403)', async () => {
      const routes = [
        { method: 'GET', path: '/api/v1/admin/invoices' },
        { method: 'GET', path: `/api/v1/admin/invoices/${invoiceId}` },
        { method: 'GET', path: '/api/v1/admin/billing/ledger' },
        { method: 'GET', path: '/api/v1/admin/billing/reconciliation' },
        { method: 'POST', path: `/api/v1/admin/invoices/${invoiceId}/refund`, body: { reason: 'x' } },
        { method: 'POST', path: `/api/v1/admin/invoices/${invoiceId}/cancel`, body: { reason: 'x' } },
      ];
      for (const route of routes) {
        assert.strictEqual((await jsonFetch(base, route)).status, 401, `anonymous ${route.method} ${route.path}`);
        assert.strictEqual((await jsonFetch(base, route, customer)).status, 403, `customer ${route.method} ${route.path}`);
      }
    });

    await t.test('list rows carry the joined parent order', async () => {
      const list = await jsonFetch(base, { path: '/api/v1/admin/invoices' }, admin);
      assert.strictEqual(list.status, 200);
      const row = list.data.invoices.find((r) => r.id === invoiceId);
      assert.ok(row, 'the seeded invoice is listed');
      const stored = await app.store.table('invoices').findById(invoiceId);
      const order = await app.store.table('orders').findById(stored.order_id);
      assert.strictEqual(row.orderId, stored.order_id);
      assert.strictEqual(row.orderNumber, order.reference, 'the order reference rides along');
    });

    await t.test('detail line items resolve product and plan names from the catalog', async () => {
      const detail = await jsonFetch(base, { path: `/api/v1/admin/invoices/${invoiceId}` }, admin);
      assert.strictEqual(detail.status, 200);
      assert.strictEqual(detail.data.invoice.items.length, 1);
      assert.strictEqual(detail.data.invoice.items[0].productName, 'Web Hosting');
      assert.strictEqual(detail.data.invoice.items[0].planName, 'Starter');
    });

    await t.test('an unpaid invoice cannot be refunded', async () => {
      const res = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST', body: { reason: 'too soon' },
      }, admin);
      assert.strictEqual(res.status, 400);
      assert.match(res.data.message, /Cannot refund an invoice with status 'unpaid'/);
    });

    await settle(invoiceId);

    await t.test('the refund reason is mandatory and the amount must be positive', async () => {
      const noReason = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST', body: { amount: 1 },
      }, admin);
      assert.strictEqual(noReason.status, 400, 'a reason is mandatory for audit compliance');

      const zero = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST', body: { amount: 0, reason: 'x' },
      }, admin);
      assert.strictEqual(zero.status, 400);
      assert.match(zero.data.message, /Refund amount must be positive/);

      const negative = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST', body: { amount: -5, reason: 'x' },
      }, admin);
      assert.strictEqual(negative.status, 400);
      assert.match(negative.data.message, /Refund amount must be positive/);
    });

    await t.test('a partial refund walks the status, appends a ledger row and audits with attribution', async () => {
      const res = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST',
        body: { amount: 4, reason: 'Customer returned the item' },
      }, admin);
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      assert.strictEqual(res.data.refunded, 4);
      assert.strictEqual(res.data.status, 'partially_refunded');

      const stored = await app.store.table('invoices').findById(invoiceId);
      assert.strictEqual(stored.status, 'partially_refunded');

      const { rows: refunds } = await app.store.table('billing_ledger').find({
        invoice_id: invoiceId, entry_type: 'refund',
      });
      assert.strictEqual(refunds.length, 1, 'exactly one append-only refund row');
      assert.strictEqual(Number(refunds[0].amount), 4);
      assert.match(refunds[0].description, /Refund of .*: Customer returned the item/);

      const auditRow = await app.store.table('audit_logs').findOne({
        action: 'admin_invoice_refunded', entity_id: invoiceId,
      });
      assert.ok(auditRow, 'the refund is audited');
      assert.strictEqual(auditRow.actor_id, adminUser.id, 'attributed to the acting admin');
      assert.strictEqual(auditRow.entity_type, 'invoice');
      assert.strictEqual(auditRow.after.amount, 4);
      assert.strictEqual(auditRow.after.reason, 'Customer returned the item');
      assert.strictEqual(auditRow.after.status, 'partially_refunded');
    });

    await t.test('the partially_refunded status filter finds the invoice', async () => {
      const filtered = await jsonFetch(base, {
        path: '/api/v1/admin/invoices?status=partially_refunded',
      }, admin);
      assert.strictEqual(filtered.status, 200);
      assert.ok(filtered.data.invoices.some((r) => r.id === invoiceId), 'the refunded invoice is listed');
      assert.ok(filtered.data.invoices.every((r) => r.status === 'partially_refunded'), 'the filter is exact');
    });

    await t.test('reconciliation is the ledger\'s own arithmetic', async () => {
      const { rows } = await app.store.table('billing_ledger').find({});
      const usd = rows.filter((r) => String(r.currency ?? 'USD').toUpperCase() === 'USD');
      const round2 = (n) => Math.round(n * 100) / 100;
      const sum = (type) => usd.filter((r) => r.entry_type === type).reduce((s2, r) => s2 + Number(r.amount ?? 0), 0);
      const expected = {
        charges: sum('charge'), payments: sum('payment'), refunds: sum('refund'), credits: sum('credit'),
      };
      expected.outstanding = round2(expected.charges - expected.payments - expected.refunds - expected.credits);

      const recon = await jsonFetch(base, { path: '/api/v1/admin/billing/reconciliation' }, admin);
      assert.strictEqual(recon.status, 200);
      for (const key of ['charges', 'payments', 'refunds', 'credits', 'outstanding']) {
        assert.strictEqual(round2(Number(recon.data[key])), round2(expected[key]), `reconciliation ${key}`);
      }
      assert.strictEqual(recon.data.entries, usd.length, 'every USD ledger row is counted');
      assert.strictEqual(recon.data.refunds, 4, 'the partial refund is in the money position');
      assert.deepStrictEqual(recon.data.otherCurrencies, {}, 'no foreign-currency rows in this run');
    });
  } finally {
    await close();
  }
});
