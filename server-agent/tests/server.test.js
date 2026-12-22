/**
 * Server agent — HTTP entrypoint tests (src/server.js).
 *
 * server.js starts a listener on import, so it cannot be unit-tested in-process; these tests
 * spawn the real server as a subprocess with a throwaway config and talk HTTP to it — the same
 * wire the control plane uses, minus Docker (the routes exercised here touch no Docker state).
 *
 * What is pinned:
 *  - unsigned requests are rejected before any routing (401);
 *  - a correctly signed request is answered (200);
 *  - an oversized body is refused with 413 while streaming in, signed or unsigned — the cap is
 *    enforced before authentication, so an unauthenticated client cannot exhaust agent memory
 *    with an unbounded upload, and the refusal is a clean JSON response, not a hung socket.
 *    (The handler previously read the whole body unbounded and only had error handling around
 *    the routes, so a failure while reading/authenticating left the request unanswered.)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { signOutbound } from '../src/auth.js';

const AGENT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_JS = path.join(AGENT_DIR, 'src', 'server.js');
const CONFIG = { agentId: 'agent-test-1', agentSecret: 'test-secret-for-server-entrypoint-tests' };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startAgent(t) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER_JS], {
    cwd: AGENT_DIR,
    env: {
      ...process.env,
      CH247_AGENT_ID: CONFIG.agentId,
      CH247_AGENT_SECRET: CONFIG.agentSecret,
      CH247_CONTROL_URL: 'http://127.0.0.1:9',
      CH247_PORT: String(port),
      CH247_BIND: '127.0.0.1',
      CH247_REPORT_SECONDS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));

  await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`agent did not start in time: ${buf}`)), 15_000);
    timer.unref();
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`agent exited early with ${code}: ${buf}`)));
  });
  return port;
}

function signedRequest(port, method, pathname, body = '') {
  const headers = signOutbound(CONFIG, method, pathname, body);
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : body,
  });
}

test('unsigned requests are rejected and a signed ping succeeds', async (t) => {
  const port = await startAgent(t);

  const unsigned = await fetch(`http://127.0.0.1:${port}/v1/ping`);
  assert.equal(unsigned.status, 401);
  assert.equal((await unsigned.json()).error, 'UNAUTHORIZED');

  const signed = await signedRequest(port, 'GET', '/v1/ping');
  assert.equal(signed.status, 200);
  assert.equal((await signed.json()).ok, true);
});

test('an oversized body is refused with 413 before authentication, signed or not', async (t) => {
  const port = await startAgent(t);
  const big = 'x'.repeat(8 * 1024 * 1024 + 1);

  const unsigned = await fetch(`http://127.0.0.1:${port}/v1/apps/app_abc123/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: big,
  });
  assert.equal(unsigned.status, 413, 'the cap trips while streaming, before signature verification');
  assert.equal((await unsigned.json()).error, 'PAYLOAD_TOO_LARGE');

  const signed = await signedRequest(port, 'POST', '/v1/apps/app_abc123/start', big);
  assert.equal(signed.status, 413, 'a valid signature does not make an oversized body acceptable');
});
