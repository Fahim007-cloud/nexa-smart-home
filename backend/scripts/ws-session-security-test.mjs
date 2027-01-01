// F1 regression tests: WebSocket session expiry, maximum connection lifetime,
// upgrade-time session validation, periodic Redis revalidation across backend
// instances (logout, refresh-family reuse, MFA/session epoch), and fail-closed
// closure on Redis outage. Uses a disposable local Redis and a fake HA.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { WebSocket, WebSocketServer } = require('ws');
const ioredisModule = require('ioredis');
const Redis = ioredisModule.Redis || ioredisModule.default || ioredisModule;

const TEST_EMAIL = 'admin@ws-session.test';
const TEST_PASSWORD = 'WsSession-Test-Password-12345';
const TEST_SECRET = 'ws-session-test-only-jwt-secret-0123456789abcdef0123456789';
const ISS = 'nexa-ws-session-issuer';
const AUD = 'nexa-ws-session-audience';
const HA_TOKEN = 'test-ha-token-ws-session';
const ALLOWED_ORIGIN = 'https://app.ws-session.test';
const PREFIX = 'nexa:sec:';
const EMAIL_HASH = crypto.createHash('sha256').update(TEST_EMAIL.toLowerCase()).digest('hex');
const MFA_EPOCH_KEY = `${PREFIX}mfa:epoch:${EMAIL_HASH}`;

const SHORT_PORT = 3330;
const MAX_LIFE_PORT = 3331;
const MULTI_A_PORT = 3332;
const MULTI_B_PORT = 3333;

let failures = 0;
let passes = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ' -> ' + String(extra).slice(0, 500) : ''}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const decodeJwt = (token) => {
  try {
    return jwt.decode(token);
  } catch {
    return null;
  }
};

let haServer;
let haWss;
let haUrl = '';
let haWsUrl = '';
const haEntities = new Map([
  ['light.kitchen', { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen Light', room: 'Kitchen' } }],
]);

function readHttpBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
  });
}

async function startFakeHa() {
  haServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${HA_TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }
    if (url.pathname === '/api/') return json(200, { message: 'API running.' });
    if (url.pathname === '/api/states' && req.method === 'GET') return json(200, [...haEntities.values()]);
    if (url.pathname.startsWith('/api/states/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/states/'.length));
      const entity = haEntities.get(id);
      if (!entity) return json(404, { message: 'Entity not found' });
      return json(200, entity);
    }
    if (url.pathname.startsWith('/api/services/') && req.method === 'POST') {
      await readHttpBody(req);
      return json(200, []);
    }
    json(404, { message: 'Not found' });
  });
  haWss = new WebSocketServer({ server: haServer, path: '/api/websocket' });
  haWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'auth') ws.send(JSON.stringify({ type: 'auth_ok' }));
        if (msg.type === 'ping') ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
      } catch {}
    });
  });
  await new Promise((resolve) => haServer.listen(0, '127.0.0.1', resolve));
  const port = haServer.address().port;
  haUrl = `http://127.0.0.1:${port}`;
  haWsUrl = `ws://127.0.0.1:${port}/api/websocket`;
}

async function stopFakeHa() {
  try { haWss?.close(); } catch {}
  await new Promise((resolve) => { try { haServer?.close(resolve); } catch { resolve(); } });
}

const allBackends = [];
const allSockets = [];
let testRedis;
let redis;
let adminHash = '';

