import { drainGa4Purchases } from '../marketing/ga4-purchase-delivery';
import { runVisitorIntelligenceRetentionCycle } from '../visitor-intelligence/retention-worker';
import 'dotenv/config';
import { loadEnv } from '../config/env';
import { getPool, closePool } from '../db/pool';
import { processNextJob, recoverOrphanedJobs, type JobContext } from './handlers';
import {
  SECURITY_NUMBER_SWEEP_INTERVAL_MS,
  SECURITY_PIN_SWEEP_INTERVAL_MS,
  UNVERIFIED_ACCOUNT_SWEEP_INTERVAL_MS,
  scheduleHealthChecks,
  sweepExpiredSupportSessions,
  sweepSecurityNumbers,
  sweepSecurityPinNotices,
  sweepSecurityPins,
  sweepSubscriptions,
  sweepUnverifiedAccounts,
} from './sweeps';
import { sweepOperatingSystemLifecycle } from '../services/os-lifecycle-service';
import { sweepScheduledTerminations } from '../services/server-termination-service';
import { deliverNotificationOutbox } from '../services/notification-outbox-service';
import { drainCapiOutbox, pruneMarketingRetention } from '../marketing/capi-worker';
import { drainTikTokOutbox } from '../tiktok/events-api-worker';
import { deliverAuthEmailOutbox } from '../services/auth-recovery-service';
import { deliverPinVerificationEmails } from '../services/security-pin-email-service';
import { pinKeyOrNull } from '../lib/pin-key';
import { reconcileServerState } from '../services/infrastructure-reconciliation-service';
import { revalidateProviderImages } from '../services/os-image-revalidation-service';
import { runRevenueGuardianCycle } from '../revenue-guardian/jobs/scheduler';
import { runFraudSentinelCycle } from '../fraud-sentinel/jobs/scheduler';
import { sweepCloudflareJobs } from './cloudflare-sweep';
import { syncDisplayRates, FxFeedError } from '../services/fx-service';
import { sweepDomainServices, DOMAIN_SERVICES_SWEEP_INTERVAL_MS } from './domain-services-sweep';
import { sweepEmailTrace, EMAIL_TRACE_SWEEP_INTERVAL_MS } from './email-trace-sweep';
import { runAiSweep, AI_SWEEP_INTERVAL_MS } from '../ai-os/jobs/sweep';
import { sweepWebsiteKnowledge, WEBSITE_KNOWLEDGE_INTERVAL_MS } from '../ai-website/knowledge-worker';
import { refreshCommunitySolutions, COMMUNITY_REFRESH_INTERVAL_MS } from '../community/community-knowledge';
import { monitorSweep, providerHealthSweep, resolverHealthSweep } from '../tools/worker/sweep';
import { getSetting } from '../db/ops-tables';
import type { EngineOptions } from '../deployments/engine';
import {
  DEFAULT_WORKER_CYCLE_LEASE_NAME,
  withWorkerCycleLease,
} from './worker-lease';
import { parseWorkerOnceMode, runWorkerLoop, type WorkerCycleOutcome } from './runtime';

