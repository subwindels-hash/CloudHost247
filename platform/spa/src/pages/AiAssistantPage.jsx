import React, { useCallback, useEffect, useState } from 'react';
import { aiApi, describeError } from '../lib/api.js';
import { formatDate, humanizeStatus, statusClass } from '../lib/format.js';

/**
 * AI Assistant — the customer-facing surface of the agent task engine.
 *
 * Three consultations, one page: sales advice (hosting, domains, SSL, email — priced
 * live from the catalog and approved before anything is ordered), account questions
 * (answered from your own records), and technical support (checks on your services,
 * escalating to a real ticket with the diagnosis attached). Every exchange is a task:
 * it keeps its status, its event history, and its place in the list below, and the
 * buttons on a task do exactly what the server allows in its current state — approve
 * at the approval gate, place the order after approval, reconcile when an outcome
 * could not be verified. Nothing here takes payment: ordering produces an invoice
 * to pay in Billing.
 */

const SALES_AGENTS = ['sales.agent', 'purchasing.agent'];
const CONVERSATIONAL = ['UNDERSTANDING', 'INFORMATION_GATHERING', 'AWAITING_INFORMATION'];

function RecommendationView({ rec }) {
  if (!rec) return null;
  return (
    <div>
      {rec.domainCheck && (
        <p>
          Domain <strong>{rec.domainCheck.domain}</strong>: {rec.domainCheck.status}
          {rec.domainCheck.source ? ` (via ${rec.domainCheck.source})` : ''}
          {rec.domainCheck.reason ? ` — ${rec.domainCheck.reason}` : ''}
        </p>
      )}
      <table>
        <thead><tr><th>Part</th><th>Product / plan</th><th>Cycle</th><th>Price</th></tr></thead>
        <tbody>
          {rec.items.map((i) => (
            <tr key={`${i.role}-${i.planSlug}`}>
              <td>{humanizeStatus(i.role)}</td>
              <td>{i.productName} — {i.planName}</td>
              <td>{i.billingCycle}</td>
              <td>{i.price} {i.currency}{i.setupFee > 0 ? ` (+ ${i.setupFee} setup)` : ''}</td>
            </tr>
          ))}
          {(rec.addOns ?? []).map((i) => (
            <tr key={`addon-${i.role}-${i.planSlug}`}>
              <td>{humanizeStatus(i.role)} <span className="muted">(optional add-on, not in total)</span></td>
              <td>{i.productName} — {i.planName}</td>
              <td>{i.billingCycle}</td>
              <td>{i.price} {i.currency}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p><strong>First term: {rec.firstTermTotal} {rec.currency}</strong></p>
      {rec.overBudget === true && (
        <p className="muted">Note: this is above the budget you mentioned.</p>
      )}
      {(rec.notes ?? []).map((n) => <p key={n} className="muted">{n}</p>)}
    </div>
  );
}

function AnswerView({ answer }) {
  if (!answer) return null;
  return (
    <div>
      <p><strong>{answer.headline}</strong></p>
      {answer.lines?.length > 0 && (
        <ul>
          {answer.lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
    </div>
  );
}

function ReplyView({ reply }) {
  if (!reply) return null;
  return (
    <div>
      {reply.message && <p>{reply.message}</p>}
      {reply.ticket && (
        <p>
          Support ticket <strong>{reply.ticket.reference}</strong> opened
          {reply.ticket.assigned ? ' and assigned to a representative' : ' and queued for the support team'}.
        </p>
      )}
      {reply.verificationFailed && (
        <p>Your order was submitted but could not be verified automatically, so it is marked for reconciliation rather than completion.</p>
      )}
      <AnswerView answer={reply.answer} />
      <RecommendationView rec={reply.recommendation} />
      {reply.questions?.length > 0 && (
        <ul>
          {reply.questions.map((q) => <li key={q.slot}>{q.question}</li>)}
        </ul>
      )}
      {reply.capabilities?.length > 0 && !reply.answer && (
        <p className="muted">
          {reply.capabilities.map((c) => c.label).join(' · ')}
        </p>
      )}
      {reply.nextSteps && <p className="muted">{reply.nextSteps}</p>}
    </div>
  );
}

export default function AiAssistantPage() {
  const [mode, setMode] = useState('sales');
  const [salesAgent, setSalesAgent] = useState('sales.agent');
  const [techAgent, setTechAgent] = useState('technical-support.agent');
  const [draft, setDraft] = useState('');
  const [followDraft, setFollowDraft] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reply, setReply] = useState(null);
  const [tasks, setTasks] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [detail, setDetail] = useState(null);

  const loadTasks = useCallback(async () => {
    try {
      const data = await aiApi.tasks();
      setTasks(data.tasks ?? []);
    } catch (e) {
      setError(describeError(e));
    }
  }, []);

  const loadDetail = useCallback(async (id) => {
    if (!id) { setDetail(null); return; }
    try {
      setDetail(await aiApi.task(id));
    } catch (e) {
      setError(describeError(e));
    }
  }, []);

  useEffect(() => { loadTasks(); }, [loadTasks]);
  useEffect(() => { loadDetail(selectedId); }, [selectedId, loadDetail]);

  const refresh = useCallback(async (id) => {
    await loadTasks();
    if (id) await loadDetail(id);
  }, [loadTasks, loadDetail]);

  async function sendNew() {
    const message = draft.trim();
    if (!message) return;
    setBusy('send'); setError(''); setNotice('');
    try {
      let res;
      if (mode === 'sales') res = await aiApi.salesMessage({ agent: salesAgent, message });
      else if (mode === 'account') res = await aiApi.accountMessage({ message });
      else res = await aiApi.techsupportMessage({ agent: techAgent, message });
      setReply(res);
      setDraft('');
      if (res.task?.id) setSelectedId(res.task.id);
      await refresh(res.task?.id ?? selectedId);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy('');
    }
  }

  async function sendFollow(task) {
    const message = followDraft.trim();
    if (!message) return;
    setBusy('follow'); setError(''); setNotice('');
    try {
      let res;
      if (SALES_AGENTS.includes(task.agent)) res = await aiApi.salesMessage({ taskId: task.id, message });
      else if (task.agent === 'account.agent') res = await aiApi.accountMessage({ taskId: task.id, message });
      else res = await aiApi.techsupportMessage({ taskId: task.id, message });
      setReply(res);
      setFollowDraft('');
      await refresh(task.id);
    } catch (e) {
      setError(describeError(e));
      await refresh(task.id);
    } finally {
      setBusy('');
    }
  }

  async function act(kind, task) {
    setBusy(kind); setError(''); setNotice('');
    try {
      let res;
      if (kind === 'approve') res = await aiApi.taskApprove(task.id);
      else if (kind === 'reject') res = await aiApi.taskReject(task.id);
      else if (kind === 'cancel') res = await aiApi.taskCancel(task.id);
      else if (kind === 'prepare') res = await aiApi.prepareCheckout(task.id);
      else if (kind === 'execute') res = await aiApi.taskExecute(task.id);
      else res = await aiApi.taskReconcile(task.id);
      if (res?.nextSteps) setNotice(res.nextSteps);
      if (res?.order?.reference) setNotice(`Order ${res.order.reference} — ${res.order.total} ${res.order.currency}. ${res.nextSteps ?? ''}`);
      setReply(res);
      await refresh(task.id);
    } catch (e) {
      setError(describeError(e));
      await refresh(task.id);
    } finally {
      setBusy('');
    }
  }

  const task = detail?.task ?? null;
  const events = detail?.events ?? [];
  const canContinue = task && (CONVERSATIONAL.includes(task.status)
    || (SALES_AGENTS.includes(task.agent) && task.status === 'AWAITING_APPROVAL'));
  const isTerminal = task && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(task.status);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>AI Assistant</h1>
          <p className="muted">
            Sales advice, account answers and technical help from CloudHost247’s agents —
            every consultation is a task you can follow below.
          </p>
        </div>
        <button className="btn btn-ghost" type="button" onClick={() => refresh(selectedId)}>Refresh</button>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {notice && <div className="alert" role="status">{notice}</div>}

      <section className="card">
        <h2>Start a consultation</h2>
        <div className="field row">
          <button type="button" className={mode === 'sales' ? 'btn' : 'btn btn-ghost'} onClick={() => setMode('sales')}>Sales advice</button>
          <button type="button" className={mode === 'account' ? 'btn' : 'btn btn-ghost'} onClick={() => setMode('account')}>Account questions</button>
          <button type="button" className={mode === 'tech' ? 'btn' : 'btn btn-ghost'} onClick={() => setMode('tech')}>Technical help</button>
        </div>
        {mode === 'sales' && (
          <p className="muted">
            Tell us what you are setting up — for example: “I want to host my business website. I need a domain, SSL and professional email.”
          </p>
        )}
        {mode === 'account' && (
          <p className="muted">
            Ask about your own records — for example: “Why did my payment fail?” or “When does my SSL expire?”
          </p>
        )}
        {mode === 'tech' && (
          <p className="muted">
            Describe the problem — for example: “My website is down” or “Is my deployment stuck?”
          </p>
        )}
        <div className="field row">
          {mode === 'sales' && (
            <select value={salesAgent} onChange={(e) => setSalesAgent(e.target.value)} aria-label="Sales agent">
              <option value="sales.agent">Sales agent</option>
              <option value="purchasing.agent">Purchasing agent</option>
            </select>
          )}
          {mode === 'tech' && (
            <select value={techAgent} onChange={(e) => setTechAgent(e.target.value)} aria-label="Support agent">
              <option value="technical-support.agent">Technical support</option>
              <option value="customer-support.agent">Customer support</option>
            </select>
          )}
          <input
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') sendNew(); }}
            placeholder="Type your message…"
            aria-label="Message to the AI assistant"
            style={{ flex: 1 }}
          />
          <button type="button" className="btn" onClick={sendNew} disabled={busy === 'send' || !draft.trim()}>
            {busy === 'send' ? 'Sending…' : 'Ask'}
          </button>
        </div>
        <ReplyView reply={reply} />
      </section>

      <section className="card">
        <h2>Your consultations</h2>
        {tasks === null && <p className="muted">Loading your consultations…</p>}
        {tasks?.length === 0 && <p className="muted">No consultations yet — start one above.</p>}
        {tasks?.length > 0 && (
          <table>
            <thead><tr><th>Consultation</th><th>Agent</th><th>Status</th><th>Updated</th></tr></thead>
            <tbody>
              {tasks.map((t) => (
                <tr key={t.id} onClick={() => setSelectedId(t.id)} style={{ cursor: 'pointer' }}>
                  <td>{t.title || 'Untitled'}<div className="muted">{t.id}</div></td>
                  <td>{t.agent}</td>
                  <td><span className={`badge ${statusClass(t.status)}`}>{humanizeStatus(t.status)}</span></td>
                  <td>{t.updatedAt ? formatDate(t.updatedAt, { withTime: true }) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {task && (
        <section className="card">
          <div className="page-head" style={{ marginBottom: 0 }}>
            <h2>{task.title || 'Consultation'}</h2>
            <span className={`badge ${statusClass(task.status)}`}>{humanizeStatus(task.status)}</span>
          </div>
          <p className="muted">Agent: {task.agent}</p>

          {task.approvalExpiresAt && (
            <p>Approval window ends {formatDate(task.approvalExpiresAt, { withTime: true })}.</p>
          )}
          {task.recommendation && <RecommendationView rec={task.recommendation} />}
          {task.order && (
            <p>
              Order <strong>{task.order.reference}</strong> — {task.order.total} {task.order.currency}.
              {task.ticketReference ? '' : ' Your invoice is in Billing.'}
            </p>
          )}
          {task.ticketReference && <p>Support ticket <strong>{task.ticketReference}</strong> — follow it under Support.</p>}
          {task.outcome && <p>{task.outcome}</p>}
          {task.failureReason && <p>Reason: {task.failureReason}</p>}

          {!isTerminal && (
            <div className="field row">
              {task.status === 'AWAITING_APPROVAL' && (
                <>
                  <button type="button" className="btn" onClick={() => act('approve', task)} disabled={!!busy}>Approve</button>
                  <button type="button" className="btn btn-ghost" onClick={() => act('reject', task)} disabled={!!busy}>Reject</button>
                </>
              )}
              {task.status === 'EXECUTION' && SALES_AGENTS.includes(task.agent) && !task.order && (
                <>
                  <button type="button" className="btn btn-ghost" onClick={() => act('prepare', task)} disabled={!!busy}>Prepare checkout</button>
                  <button type="button" className="btn" onClick={() => act('execute', task)} disabled={!!busy}>Place order &amp; verify</button>
                </>
              )}
              {['VERIFICATION', 'OUTCOME_UNKNOWN', 'RECONCILIATION_REQUIRED'].includes(task.status) && (
                <button type="button" className="btn" onClick={() => act('reconcile', task)} disabled={!!busy}>Reconcile now</button>
              )}
              <button type="button" className="btn btn-ghost" onClick={() => act('cancel', task)} disabled={!!busy}>Cancel consultation</button>
            </div>
          )}

          {canContinue && (
            <div className="field row">
              <input
                type="text"
                value={followDraft}
                onChange={(e) => setFollowDraft(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') sendFollow(task); }}
                placeholder="Continue this consultation…"
                aria-label="Follow-up message"
                style={{ flex: 1 }}
              />
              <button type="button" className="btn" onClick={() => sendFollow(task)} disabled={busy === 'follow' || !followDraft.trim()}>
                {busy === 'follow' ? 'Sending…' : 'Send'}
              </button>
            </div>
          )}

          <h3>History</h3>
          {events.length === 0 ? (
            <p className="muted">No events yet.</p>
          ) : (
            <ul>
              {events.map((e) => (
                <li key={e.id}>
                  <strong>{humanizeStatus(e.type)}</strong> — {e.summary ?? ''}
                  <span className="muted"> ({e.createdAt ? formatDate(e.createdAt, { withTime: true }) : ''})</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