async function startBackend(port, extraEnv = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-ws-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env: {
      ...createIsolatedEnv(),
      PORT: String(port),
      DATA_DIR: dataDir,
      CORS_ORIGINS: ALLOWED_ORIGIN,
      AUTH_ADMIN_EMAIL: TEST_EMAIL,
      AUTH_ADMIN_PASSWORD_HASH: adminHash,
      JWT_SECRET: TEST_SECRET,
      JWT_EXPIRES_IN: '5m',
      JWT_ISSUER: ISS,
      JWT_AUDIENCE: AUD,
      JWT_REQUIRE_ISSUER_AUDIENCE: 'true',
      AUTH_LOGIN_MAX_ATTEMPTS: '100',
      AUTH_LOGIN_WINDOW_MINUTES: '15',
      AUTH_REFRESH_TOKEN_TTL_DAYS: '7',
      AUTH_REFRESH_COOKIE_SECURE: 'false',
      AUTH_REFRESH_COOKIE_SAMESITE: 'lax',
      RATE_LIMIT_GLOBAL_MAX: '100000',
      RATE_LIMIT_LOGIN_MAX: '1000',
      RATE_LIMIT_WS_TICKET_MAX: '1000',
      RATE_LIMIT_SENSITIVE_MAX: '1000',
      RATE_LIMIT_REFRESH_MAX: '1000',
      RATE_LIMIT_MFA_MAX: '1000',
      RATE_LIMIT_MFA_MANAGE_MAX: '1000',
      AUDIT_API_RATE_LIMIT_MAX: '5000',
      AUDIT_ALERT_COOLDOWN_MINUTES: '5',
      WS_REVALIDATION_INTERVAL_MS: '10000',
      WS_MAX_CONNECTION_LIFETIME_MS: '600000',
      HA_BASE_URL: haUrl,
      WS_BASE_URL: haWsUrl,
      HA_ACCESS_TOKEN: HA_TOKEN,
      AI_PROVIDER: '',
      AI_API_KEY: '',
      AI_MODEL: '',
      SOCKS_PROXY_URL: '',
      ALLOWED_LIGHT_ENTITIES: 'light.kitchen',
      REDIS_URL: testRedis.url,
      REDIS_KEY_PREFIX: '',
      AUDIT_KEY_PREFIX: '',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  const backend = { child, port, dataDir, logs: () => logs, stopped: false };
  allBackends.push(backend);
  const start = Date.now();
  let ok = false;
  while (Date.now() - start < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) { ok = true; break; }
    } catch {}
    await sleep(150);
  }
  backend.ok = ok;
  return backend;
}

async function stopBackend(backend) {
  if (!backend || backend.stopped) return;
  backend.stopped = true;
  if (backend.child && backend.child.exitCode === null) {
    backend.child.kill();
    await new Promise((resolve) => {
      backend.child.once('exit', resolve);
      setTimeout(() => { try { backend.child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    });
  }
  try { fs.rmSync(backend.dataDir, { recursive: true, force: true }); } catch {}
}

function parseRefreshSetCookie(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const entry = list.find((c) => c.startsWith('nexa_refresh_token='));
  if (!entry) return { present: false, value: '', cleared: false, raw: '' };
  const first = entry.split(';')[0];
  const rawValue = first.slice('nexa_refresh_token='.length);
  let value = rawValue;
  try { value = decodeURIComponent(rawValue); } catch {}
  const cleared = !rawValue || /expires=thu, 01 jan 1970/i.test(entry) || /max-age=0(;|$)/i.test(entry);
  return { present: true, value, cleared, raw: entry };
}

async function request(port, p, opts = {}) {
  const { origin, token, body, ip, headers: extraHeaders, cookie, ...rest } = opts;
  const headers = { ...(extraHeaders || {}) };
  if (origin) headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (ip) headers['X-Forwarded-For'] = ip;
  if (cookie) headers.Cookie = `nexa_refresh_token=${cookie}`;
  if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    ...rest,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { res, status: res.status, body: json, headers: res.headers, setCookie: parseRefreshSetCookie(res) };
}

async function login(port, { ip = '198.51.100.10' } = {}) {
  const r = await request(port, '/api/auth/login', {
    method: 'POST',
    origin: ALLOWED_ORIGIN,
    ip,
    body: { email: TEST_EMAIL, password: TEST_PASSWORD },
  });
  const token = r.body?.token || '';
  return { ...r, token, claims: token ? decodeJwt(token) : null, cookie: r.setCookie.cleared ? '' : r.setCookie.value };
}

async function refresh(port, cookie, { ip = '198.51.100.20' } = {}) {
  const headers = { Origin: ALLOWED_ORIGIN, 'X-Forwarded-For': ip };
  if (cookie !== undefined && cookie !== null) headers.Cookie = `nexa_refresh_token=${cookie}`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, { method: 'POST', headers });
  let body = null;
  try { body = await res.json(); } catch {}
  const sc = parseRefreshSetCookie(res);
  const token = body?.token || '';
  return { res, status: res.status, body, headers: res.headers, setCookie: sc, cookie: sc.cleared ? '' : sc.value, token, claims: token ? decodeJwt(token) : null };
}

function openAuthedWs(port, ticket, ip) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Origin: ALLOWED_ORIGIN, 'X-Forwarded-For': ip },
    });
    allSockets.push(ws);
    let closedInfo = null;
    const waiters = [];
    ws.on('close', (code, reason) => {
      closedInfo = { code, reason: (reason && reason.toString()) || '', closedAt: Date.now() };
      waiters.splice(0).forEach((fn) => fn(closedInfo));
    });
    const waitClosed = (ms = 2500) =>
      closedInfo
        ? Promise.resolve(closedInfo)
        : new Promise((res) => {
            const timer = setTimeout(() => res(null), ms);
            waiters.push((info) => { clearTimeout(timer); res(info); });
          });
    ws.on('open', () => resolve({ opened: true, ws, openedAt: Date.now(), waitClosed }));
    ws.on('error', () => resolve({ opened: false, ws, status: 0, waitClosed: async () => null }));
    ws.on('unexpected-response', (_req, res) => {
      try { res.resume(); } catch {}
      resolve({ opened: false, ws, status: res.statusCode, waitClosed: async () => null });
    });
  });
}

