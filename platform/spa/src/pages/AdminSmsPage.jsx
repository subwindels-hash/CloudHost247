import React, { useCallback, useEffect, useState } from 'react';
import { adminApi, describeError } from '../lib/api.js';
import { formatMoney, formatDate, humanizeStatus, statusClass } from '../lib/format.js';

const OPEN_STATUSES = ['pending', 'code_received'];

/**
 * Admin SMS: provider configuration at a glance, wallet balance, and staff-operated
 * verification sessions (buy a virtual number → watch for the incoming code → finish or
 * cancel for a refund). Sessions spend the provider wallet, so starting one demands an
 * explicit price cap; the provider's own refusals (cancel after a code arrived) surface
 * verbatim rather than being retried around.
 */

function BalanceView({ raw }) {
  if (!raw) return <span className="muted">—</span>;
  if (raw.error) return <span className="muted">{raw.error}</span>;
  const data = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const entries = Object.entries(data).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v));
  if (entries.length === 0) return <pre className="muted">{JSON.stringify(raw, null, 2)}</pre>;
  return (
    <dl className="detail-list">
      {entries.map(([key, value]) => (
        <React.Fragment key={key}>
          <dt>{key}</dt>
          <dd>{String(value)}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

export default function AdminSmsPage() {
  const [providers, setProviders] = useState(null);
  const [balances, setBalances] = useState({});
  const [sessions, setSessions] = useState(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [form, setForm] = useState({ service: 'tg', country: '', maxPrice: '', operator: '' });

  const load = useCallback(async () => {
    setError('');
    try {
      const [providerList, sessionList] = await Promise.all([
        adminApi.adminSmsProviders(),
        adminApi.adminSmsVerifications(),
      ]);
      const providerRows = providerList.providers ?? [];
      setProviders(providerRows);
      setSessions(sessionList.sessions ?? []);
      // Balances are best-effort garnish: a provider that cannot answer does not blank the page.
      const entries = await Promise.all(providerRows.filter((p) => p.available).map(async (p) => {
        try {
          const balance = await adminApi.adminSmsBalance(p.id);
          return [p.id, balance.balance];
        } catch (e) {
          return [p.id, { error: describeError(e) }];
        }
      }));
      setBalances(Object.fromEntries(entries));
    } catch (e) {
      setProviders([]);
      setSessions([]);
      setError(describeError(e));
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const replaceSession = (updated) => {
    setSessions((prev) => (prev ?? []).map((s) => (s.id === updated.id ? updated : s)));
  };

  const act = async (id, run) => {
    setBusyId(id);
    setError('');
    try {
      const result = await run();
      if (result?.session) replaceSession(result.session);
      if (result?.providerError) setError(result.providerError);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusyId('');
    }
  };

  const start = async (e) => {
    e.preventDefault();
    setError('');
    try {
      const started = await adminApi.adminSmsStartVerification({
        service: form.service.trim(),
        country: Number(form.country),
        maxPrice: Number(form.maxPrice),
        ...(form.operator.trim() ? { operator: form.operator.trim() } : {}),
      });
      setSessions((prev) => [started.session, ...(prev ?? [])]);
    } catch (err) {
      setError(describeError(err));
    }
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>SMS providers</h1>
          <p className="muted">Virtual numbers for receiving SMS codes — provider configuration, wallet balance, and verification sessions.</p>
        </div>
        <button className="btn btn-ghost" type="button" onClick={load}>Refresh</button>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {providers === null ? (
        <p className="muted">Loading providers…</p>
      ) : providers.length === 0 ? (
        <p className="muted">No SMS providers in this build.</p>
      ) : providers.map((provider) => (
        <section className="card" key={provider.id}>
          <div className="page-head" style={{ marginBottom: 0 }}>
            <h2>{provider.label}</h2>
            <strong>{provider.available ? 'Configured' : 'Not configured'}</strong>
          </div>
          {!provider.available && <p className="muted">{provider.reason}</p>}
          {provider.available && <BalanceView raw={balances[provider.id]} />}
        </section>
      ))}

      <section className="card">
        <h2>Start a verification</h2>
        <p className="muted">Buys one number for the service and country. The price cap is mandatory — the purchase is fixed-price at or below it.</p>
        <form className="field row" onSubmit={start}>
          <label>
            Service
            <input id="sms-service" value={form.service} required maxLength={4}
              onChange={(e) => setForm({ ...form, service: e.target.value })} />
          </label>
          <label>
            Country ID
            <input id="sms-country" type="number" min="0" max="999" required value={form.country}
              onChange={(e) => setForm({ ...form, country: e.target.value })} />
          </label>
          <label>
            Max price (USD)
            <input id="sms-maxprice" type="number" min="0.01" step="0.01" required value={form.maxPrice}
              onChange={(e) => setForm({ ...form, maxPrice: e.target.value })} />
          </label>
          <label>
            Operator (optional)
            <input id="sms-operator" value={form.operator}
              onChange={(e) => setForm({ ...form, operator: e.target.value })} />
          </label>
          <button className="btn" type="submit">Buy number</button>
        </form>
      </section>

      <section className="card">
        <h2>Verification sessions ({sessions?.length ?? 0})</h2>
        {sessions === null ? (
          <p className="muted">Loading sessions…</p>
        ) : sessions.length === 0 ? (
          <p className="muted">No verification sessions yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Number</th>
                  <th scope="col">Price</th>
                  <th scope="col">Status</th>
                  <th scope="col">Latest OTP</th>
                  <th scope="col">Started</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.phone}</strong>
                      <div className="muted">{s.service} · country {s.country}{s.operator ? ` · ${s.operator}` : ''}</div>
                    </td>
                    <td>{s.price == null ? '—' : formatMoney(s.price)}</td>
                    <td><span className={statusClass(s.status)}>{humanizeStatus(s.status)}</span></td>
                    <td>
                      {s.otp ? (
                        <>
                          <strong>{s.otp.code}</strong>
                          <div className="muted">{s.otp.text ?? ''}{s.otp.from ? ` · from ${s.otp.from}` : ''}</div>
                        </>
                      ) : '—'}
                    </td>
                    <td>{formatDate(s.createdAt)}</td>
                    <td>
                      {OPEN_STATUSES.includes(s.status) ? (
                        <span className="row">
                          <button className="btn btn-ghost" type="button" disabled={busyId === s.id}
                            onClick={() => act(s.id, () => adminApi.adminSmsVerification(s.id))}>Refresh</button>
                          <button className="btn btn-ghost" type="button" disabled={busyId === s.id}
                            onClick={() => act(s.id, () => adminApi.adminSmsFinishVerification(s.id))}>Finish</button>
                          <button className="btn btn-ghost" type="button" disabled={busyId === s.id}
                            onClick={() => act(s.id, () => adminApi.adminSmsCancelVerification(s.id))}>Cancel</button>
                        </span>
                      ) : (
                        <span className="muted">Closed{s.cancelReason ? `: ${s.cancelReason}` : ''}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
