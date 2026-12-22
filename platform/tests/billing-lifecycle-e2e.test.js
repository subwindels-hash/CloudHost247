/**
 * Phase 5G end-to-end billing lifecycle + automated reconciliation (platform port).
 *
 * Mirrors cloudhost247-node/tests/integration/billing-lifecycle-e2e.test.ts archetypes against
 * the platform surface: manual lifecycle with partial→full refund, multi-item checkout with
 * unpaid cancellation, sandbox settlement, the reconciliation endpoint's clean-health report,
 * and — beyond the TS suite — a corruption-detection pass proving the invariant engine flags
 * planted B1/B3 violations instead of vacuously reporting healthy. Platform vocabulary
 * applies (major-unit amounts, settled status 'succeeded', no orders.payment_status).
 */
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, jsonFetch, register } = require('./helpers');
const { runFinancialReconciliation } = require('../src/lib/reconciliation');

const CHECKS = [
  'B1_paymentCurrencyMatch', 'B2_paymentUserMatch', 'B3_ledgerInvoiceMatch',
  'B4_paymentTotalCap', 'B5_orderInvoiceParity', 'R1_refundTotalCap',
];

async function seedPricedPlan(store, slug, price) {
  const product = await store.table('catalog_products').insert({
    slug: `prod-${slug}`, name: `Product ${slug}`, category: 'hosting', status: 'active',
  });
  const plan = await store.table('catalog_product_plans').insert({
    product_id: product.id, slug, name: `Plan ${slug}`, status: 'active',
  });
  await store.table('catalog_plan_pricing').insert({
    plan_id: plan.id, currency: 'USD', billing_cycle: 'monthly',
    price, setup_fee: 0, is_active: true,
  });
}

async function adminToken(base, app, email) {
  await register(base, email, 'SuperSecret123!');
  const user = await app.store.table('users').findOne({ email });
  await app.store.table('users').updateById(user.id, { role: 'super_admin' });
  const login = await jsonFetch(base, {
    path: '/api/v1/auth/login', method: 'POST', body: { email, password: 'SuperSecret123!' },
  });
  return login.data.accessToken;
}

