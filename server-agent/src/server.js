#!/usr/bin/env node
/**
 * CloudHost247 Server Agent — HTTP entrypoint (spec §30, §31).
 *
 * Inbound API (all requests HMAC-signed by the control plane; see src/auth.js):
 *   GET  /v1/ping                       liveness + version
 *   GET  /v1/system/report              one system metrics snapshot
 *   POST /v1/apps/:project/deploy       write compose+.env, pull, up --detach
 *   POST /v1/apps/:project/teardown     down (+volumes) and remove the project dir
 *   POST /v1/apps/:project/start|stop|restart
 *   GET  /v1/apps/:project/status       container states
 *   GET  /v1/apps/:project/logs?tail=N
 *   POST /v1/apps/:project/healthcheck  manifest-declared probe
 *   POST /v1/apps/:project/backup       tar.gz volumes + db dump → backup dir
 *   POST /v1/apps/:project/restore      restore an archive from the backup dir
 *   POST /v1/mail/trace                 read-only Exim message-log slice + queue listing (allowlisted
 *                                       paths only; parses nothing, changes nothing)
 *
 * Outbound (signed with the same secret):
 *   POST {control}/api/v1/agent/report  periodic metrics (incl. provisioning attestation)
 *
 * Health is pull-based: the control plane calls POST /v1/apps/:project/healthcheck above.
 * (The control plane also exposes POST /api/v1/agent/health for agent-pushed transitions,
 * but this agent does not push: it holds no manifest check definitions after deploy, and
 * inventing transitions it cannot evidence would be worse than not sending them.)
 *
 * There is deliberately NO endpoint that executes arbitrary commands, reads arbitrary paths, or
 * exposes the Docker socket. Adding one is a security review event, not a pull request.
 */
import http from 'node:http';
import { AGENT_VERSION, loadConfig } from './config.js';
import { NonceCache, verifyRequest, signOutbound } from './auth.js';
import { provisioningAttestation } from './attestation.js';
import {
  appLogs,
  appStatus,
  deployApp,
  restartApp,
  runHealthcheck,
  startApp,
  stopApp,
  teardownApp,
  assertProjectName,
} from './docker.js';
import { runBackup, restoreBackup, systemReport } from './backups.js';
import { mailTrace } from './mail-trace.js';

const config = loadConfig();
const nonceCache = new NonceCache(config.maxSkewSeconds);

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Hard ceiling on request bodies, enforced while streaming — before authentication can run
 * (auth needs the exact bytes). Every legitimate caller payload is a generated compose file
 * plus environment, or a small JSON operation: kilobytes, not megabytes. Without a cap an
 * unauthenticated client could stream an unbounded body and exhaust agent memory before the
 * signature is ever checked.
 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