const HEALTHCHECK_INTERVAL_MS = 60_000;
const SUBSCRIPTION_SWEEP_INTERVAL_MS = 5 * 60_000;
// OS end-of-life dates move at most once a day; hourly is frequent enough and cheap.
const OS_LIFECYCLE_SWEEP_INTERVAL_MS = 60 * 60_000;
// Scheduled cancellations are day-granular in practice; a 15-minute sweep destroys them promptly
// after the paid term ends without polling the database hard.
const TERMINATION_SWEEP_INTERVAL_MS = 15 * 60_000;
// Notification emails are queued, not sent inline, so this drain is what actually delivers them.
const NOTIFICATION_OUTBOX_INTERVAL_MS = 60_000;
// Provider state drifts slowly and each check is a provider API call, so the sweep walks a
// bounded batch of the oldest-checked servers every ten minutes rather than polling everything.
const RECONCILIATION_INTERVAL_MS = 10 * 60_000;
// Image catalogs change on the scale of provider releases, so a six-hourly pass over the stalest
// mappings is enough to catch a withdrawn image long before a customer orders it.
const IMAGE_REVALIDATION_INTERVAL_MS = 6 * 60 * 60_000;
// Revenue Guardian automation cycle: the sweep runs every 5 minutes, but each job only actually
// executes once per admin-configured schedule bucket (run_key lock) — see
// src/revenue-guardian/jobs/scheduler.ts. Frequent sweeping just means a due bucket is picked up
// promptly; it never causes double execution.
const REVENUE_GUARDIAN_SWEEP_INTERVAL_MS = 5 * 60_000;
// Fraud Sentinel detection cycle: the sweep runs every 5 minutes, but each job executes at most once
// per admin-configured schedule bucket (unique run_key lock) — see
// src/fraud-sentinel/jobs/scheduler.ts. Sweeping often only means a due bucket is picked up promptly.
const FRAUD_SENTINEL_SWEEP_INTERVAL_MS = 5 * 60_000;
// Cloudflare durable job queue: claim-lease with per-job backoff, so sweeping often is cheap.
const CLOUDFLARE_SWEEP_INTERVAL_MS = 60_000;
// Tools Center: provider/resolver probes are external API/DNS calls, so they run on a slower
// cadence than the monitor sweep, which is due-driven and cheap when nothing is stale.
const TOOLS_HEALTH_SWEEP_INTERVAL_MS = 15 * 60_000;
const TOOLS_MONITOR_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Display-currency rates are refreshed from the WHMCS addon feed; the addon itself updates on its own schedule. */
const FX_SYNC_INTERVAL_MS = 30 * 60_000;

interface WorkerLogger {
  log(message: string): void;
  error(message: string): void;
}

interface WorkerSchedule {
  lastHealthSweep: number;
  lastSubscriptionSweep: number;
  lastOsLifecycleSweep: number;
  lastTerminationSweep: number;
  lastNotificationDrain: number;
  lastMarketingDrain: number;
  lastMarketingRetention: number;
  lastVisitorIntelligenceRetention: number;
  lastReconciliation: number;
  lastImageRevalidation: number;
  lastSecurityNumberSweep: number;
  lastSecurityPinSweep: number;
  lastUnverifiedAccountSweep: number;
  lastRevenueGuardianSweep: number;
  lastFraudSentinelSweep: number;
  lastCloudflareSweep: number;
  lastDomainServicesSweep: number;
  lastAiControlPlaneSweep: number;
  lastToolsHealthSweep: number;
  lastToolsMonitorSweep: number;
  lastFxSync: number;
  lastEmailTraceSweep: number;
  lastWebsiteKnowledgeSweep: number;
  lastCommunitySolutionRefresh: number;
}

function createWorkerSchedule(): WorkerSchedule {
  return {
    lastHealthSweep: 0,
    lastSubscriptionSweep: 0,
    lastOsLifecycleSweep: 0,
    lastTerminationSweep: 0,
    lastNotificationDrain: 0,
    lastMarketingDrain: 0,
    lastMarketingRetention: 0,
    lastVisitorIntelligenceRetention: 0,
    lastReconciliation: 0,
    lastImageRevalidation: 0,
    lastSecurityNumberSweep: 0,
    lastSecurityPinSweep: 0,
    lastUnverifiedAccountSweep: 0,
    lastRevenueGuardianSweep: 0,
    lastFraudSentinelSweep: 0,
    lastCloudflareSweep: 0,
    lastDomainServicesSweep: 0,
    lastAiControlPlaneSweep: 0,
    lastToolsHealthSweep: 0,
    lastToolsMonitorSweep: 0,
    lastFxSync: 0,
    lastEmailTraceSweep: 0,
    lastWebsiteKnowledgeSweep: 0,
    lastCommunitySolutionRefresh: 0,
  };
}

function engineOptions(simulationMode: boolean, kubernetesEnabled: boolean): EngineOptions {
  return { simulationMode, kubernetesEnabled };
}

