// Security smoke test: CORS allowlist, preflight, security headers, body limits,
// login/JWT flow, WebSocket one-time ticket + origin checks, ticket expiry and
// logout revocation.
// Starts the real backend with a test-only admin account (generated in this
// script), a temporary data folder and no Home Assistant connection.
// No real secrets are used or printed.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv, createProductionTestEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { WebSocket } = require('ws');

const TEST_EMAIL = 'admin@test.local';
const TEST_PASSWORD = 'Test-Password-12345';
const TEST_SECRET = 'test-only-jwt-secret-for-smoke-tests-0123456789abcdef';
const ALLOWED_ORIGIN = 'https://app.example.test';
const ALLOWED_DEV_ORIGIN = 'http://localhost:5173';
const PREVIEW_ORIGIN = 'https://nexasmarthomeio--nexa-security-check-vbqyrlvw.web.app';
const BAD_ORIGIN = 'https://evil.example.test';

let testRedis;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ' -> ' + extra : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForHealth(port, timeoutMs = 15000, child = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (child && child.exitCode !== null) return false;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

async function startBackend(port, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-sec-'));
  const hash = await bcrypt.hash(TEST_PASSWORD, 4);
  const baseEnv = {
    ...createIsolatedEnv(),
    NODE_ENV: 'test',
    PORT: String(port),
    DATA_DIR: dataDir,
    CORS_ORIGINS: `${ALLOWED_ORIGIN},${ALLOWED_DEV_ORIGIN}`,
    AUTH_ADMIN_EMAIL: TEST_EMAIL,
    AUTH_ADMIN_PASSWORD_HASH: hash,
    JWT_SECRET: TEST_SECRET,
    JWT_EXPIRES_IN: '10m',
    HA_ACCESS_TOKEN: '',
    AI_API_KEY: '',
    AI_MODEL: '',
    SOCKS_PROXY_URL: '',
    STORAGE_BACKEND: 'json',
    // Always point the backend at the disposable test Redis, never at a
    // production REDIS_URL that might be present in the environment.
    REDIS_URL: testRedis ? testRedis.url : '',
  };
  const env = extraEnv?.NODE_ENV === 'production'
    ? createProductionTestEnv(extraEnv, baseEnv)
    : { ...baseEnv, ...(extraEnv || {}) };
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  let closed = false;
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  const closedPromise = new Promise((resolve) => {
    child.once('close', () => {
      closed = true;
      resolve();
    });
  });
  const ok = await waitForHealth(port, 15000, child);
  if (!ok && child.exitCode !== null && !closed) {
    await Promise.race([closedPromise, sleep(2000)]);
  }
  return { child, ok, getLogs: () => logs, dataDir };
}

async function stopBackend(b) {
  if (!b) return;
  if (b.child && b.child.exitCode === null) {
    b.child.kill();
    await new Promise((resolve) => {
      b.child.once('exit', resolve);
      setTimeout(() => { try { b.child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    });
  }
  try { fs.rmSync(b.dataDir, { recursive: true, force: true }); } catch {}
}

function req(port, p, opts = {}) {
  const { origin, token, ...rest } = opts;
  const headers = { ...(rest.headers || {}) };
  if (origin) headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (rest.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  return fetch(`http://127.0.0.1:${port}${p}`, { ...rest, headers });
}

function tryWebSocket(port, query, origin) {
  return new Promise((resolve) => {
    const url = `ws://127.0.0.1:${port}/ws${query ? `?${query}` : ''}`;
    const headers = origin ? { Origin: origin } : {};
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      resolve(result);
    };
    ws.on('open', () => finish({ opened: true }));
    ws.on('unexpected-response', (_req, res) => finish({ opened: false, status: res.statusCode }));
    ws.on('error', (err) => finish({ opened: false, error: err.message }));
    setTimeout(() => finish({ opened: false, error: 'timeout' }), 4000);
  });
}

function wsClosesWith(ws) {
  return new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
    setTimeout(() => resolve({ code: 0, reason: 'timeout' }), 4000);
  });
}

async function main() {
  let backend;
  testRedis = await ensureTestRedis();
  try {
    console.log('Mode A: CORS_ORIGINS configured');
    backend = await startBackend(3121, {});
    check('backend starts', backend.ok, backend.getLogs().slice(-400));

    // ----- Allowed origin -----
    let r = await req(3121, '/health', { origin: ALLOWED_ORIGIN });
    check('allowed origin GET /health -> 200', r.status === 200);
    check('allowed origin gets Access-Control-Allow-Origin', r.headers.get('access-control-allow-origin') === ALLOWED_ORIGIN);
    let body = await r.json();
    check('public /health exposes only status and timestamp', Object.keys(body).sort().join(',') === 'status,timestamp', JSON.stringify(body));

    r = await req(3121, '/health', { origin: ALLOWED_DEV_ORIGIN });
    check('allowed dev origin is accepted too', r.status === 200 && r.headers.get('access-control-allow-origin') === ALLOWED_DEV_ORIGIN);

    r = await req(3121, '/health', { origin: PREVIEW_ORIGIN });
    check('unconfigured Firebase preview origin is rejected', r.status === 403, `status=${r.status}`);
    check('unconfigured preview origin gets no Allow-Origin header', r.headers.get('access-control-allow-origin') === null);

    // ----- Disallowed origin -----
    r = await req(3121, '/health', { origin: BAD_ORIGIN });
    check('disallowed origin GET /health -> 403', r.status === 403, `status=${r.status}`);
    check('disallowed origin gets no Allow-Origin header', r.headers.get('access-control-allow-origin') === null);

    r = await req(3121, '/api/auth/login', {
      method: 'POST',
      origin: BAD_ORIGIN,
      body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
    });
    check('disallowed origin cannot log in (403)', r.status === 403, `status=${r.status}`);

    // ----- No Origin header (non-browser) -----
    r = await req(3121, '/health');
    check('request without Origin works', r.status === 200);
    check('non-browser request gets no Allow-Origin wildcard', r.headers.get('access-control-allow-origin') === null);

    // ----- Preflight OPTIONS -----
    r = await req(3121, '/api/auth/login', {
      method: 'OPTIONS',
      origin: ALLOWED_ORIGIN,
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization,x-request-id',
      },
    });
    check('preflight from allowed origin succeeds', r.status === 204, `status=${r.status}`);
    check('preflight echoes allowed origin', r.headers.get('access-control-allow-origin') === ALLOWED_ORIGIN);
    check(
      'preflight allows credentials without wildcard origin',
      r.headers.get('access-control-allow-credentials') === 'true' && r.headers.get('access-control-allow-origin') !== '*',
    );
    const allowMethods = (r.headers.get('access-control-allow-methods') || '').toUpperCase();
    check('preflight allows GET, POST, PUT, DELETE', ['GET', 'POST', 'PUT', 'DELETE'].every((m) => allowMethods.includes(m)), allowMethods);
    const allowHeaders = (r.headers.get('access-control-allow-headers') || '').toLowerCase();
    check(
      'preflight allows Content-Type, Authorization and X-Request-Id',
      ['content-type', 'authorization', 'x-request-id'].every((h) => allowHeaders.includes(h)),
      allowHeaders,
    );

    r = await req(3121, '/api/auth/login', {
      method: 'OPTIONS',
      origin: BAD_ORIGIN,
      headers: { 'Access-Control-Request-Method': 'POST' },
    });
    check('preflight from disallowed origin is rejected', r.status === 403, `status=${r.status}`);

    const previewPreflight = await req(3121, '/api/auth/login', {
      method: 'OPTIONS',
      origin: PREVIEW_ORIGIN,
      headers: {
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,authorization',
      },
    });
    check('preflight from unconfigured Firebase preview origin is rejected', previewPreflight.status === 403, `status=${previewPreflight.status}`);
    check('rejected preview preflight gets no Allow-Origin header', previewPreflight.headers.get('access-control-allow-origin') === null);

    const protectedPreflight = await req(3121, '/api/status', {
      method: 'OPTIONS',
      origin: ALLOWED_ORIGIN,
      headers: {
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization,x-request-id',
      },
    });
    check('preflight to a protected route is handled before authentication', protectedPreflight.status === 204, `status=${protectedPreflight.status}`);
    check(
      'protected-route preflight echoes allowed origin with credentials and no wildcard',
      protectedPreflight.headers.get('access-control-allow-origin') === ALLOWED_ORIGIN &&
        protectedPreflight.headers.get('access-control-allow-credentials') === 'true' &&
        protectedPreflight.headers.get('access-control-allow-origin') !== '*',
    );

    // ----- Security headers -----
    check('X-Content-Type-Options: nosniff', r.headers.get('x-content-type-options') === 'nosniff');
    check('X-Frame-Options: DENY', r.headers.get('x-frame-options') === 'DENY');
    check('Referrer-Policy: no-referrer', r.headers.get('referrer-policy') === 'no-referrer');
    check('X-Powered-By is removed', r.headers.get('x-powered-by') === null);
    const apiCsp = r.headers.get('content-security-policy') || '';
    check(
      'API CSP denies document rendering',
      ["default-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].every((part) => apiCsp.includes(part)),
      apiCsp,
    );
    const hsts = r.headers.get('strict-transport-security') || '';
    check('Strict-Transport-Security is one year with subdomains', hsts.includes('max-age=31536000') && hsts.includes('includeSubDomains'), hsts);
    check('Error API response carries Cache-Control: no-store', (r.headers.get('cache-control') || '').includes('no-store'));

    // ----- Login and JWT regression -----
    r = await req(3121, '/api/auth/login', {
      method: 'POST',
      origin: ALLOWED_ORIGIN,
      body: JSON.stringify({ email: TEST_EMAIL, password: TEST_PASSWORD }),
    });
    body = await r.json();
    const token = body.token;
    check('login from allowed origin -> 200 with token', r.status === 200 && typeof token === 'string' && token.length > 20, `status=${r.status}`);
    check('login response has Cache-Control: no-store', r.headers.get('cache-control')?.includes('no-store'));
    check('login does not return the password hash or JWT secret', !JSON.stringify(body).includes('$2b$') && !JSON.stringify(body).includes(TEST_SECRET));

    r = await req(3121, '/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: TEST_EMAIL, password: 'wrong-password' }),
    });
    check('wrong password -> 401', r.status === 401, `status=${r.status}`);

    r = await req(3121, '/api/auth/me', { token });
    check('protected route with valid token -> 200', r.status === 200);
    r = await req(3121, '/api/auth/me');
    check('protected route without token -> 401', r.status === 401);
    r = await req(3121, '/api/auth/me', { token: 'forged.token.value' });
    check('protected route with forged token -> 401', r.status === 401);
    const expired = jwt.sign({ sub: TEST_EMAIL, email: TEST_EMAIL, jti: 'expired-1' }, TEST_SECRET, { algorithm: 'HS256', expiresIn: -10 });
    r = await req(3121, '/api/auth/me', { token: expired });
    check('protected route with expired token -> 401', r.status === 401);

    // ----- Body handling -----
    r = await req(3121, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not valid json',
    });
    check('invalid JSON body -> 400', r.status === 400, `status=${r.status}`);
    r = await req(3121, '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a'.repeat(150 * 1024) }),
    });
    check('oversized JSON body -> 413', r.status === 413, `status=${r.status}`);

    // ----- WebSocket ticket endpoint -----
    const ticketQuery = (ticket) => `ticket=${encodeURIComponent(ticket)}`;
    const issueTicket = async (t = token, origin = ALLOWED_ORIGIN) => {
      const res = await req(3121, '/api/auth/ws-ticket', { method: 'POST', token: t, origin });
      const json = await res.json().catch(() => ({}));
      return { res, json };
    };

    r = await req(3121, '/api/auth/ws-ticket', { method: 'POST', origin: ALLOWED_ORIGIN });
    check('WS ticket request without token -> 401', r.status === 401, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket', { method: 'POST', token: 'forged.token.value' });
    check('WS ticket request with forged token -> 401', r.status === 401, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket', { method: 'POST', token: expired });
    check('WS ticket request with expired token -> 401', r.status === 401, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket', { method: 'POST', token, origin: BAD_ORIGIN });
    check('WS ticket request from disallowed origin -> 403', r.status === 403, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket', {
      method: 'POST',
      token,
      origin: ALLOWED_ORIGIN,
      body: JSON.stringify({ unexpected: true }),
    });
    check('WS ticket request with unexpected body -> 400 and no ticket', r.status === 400 && !(await r.json().catch(() => ({}))).ticket, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket?unexpected=1', { method: 'POST', token, origin: ALLOWED_ORIGIN });
    check('WS ticket request with unexpected query -> 400 and no ticket', r.status === 400 && !(await r.json().catch(() => ({}))).ticket, `status=${r.status}`);

    let ticketRes = await issueTicket();
    const ticket = ticketRes.json.ticket;
    check('WS ticket request with valid token -> 200', ticketRes.res.status === 200 && ticketRes.json.success === true, `status=${ticketRes.res.status}`);
    check('WS ticket response has Cache-Control: no-store', (ticketRes.res.headers.get('cache-control') || '').includes('no-store'));
    check('WS ticket response returns ticket + expiresInSeconds=30', typeof ticket === 'string' && ticket.length >= 43 && ticketRes.json.expiresInSeconds === 30, JSON.stringify(ticketRes.json));
    check('WS ticket response does not leak the JWT', typeof ticket === 'string' && !JSON.stringify(ticketRes.json).includes(token) && !JSON.stringify(ticketRes.json).includes(TEST_SECRET));

    // ----- WebSocket ticket + origin checks -----
    let wsResult = await tryWebSocket(3121, ticketQuery(ticket), ALLOWED_ORIGIN);
    check('WebSocket with valid ticket + allowed origin opens', wsResult.opened === true, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, ticketQuery(ticket), ALLOWED_ORIGIN);
    check('WebSocket with reused ticket is rejected (401)', wsResult.status === 401, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, `token=${encodeURIComponent(token)}`, ALLOWED_ORIGIN);
    check('WebSocket with JWT in ?token= is rejected (401)', wsResult.status === 401, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, ticketQuery(token), ALLOWED_ORIGIN);
    check('WebSocket with JWT passed as ?ticket= is rejected (401)', wsResult.status === 401, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, ticketQuery('not-a-real-ticket'), ALLOWED_ORIGIN);
    check('WebSocket with forged ticket is rejected (401)', wsResult.status === 401, JSON.stringify(wsResult));

    ticketRes = await issueTicket();
    wsResult = await tryWebSocket(3121, ticketQuery(ticketRes.json.ticket), BAD_ORIGIN);
    check('WebSocket with valid ticket + disallowed origin is rejected (403)', wsResult.status === 403, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, ticketQuery(ticketRes.json.ticket));
    check('WebSocket with valid ticket + no Origin opens (non-browser client)', wsResult.opened === true, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, '', ALLOWED_ORIGIN);
    check('WebSocket without ticket is rejected (401)', wsResult.status === 401, JSON.stringify(wsResult));

    wsResult = await tryWebSocket(3121, '', BAD_ORIGIN);
    check('WebSocket without ticket + bad origin is rejected (403)', wsResult.status === 403, JSON.stringify(wsResult));

    // ----- Logout closes sockets and rejects outstanding tickets -----
    const liveTicket = (await issueTicket()).json.ticket;
    const revokedSessionTicket = (await issueTicket()).json.ticket;
    const openWs = new WebSocket(`ws://127.0.0.1:3121/ws?${ticketQuery(liveTicket)}`, { headers: { Origin: ALLOWED_ORIGIN } });
    await new Promise((resolve, reject) => {
      openWs.once('open', resolve);
      openWs.once('error', reject);
      setTimeout(() => reject(new Error('open timeout')), 4000);
    });
    const closedPromise = wsClosesWith(openWs);
    r = await req(3121, '/api/auth/logout', { method: 'POST', token, origin: ALLOWED_ORIGIN });
    check('logout -> 200', r.status === 200, `status=${r.status}`);
    const closed = await closedPromise;
    check('logout closes the WebSocket with code 4401', closed.code === 4401, JSON.stringify(closed));
    r = await req(3121, '/api/auth/me', { token });
    check('revoked token is rejected on HTTP -> 401', r.status === 401, `status=${r.status}`);
    r = await req(3121, '/api/auth/ws-ticket', { method: 'POST', token, origin: ALLOWED_ORIGIN });
    check('WS ticket request with revoked token -> 401', r.status === 401, `status=${r.status}`);
    wsResult = await tryWebSocket(3121, ticketQuery(revokedSessionTicket), ALLOWED_ORIGIN);
    check('ticket issued before logout is rejected on WebSocket (401)', wsResult.status === 401, JSON.stringify(wsResult));
    wsResult = await tryWebSocket(3121, ticketQuery(liveTicket), ALLOWED_ORIGIN);
    check('consumed ticket is rejected after logout (401)', wsResult.status === 401, JSON.stringify(wsResult));

    // ----- CORS_ORIGINS empty -> development defaults only (non-production) -----
    await stopBackend(backend);
    backend = null;
    console.log('\nMode B: CORS_ORIGINS empty (non-production development defaults)');
    backend = await startBackend(3122, { CORS_ORIGINS: '' });
    check('backend starts with empty CORS_ORIGINS outside production', backend.ok);
    r = await req(3122, '/health', { origin: ALLOWED_DEV_ORIGIN });
    check('dev origin http://localhost:5173 is allowed by default', r.status === 200 && r.headers.get('access-control-allow-origin') === ALLOWED_DEV_ORIGIN);
    r = await req(3122, '/health', { origin: 'http://127.0.0.1:5173' });
    check('dev origin http://127.0.0.1:5173 is allowed by default', r.status === 200 && r.headers.get('access-control-allow-origin') === 'http://127.0.0.1:5173');
    r = await req(3122, '/health', { origin: PREVIEW_ORIGIN });
    check(
      'Firebase preview origin is rejected when CORS_ORIGINS is empty',
      r.status === 403 && r.headers.get('access-control-allow-origin') === null,
      `status=${r.status}`,
    );
    r = await req(3122, '/health', { origin: ALLOWED_ORIGIN });
    check('other origins are rejected when CORS_ORIGINS is empty', r.status === 403, `status=${r.status}`);

    // ----- Production requires explicit CORS_ORIGINS and fails safely -----
    await stopBackend(backend);
    backend = null;
    console.log('\nMode C: production CORS configuration');
    backend = await startBackend(3123, { NODE_ENV: 'production', CORS_ORIGINS: '' });
    check(
      'production backend refuses to start without CORS_ORIGINS',
      backend.ok === false && backend.child.exitCode !== null && backend.child.exitCode !== 0,
      `ok=${backend.ok} exit=${backend.child.exitCode}`,
    );
    const missingCorsLogs = backend.getLogs();
    check(
      'production CORS failure logs a safe configuration error',
      /CORS_ORIGINS/.test(missingCorsLogs) && /production/i.test(missingCorsLogs) && !missingCorsLogs.includes(TEST_SECRET),
      missingCorsLogs.slice(-400),
    );
    await stopBackend(backend);
    backend = null;

    backend = await startBackend(3124, { NODE_ENV: 'production', CORS_ORIGINS: '  ,  ' });
    check(
      'production backend rejects comma-only CORS_ORIGINS',
      backend.ok === false && backend.child.exitCode !== null && backend.child.exitCode !== 0,
      `ok=${backend.ok} exit=${backend.child.exitCode}`,
    );
    await stopBackend(backend);
    backend = null;

    backend = await startBackend(3125, { NODE_ENV: 'production', CORS_ORIGINS: ALLOWED_ORIGIN });
    check('production backend starts with explicit CORS_ORIGINS', backend.ok, backend.getLogs().slice(-400));
    r = await req(3125, '/health', { origin: ALLOWED_ORIGIN });
    check(
      'production configured origin is allowed',
      r.status === 200 && r.headers.get('access-control-allow-origin') === ALLOWED_ORIGIN,
      `status=${r.status}`,
    );
    r = await req(3125, '/health', { origin: ALLOWED_DEV_ORIGIN });
    check(
      'production does not add development origins when CORS_ORIGINS is explicit',
      r.status === 403 && r.headers.get('access-control-allow-origin') === null,
      `status=${r.status}`,
    );
    r = await req(3125, '/health', { origin: PREVIEW_ORIGIN });
    check(
      'production does not implicitly allow preview origin',
      r.status === 403 && r.headers.get('access-control-allow-origin') === null,
      `status=${r.status}`,
    );
  } finally {
    await stopBackend(backend);
    if (testRedis) await testRedis.stop();
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
