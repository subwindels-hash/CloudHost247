/**
 * Account intelligence (Phase 4 of the autonomous-assistant program).
 *
 * The Account Agent answers account-specific questions from the customer's own verified
 * rows — and only from those rows. Two deterministic layers, no model:
 *
 *  · `classifyAccountIntent` maps a message to one allowlisted read tool (or greeting /
 *    done / unmatched). Keyword order is deliberate: SSL is tested before domains so
 *    "when does my SSL expire?" is never answered with a domain list, and payment
 *    failure is tested before invoices so a declined card is not reported as a bill.
 *  · `composeAnswer` renders the tool's data verbatim — amounts, dates, reasons exactly
 *    as stored. An empty result renders as an honest empty ("no failed payments in the
 *    last 30 days"), never as an invented explanation. A missing failure reason renders
 *    as "no reason recorded"; the assistant never diagnoses why a payment failed beyond
 *    what the payment row itself says.
 *
 * Windowed checks (expiring domains/SSL, failed payments) state their window in the
 * answer, so "none" is never misread as "you have none at all".
 */
'use strict';

const INTENTS = [
  { intent: 'ssl_expiry', tool: 'account.ssl.expiring', pattern: /\bssl\b|certificate/, label: 'SSL certificates expiring soon (and any that failed)' },
  { intent: 'failed_payments', tool: 'account.payments.failed', pattern: /payment.*(fail|declin|reject|refus)|declined|failed payment|payment failed/, label: 'Recent failed payments and the reasons recorded for them' },
  { intent: 'domains_expiring', tool: 'account.domains.list', pattern: /\bdomain/, label: 'Your domains expiring soon' },
  { intent: 'invoices', tool: 'account.invoices.list', pattern: /invoice|unpaid|\bbill\b|amount due|do i owe/, label: 'Your invoices and amounts due' },
  { intent: 'services', tool: 'account.subscriptions.list', pattern: /service|subscription|\bplan\b|what do i have/, label: 'The services and plans on your account' },
  { intent: 'profile', tool: 'account.profile', pattern: /my account|account summary|account overview|profile/, label: 'An overview of your account' },
];

const CAPABILITIES = INTENTS.map(({ intent, label }) => ({ intent, label }));

function classifyAccountIntent(message) {
  const text = String(message ?? '').trim().toLowerCase();
  if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(text)) return { kind: 'greeting' };
  if (/^(thanks|thank you|that'?s all|thats all|done|no thanks)\b/.test(text)) return { kind: 'done' };
  for (const entry of INTENTS) {
    if (entry.pattern.test(text)) return { kind: 'intent', intent: entry.intent, tool: entry.tool };
  }
  return { kind: 'unknown' };
}

const approx = (n) => (n === null || n === undefined ? 'unknown' : String(n));

function cappedLines(lines, cap = 5) {
  if (lines.length <= cap) return lines;
  return [...lines.slice(0, cap), `…and ${lines.length - cap} more.`];
}

function composeAnswer(intent, data, { days = 30 } = {}) {
  switch (intent) {
    case 'failed_payments': {
      const payments = data?.payments ?? [];
      if (payments.length === 0) {
        return { headline: `I checked your payments from the last ${days} days: none failed.`, lines: [] };
      }
      return {
        headline: `${payments.length} failed payment${payments.length === 1 ? '' : 's'} in the last ${days} days:`,
        lines: payments.map((p) => [
          `${approx(p.amount)} ${approx(p.currency)} via ${approx(p.gateway)} on ${approx(p.createdAt)}`,
          p.failureReason ? `— reason recorded: ${p.failureReason}` : '— no reason recorded',
        ].join(' ')),
      };
    }
    case 'invoices': {
      const invoices = data?.invoices ?? [];
      if (invoices.length === 0) return { headline: 'You have no invoices on record.', lines: [] };
      return {
        headline: `Your invoices (newest first):`,
        lines: cappedLines(invoices.map((inv) => {
          const due = inv.amountDue > 0
            ? `${inv.amountDue} ${inv.currency} due${inv.dueDate ? ` by ${inv.dueDate}` : ''}`
            : 'nothing due';
          return `${inv.invoiceNumber} — ${inv.status}, ${due}`;
        })),
      };
    }
    case 'services': {
      const subs = data?.subscriptions ?? [];
      if (subs.length === 0) return { headline: 'You have no subscriptions on record.', lines: [] };
      return {
        headline: `Services on your account:`,
        lines: cappedLines(subs.map((s) => `${s.planName ?? s.planId ?? 'Plan'} — ${s.status}${s.billingCycle ? `, billed ${s.billingCycle}` : ''}`)),
      };
    }
    case 'domains_expiring': {
      const domains = data?.domains ?? [];
      const windowDays = data?.windowDays ?? days;
      if (domains.length === 0) {
        return { headline: `No domains are expiring within the next ${windowDays} days.`, lines: [] };
      }
      return {
        headline: `Domains expiring within ${windowDays} days:`,
        lines: domains.map((d) => `${d.domainName} expires ${approx(d.expiresAt)} (${approx(d.daysUntilExpiry)} days)${d.autoRenew ? ', auto-renew on' : ''}`),
      };
    }
    case 'ssl_expiry': {
      const certs = data?.certificates ?? [];
      const windowDays = data?.windowDays ?? days;
      if (certs.length === 0) {
        return { headline: `No SSL certificates are expiring within ${windowDays} days, and none have failed.`, lines: [] };
      }
      return {
        headline: `SSL certificates to watch (expiring within ${windowDays} days, plus any failed):`,
        lines: certs.map((c) => (String(c.status ?? '').toLowerCase() === 'failed'
          ? `SSL for ${c.domainName} — status: failed (please contact support)`
          : `SSL for ${c.domainName} expires ${approx(c.expiresAt)} (${approx(c.daysUntilExpiry)} days)${c.autoRenew ? ', auto-renew on' : ''}`)),
      };
    }
    case 'profile': {
      const m = data?.metrics ?? {};
      const lines = [
        `${approx(m.servicesActive)} active services (${approx(m.servicesTotal)} total)`,
        `${approx(m.subscriptionsActive)} active subscription(s), ${approx(m.subscriptionsAtRisk)} at risk`,
        m.invoicesUnpaid > 0
          ? `${m.invoicesUnpaid} unpaid invoice(s) (${approx(m.invoicesOverdue)} overdue) totalling ${approx(m.unpaidAmountTotal)} ${approx(m.currency)}`
          : 'No unpaid invoices',
        `${approx(m.failedPayments30d)} failed payment(s) in the last 30 days`,
        `${approx(m.domainsTotal)} domain(s) on the account`,
        `${approx(m.ticketsOpen)} open support ticket(s) (${approx(m.ticketsTotal)} total)`,
      ];
      return { headline: `Account summary as of ${approx(data?.asOf)}:`, lines };
    }
    default:
      return { headline: 'I could not check that.', lines: [] };
  }
}

module.exports = {
  INTENTS,
  CAPABILITIES,
  classifyAccountIntent,
  composeAnswer,
};