/**
 * Executes one bounded worker cycle. This same cycle is used by a supervised long-running
 * process and by cPanel's `worker:once` cron command; `schedule` keeps interval-gated tasks from
 * running on every tight persistent-loop iteration. A fresh one-shot process has a fresh
 * schedule, which intentionally makes all periodic checks due once per Cron invocation.
 */
async function runWorkerCycle(
  ctx: JobContext,
  schedule: WorkerSchedule,
  logger: WorkerLogger,
  concurrency: number,
  authEmailEnv: ReturnType<typeof loadEnv>
): Promise<WorkerCycleOutcome> {
  let didWork = false;
  const recovered = await recoverOrphanedJobs(ctx);
  didWork ||= recovered > 0;

  // Drain at most the configured number of deployment jobs in one cycle. Each individual claim
  // is protected by its own row lease; this is safe even when a failed old Cron process is later
  // recovered after the cycle lease expires.
  const claimed: Array<Promise<unknown>> = [];
  for (let slot = 0; slot < concurrency; slot += 1) {
    claimed.push(processNextJob(ctx));
  }
  const processed = await Promise.all(claimed);
  didWork ||= processed.some((job) => job !== null);

  const now = Date.now();
  if (now - schedule.lastHealthSweep >= HEALTHCHECK_INTERVAL_MS) {
    schedule.lastHealthSweep = now;
    const scheduled = await scheduleHealthChecks(ctx.db);
    didWork ||= scheduled > 0;
    if (scheduled > 0) logger.log(`[worker:${ctx.workerId}] scheduled ${scheduled} health check job(s)`);
  }
  if (now - schedule.lastSubscriptionSweep >= SUBSCRIPTION_SWEEP_INTERVAL_MS) {
    schedule.lastSubscriptionSweep = now;
    await sweepSubscriptions(ctx.db);
  }
  if (now - schedule.lastOsLifecycleSweep >= OS_LIFECYCLE_SWEEP_INTERVAL_MS) {
    schedule.lastOsLifecycleSweep = now;
    for (const change of await sweepOperatingSystemLifecycle(ctx.db)) {
      didWork ||= true;
      logger.log(
        `[worker:${ctx.workerId}] OS version ${change.displayName}: ${change.from} → ${change.to} (${change.notifiedServers} customer notice(s))`
      );
    }
  }
  if (now - schedule.lastTerminationSweep >= TERMINATION_SWEEP_INTERVAL_MS) {
    schedule.lastTerminationSweep = now;
    for (const terminated of await sweepScheduledTerminations(ctx.db)) {
      didWork ||= true;
      logger.log(
        `[worker:${ctx.workerId}] scheduled termination due for ${terminated.name}: ${terminated.jobId ? `job ${terminated.jobId}` : 'retired without a provider resource'}`
      );
    }
  }
  if (now - schedule.lastUnverifiedAccountSweep >= UNVERIFIED_ACCOUNT_SWEEP_INTERVAL_MS) {
    schedule.lastUnverifiedAccountSweep = now;
    const cleanup = await sweepUnverifiedAccounts(ctx.db, {
      onError: (userId, error) =>
        logger.error(`[worker:${ctx.workerId}] unverified-account cleanup failed for ${userId}, will retry: ${(error as Error).message}`),
    });
    if (!cleanup) {
      logger.log(`[worker:${ctx.workerId}] unverified-account cleanup paused: outbound email is not configured, so nobody can verify`);
    } else if (cleanup.deleted > 0) {
      didWork = true;
      logger.log(`[worker:${ctx.workerId}] deleted ${cleanup.deleted} account(s) that were not verified within five days`);
    }
  }
  if (now - schedule.lastNotificationDrain >= NOTIFICATION_OUTBOX_INTERVAL_MS) {
    schedule.lastNotificationDrain = now;
    const delivery = await deliverNotificationOutbox(ctx.db);
    didWork ||= delivery.claimed > 0;
    if (delivery.claimed > 0) {
      logger.log(
        `[worker:${ctx.workerId}] notification outbox: ${delivery.delivered} delivered, ${delivery.retrying} retrying, ${delivery.failed} failed, ${delivery.configurationRequired} awaiting configuration`
      );
    }
    const authDelivery = await deliverAuthEmailOutbox(ctx.db, { env: authEmailEnv });
    didWork ||= authDelivery.claimed > 0;
    if (authDelivery.claimed > 0) {
      logger.log(
        `[worker:${ctx.workerId}] authentication email outbox: ${authDelivery.delivered} delivered, ${authDelivery.retrying} retrying, ${authDelivery.failed} failed, ${authDelivery.cancelled} cancelled, ${authDelivery.configurationRequired} awaiting configuration`
      );
    }
    // Six-digit Security PIN verification codes are time-critical (10-minute TTL), so their queue
    // is drained on the same tick. Without a configured PIN key the drain parks the rows as
    // CONFIGURATION_REQUIRED instead of failing them.
    const pinDelivery = await deliverPinVerificationEmails(ctx.db, { pinKey: pinKeyOrNull() ?? undefined });
    didWork ||= pinDelivery.claimed > 0;
    if (pinDelivery.claimed > 0) {
      logger.log(
        `[worker:${ctx.workerId}] security pin email queue: ${pinDelivery.delivered} delivered, ${pinDelivery.retrying} retrying, ${pinDelivery.failed} failed, ${pinDelivery.cancelled} cancelled, ${pinDelivery.configurationRequired} awaiting configuration`
      );
    }
  }
  // Consent-aware Meta CAPI outbox. Disabled/unconfigured integrations are a cheap no-op.
  // The same drain runs in persistent and one-shot Cron modes; row leases prevent duplicates.
  if (now - schedule.lastMarketingDrain >= NOTIFICATION_OUTBOX_INTERVAL_MS) {
    schedule.lastMarketingDrain = now;
    const marketing = await drainCapiOutbox(ctx.db, { workerId: ctx.workerId });
    try {
      const ga = await drainGa4Purchases(ctx.db, authEmailEnv);
      didWork ||= ga.claimed > 0 || ga.unknown > 0;
      if (ga.claimed || ga.unknown) logger.log(`[worker:${ctx.workerId}] GA4 purchase outbox: ${ga.httpAccepted} HTTP-accepted, ${ga.unknown} unknown, ${ga.cancelled} cancelled (not Google verification)`);
    } catch { logger.error(`[worker:${ctx.workerId}] GA4 purchase outbox unavailable`); }
    const marketingWork = marketing.claimed > 0 || marketing.failed > 0;
    didWork ||= marketingWork;
    if (marketingWork) logger.log(`[worker:${ctx.workerId}] Meta outbox: ${marketing.delivered} API-accepted, ${marketing.retried} retrying, ${marketing.failed} dead-letter, ${marketing.cancelled} cancelled`);
  }
  if (now - schedule.lastMarketingRetention >= 86_400_000) {
    schedule.lastMarketingRetention = now;
    try {
      const pruned = await pruneMarketingRetention(ctx.db);
      if (pruned.consentHistory || pruned.consentSessions || pruned.events || pruned.deliveries || pruned.contexts) {
        logger.log(`[worker:${ctx.workerId}] marketing retention: ${pruned.consentHistory} consent history, ${pruned.consentSessions} expired consent sessions, ${pruned.events} events, ${pruned.deliveries} deliveries, ${pruned.contexts} contexts pruned`);
      }
    } catch (error) { logger.error(`[worker:${ctx.workerId}] marketing retention failed: ${error instanceof Error ? error.message : String(error)}`); }
  }
  const retention = await runVisitorIntelligenceRetentionCycle(ctx.db, schedule, {
    log: (message) => logger.log(`[worker:${ctx.workerId}] ${message}`),
    error: (message) => logger.error(`[worker:${ctx.workerId}] ${message}`),
  }, now);
  didWork ||= retention.didWork;
  if (now - schedule.lastReconciliation >= RECONCILIATION_INTERVAL_MS) {
    schedule.lastReconciliation = now;
    for (const drift of await reconcileServerState(ctx.db)) {
      didWork ||= true;
      logger.log(
        `[worker:${ctx.workerId}] drift on ${drift.name}: ${drift.kind} ${drift.from} → ${drift.to}${drift.applied ? ' (applied)' : ' (reported only)'}`
      );
    }
  }
  if (now - schedule.lastImageRevalidation >= IMAGE_REVALIDATION_INTERVAL_MS) {
    schedule.lastImageRevalidation = now;
    for (const check of await revalidateProviderImages(ctx.db)) {
      if (check.outcome !== 'VERIFIED') {
        didWork ||= true;
        logger.log(
          `[worker:${ctx.workerId}] image ${check.providerImageId ?? check.imageId}: ${check.outcome}${check.error ? ` — ${check.error}` : ''}`
        );
      }
    }
  }
  if (now - schedule.lastCloudflareSweep >= CLOUDFLARE_SWEEP_INTERVAL_MS) {
    schedule.lastCloudflareSweep = now;
    const cloudflare = await sweepCloudflareJobs(ctx.db, ctx.workerId);
    didWork ||= cloudflare.claimed > 0 || cloudflare.syncsScheduled > 0;
    if (cloudflare.claimed > 0 || cloudflare.syncsScheduled > 0) {
      logger.log(
        `[worker:${ctx.workerId}] cloudflare jobs: ${cloudflare.succeeded} succeeded, ${cloudflare.retrying} retrying, ${cloudflare.failed} failed, ${cloudflare.syncsScheduled} sync(s) scheduled`
      );
    }
  }
  if (now - schedule.lastDomainServicesSweep >= DOMAIN_SERVICES_SWEEP_INTERVAL_MS) {
    schedule.lastDomainServicesSweep = now;
    const domainServices = await sweepDomainServices(ctx.db);
    const domainWork =
      domainServices.registrations.claimed > 0 ||
      domainServices.registrationConfirmations > 0 ||
      domainServices.transfers.claimed > 0 ||
      domainServices.transfers.completed > 0 ||
      domainServices.appraisals.executed > 0 ||
      domainServices.auctions.ended > 0 ||
      domainServices.membershipsExpired > 0 ||
      domainServices.membershipRenewalReminders > 0 ||
      domainServices.availabilityWatches.becameAvailable > 0;
    didWork ||= domainWork;
    if (domainWork) {
      logger.log(
        `[worker:${ctx.workerId}] domain services: ${domainServices.registrations.claimed} registration(s) claimed (${domainServices.registrations.registered} registered, ${domainServices.registrations.failed} failed), ${domainServices.registrationConfirmations} confirmed, transfers ${domainServices.transfers.initiated} initiated/${domainServices.transfers.completed} completed, ${domainServices.appraisals.executed} appraisal(s), ${domainServices.auctions.ended} auction(s) ended, ${domainServices.membershipsExpired} membership(s) expired, ${domainServices.membershipRenewalReminders} renewal reminder(s), ${domainServices.availabilityWatches.checked} watch(es) checked/${domainServices.availabilityWatches.becameAvailable} now available`
      );
    }
  }
  if (now - schedule.lastToolsHealthSweep >= TOOLS_HEALTH_SWEEP_INTERVAL_MS) {
    schedule.lastToolsHealthSweep = now;
    // Batch sizes are operator settings, not constants: a shared-hosting account needs to be able to
    // turn the per-cycle work down without editing code.
    const resolverBatch = await getSetting<number>(ctx.db, 'tools.resolver_health_batch', 6);
    const providers = await providerHealthSweep(ctx.db);
    const resolvers = await resolverHealthSweep(ctx.db, Number.isFinite(resolverBatch) && resolverBatch > 0 ? Math.min(Math.floor(resolverBatch), 50) : 6);
    const degraded = providers.failing + resolvers.down;
    didWork ||= providers.checked > 0 || resolvers.checked > 0;
    if (degraded > 0) {
      logger.log(
        `[worker:${ctx.workerId}] tools center: ${providers.checked} provider(s) probed (${providers.failing} failing), ${resolvers.checked} resolver(s) probed (${resolvers.down} down, ${resolvers.degraded} degraded)`
      );
    }
  }
  if (authEmailEnv.FX_FEED_URL && authEmailEnv.FX_FEED_TOKEN && now - schedule.lastFxSync >= FX_SYNC_INTERVAL_MS) {
    schedule.lastFxSync = now;
    try {
      const fx = await syncDisplayRates(ctx.db, {
        url: authEmailEnv.FX_FEED_URL,
        token: authEmailEnv.FX_FEED_TOKEN,
        allowInsecureHttp: authEmailEnv.NODE_ENV !== 'production',
      });
      if (fx.status === 'stored') {
        logger.log(`[worker:${ctx.workerId}] display rates: stored ${fx.count} rate(s) from WHMCS run ${fx.runId}`);
        didWork = true;
      }
    } catch (error) {
      // Display rates are optional. A failed sync leaves the last good snapshot in place until it ages out.
      const message = error instanceof FxFeedError ? error.message : 'unexpected error';
      logger.error(`[worker:${ctx.workerId}] display rates sync failed: ${message}`);
    }
  }
  if (now - schedule.lastToolsMonitorSweep >= TOOLS_MONITOR_SWEEP_INTERVAL_MS) {
    schedule.lastToolsMonitorSweep = now;
    const monitorBatch = await getSetting<number>(ctx.db, 'tools.monitor_sweep_batch', 25);
    const monitors = await monitorSweep(ctx.db, Number.isFinite(monitorBatch) && monitorBatch > 0 ? Math.min(Math.floor(monitorBatch), 200) : 25);
    didWork ||= monitors.changed > 0;
    if (monitors.changed > 0 || monitors.errors > 0) {
      logger.log(
        `[worker:${ctx.workerId}] tools monitors: ${monitors.checked} checked, ${monitors.changed} changed, ${monitors.notified} notification(s) delivered, ${monitors.errors} error(s)`
      );
    }
  }
  if (now - schedule.lastEmailTraceSweep >= EMAIL_TRACE_SWEEP_INTERVAL_MS) {
    schedule.lastEmailTraceSweep = now;
    try {
      const trace = await sweepEmailTrace(ctx.db, {
        retentionDays: authEmailEnv.EMAIL_TRACE_RETENTION_DAYS,
        runRetentionDays: authEmailEnv.EMAIL_TRACE_COLLECTION_RUN_RETENTION_DAYS,
      });
      didWork ||= trace.eventsCollected > 0 || trace.retention.eventsDeleted > 0;
      if (trace.servers > 0 || trace.retention.eventsDeleted > 0) {
        logger.log(
          `[worker:${ctx.workerId}] email trace: ${trace.servers} source(s) collected (${trace.ok} ok, ${trace.partial} partial, ${trace.failed} failed, ${trace.skipped} skipped), ${trace.eventsCollected} event(s), ${trace.duplicates} duplicate(s) suppressed; retention removed ${trace.retention.eventsDeleted} event(s), held ${trace.retention.eventsHeld}, removed ${trace.retention.runsDeleted} run(s)`
        );
      }
    } catch (error) {
      // Collection is peripheral to the rest of the worker: a failing mail host must not stop
      // billing, provisioning or notifications from being swept.
      logger.error(`[worker:${ctx.workerId}] email trace sweep failed: ${(error as Error).message}`);
    }
  }
  if (now - schedule.lastRevenueGuardianSweep >= REVENUE_GUARDIAN_SWEEP_INTERVAL_MS) {
    schedule.lastRevenueGuardianSweep = now;
    const revenueGuardian = await runRevenueGuardianCycle(ctx.db);
    didWork ||= revenueGuardian.ran.length > 0 || revenueGuardian.failed.length > 0;
    if (revenueGuardian.ran.length > 0 || revenueGuardian.failed.length > 0) {
      logger.log(
        `[worker:${ctx.workerId}] revenue guardian: ran [${revenueGuardian.ran.join(', ')}]${revenueGuardian.failed.length ? `; failed [${revenueGuardian.failed.join(', ')}]` : ''}`
      );
    }
  }
  if (now - schedule.lastFraudSentinelSweep >= FRAUD_SENTINEL_SWEEP_INTERVAL_MS) {
    schedule.lastFraudSentinelSweep = now;
    // Never throws: a failing fraud job is reported in the pass result, and one module's failure must
    // not take the rest of the worker cycle down with it.
    const fraudSentinel = await runFraudSentinelCycle(ctx.db);
    didWork ||= fraudSentinel.ran.length > 0 || fraudSentinel.failed.length > 0;
    if (fraudSentinel.ran.length > 0 || fraudSentinel.failed.length > 0) {
      logger.log(
        `[worker:${ctx.workerId}] fraud sentinel: ran [${fraudSentinel.ran.join(', ')}]${fraudSentinel.failed.length ? `; failed [${fraudSentinel.failed.join(', ')}]` : ''}`
      );
    }
  }
  if (now - schedule.lastSecurityNumberSweep >= SECURITY_NUMBER_SWEEP_INTERVAL_MS) {
    schedule.lastSecurityNumberSweep = now;
    const rotated = await sweepSecurityNumbers(ctx.db);
    const closed = await sweepExpiredSupportSessions(ctx.db);
    didWork ||= rotated > 0 || closed > 0;
    if (rotated > 0 || closed > 0) {
      logger.log(`[worker:${ctx.workerId}] security numbers rotated: ${rotated}; support sessions expired: ${closed}`);
    }
  }
  if (now - schedule.lastSecurityPinSweep >= SECURITY_PIN_SWEEP_INTERVAL_MS) {
    schedule.lastSecurityPinSweep = now;
    // Proactive rotation plus the (PIN-free) rotation notice. Both are idempotent; the notice is
    // keyed on the rotation version so a repeated tick sends nothing twice.
    const pinsRotated = await sweepSecurityPins(ctx.db);
    const pinsNotified = await sweepSecurityPinNotices(ctx.db);
    didWork ||= pinsRotated > 0 || pinsNotified > 0;
    if (pinsRotated > 0 || pinsNotified > 0) {
      logger.log(
        `[worker:${ctx.workerId}] security pins rotated: ${pinsRotated}; rotation notices: ${pinsNotified}`
      );
    }
  }
  if (now - schedule.lastWebsiteKnowledgeSweep >= WEBSITE_KNOWLEDGE_INTERVAL_MS) {
    schedule.lastWebsiteKnowledgeSweep = now;
    try {
      const knowledge = await sweepWebsiteKnowledge(ctx.db);
      didWork ||= knowledge.indexed > 0 || knowledge.removed > 0;
      if (knowledge.indexed > 0 || knowledge.failed > 0 || knowledge.removed > 0) {
        logger.log(
          `[worker:${ctx.workerId}] ai website knowledge: ${knowledge.discovered} discovered, ${knowledge.indexed} indexed, `
          + `${knowledge.unchanged} unchanged, ${knowledge.excluded} excluded, ${knowledge.removed} removed, ${knowledge.failed} failed`
        );
      }
    } catch (error) {
      // The assistant degrades to the last good index. A failing reindex must never stop billing,
      // provisioning or notifications from being swept.
      logger.error(`[worker:${ctx.workerId}] ai website knowledge sweep failed: ${(error as Error).message}`);
    }
  }
  if (now - schedule.lastCommunitySolutionRefresh >= COMMUNITY_REFRESH_INTERVAL_MS) {
    schedule.lastCommunitySolutionRefresh = now;
    try {
      const solutions = await refreshCommunitySolutions(ctx.db);
      didWork ||= solutions.refreshed > 0 || solutions.revoked > 0;
      if (solutions.refreshed > 0 || solutions.revoked > 0) {
        logger.log(
          `[worker:${ctx.workerId}] community solutions: ${solutions.refreshed} refreshed, ${solutions.revoked} withdrawn`
        );
      }
    } catch (error) {
      // A stale verification stamp only shortens how long an answer is trusted; it must never stop
      // the billing, provisioning or notification sweeps that share this cycle.
      logger.error(`[worker:${ctx.workerId}] community solution refresh failed: ${(error as Error).message}`);
    }
  }
  if (now - schedule.lastAiControlPlaneSweep >= AI_SWEEP_INTERVAL_MS) {
    schedule.lastAiControlPlaneSweep = now;
    const ai = await runAiSweep(ctx.db);
    const aiWork =
      ai.eventsProcessed > 0 ||
      ai.workflowsDispatched > 0 ||
      ai.scansLaunched.length > 0 ||
      ai.approvalsExpired > 0 ||
      ai.memoriesPruned > 0 ||
      ai.briefing.created === true ||
      Object.values(ai.detected).some((n) => n > 0);
    didWork ||= aiWork;
    if (aiWork) {
      logger.log(
        `[worker:${ctx.workerId}] ai control plane: detected ${JSON.stringify(ai.detected)}, events processed ${ai.eventsProcessed}, workflows dispatched ${ai.workflowsDispatched}, scans launched [${ai.scansLaunched.join(', ')}], approvals expired ${ai.approvalsExpired}, briefing ${ai.briefing.runStatus ?? 'n/a'}${ai.briefing.created ? ' (generated)' : ''}`
      );
    }
  }

  return { didWork };
}