async function openSessionWs(port, token, ip) {
  const r = await request(port, '/api/auth/ws-ticket', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip });
  if (r.status !== 200 || !r.body?.ticket) {
    return { opened: false, ticket: '', ticketStatus: r.status, ws: null, openedAt: 0, waitClosed: async () => null };
  }
  const ws = await openAuthedWs(port, r.body.ticket, ip);
  return { ...ws, ticket: r.body.ticket, ticketStatus: r.status };
}

async function logout(port, token, cookie, ip) {
  return request(port, '/api/auth/logout', { method: 'POST', token, cookie, origin: ALLOWED_ORIGIN, ip });
}

async function main() {
  adminHash = await bcrypt.hash(TEST_PASSWORD, 4);
  testRedis = await ensureTestRedis();
  redis = new Redis(testRedis.url, { maxRetriesPerRequest: 1 });
  redis.on('error', () => {});
  await startFakeHa();

  try {
    console.log('\n===== A. Access-token expiry closes the WebSocket and refresh reconnects =====');
    const shortBackend = await startBackend(SHORT_PORT, {
      JWT_EXPIRES_IN: '2s',
      WS_REVALIDATION_INTERVAL_MS: '150',
    });
    check('short-token backend starts', shortBackend.ok, shortBackend.logs().slice(-800));
    const aLogin = await login(SHORT_PORT, { ip: '198.51.100.11' });
    check('A login issues a 2s access token and refresh cookie', aLogin.status === 200 && Boolean(aLogin.token) && Boolean(aLogin.cookie) && aLogin.claims?.exp - aLogin.claims?.iat === 2, `status=${aLogin.status} exp-iat=${aLogin.claims?.exp - aLogin.claims?.iat}`);
    const aWs = await openSessionWs(SHORT_PORT, aLogin.token, '198.51.100.12');
    check('A WebSocket opens before token expiry', aWs.opened === true, `status=${aWs.status} ticketStatus=${aWs.ticketStatus}`);
    const aClosed = await aWs.waitClosed(6000);
    const expMsA = Number(aLogin.claims?.exp || 0) * 1000;
    check('A server closes socket at access-token expiry with 4401 Session expired', Boolean(aClosed) && aClosed.code === 4401 && aClosed.reason === 'Session expired', JSON.stringify(aClosed));
    check('A close happens at the token expiry boundary', Boolean(aClosed) && aClosed.closedAt >= expMsA - 150 && aClosed.closedAt <= expMsA + 2500, aClosed ? `deltaMs=${aClosed.closedAt - expMsA}` : 'no close');
    const aMeExpired = await request(SHORT_PORT, '/api/auth/me', { token: aLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.13' });
    check('A expired access token is rejected for HTTP revalidation', aMeExpired.status === 401 && aMeExpired.headers.get('x-auth-reason') === 'expired', `status=${aMeExpired.status} reason=${aMeExpired.headers.get('x-auth-reason')}`);
    const aRefresh = await refresh(SHORT_PORT, aLogin.cookie, { ip: '198.51.100.14' });
    check('A refresh after expiry succeeds with rotated credentials', aRefresh.status === 200 && Boolean(aRefresh.token) && Boolean(aRefresh.cookie), `status=${aRefresh.status}`);
    const aWs2 = await openSessionWs(SHORT_PORT, aRefresh.token, '198.51.100.15');
    check('A refreshed access token opens a new WebSocket', aWs2.opened === true, `status=${aWs2.status} ticketStatus=${aWs2.ticketStatus}`);
    const aLogout = await logout(SHORT_PORT, aRefresh.token, aRefresh.cookie, '198.51.100.16');
    const aWs2Closed = await aWs2.waitClosed(2500);
    check('A logout closes the reconnected socket with 4401', aLogout.status === 200 && Boolean(aWs2Closed) && aWs2Closed.code === 4401 && aWs2Closed.reason === 'Session ended', JSON.stringify(aWs2Closed));
    await stopBackend(shortBackend);

    console.log('\n===== B. Maximum connection lifetime and ticket single-use regression =====');
    const maxBackend = await startBackend(MAX_LIFE_PORT, {
      JWT_EXPIRES_IN: '5m',
      WS_MAX_CONNECTION_LIFETIME_MS: '1200',
      WS_REVALIDATION_INTERVAL_MS: '150',
    });
    check('max-lifetime backend starts', maxBackend.ok, maxBackend.logs().slice(-800));
    const bLogin = await login(MAX_LIFE_PORT, { ip: '198.51.100.21' });
    check('B login issues a 5m access token', bLogin.status === 200 && bLogin.claims?.exp - bLogin.claims?.iat === 300, `status=${bLogin.status}`);
    const bWs = await openSessionWs(MAX_LIFE_PORT, bLogin.token, '198.51.100.22');
    check('B WebSocket opens', bWs.opened === true, `status=${bWs.status} ticketStatus=${bWs.ticketStatus}`);
    const bClosed = await bWs.waitClosed(5000);
    check('B server closes socket at max lifetime with 4401 Connection lifetime exceeded', Boolean(bClosed) && bClosed.code === 4401 && bClosed.reason === 'Connection lifetime exceeded', JSON.stringify(bClosed));
    check('B max-lifetime close happens near the configured bound', Boolean(bClosed) && bClosed.closedAt - bWs.openedAt >= 900 && bClosed.closedAt - bWs.openedAt <= 3500, bClosed ? `elapsedMs=${bClosed.closedAt - bWs.openedAt}` : 'no close');
    const bMe = await request(MAX_LIFE_PORT, '/api/auth/me', { token: bLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.23' });
    check('B max-lifetime close does not revoke the still-valid access token', bMe.status === 200, `status=${bMe.status}`);

    const bTicketRes = await request(MAX_LIFE_PORT, '/api/auth/ws-ticket', { method: 'POST', token: bLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.24' });
    const bTicket = bTicketRes.body?.ticket || '';
    const bFirst = await openAuthedWs(MAX_LIFE_PORT, bTicket, '198.51.100.25');
    const bReuse = await openAuthedWs(MAX_LIFE_PORT, bTicket, '198.51.100.26');
    check('B single-use ticket regression: first use opens, reuse is rejected 401', bTicketRes.status === 200 && bFirst.opened === true && bReuse.opened === false && bReuse.status === 401, JSON.stringify({ first: bFirst.opened, reuse: bReuse.opened, status: bReuse.status }));
    try { bFirst.ws?.terminate(); } catch {}
    const bWs2 = await openSessionWs(MAX_LIFE_PORT, bLogin.token, '198.51.100.27');
    check('B valid token can reconnect after max lifetime', bWs2.opened === true, `status=${bWs2.status} ticketStatus=${bWs2.ticketStatus}`);
    const bLogout = await logout(MAX_LIFE_PORT, bLogin.token, bLogin.cookie, '198.51.100.28');
    const bWs2Closed = await bWs2.waitClosed(2500);
    check('B logout closes the new socket with 4401 Session ended', bLogout.status === 200 && Boolean(bWs2Closed) && bWs2Closed.code === 4401 && bWs2Closed.reason === 'Session ended', JSON.stringify(bWs2Closed));
    await stopBackend(maxBackend);

    console.log('\n===== C. Multi-instance revalidation: logout and refresh-family reuse =====');
    const multiEnv = { WS_REVALIDATION_INTERVAL_MS: '250' };
    const multiA = await startBackend(MULTI_A_PORT, multiEnv);
    const multiB = await startBackend(MULTI_B_PORT, multiEnv);
    check('both multi-instance backends start', multiA.ok && multiB.ok, JSON.stringify({ a: multiA.ok, b: multiB.ok }));

    const cLogin = await login(MULTI_A_PORT, { ip: '198.51.100.31' });
    const cWsA = await openSessionWs(MULTI_A_PORT, cLogin.token, '198.51.100.32');
    const cWsB = await openSessionWs(MULTI_B_PORT, cLogin.token, '198.51.100.33');
    check('C WebSockets open on both instances with the same session', cLogin.status === 200 && cWsA.opened === true && cWsB.opened === true, JSON.stringify({ a: cWsA.opened, b: cWsB.opened }));
    const cLogout = await logout(MULTI_A_PORT, cLogin.token, cLogin.cookie, '198.51.100.34');
    const cClosedA = await cWsA.waitClosed(2500);
    const cClosedB = await cWsB.waitClosed(3000);
    check('C logout closes the local instance socket promptly', cLogout.status === 200 && Boolean(cClosedA) && cClosedA.code === 4401 && cClosedA.reason === 'Session ended', JSON.stringify(cClosedA));
    check('C logout is revalidated and closes the other instance socket', Boolean(cClosedB) && cClosedB.code === 4401 && cClosedB.reason === 'Session ended', JSON.stringify(cClosedB));

    const rLogin = await login(MULTI_A_PORT, { ip: '198.51.100.35' });
    const r1 = await refresh(MULTI_A_PORT, rLogin.cookie, { ip: '198.51.100.36' });
    const rWsB = await openSessionWs(MULTI_B_PORT, r1.token, '198.51.100.37');
    check('C rotated session opens a WebSocket on the other instance', rLogin.status === 200 && r1.status === 200 && rWsB.opened === true, JSON.stringify({ login: rLogin.status, refresh: r1.status, ws: rWsB.opened }));
    const rReuse = await refresh(MULTI_A_PORT, rLogin.cookie, { ip: '198.51.100.38' });
    const rWsBClosed = await rWsB.waitClosed(3000);
    check('C refresh-token reuse revokes the family and closes the other instance socket', rReuse.status === 401 && Boolean(rWsBClosed) && rWsBClosed.code === 4401 && rWsBClosed.reason === 'Session ended', JSON.stringify(rWsBClosed));

    console.log('\n===== D. Multi-instance revalidation: MFA/session epoch and upgrade-time check =====');
    const eLogin = await login(MULTI_A_PORT, { ip: '198.51.100.41' });
    const eWsA = await openSessionWs(MULTI_A_PORT, eLogin.token, '198.51.100.42');
    const eWsB = await openSessionWs(MULTI_B_PORT, eLogin.token, '198.51.100.43');
    check('D session opens on both instances at epoch 0', eLogin.status === 200 && eLogin.claims?.me === 0 && eWsA.opened === true && eWsB.opened === true, JSON.stringify({ me: eLogin.claims?.me, a: eWsA.opened, b: eWsB.opened }));
    const bumpedEpoch = await redis.incr(MFA_EPOCH_KEY);
    const eClosedA = await eWsA.waitClosed(3000);
    const eClosedB = await eWsB.waitClosed(3000);
    check('D MFA/session epoch increment closes both instances sockets via revalidation', bumpedEpoch === 1 && Boolean(eClosedA) && eClosedA.code === 4401 && eClosedA.reason === 'Session ended' && Boolean(eClosedB) && eClosedB.code === 4401 && eClosedB.reason === 'Session ended', JSON.stringify({ a: eClosedA, b: eClosedB }));

    const uLogin = await login(MULTI_A_PORT, { ip: '198.51.100.44' });
    const uTicketRes = await request(MULTI_A_PORT, '/api/auth/ws-ticket', { method: 'POST', token: uLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.45' });
    const uTicket = uTicketRes.body?.ticket || '';
    const bumpedEpoch2 = await redis.incr(MFA_EPOCH_KEY);
    const uAttempt = await openAuthedWs(MULTI_B_PORT, uTicket, '198.51.100.46');
    check('D ticket issued before an epoch change is rejected at upgrade after the epoch change', uLogin.status === 200 && uTicketRes.status === 200 && bumpedEpoch2 === 2 && uAttempt.opened === false && uAttempt.status === 401, JSON.stringify({ ticket: uTicketRes.status, opened: uAttempt.opened, upgradeStatus: uAttempt.status }));

    console.log('\n===== E. Redis outage closes active WebSocket fail-closed =====');
    const oLogin = await login(MULTI_A_PORT, { ip: '198.51.100.51' });
    const oWs = await openSessionWs(MULTI_B_PORT, oLogin.token, '198.51.100.52');
    check('E WebSocket opens before Redis outage', oLogin.status === 200 && oLogin.claims?.me === 2 && oWs.opened === true, JSON.stringify({ me: oLogin.claims?.me, ws: oWs.opened }));
    await testRedis.stop();
    const oClosed = await oWs.waitClosed(5000);
    check('E active socket closes with 1011 Service unavailable when Redis is unavailable', Boolean(oClosed) && oClosed.code === 1011 && oClosed.reason === 'Service unavailable', JSON.stringify(oClosed));
    const oTicket = await request(MULTI_A_PORT, '/api/auth/ws-ticket', { method: 'POST', token: oLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.53' });
    check('E new WebSocket tickets fail closed with 503 while Redis is unavailable', oTicket.status === 503 && !oTicket.body?.ticket, `status=${oTicket.status}`);
    check('E close reasons contain no tokens, ticket values or internal errors', Boolean(oClosed) && ![oLogin.token, oLogin.cookie, oWs.ticket].some((v) => typeof v === 'string' && v && oClosed.reason.includes(v)) && !oClosed.reason.includes('Redis') && !oClosed.reason.includes('Security store'), oClosed ? oClosed.reason : 'no close');
  } catch (error) {
    failures += 1;
    console.error('WebSocket session test run crashed:', error);
  } finally {
    for (const ws of allSockets) {
      try { ws.terminate(); } catch { try { ws.close(); } catch {} }
    }
    try { redis?.disconnect(); } catch {}
    for (const backend of allBackends) {
      try { await stopBackend(backend); } catch {}
    }
    try { await stopFakeHa(); } catch {}
    try { await testRedis?.stop?.(); } catch {}
    console.log(`\nWebSocket session summary: ${passes} passed, ${failures} failed`);
    if (failures > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('WebSocket session test failed to run:', error);
  process.exitCode = 1;
});
