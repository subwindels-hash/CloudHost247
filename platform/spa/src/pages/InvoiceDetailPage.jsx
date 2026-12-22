import React, { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { billingApi, describeError } from '../lib/api.js';
import {
  formatDate, formatMoney, humanizeStatus, invoiceBalance, statusClass,
} from '../lib/format.js';

/**
 * One invoice: what it is for, what is left to pay, and how to pay it.
 *
 * The gateway list is the server's, including the gateways it refuses to start (with the reason), so
 * a customer sees "Stripe — not configured on this deployment" instead of a button that would fail.
 * Paying runs through the real payment route; the sandbox gateway completes through the genuine
 * webhook receiver rather than a shortcut, so the invoice is settled by production code.
 */
export default function InvoiceDetailPage() {
  const { id } = useParams();
  const [data, setData] = useState(null);
  const [methods, setMethods] = useState(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState('');
  const [sandbox, setSandbox] = useState(null); // { paymentId, sandboxToken }
  const [bitcoin, setBitcoin] = useState(null); // { address, expectedSatoshis, cryptoCurrency }

  const load = useCallback(async () => {
    setError('');
    const [detail, gateways] = await Promise.allSettled([
      billingApi.invoice(id),
      billingApi.paymentMethods(id),
    ]);
    if (detail.status === 'fulfilled') setData(detail.value);
    else setError(describeError(detail.reason));
    setMethods(gateways.status === 'fulfilled' ? gateways.value : null);
  }, [id]);

  useEffect(() => { load(); }, [load]);

  /**
   * Webhook resolution check: real gateways settle the invoice from their own callback, so the
   * page polls the genuine payment record — it never assumes success. Bounded to a minute; if the
   * provider is slower the payment stays honestly "pending" and the customer can reload later.
   */
  const pollPayment = async (paymentId) => {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 3000); });
      let payment = null;
      try { payment = (await billingApi.payment(paymentId)).payment; } catch { break; }
      if (payment && payment.status !== 'pending') {
        setMessage(payment.status === 'succeeded'
          ? 'Payment confirmed — the invoice is settled.'
          : `Payment ${humanizeStatus(payment.status)} — no longer waiting on the provider.`);
        await load();
        return;
      }
    }
    setMessage('The provider has not confirmed the payment yet. It stays pending until it does — reload to re-check.');
  };

  const printReceipt = () => { window.print(); };

  const pay = async (gateway) => {
    setError('');
    setMessage('');
    setPending(gateway.id);
    try {
      const res = await billingApi.startPayment(id, gateway.id);
      if (res.instructions) {
        // Manual gateway: the server's instructions are the whole outcome.
        setMessage(res.instructions);
      } else if (res.sandboxToken) {
        setSandbox({ paymentId: res.paymentId, sandboxToken: res.sandboxToken });
        setMessage('Sandbox payment created. Simulate the provider result below to settle the invoice.');
      } else if (res.address && res.cryptoCurrency === 'BTC') {
        // Blockonomics (Phase 5E / Module #5): the server issued a fresh deposit address and
        // priced the invoice in satoshis. Show exactly what to send — the UI never derives it.
        setBitcoin({
          address: res.address,
          expectedSatoshis: res.expectedSatoshis,
          paymentId: res.paymentId,
        });
        setMessage('Send the exact amount in Bitcoin to the deposit address below to settle this invoice.');
        pollPayment(res.paymentId).catch(() => {});
      } else {
        setMessage('Payment started. Checking the provider for a result…');
        pollPayment(res.paymentId).catch(() => {});
      }
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPending('');
    }
  };

  const completeSandbox = async () => {
    if (!sandbox) return;
    setError('');
    setPending('sandbox');
    try {
      const res = await billingApi.completeSandboxPayment(sandbox.paymentId);
      setMessage(res.applied
        ? 'Sandbox payment applied — this invoice is now settled.'
        : 'The provider result was recorded but nothing was applied.');
      setSandbox(null);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setPending('');
    }
  };

  if (data === null) {
    return (
      <div className="page">
        <div className="page-head"><div><h1>Invoice</h1></div></div>
        {error ? <div className="alert alert-error" role="alert">{error}</div> : <p className="muted">Loading invoice…</p>}
        <Link className="linklike" to="/billing">Back to billing</Link>
      </div>
    );
  }

  const { invoice, ledger, items, payments, order, customer } = data;
  const balance = invoiceBalance(invoice);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Invoice {invoice.number}</h1>
          <p className="muted">Issued {formatDate(invoice.issuedAt)} · due {formatDate(invoice.dueAt)}</p>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={printReceipt}>Print receipt</button>
          <span className={statusClass(invoice.status)}>{humanizeStatus(invoice.status)}</span>
        </div>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {message && <div className="alert alert-success" role="status">{message}</div>}

      <div className="grid-2">
        <section className="card">
          <h2>Amount</h2>
          {(customer || order?.reference) && (
            <dl className="detail">
              {customer && <div><dt>Billed to</dt><dd>{customer.name} ({customer.email})</dd></div>}
              {order?.reference && <div><dt>Order</dt><dd>{order.reference}</dd></div>}
            </dl>
          )}

          {items && items.length > 0 && (
            <table className="table">
              <thead>
                <tr><th>Description</th><th>Billing period</th><th>Unit price</th><th>Qty</th><th>Subtotal</th></tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>{item.description}{item.planName ? ` — ${item.planName}` : ''}</td>
                    <td>{item.billingPeriod ? humanizeStatus(item.billingPeriod) : '—'}</td>
                    <td>{formatMoney(item.unitPrice, item.currency)}</td>
                    <td>{item.quantity}</td>
                    <td>{formatMoney(item.lineTotal, item.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <dl className="detail">
            <div><dt>Subtotal</dt><dd>{formatMoney(invoice.subtotal, invoice.currency)}</dd></div>
            {(invoice.discountTotal ?? 0) > 0 && (
              <div><dt>Discount</dt><dd>−{formatMoney(invoice.discountTotal, invoice.currency)}</dd></div>
            )}
            {(invoice.taxTotal ?? 0) > 0 && (
              <div><dt>Tax</dt><dd>{formatMoney(invoice.taxTotal, invoice.currency)}</dd></div>
            )}
            <div><dt>Total</dt><dd>{formatMoney(invoice.total, invoice.currency)}</dd></div>
            <div><dt>Paid</dt><dd>{formatMoney(invoice.amountPaid, invoice.currency)}</dd></div>
            <div className="detail-total"><dt>Balance</dt><dd>{formatMoney(balance, invoice.currency)}</dd></div>
          </dl>

          {balance > 0 && (
            <>
              <h3>Pay this invoice</h3>
              {methods === null ? <p className="muted">Loading payment methods…</p> : (
                <ul className="list">
                  {methods.gateways.map((gateway) => (
                    <li key={gateway.id}>
                      <span>
                        <strong>{gateway.label}</strong>
                        {!gateway.available && <span className="muted"> — {gateway.reason}</span>}
                      </span>
                      {gateway.available && (
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={pending === gateway.id || pending === 'sandbox'}
                          onClick={() => pay(gateway)}
                        >
                          {pending === gateway.id ? 'Starting…' : 'Pay'}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {bitcoin && (
                <div className="bitcoin-instructions">
                  <p>
                    Send exactly <strong>{bitcoin.expectedSatoshis} satoshis</strong> in Bitcoin to the
                    deposit address below. The invoice settles once the payment confirms — keep this
                    page open, it re-checks automatically.
                  </p>
                  <p><code className="code-inline">{bitcoin.address}</code></p>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => { navigator.clipboard?.writeText(bitcoin.address); }}
                  >
                    Copy address
                  </button>
                </div>
              )}
              {sandbox && (
                <div className="row row-wrap">
                  <p className="muted">
                    Sandbox token <code className="code-inline">{sandbox.sandboxToken.slice(0, 12)}…</code>
                  </p>
                  <button type="button" className="btn" onClick={completeSandbox} disabled={pending === 'sandbox'}>
                    {pending === 'sandbox' ? 'Completing…' : 'Simulate provider success'}
                  </button>
                </div>
              )}
            </>
          )}
        </section>

        <section className="card">
          <h2>Payment history</h2>
          {!payments || payments.length === 0 ? <p className="muted">No payment attempts yet.</p> : (
            <ul className="list">
              {payments.map((payment) => (
                <li key={payment.id}>
                  <span>
                    <strong>{payment.gateway}</strong>
                    <span className="muted"> {humanizeStatus(payment.status)}</span>
                    {payment.failureReason && <span className="muted"> — {payment.failureReason}</span>}
                  </span>
                  <span>
                    {formatMoney(payment.amount, payment.currency)}
                    <span className="muted"> · {formatDate(payment.createdAt, { withTime: true })}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}

          <h2>Ledger</h2>
          {ledger.length === 0 ? <p className="muted">No entries for this invoice.</p> : (
            <ul className="list">
              {ledger.map((entry) => (
                <li key={entry.id}>
                  <span>
                    <strong>{humanizeStatus(entry.entryType)}</strong>
                    <span className="muted"> {entry.description}</span>
                  </span>
                  <span>
                    {formatMoney(entry.amount, entry.currency)}
                    <span className="muted"> · {formatDate(entry.createdAt, { withTime: true })}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
          <Link className="btn btn-ghost" to="/billing">Back to billing</Link>
        </section>
      </div>
    </div>
  );
}