/** Worker CLI entry point. `--once` is for cPanel Cron; no flag is for a supervised worker host. */
export async function main(argv: readonly string[] = process.argv): Promise<void> {
  const env = loadEnv();
  const once = parseWorkerOnceMode(argv, env.WORKER_ONCE);
  const pool = getPool(env);
  const workerId = env.WORKER_ID;
  const ctx: JobContext = {
    db: pool,
    options: engineOptions(env.DEPLOYMENT_SIMULATION_MODE, env.KUBERNETES_ADAPTER_ENABLED),
    workerId,
    leaseMs: env.WORKER_LEASE_MS,
  };
  const logger: WorkerLogger = console;
  const schedule = createWorkerSchedule();
  let running = true;

  const shutdown = (signal: string) => {
    logger.log(`[worker:${workerId}] ${signal} received — draining`);
    running = false;
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  logger.log(
    `[worker:${workerId}] starting (${once ? 'one-shot Cron cycle' : 'persistent worker'}, poll=${env.WORKER_POLL_INTERVAL_MS}ms, concurrency=${env.WORKER_CONCURRENCY}, simulation=${env.DEPLOYMENT_SIMULATION_MODE})`
  );

  try {
    await runWorkerLoop(
      async () => {
        if (!once) return runWorkerCycle(ctx, schedule, logger, env.WORKER_CONCURRENCY, env);

        const lease = await withWorkerCycleLease(
          pool,
          {
            name: DEFAULT_WORKER_CYCLE_LEASE_NAME,
            holder: workerId,
            leaseMs: env.WORKER_ONCE_LEASE_MS,
          },
          () => runWorkerCycle(ctx, schedule, logger, env.WORKER_CONCURRENCY, env),
          (error) => logger.error(`[worker:${workerId}] cycle-lease issue: ${error.message}`)
        );
        if (!lease.acquired) {
          logger.log(`[worker:${workerId}] skipped one-shot cycle: another Cron worker holds the active lease`);
          return { didWork: false };
        }
        return lease.value ?? { didWork: false };
      },
      {
        once,
        pollIntervalMs: env.WORKER_POLL_INTERVAL_MS,
        isRunning: () => running,
        onError: (error) => logger.error(`[worker:${workerId}] loop error: ${error.message}`),
      }
    );
  } finally {
    await closePool();
    logger.log(`[worker:${workerId}] stopped cleanly`);
  }
}

// Only auto-start when run directly (node dist/src/worker/main.js), not when imported by tests.
if (require.main === module) {
  main().catch((err) => {
    // eslint-disable-next-line no-console
    console.error('[worker] fatal startup error:', err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