async function readBody(req) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      // Keep draining (discarding) rather than answering mid-upload: memory stays bounded
      // either way, and the 413 response reaches the client cleanly instead of a reset.
      tooLarge = true;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) {
    const err = new Error(`request body exceeds ${MAX_BODY_BYTES} bytes`);
    err.statusCode = 413;
    throw err;
  }
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  // One handler-wide catch: body reading and authentication happen before the routes, and a
  // rejection there must still produce a JSON response instead of a hung socket.
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const rawBody = await readBody(req);

    const auth = verifyRequest({
      config,
      headers: req.headers,
      method: req.method,
      path: url.pathname,
      rawBody: rawBody.toString('utf8'),
      nonceCache,
    });
    if (!auth.ok) {
      send(res, 401, { error: 'UNAUTHORIZED', message: `request rejected: ${auth.reason}` });
      return;
    }

    // Route table — every handler is a fixed operation; nothing generic.
    // ---- liveness / metrics ---------------------------------------------------------------
    if (req.method === 'GET' && url.pathname === '/v1/ping') {
      send(res, 200, { ok: true, version: AGENT_VERSION, time: new Date().toISOString() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/system/report') {
      const report = await systemReport();
      send(res, 200, { ...report, agentVersion: AGENT_VERSION, ...provisioningAttestation(report) });
      return;
    }

    // ---- read-only mail trace ----------------------------------------------------------------
    if (req.method === 'POST' && url.pathname === '/v1/mail/trace') {
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
      // Returns lines verbatim: parsing and every privacy decision stay in the control plane. The
      // handler cannot delete, freeze, retry or force a message, and reads only allowlisted logs.
      send(res, 200, await mailTrace(body, { config }));
      return;
    }

    // ---- per-project operations ------------------------------------------------------------
    const appMatch = /^\/v1\/apps\/([a-z0-9][a-z0-9_-]{3,63})\/([a-z]+)$/.exec(url.pathname);
    if (appMatch) {
      const project = assertProjectName(appMatch[1] ?? '');
      const operation = appMatch[2] ?? '';
      const body = rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};

      switch (`${req.method}:${operation}`) {
        case 'POST:deploy': {
          if (typeof body.composeYaml !== 'string' || typeof body.environment !== 'object') {
            send(res, 400, { error: 'BAD_REQUEST', message: 'composeYaml and environment are required' });
            return;
          }
          const result = await deployApp(config.appsDir, project, body);
          send(res, 200, result);
          return;
        }
        case 'POST:teardown': {
          send(res, 200, await teardownApp(config.appsDir, project, body.removeVolumes !== false));
          return;
        }
        case 'POST:start':
          send(res, 200, await startApp(config.appsDir, project));
          return;
        case 'POST:stop':
          send(res, 200, await stopApp(config.appsDir, project));
          return;
        case 'POST:restart':
          send(res, 200, await restartApp(config.appsDir, project));
          return;
        case 'GET:status':
          send(res, 200, await appStatus(config.appsDir, project));
          return;
        case 'GET:logs': {
          const tail = Number.parseInt(url.searchParams.get('tail') ?? '200', 10);
          send(res, 200, await appLogs(config.appsDir, project, Number.isFinite(tail) ? tail : 200));
          return;
        }
        case 'POST:healthcheck': {
          const check = body.check ?? {};
          send(res, 200, await runHealthcheck(config.appsDir, project, body.service ?? 'app', check));
          return;
        }
        case 'POST:backup': {
          const result = await runBackup(config.appsDir, config.backupDir, project, {
            includeVolumes: body.includeVolumes !== false,
            includeDatabases: body.includeDatabases !== false,
          });
          send(res, 200, result);
          return;
        }
        case 'POST:restore': {
          if (typeof body.archivePath !== 'string') {
            send(res, 400, { error: 'BAD_REQUEST', message: 'archivePath is required' });
            return;
          }
          // The control plane records the checksum the agent returned when the archive was created and
          // sends it back on restore, so an archive damaged in storage is refused instead of being
          // extracted over the live project. Optional: an older control plane does not send one.
          if (body.checksum !== undefined) {
            if (typeof body.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(body.checksum)) {
              send(res, 400, { error: 'BAD_REQUEST', message: 'checksum must be a lowercase sha256 hex digest' });
              return;
            }
          }
          send(
            res,
            200,
            await restoreBackup(config.appsDir, config.backupDir, project, body.archivePath, {
              expectedChecksum: body.checksum,
            })
          );
          return;
        }
        default:
          send(res, 404, { error: 'NOT_FOUND', message: `unknown operation ${req.method} ${operation}` });
          return;
      }
    }

    send(res, 404, { error: 'NOT_FOUND', message: 'no such endpoint' });
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
    send(res, status, {
      error: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'OPERATION_FAILED',
      message: String(err?.message ?? err).slice(0, 500),
    });
  }
});

server.listen(config.port, config.bind, () => {
  process.stdout.write(
    `[cloudhost247-agent] v${AGENT_VERSION} listening on ${config.bind}:${config.port} (apps: ${config.appsDir})\n`
  );
});

// --- Outbound metrics reporting loop -------------------------------------------------------------
if (config.reportSeconds > 0) {
  const report = async () => {
    try {
      const report = await systemReport();
      const payload = JSON.stringify({ ...report, agentVersion: AGENT_VERSION, ...provisioningAttestation(report) });
      const headers = signOutbound(config, 'POST', '/api/v1/agent/report', payload);
      const response = await fetch(`${config.controlUrl}/api/v1/agent/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: payload,
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        process.stderr.write(`[cloudhost247-agent] report failed: HTTP ${response.status}\n`);
      }
    } catch (err) {
      process.stderr.write(`[cloudhost247-agent] report error: ${err?.message ?? err}\n`);
    }
  };
  setInterval(report, config.reportSeconds * 1000);
  setTimeout(report, 3_000); // first report shortly after boot
}

const shutdown = (signal) => {
  process.stdout.write(`[cloudhost247-agent] ${signal} — closing\n`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
