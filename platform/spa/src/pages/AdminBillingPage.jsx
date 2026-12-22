import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { adminApi, describeError } from '../lib/api.js';
import { formatMoney, formatDate, humanizeStatus, statusClass } from '../lib/format.js';

const STATUSES = ['', 'unpaid', 'paid', 'partially_refunded', 'refunded', 'void', 'cancelled'];

/**
 * Admin billing: global invoices with the money position beside them.
 *
 * Reconciliation is the ledger's own arithmetic (charges vs payments vs refunds vs credits per
 * currency) — never a restatement of mutable invoice fields.
 */
const PAGE_SIZE = 100;

export default function AdminBillingPage() {
  const [invoices, setInvoices] = useState(null);
  const [total, setTotal] = useState(0);
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [recon, setRecon] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async (params = {}) => {
    setError('');
    try {
      const [list, rec] = await Promise.all([
        adminApi.adminInvoices({ limit: PAGE_SIZE, ...params }),
        adminApi.adminReconciliation(),
      ]);
      setInvoices(list.invoices ?? []);
      setTotal(list.total ?? 0);
      setRecon(rec);
    } catch (e) {
      setInvoices([]);
      setError(describeError(e));
    }
  }, []);

  useEffect(() => { load({ page: 1 }); }, [load]);

  const filterParams = (nextStatus = status, nextPage = 1) => ({
    ...(nextStatus ? { status: nextStatus } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
    page: nextPage,
  });

  const applyFilters = (nextStatus = status) => {
    setPage(1);
    load(filterParams(nextStatus, 1));
  };

  const goToPage = (nextPage) => {
    setPage(nextPage);
    load(filterParams(status, nextPage));
  };

  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Billing</h1>
          <p className="muted">Invoices across all accounts, with the ledger's money position.</p>
        </div>
        <Link className="btn btn-ghost" to="/admin/billing/ledger">Ledger</Link>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {recon && (
        <section className="card">
          <h2>Money position (USD)</h2>
          <div className="summary-grid">
            <div className="card summary-card">
              <span className="summary-label">Total billed</span>
              <span className="summary-value">{formatMoney(recon.charges)}</span>
            </div>
            <div className="card summary-card">
              <span className="summary-label">Total collected</span>
              <span className="summary-value">{formatMoney(recon.payments)}</span>
            </div>
            <div className="card summary-card">
              <span className="summary-label">Total outstanding</span>
              <span className="summary-value">{formatMoney(recon.outstanding)}</span>
            </div>
            <div className="card summary-card">
              <span className="summary-label">Total refunded</span>
              <span className="summary-value">{formatMoney(recon.refunds)}</span>
            </div>
          </div>
          <p className="muted">Credits {formatMoney(recon.credits)}.</p>
          {Object.keys(recon.otherCurrencies ?? {}).length > 0 && (
            <p className="muted">Other currencies: {Object.entries(recon.otherCurrencies).map(([code, t]) => `${code} outstanding ${t.outstanding}`).join(' · ')}</p>
          )}
          <p className="muted">{recon.note}</p>
          {recon.report && (
            <div>
              <h3>Reconciliation health</h3>
              <p>
                <strong>{humanizeStatus(recon.report.status)}</strong>{' '}
                <span className="muted">
                  {recon.report.summary?.totalViolations ?? 0} violation(s) ·{' '}
                  {recon.report.summary?.totalInvoicesAudited ?? 0} invoices ·{' '}
                  {recon.report.summary?.totalOrdersAudited ?? 0} orders ·{' '}
                  {recon.report.summary?.totalPaymentsAudited ?? 0} payments ·{' '}
                  {recon.report.summary?.totalLedgerEntriesAudited ?? 0} ledger entries audited
                </span>
              </p>
              <ul className="list">
                {Object.entries(recon.report.invariantChecks ?? {}).map(([name, ok]) => (
                  <li key={name}>{name.replace(/_/g, ' ')}: <strong>{ok ? 'pass' : 'FAIL'}</strong></li>
                ))}
              </ul>
              {(recon.report.violations ?? []).map((v) => (
                <p key={`${v.invariant}-${v.recordId}`} className="muted">
                  {v.invariant}: {v.description} (record {v.recordId})
                </p>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="card">
        <div className="page-head" style={{ marginBottom: 0 }}>
          <h2>Invoices ({total})</h2>
          <div className="field" style={{ minWidth: 180 }}>
            <label htmlFor="inv-status">Status</label>
            <select id="inv-status" value={status} onChange={(e) => { setStatus(e.target.value); applyFilters(e.target.value); }}>
              {STATUSES.map((s) => <option key={s || 'all'} value={s}>{s || 'all'}</option>)}
            </select>
          </div>
          <form className="field row" role="search" onSubmit={(e) => { e.preventDefault(); applyFilters(); }}>
            <label htmlFor="inv-search">Search</label>
            <input
              id="inv-search"
              type="search"
              value={search}
              placeholder="Invoice number or customer email"
              onChange={(e) => setSearch(e.target.value)}
            />
            <button className="btn btn-ghost" type="submit">Search</button>
          </form>
        </div>
        {invoices === null ? (
          <p className="muted">Loading invoices…</p>
        ) : invoices.length === 0 ? (
          <p className="muted">No invoices match.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Number</th>
                  <th scope="col">Order</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Total</th>
                  <th scope="col">Paid</th>
                  <th scope="col">Due</th>
                  <th scope="col">Status</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {invoices.map((inv) => (
                  <tr key={inv.id}>
                    <td><strong>{inv.number}</strong></td>
                    <td>{inv.orderNumber ?? '—'}</td>
                    <td>{inv.userEmail ?? inv.userId}</td>
                    <td>{formatMoney(inv.total, inv.currency)}</td>
                    <td>{formatMoney(inv.amountPaid ?? 0, inv.currency)}</td>
                    <td>{formatDate(inv.dueAt)}</td>
                    <td><span className={statusClass(inv.status)}>{humanizeStatus(inv.status)}</span></td>
                    <td><Link className="btn btn-ghost" to={`/admin/billing/invoices/${inv.id}`}>Open</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pageCount > 1 && (
          <div className="row">
            <button className="btn btn-ghost" type="button" disabled={page <= 1} onClick={() => goToPage(page - 1)}>Previous</button>
            <span className="muted">Page {page} of {pageCount}</span>
            <button className="btn btn-ghost" type="button" disabled={page >= pageCount} onClick={() => goToPage(page + 1)}>Next</button>
          </div>
        )}
      </section>
    </div>
  );
}
