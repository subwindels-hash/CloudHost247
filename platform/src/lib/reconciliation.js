'use strict';

/**
 * Automated financial reconciliation (Phase 5G port).
 *
 * Ported from cloudhost247-node/src/services/reconciliation-service.ts. Runs the same
 * double-entry invariant matrix across every invoice, order, payment and ledger row and
 * returns the structured health report the admin route exposes:
 *
 *   B1  payment.currency = invoice.currency
 *   B2  payment.user_id  = invoice.user_id
 *   B3  ledger.user_id/currency = invoice.user_id/currency
 *   B4  sum(settled payments) <= invoice.total
 *   B5  invoice mirrors its parent order (user_id, currency, total)
 *   R1  sum(refund ledger) <= sum(payment ledger) per invoice
 *
 * Platform adaptations: the store is table-oriented (no SQL pool), so the checks compute over
 * find({}) result sets instead of SQL JOINs; the settled payment status is 'succeeded' (the TS
 * tree's 'successful'); money is fixed-point major units, so ledgerTotals.totalAmount is a
 * number rather than the TS SQL string. The spec's L1 identity (balance = charges - payments +
 * refunds) is definitional here — balances are derived from the ledger, never stored — so it
 * is not a checkable invariant; the TS matrix omits it on the same grounds.
 */
const { round2 } = require('./billing-apply');

async function runFinancialReconciliation(store) {
  const started = Date.now();
  const violations = [];
  const fail = (invariant, description, recordId, details) => {
    violations.push({ invariant, description, recordId, details });
  };

  const [{ rows: invoices }, { rows: orders }, { rows: payments }, { rows: ledger }] = await Promise.all([
    store.table('invoices').find({}),
    store.table('orders').find({}),
    store.table('payments').find({}),
    store.table('billing_ledger').find({}),
  ]);

  const invoiceById = new Map(invoices.map((i) => [i.id, i]));
  const orderById = new Map(orders.map((o) => [o.id, o]));

  // B1 + B2: every payment names its invoice's currency and owner.
  for (const p of payments) {
    const invoice = p.invoice_id ? invoiceById.get(p.invoice_id) : null;
    if (!invoice) continue;
    if (p.currency !== invoice.currency) {
      fail('B1', 'Payment currency does not match invoice currency', p.id, {
        invoiceId: invoice.id, paymentCurrency: p.currency, invoiceCurrency: invoice.currency,
      });
    }
    if (p.user_id !== invoice.user_id) {
      fail('B2', 'Payment user does not match invoice user', p.id, {
        invoiceId: invoice.id, paymentUserId: p.user_id, invoiceUserId: invoice.user_id,
      });
    }
  }

  // B3: every ledger entry names its invoice's owner and currency.
  for (const l of ledger) {
    const invoice = l.invoice_id ? invoiceById.get(l.invoice_id) : null;
    if (!invoice) continue;
    if (l.user_id !== invoice.user_id || l.currency !== invoice.currency) {
      fail('B3', 'Ledger entry user/currency does not match parent invoice', l.id, {
        invoiceId: invoice.id,
        ledgerUser: l.user_id,
        invoiceUser: invoice.user_id,
        ledgerCurrency: l.currency,
        invoiceCurrency: invoice.currency,
      });
    }
  }

  // B4: settled payments never exceed the invoice total.
  const settledByInvoice = new Map();
  for (const p of payments) {
    if (p.status !== 'succeeded' || !p.invoice_id) continue;
    settledByInvoice.set(p.invoice_id, (settledByInvoice.get(p.invoice_id) ?? 0) + Number(p.amount ?? 0));
  }
  for (const [invoiceId, totalPaid] of settledByInvoice) {
    const invoice = invoiceById.get(invoiceId);
    if (!invoice) continue;
    if (round2(totalPaid) > round2(Number(invoice.total ?? 0))) {
      fail('B4', 'Total settled payments exceed invoice total amount', invoiceId, {
        totalAmount: invoice.total, totalPaid: round2(totalPaid),
      });
    }
  }

  // B5: the invoice mirrors its parent order snapshot.
  for (const invoice of invoices) {
    const order = invoice.order_id ? orderById.get(invoice.order_id) : null;
    if (!order) continue;
    if (invoice.user_id !== order.user_id
      || invoice.currency !== order.currency
      || round2(Number(invoice.total ?? 0)) !== round2(Number(order.total ?? 0))) {
      fail('B5', 'Invoice parameters disagree with parent order snapshot', invoice.id, {
        orderId: order.id,
        invoiceUser: invoice.user_id,
        orderUser: order.user_id,
        invoiceCurrency: invoice.currency,
        orderCurrency: order.currency,
        invoiceTotal: invoice.total,
        orderTotal: order.total,
      });
    }
  }

  // R1: refunds never exceed settled payments, per invoice, on the ledger itself.
  const ledgerByInvoice = new Map();
  for (const l of ledger) {
    if (!l.invoice_id) continue;
    const agg = ledgerByInvoice.get(l.invoice_id) ?? { payments: 0, refunds: 0 };
    if (l.entry_type === 'payment') agg.payments += Number(l.amount ?? 0);
    if (l.entry_type === 'refund') agg.refunds += Number(l.amount ?? 0);
    ledgerByInvoice.set(l.invoice_id, agg);
  }
  for (const [invoiceId, agg] of ledgerByInvoice) {
    if (round2(agg.refunds) > round2(agg.payments)) {
      fail('R1', 'Total refunded amount exceeds total paid amount for invoice', invoiceId, {
        totalPayments: round2(agg.payments), totalRefunds: round2(agg.refunds),
      });
    }
  }

  // Ledger totals per (entry_type, currency), as stored.
  const totals = new Map();
  for (const l of ledger) {
    const entryType = l.entry_type;
    const currency = l.currency ?? 'USD';
    const key = `${entryType}|${currency}`;
    const agg = totals.get(key) ?? { entryType, currency, count: 0, totalAmount: 0 };
    agg.count += 1;
    agg.totalAmount += Number(l.amount ?? 0);
    totals.set(key, agg);
  }
  const ledgerTotals = [...totals.values()]
    .sort((a, b) => (a.entryType < b.entryType ? -1 : a.entryType > b.entryType ? 1
      : a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : 0))
    .map((t) => ({ ...t, totalAmount: round2(t.totalAmount) }));

  const violated = new Set(violations.map((x) => x.invariant));
  return {
    timestamp: new Date().toISOString(),
    status: violations.length === 0 ? 'healthy' : 'discrepancy_detected',
    summary: {
      totalInvoicesAudited: invoices.length,
      totalOrdersAudited: orders.length,
      totalPaymentsAudited: payments.length,
      totalLedgerEntriesAudited: ledger.length,
      totalViolations: violations.length,
    },
    invariantChecks: {
      B1_paymentCurrencyMatch: !violated.has('B1'),
      B2_paymentUserMatch: !violated.has('B2'),
      B3_ledgerInvoiceMatch: !violated.has('B3'),
      B4_paymentTotalCap: !violated.has('B4'),
      B5_orderInvoiceParity: !violated.has('B5'),
      R1_refundTotalCap: !violated.has('R1'),
    },
    ledgerTotals,
    violations,
    latencyMs: Date.now() - started,
  };
}

module.exports = { runFinancialReconciliation };
