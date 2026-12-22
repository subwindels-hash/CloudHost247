import React, { useCallback, useEffect, useState } from 'react';
import { adminApi, describeError } from '../lib/api.js';
import { formatDate, humanizeStatus, statusClass } from '../lib/format.js';

/**
 * AI operations (Phase 7): Super-Admin monitoring over the agent task engine.
 *
 * Everything on this page is computed server-side from the task and event rows —
 * if a number is shown here, the rows behind it exist. The attention queue lists
 * the tasks a human should look at (failed, outcome-unknown, reconciliation
 * required, escalated) with the reason each one carries; per-agent completion
 * rates are null — rendered "—" — until something has actually concluded.
 */

const STATUS_ORDER = [
  'UNDERSTANDING', 'INFORMATION_GATHERING', 'AWAITING_INFORMATION', 'AVAILABILITY_CHECK',
  'RECOMMENDATION', 'AWAITING_APPROVAL', 'EXECUTION', 'VERIFICATION', 'COMPLETED',
  'FAILED', 'CANCELLED', 'ESCALATED', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED',
];

export default function AdminAiOpsPage() {
  const [overview, setOverview] = useState(null);
  const [attention, setAttention] = useState(null);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const [ov, att] = await Promise.all([
        adminApi.adminAiOpsOverview(),
        adminApi.adminAiOpsAttention(),
      ]);
      setOverview(ov);
      setAttention(att.tasks ?? []);
    } catch (e) {
      setError(describeError(e));
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const totals = overview?.totals;
  const byStatus = totals?.byStatus ?? {};

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>AI operations</h1>
          <p className="muted">
            Agent task volumes, outcomes and review queues — computed live from the task records.
            {overview?.generatedAt ? ` As of ${formatDate(overview.generatedAt, { withTime: true })}.` : ''}
          </p>
        </div>
        <button className="btn btn-ghost" type="button" onClick={load}>Refresh</button>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}

      {!overview && !error && <p className="muted">Loading AI operations…</p>}

      {totals && (
        <>
          <section className="card">
            <div className="page-head" style={{ marginBottom: 0 }}>
              <h2>Overview</h2>
            </div>
            <dl className="detail-list">
              <dt>Total tasks</dt><dd>{totals.tasks}</dd>
              <dt>Created (24h)</dt><dd>{totals.createdLast24h}</dd>
              <dt>Needs attention</dt><dd>{totals.attentionCount}</dd>
              <dt>Escalated with a ticket</dt><dd>{totals.escalatedWithTicket}</dd>
              <dt>Stale executions</dt><dd>{totals.staleExecutions}</dd>
              <dt>Approvals expiring within 1h</dt><dd>{totals.approvalsExpiringSoon}</dd>
              <dt>Tool runs (24h)</dt><dd>{totals.toolRunsLast24h}</dd>
            </dl>
            <h3>By status</h3>
            <p>
              {STATUS_ORDER.map((s) => (
                <span key={s} className={`badge ${statusClass(s)}`} style={{ marginRight: 6 }}>
                  {humanizeStatus(s)}: {byStatus[s] ?? 0}
                </span>
              ))}
            </p>
          </section>

          <section className="card">
            <div className="page-head" style={{ marginBottom: 0 }}>
              <h2>Agents</h2>
            </div>
            {overview.agents.length === 0 ? (
              <p className="muted">No agent tasks yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Agent</th><th>Total</th><th>Completed</th><th>Failed</th>
                    <th>Cancelled</th><th>Escalated</th><th>In flight</th>
                    <th>Completion rate</th><th>Last activity</th>
                  </tr>
                </thead>
                <tbody>
                  {overview.agents.map((a) => (
                    <tr key={a.agent}>
                      <td>{a.agent}</td>
                      <td>{a.total}</td>
                      <td>{a.completed}</td>
                      <td>{a.failed}</td>
                      <td>{a.cancelled}</td>
                      <td>{a.escalated}</td>
                      <td>{a.inFlight}</td>
                      <td>{a.completionRate === null || a.completionRate === undefined ? '—' : `${a.completionRate}%`}</td>
                      <td>{a.lastActivityAt ? formatDate(a.lastActivityAt, { withTime: true }) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card">
            <div className="page-head" style={{ marginBottom: 0 }}>
              <h2>Tool runs</h2>
            </div>
            {(overview.tools ?? []).length === 0 ? (
              <p className="muted">No tool runs recorded yet.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Tool</th><th>Executed</th><th>Failed</th><th>Denied</th><th>Total</th></tr>
                </thead>
                <tbody>
                  {overview.tools.map((t) => (
                    <tr key={t.tool}>
                      <td>{t.tool}</td>
                      <td>{t.executed}</td>
                      <td>{t.failed}</td>
                      <td>{t.denied}</td>
                      <td>{t.total}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}

      {attention && (
        <section className="card">
          <div className="page-head" style={{ marginBottom: 0 }}>
            <h2>Attention queue</h2>
          </div>
          <p className="muted">Failed, outcome-unknown, reconciliation-required and escalated tasks — newest first.</p>
          {attention.length === 0 ? (
            <p className="muted">Nothing needs attention right now.</p>
          ) : (
            <table>
              <thead>
                <tr><th>Task</th><th>Agent</th><th>Status</th><th>Reason</th><th>Updated</th></tr>
              </thead>
              <tbody>
                {attention.map((t) => (
                  <tr key={t.id}>
                    <td>
                      {t.title || 'Untitled'}
                      <div className="muted">{t.id}</div>
                    </td>
                    <td>{t.agent}</td>
                    <td><span className={`badge ${statusClass(t.status)}`}>{humanizeStatus(t.status)}</span></td>
                    <td>{t.attentionReason}</td>
                    <td>{t.updatedAt ? formatDate(t.updatedAt, { withTime: true }) : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      )}
    </div>
  );
}