test('integration: billing lifecycle e2e and financial reconciliation', async (t) => {
  const { base, app, close } = await startServer({
    SANDBOX_PAYMENTS: 'true',
    SANDBOX_GATEWAY_WEBHOOK_SECRET: 'lifecycle-secret-0123456789',
  });
  try {
    await seedPricedPlan(app.store, 'plan-100', 100);
    await seedPricedPlan(app.store, 'plan-30', 30);
    await seedPricedPlan(app.store, 'plan-70', 70);
    await seedPricedPlan(app.store, 'plan-45', 45);
    const admin = await adminToken(base, app, 'lifecycle-admin@example.com');
    const adminUser = await app.store.table('users').findOne({ email: 'lifecycle-admin@example.com' });

    async function checkout(token, planSlugs) {
      for (const planSlug of planSlugs) {
        const added = await jsonFetch(base, {
          path: '/api/v1/cart/items', method: 'POST',
          body: { planSlug, billingCycle: 'monthly', quantity: 1 },
        }, token);
        assert.strictEqual(added.status, 201, JSON.stringify(added.data));
      }
      const order = await jsonFetch(base, { path: '/api/v1/orders', method: 'POST', body: {} }, token);
      assert.ok(order.data.invoiceId, JSON.stringify(order.data));
      return order.data.invoiceId;
    }

    async function assertHealthy(label) {
      const report = await runFinancialReconciliation(app.store);
      assert.strictEqual(report.status, 'healthy', `${label}: ${JSON.stringify(report.violations)}`);
      assert.strictEqual(report.summary.totalViolations, 0, label);
      for (const key of CHECKS) assert.strictEqual(report.invariantChecks[key], true, `${label}: ${key}`);
      assert.ok(report.summary.totalLedgerEntriesAudited > 0, `${label}: ledger was audited`);
      assert.ok(report.ledgerTotals.length > 0, `${label}: ledger totals reported`);
      return report;
    }

    let sandboxInvoiceId;
    let sandboxCustomerId;

    await t.test('manual lifecycle: checkout -> confirm -> partial refund -> full refund', async () => {
      const customer = (await register(base, 'lifecycle-manual@example.com')).data.accessToken;
      const invoiceId = await checkout(customer, ['plan-100']);

      const pay = await jsonFetch(base, {
        path: `/api/v1/invoices/${invoiceId}/payments`, method: 'POST', body: { gateway: 'manual' },
      }, customer);
      assert.strictEqual(pay.status, 201);
      const confirmed = await jsonFetch(base, {
        path: `/api/v1/admin/payments/${pay.data.payment.id}/confirm-manual`, method: 'POST', body: {},
      }, admin);
      assert.strictEqual(confirmed.status, 200, JSON.stringify(confirmed.data));
      assert.strictEqual((await app.store.table('invoices').findById(invoiceId)).status, 'paid');

      const partial = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST',
        body: { amount: 40, reason: 'Partial goodwill refund' },
      }, admin);
      assert.strictEqual(partial.status, 200, JSON.stringify(partial.data));
      assert.strictEqual(partial.data.status, 'partially_refunded');

      const rest = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/refund`, method: 'POST',
        body: { reason: 'Final refund balance' },
      }, admin);
      assert.strictEqual(rest.status, 200, JSON.stringify(rest.data));
      assert.strictEqual(rest.data.refunded, 60);
      assert.strictEqual(rest.data.status, 'refunded');

      // The customer's own ledger tells the whole double-entry story: charge, payment, refunds.
      const mine = await jsonFetch(base, { path: '/api/v1/billing/ledger' }, customer);
      assert.strictEqual(mine.status, 200);
      assert.strictEqual(mine.data.ledger.length, 4, 'charge + payment + two refunds');
      const { rows } = await app.store.table('billing_ledger').find({ invoice_id: invoiceId });
      const sum = (type) => rows.filter((r) => r.entry_type === type).reduce((s, r) => s + Number(r.amount), 0);
      assert.strictEqual(sum('charge'), 100);
      assert.strictEqual(sum('payment'), 100);
      assert.strictEqual(sum('refund'), 100);

      await assertHealthy('manual lifecycle');
    });

    await t.test('multi-item checkout then unpaid cancellation keeps reconciliation clean', async () => {
      const customer = (await register(base, 'lifecycle-multi@example.com')).data.accessToken;
      const invoiceId = await checkout(customer, ['plan-30', 'plan-70']);

      const invoice = await app.store.table('invoices').findById(invoiceId);
      assert.strictEqual(Number(invoice.total), 100, 'both items priced into the one invoice');
      const { rows: items } = await app.store.table('order_items').find({ order_id: invoice.order_id });
      assert.strictEqual(items.length, 2);

      const cancelled = await jsonFetch(base, {
        path: `/api/v1/admin/invoices/${invoiceId}/cancel`, method: 'POST',
        body: { reason: 'Customer changed requirements before payment' },
      }, admin);
      assert.strictEqual(cancelled.status, 200, JSON.stringify(cancelled.data));
      assert.strictEqual(cancelled.data.invoice.status, 'void');
      const order = await app.store.table('orders').findById(invoice.order_id);
      assert.strictEqual(order.status, 'cancelled');
      // (The TS tree also asserts orders.payment_status here; this platform has no such column.)

      await assertHealthy('multi-item cancellation');
    });

    await t.test('sandbox lifecycle settles through the genuine webhook path', async () => {
      const customer = (await register(base, 'lifecycle-sandbox@example.com')).data.accessToken;
      sandboxCustomerId = (await app.store.table('users').findOne({ email: 'lifecycle-sandbox@example.com' })).id;
      sandboxInvoiceId = await checkout(customer, ['plan-45']);

      const started = await jsonFetch(base, {
        path: '/api/v1/payments', method: 'POST', body: { invoiceId: sandboxInvoiceId, gateway: 'sandbox' },
      }, customer);
      assert.strictEqual(started.status, 201, JSON.stringify(started.data));

      const done = await jsonFetch(base, {
        path: `/api/v1/payments/${started.data.paymentId}/sandbox/complete`, method: 'POST', body: {},
      }, customer);
      assert.strictEqual(done.status, 200, JSON.stringify(done.data));
      assert.strictEqual(done.data.applied, true);

      const after = await jsonFetch(base, { path: `/api/v1/invoices/${sandboxInvoiceId}` }, customer);
      assert.strictEqual(after.data.invoice.status, 'paid');
      const { rows } = await app.store.table('billing_ledger').find({ invoice_id: sandboxInvoiceId });
      assert.strictEqual(rows.length, 2, 'charge + payment credit');

      await assertHealthy('sandbox lifecycle');
    });

    await t.test('the reconciliation endpoint reports clean health to staff only', async () => {
      const res = await jsonFetch(base, { path: '/api/v1/admin/billing/reconciliation' }, admin);
      assert.strictEqual(res.status, 200, JSON.stringify(res.data));
      // The 5F money-position keys ride along untouched beside the 5G report.
      for (const key of ['charges', 'payments', 'refunds', 'outstanding', 'otherCurrencies']) {
        assert.ok(key in res.data, `money position still reads ${key}`);
      }
      const { report } = res.data;
      assert.strictEqual(report.status, 'healthy');
      assert.ok(report.summary.totalInvoicesAudited > 0);
      assert.strictEqual(report.summary.totalViolations, 0);
      for (const key of CHECKS) assert.strictEqual(report.invariantChecks[key], true, key);
      assert.strictEqual(typeof report.latencyMs, 'number');
      assert.ok(Array.isArray(report.ledgerTotals));
      for (const row of report.ledgerTotals) {
        assert.ok('entryType' in row && 'currency' in row && 'count' in row && 'totalAmount' in row, 'ledgerTotals rows are shaped');
      }

      const customer = (await register(base, 'lifecycle-outsider@example.com')).data.accessToken;
      assert.strictEqual((await jsonFetch(base, { path: '/api/v1/admin/billing/reconciliation' }, customer)).status, 403);
    });

    await t.test('planted B1/B3 corruption is detected by name, not waved through', async () => {
      const fakePayment = await app.store.table('payments').insert({
        invoice_id: sandboxInvoiceId,
        user_id: sandboxCustomerId,
        gateway: 'sandbox',
        currency: 'EUR',
        amount: 1,
        status: 'pending',
      });
      const fakeLedger = await app.store.table('billing_ledger').insert({
        user_id: adminUser.id,
        invoice_id: sandboxInvoiceId,
        entry_type: 'charge',
        amount: 1,
        currency: 'USD',
        description: 'planted corruption for the detection pin',
      });

      const report = await runFinancialReconciliation(app.store);
      assert.strictEqual(report.status, 'discrepancy_detected');
      assert.strictEqual(report.invariantChecks.B1_paymentCurrencyMatch, false);
      assert.strictEqual(report.invariantChecks.B3_ledgerInvoiceMatch, false);
      assert.strictEqual(report.invariantChecks.B2_paymentUserMatch, true);
      assert.strictEqual(report.invariantChecks.B4_paymentTotalCap, true);
      assert.strictEqual(report.invariantChecks.B5_orderInvoiceParity, true);
      assert.strictEqual(report.invariantChecks.R1_refundTotalCap, true);
      assert.strictEqual(report.summary.totalViolations, 2);
      const b1 = report.violations.find((x) => x.invariant === 'B1');
      assert.strictEqual(b1.recordId, fakePayment.id, 'the violation names the planted payment');
      assert.strictEqual(b1.details.paymentCurrency, 'EUR');
      const b3 = report.violations.find((x) => x.invariant === 'B3');
      assert.strictEqual(b3.recordId, fakeLedger.id, 'the violation names the planted ledger row');
      assert.strictEqual(b3.details.ledgerUser, adminUser.id);

      const viaApi = await jsonFetch(base, { path: '/api/v1/admin/billing/reconciliation' }, admin);
      assert.strictEqual(viaApi.data.report.status, 'discrepancy_detected', 'the endpoint surfaces the same verdict');
      assert.strictEqual(viaApi.data.report.violations.length, 2);
    });
  } finally {
    await close();
  }
});
