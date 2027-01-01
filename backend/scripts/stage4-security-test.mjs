// Stage 4 security audit tests: structured audit events, severity, redaction,
// log-injection defence, Redis storage/retention, concurrent writes, filters and
// pagination, admin-only audit API, alert thresholds, Redis failure fallback and
// core auth/WS/device/automation regressions.
// Uses only a temporary data directory, a disposable local Redis and a fake HA.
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

const TEST_EMAIL = 'admin@stage4.test';
const TEST_PASSWORD = 'Stage4-Test-Password-12345';
const TEST_SECRET = 'stage4-test-only-jwt-secret-0123456789abcdef0123456789';
const HA_TOKEN = 'test-ha-token-stage4';
const ALLOWED_ORIGIN = 'https://app.stage4.test';
const BAD_ORIGIN = 'https://evil.stage4.test';

const EXPECTED_SEVERITY = {
  'auth.login.success': 'INFO',
  'auth.login.failed': 'WARN',
  'auth.account.locked': 'WARN',
  'auth.logout.success': 'INFO',
  'auth.token.invalid': 'WARN',
  'auth.token.revoked': 'WARN',
  'security.store.failure': 'CRITICAL',
  'session.ws_ticket.issued': 'INFO',
  'session.ws_auth.failure': 'WARN',
  'session.ws_connection.rejected': 'WARN',
  'session.ws_ticket.reuse_suspected': 'WARN',
  'session.revoked': 'INFO',
  'device.light.on': 'INFO',
  'device.light.off': 'INFO',
  'device.light.unauthorized': 'WARN',
  'device.light.invalid_entity': 'WARN',
  'device.light.control_failed': 'ERROR',
  'automation.created': 'INFO',
  'automation.updated': 'INFO',
  'automation.deleted': 'INFO',
  'automation.enabled': 'INFO',
  'automation.disabled': 'INFO',
  'automation.execution.success': 'INFO',
  'automation.execution.failure': 'ERROR',
  'security.rate_limit.exceeded': 'WARN',
  'security.invalid_input': 'WARN',
  'security.auth_failures.repeated': 'ERROR',
  'security.request.suspicious': 'WARN',
};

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
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

function hasControlChars(value) {
  return Array.from(String(value)).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
}

// ---------- Fake Home Assistant ----------
const haEntities = new Map([
  ['light.kitchen', { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen Light', room: 'Kitchen' } }],
  ['light.living_room', { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: 'Living Room Light', room: 'Living Room' } }],
  ['light.broken', { entity_id: 'light.broken', state: 'on', attributes: { friendly_name: 'Broken Light', room: 'Test' } }],
  ['light.offline', { entity_id: 'light.offline', state: 'unavailable', attributes: { friendly_name: 'Offline Light' } }],
  ['light.desk', { entity_id: 'light.desk', state: 'off', attributes: { friendly_name: 'Desk Light' } }],
  ['binary_sensor.hall_motion', { entity_id: 'binary_sensor.hall_motion', state: 'off', attributes: { friendly_name: 'Hall Motion' } }],
  ['sun.sun', { entity_id: 'sun.sun', state: 'above_horizon', attributes: {} }],
]);
let haUrl = '';
let haWsUrl = '';
let haServer;
let haWss;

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
      const [, , , domain, service] = url.pathname.split('/');
      const body = JSON.parse((await readHttpBody(req)) || '{}');
      const entityId = body.entity_id;
      if (entityId === 'light.broken') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('FAKE_HA_FAILURE_MARKER');
        return;
      }
      const entity = haEntities.get(entityId);
      if (entity && domain === 'light') {
        if (service === 'turn_on') entity.state = 'on';
        else if (service === 'turn_off') entity.state = 'off';
        else if (service === 'toggle') entity.state = entity.state === 'on' ? 'off' : 'on';
      }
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

// ---------- Backend helpers ----------
const allBackends = [];
let testRedis;
let redis;
let adminHash = '';

async function startBackend(port, extraEnv = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-s4-'));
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
      JWT_EXPIRES_IN: '10m',
      AUTH_LOGIN_MAX_ATTEMPTS: '2',
      AUTH_LOGIN_WINDOW_MINUTES: '15',
      HA_BASE_URL: haUrl,
      WS_BASE_URL: haWsUrl,
      HA_ACCESS_TOKEN: HA_TOKEN,
      AI_PROVIDER: '',
      AI_API_KEY: '',
      AI_MODEL: '',
      SOCKS_PROXY_URL: '',
      ALLOWED_LIGHT_ENTITIES: 'light.kitchen,light.broken,light.living_room,light.desk,light.offline',
      REDIS_URL: testRedis.url,
      AUDIT_API_RATE_LIMIT_MAX: '200',
      AUDIT_ALERT_FAILED_LOGIN_THRESHOLD: '2',
      AUDIT_ALERT_TICKET_REUSE_THRESHOLD: '1',
      AUDIT_ALERT_UNAUTHORIZED_THRESHOLD: '2',
      AUDIT_ALERT_AUTH_FAILURE_THRESHOLD: '2',
      AUDIT_ALERT_RATE_LIMIT_THRESHOLD: '2',
      AUDIT_ALERT_COOLDOWN_MINUTES: '5',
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

async function request(port, p, opts = {}) {
  const { origin, token, body, ip, headers: extraHeaders, ...rest } = opts;
  const headers = { ...(extraHeaders || {}) };
  if (origin) headers.Origin = origin;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (ip) headers['X-Forwarded-For'] = ip;
  if (body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${p}`, {
    ...rest,
    headers,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch {}
  return { res, status: res.status, body: json, headers: res.headers };
}

async function login(port, { email = TEST_EMAIL, password = TEST_PASSWORD, ip = '198.51.100.10' } = {}) {
  const r = await request(port, '/api/auth/login', {
    method: 'POST',
    origin: ALLOWED_ORIGIN,
    ip,
    body: { email, password },
  });
  return { ...r, token: r.body?.token || '', jti: r.body?.token ? jwt.decode(r.body.token)?.jti : '' };
}

async function auditEvents(port, token, query = '', ip) {
  return request(port, `/api/security/audit/events${query}`, { token, origin: ALLOWED_ORIGIN, ...(ip ? { ip } : {}) });
}
async function auditAlerts(port, token, query = '', ip) {
  return request(port, `/api/security/audit/alerts${query}`, { token, origin: ALLOWED_ORIGIN, ...(ip ? { ip } : {}) });
}

function tryWs(port, { ticket = '', origin = ALLOWED_ORIGIN, headers = {} } = {}) {
  return new Promise((resolve) => {
    const query = ticket ? `?ticket=${encodeURIComponent(ticket)}` : '';
    const url = `ws://127.0.0.1:${port}/ws${query}`;
    const ws = new WebSocket(url, { headers: { ...(origin ? { Origin: origin } : {}), ...headers } });
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      resolve(result);
    };
    ws.on('open', () => finish({ opened: true, ws }));
    ws.on('unexpected-response', (_req, res) => finish({ opened: false, status: res.statusCode }));
    ws.on('error', (err) => finish({ opened: false, error: err.message }));
    setTimeout(() => finish({ opened: false, error: 'timeout' }), 4000);
  });
}

async function allEvents(port, token, ip) {
  const first = await auditEvents(port, token, '?page=1&pageSize=100', ip);
  const out = [...(first.body?.events || [])];
  const pages = first.body?.totalPages || 1;
  for (let page = 2; page <= pages; page += 1) {
    const next = await auditEvents(port, token, `?page=${page}&pageSize=100`, ip);
    out.push(...(next.body?.events || []));
  }
  return out;
}

function eventOf(events, type) {
  return events.find((e) => e.eventType === type);
}

async function main() {
  adminHash = await bcrypt.hash(TEST_PASSWORD, 4);
  testRedis = await ensureTestRedis();
  redis = new Redis(testRedis.url, { maxRetriesPerRequest: 1 });
  redis.on('error', () => {});
  await startFakeHa();

  let mainBackend;
  const issuedTickets = [];
  const issuedTokens = [];

  try {
    console.log('\n===== A. Startup, login success, structured fields =====');
    mainBackend = await startBackend(3310);
    check('backend starts with fake HA and test Redis', mainBackend.ok, mainBackend.logs().slice(-500));
    check('/health returns 200', (await request(3310, '/health')).status === 200);

    let r = await request(3310, '/api/auth/login', {
      method: 'POST',
      origin: ALLOWED_ORIGIN,
      ip: '198.51.100.10',
      body: { email: TEST_EMAIL, password: TEST_PASSWORD },
    });
    const token = r.body?.token || '';
    issuedTokens.push(token);
    const jti = jwt.decode(token)?.jti || '';
    check('login succeeds', r.status === 200 && typeof token === 'string' && token.length > 20, `status=${r.status}`);
    const loginRequestId = r.headers.get('x-request-id') || '';
    check('login response has X-Request-Id', Boolean(loginRequestId));

    let events = await allEvents(3310, token);
    let ev = eventOf(events, 'auth.login.success');
    check('auth.login.success recorded', Boolean(ev));
    check('event has required fields', Boolean(ev && ev.id && ev.timestamp && ev.eventType && ev.severity && ev.requestId && ev.action && ev.result && typeof ev.metadata === 'object'));
    check('event timestamp is UTC ISO', Boolean(ev && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(ev.timestamp)), ev?.timestamp);
    check('login event severity INFO', ev?.severity === 'INFO');
    check('login event requestId matches response header', ev?.requestId === loginRequestId, `${ev?.requestId} vs ${loginRequestId}`);
    check('login event actor is account', ev?.actor === TEST_EMAIL, ev?.actor);
    check('login event sessionId is hashed (not raw jti)', Boolean(ev?.sessionId && ev.sessionId === sha256(jti) && ev.sessionId !== jti));
    check('login event client IP is protected/masked', Boolean(ev?.clientIp === '198.51.100.x' && !JSON.stringify(ev).includes('198.51.100.10')), JSON.stringify(ev));
    check('login event has no token/password/hash', Boolean(!JSON.stringify(ev).includes(token) && !JSON.stringify(ev).includes(TEST_PASSWORD) && !JSON.stringify(ev).includes('$2b$')));

    console.log('\n===== B. Auth failures, lockout, revocation, alerts =====');
    // Failed logins from one IP: threshold 2.
    for (let i = 0; i < 2; i += 1) {
      r = await request(3310, '/api/auth/login', {
        method: 'POST', origin: ALLOWED_ORIGIN, ip: '203.0.113.21',
        body: { email: TEST_EMAIL, password: 'wrong-password' },
      });
      check(`failed login ${i + 1} -> 401`, r.status === 401, `status=${r.status}`);
    }
    events = await allEvents(3310, token);
    const failedLogins = events.filter((e) => e.eventType === 'auth.login.failed');
    check('auth.login.failed recorded', failedLogins.length >= 2);
    check('auth.login.failed severity WARN and FAILURE', failedLogins.every((e) => e.severity === 'WARN' && e.result === 'FAILURE'));
    check('failed login event metadata has reason, no password', Boolean(failedLogins[0]?.metadata?.reason === 'invalid_credentials' && !JSON.stringify(failedLogins).includes(TEST_PASSWORD)));
    let alertsRes = await auditAlerts(3310, token);
    check('repeated failed login alert emitted', (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.repeated_failed_login'));
    check('repeated auth failures derived event recorded', events.some((e) => e.eventType === 'security.auth_failures.repeated' && e.metadata?.scope === 'login' && e.severity === 'ERROR'));
    check('alerts contain no email/IP/password', !JSON.stringify(alertsRes.body?.alerts || []).includes(TEST_EMAIL) && !JSON.stringify(alertsRes.body?.alerts || []).includes('203.0.113.21') && !JSON.stringify(alertsRes.body?.alerts || []).includes(TEST_PASSWORD));

    // Account lockout on the next attempt (max attempts = 2).
    r = await request(3310, '/api/auth/login', {
      method: 'POST', origin: ALLOWED_ORIGIN, ip: '203.0.113.21',
      body: { email: TEST_EMAIL, password: TEST_PASSWORD },
    });
    check('account temporarily locked -> 429', r.status === 429, `status=${r.status}`);
    events = await allEvents(3310, token);
    ev = eventOf(events, 'auth.account.locked');
    check('auth.account.locked recorded', Boolean(ev) && ev.severity === 'WARN' && ev.result === 'FAILURE');
    alertsRes = await auditAlerts(3310, token);
    check('account lockout alert emitted', (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.account_locked'));

    // Invalid token usage x2 from one IP -> alert threshold 2.
    for (let i = 0; i < 2; i += 1) {
      r = await request(3310, '/api/auth/me', { token: 'forged.token.value', ip: '203.0.113.22', origin: ALLOWED_ORIGIN });
      check(`invalid token request ${i + 1} -> 401`, r.status === 401);
    }
    events = await allEvents(3310, token);
    const invalidTokenEvents = events.filter((e) => e.eventType === 'auth.token.invalid');
    check('auth.token.invalid recorded with reason', invalidTokenEvents.length >= 2 && invalidTokenEvents.some((e) => e.metadata?.reason === 'invalid'));
    check('auth.token.invalid severity WARN', invalidTokenEvents.every((e) => e.severity === 'WARN' && e.result === 'FAILURE'));
    alertsRes = await auditAlerts(3310, token);
    check('unexpected auth failures alert emitted', (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.unexpected_auth_failures'));
    check('token auth failure derived event recorded', events.some((e) => e.eventType === 'security.auth_failures.repeated' && e.metadata?.scope === 'token'));

    // Logout + revocation + revoked token usage.
    const secondLogin = await login(3310, { ip: '198.51.100.11' });
    check('second login succeeds', secondLogin.status === 200);
    issuedTokens.push(secondLogin.token);
    r = await request(3310, '/api/auth/logout', { method: 'POST', token: secondLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.11' });
    check('logout -> 200', r.status === 200);
    r = await request(3310, '/api/auth/me', { token: secondLogin.token, origin: ALLOWED_ORIGIN, ip: '203.0.113.23' });
    check('revoked token rejected -> 401', r.status === 401);
    events = await allEvents(3310, token);
    check('auth.logout.success and session.revoked recorded', Boolean(eventOf(events, 'auth.logout.success') && eventOf(events, 'session.revoked')));
    ev = eventOf(events, 'auth.token.revoked');
    check('auth.token.revoked recorded', Boolean(ev) && ev.severity === 'WARN' && ev.metadata?.reason === 'revoked' && ev.result === 'FAILURE');

    console.log('\n===== C. WebSocket session events =====');
    r = await request(3310, '/api/auth/ws-ticket', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: '203.0.113.30' });
    const ticket1 = r.body?.ticket || '';
    issuedTickets.push(ticket1);
    check('WS ticket issued', r.status === 200 && ticket1.length >= 43);
    events = await allEvents(3310, token);
    ev = eventOf(events, 'session.ws_ticket.issued');
    check('session.ws_ticket.issued recorded without ticket', Boolean(ev) && ev.severity === 'INFO' && !JSON.stringify(ev).includes(ticket1));

    let ws = await tryWs(3310, { ticket: ticket1, origin: BAD_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.31' } });
    check('WS bad origin rejected 403', ws.opened === false && ws.status === 403, JSON.stringify({ ...ws, ws: undefined }));
    ws = await tryWs(3310, { origin: BAD_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.31' } });
    check('WS second bad origin rejected 403', ws.opened === false && ws.status === 403);
    ws = await tryWs(3310, { ticket: ticket1, origin: ALLOWED_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.31' } });
    check('WS valid ticket + allowed origin opens (origin check did not consume)', ws.opened === true, JSON.stringify({ ...ws, ws: undefined }));
    try { ws.ws?.terminate(); } catch {}
    events = await allEvents(3310, token);
    check('session.ws_connection.rejected recorded', events.filter((e) => e.eventType === 'session.ws_connection.rejected').length >= 1 && eventOf(events, 'session.ws_connection.rejected')?.severity === 'WARN');
    alertsRes = await auditAlerts(3310, token);
    check('repeated unauthorized alert emitted from rejected WS attempts', (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.repeated_unauthorized'));
    check('suspicious request event recorded', events.some((e) => e.eventType === 'security.request.suspicious' && e.metadata?.scope === 'unauthorized'));

    ws = await tryWs(3310, { origin: ALLOWED_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.32' } });
    check('WS missing ticket rejected 401', ws.opened === false && ws.status === 401);
    ws = await tryWs(3310, { ticket: 'not-a-real-ticket', origin: ALLOWED_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.32' } });
    check('WS forged ticket rejected 401', ws.opened === false && ws.status === 401);

    // Ticket reuse.
    r = await request(3310, '/api/auth/ws-ticket', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: '203.0.113.33' });
    const reuseTicket = r.body?.ticket || '';
    issuedTickets.push(reuseTicket);
    ws = await tryWs(3310, { ticket: reuseTicket, origin: ALLOWED_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.33' } });
    check('WS first use opens', ws.opened === true);
    try { ws.ws?.terminate(); } catch {}
    ws = await tryWs(3310, { ticket: reuseTicket, origin: ALLOWED_ORIGIN, headers: { 'X-Forwarded-For': '203.0.113.33' } });
    check('WS reused ticket rejected 401', ws.opened === false && ws.status === 401);
    events = await allEvents(3310, token);
    check('session.ws_ticket.reuse_suspected recorded', Boolean(eventOf(events, 'session.ws_ticket.reuse_suspected')) && eventOf(events, 'session.ws_ticket.reuse_suspected')?.severity === 'WARN');
    check('session.ws_auth.failure recorded for reuse/missing/forged', events.filter((e) => e.eventType === 'session.ws_auth.failure').length >= 3 && eventOf(events, 'session.ws_auth.failure')?.severity === 'WARN');
    alertsRes = await auditAlerts(3310, token);
    check('ticket reuse alert emitted', (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.ws_ticket_reuse'));

    console.log('\n===== D. Device control events =====');
    const toggleIp = '203.0.113.40';
    r = await request(3310, '/api/ha/lights/light.kitchen/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('toggle light.kitchen off -> 200', r.status === 200 && r.body?.newState === 'off', JSON.stringify(r.body));
    r = await request(3310, '/api/ha/lights/light.kitchen/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('toggle light.kitchen on -> 200', r.status === 200 && r.body?.newState === 'on');

    r = await request(3310, '/api/ha/lights/switch.bad/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('invalid entity -> 400', r.status === 400);
    r = await request(3310, '/api/ha/lights/light.kitchen%0A%7B%22injected%22%3Atrue%7D/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('log-injection entity id -> 400', r.status === 400);
    r = await request(3310, '/api/ha/lights/light.kitchen%3Fpassword%3Dtop-secret-value/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('secret-bearing entity id -> 400', r.status === 400);
    r = await request(3310, '/api/ha/lights/light.unauthorized/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: '203.0.113.41' });
    check('disallowed entity -> 400', r.status === 400);
    r = await request(3310, '/api/ha/lights/light.unauthorized/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: '203.0.113.41' });
    check('disallowed entity second attempt -> 400', r.status === 400);
    r = await request(3310, '/api/ha/lights/light.offline/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('unavailable entity -> 409', r.status === 409);
    r = await request(3310, '/api/ha/lights/light.broken/toggle', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('failed HA control -> 500', r.status === 500);

    events = await allEvents(3310, token);
    check('device.light.off recorded INFO', eventOf(events, 'device.light.off')?.severity === 'INFO' && eventOf(events, 'device.light.off')?.resourceId === 'light.kitchen');
    check('device.light.on recorded INFO', eventOf(events, 'device.light.on')?.severity === 'INFO' && eventOf(events, 'device.light.on')?.resourceId === 'light.kitchen');
    check('device.light.invalid_entity recorded WARN', events.filter((e) => e.eventType === 'device.light.invalid_entity').length >= 2 && events.every((e) => e.eventType !== 'device.light.invalid_entity' || e.severity === 'WARN'));
    check('device.light.unauthorized recorded WARN', events.filter((e) => e.eventType === 'device.light.unauthorized').length >= 2 && eventOf(events, 'device.light.unauthorized')?.severity === 'WARN');
    const failedControl = events.find((e) => e.eventType === 'device.light.control_failed' && e.metadata?.reason === 'home_assistant_request_failed');
    check('device.light.control_failed recorded ERROR', Boolean(failedControl) && failedControl.severity === 'ERROR');
    check('audit failure event excludes upstream HA error body', !JSON.stringify(events).includes('FAKE_HA_FAILURE_MARKER'));
    const injectionEvent = events.find((e) => e.eventType === 'device.light.invalid_entity' && String(e.metadata?.entityId || '').includes('injected'));
    check('log injection input sanitized in audit event', Boolean(injectionEvent) && !hasControlChars(injectionEvent.metadata.entityId));
    const redactEvent = events.find((e) => e.eventType === 'device.light.invalid_entity' && String(e.metadata?.entityId || '').includes('password'));
    check('secret in user input redacted in audit event', Boolean(redactEvent) && !JSON.stringify(redactEvent).includes('top-secret-value') && JSON.stringify(redactEvent).includes('[REDACTED]'), JSON.stringify(redactEvent));
    alertsRes = await auditAlerts(3310, token);
    check('repeated unauthorized alert emitted from light attempts', (alertsRes.body?.alerts || []).filter((a) => a.alertType === 'alert.repeated_unauthorized').length >= 1);

    console.log('\n===== E. Automation audit events =====');
    const automationBody = {
      name: 'Stage4 Test Automation',
      description: 'created by stage4 test',
      trigger: { type: 'light_on', entityId: 'light.kitchen', entityName: 'Kitchen Light' },
      conditions: [],
      actions: [{ type: 'turn_off', entityId: 'light.kitchen', entityName: 'Kitchen Light' }],
      enabled: true,
    };
    r = await request(3310, '/api/automations', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp, body: automationBody });
    const automationId = r.body?.automation?.id || r.body?.rule?.id || '';
    check('automation created -> 200 with id', r.status === 200 && Boolean(automationId), JSON.stringify(r.body).slice(0, 300));
    r = await request(3310, '/api/automations', {
      method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp,
      body: { ...automationBody, id: automationId, name: 'Stage4 Test Automation Updated' },
    });
    check('automation updated -> 200', r.status === 200 && (r.body?.automation?.id || r.body?.rule?.id) === automationId);
    r = await request(3310, `/api/automations/${automationId}/enable`, { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp, body: { enabled: false } });
    check('automation disabled -> 200', r.status === 200);
    r = await request(3310, `/api/automations/${automationId}/enable`, { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp, body: { enabled: true } });
    check('automation enabled -> 200', r.status === 200);
    // Kitchen light is already on from section D; run the automation now so no
    // manual override is active for the same light.
    r = await request(3310, `/api/automations/${automationId}/run`, { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('manual automation run success', r.status === 200 && r.body?.result === 'success', JSON.stringify(r.body).slice(0, 300));

    // Failing automation (missing target).
    r = await request(3310, '/api/automations', {
      method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp,
      body: {
        name: 'Stage4 Failing Automation',
        trigger: { type: 'sunset' },
        conditions: [],
        actions: [{ type: 'turn_on', entityId: 'light.missing' }],
        enabled: true,
      },
    });
    const failingId = r.body?.automation?.id || r.body?.rule?.id || '';
    check('failing automation created', r.status === 200 && Boolean(failingId));
    r = await request(3310, `/api/automations/${failingId}/run`, { method: 'POST', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('manual automation run failure result', r.status === 200 && r.body?.result === 'failed', JSON.stringify(r.body).slice(0, 300));

    r = await request(3310, `/api/automations/${failingId}`, { method: 'DELETE', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('failing automation deleted', r.status === 200);
    r = await request(3310, `/api/automations/${automationId}`, { method: 'DELETE', token, origin: ALLOWED_ORIGIN, ip: toggleIp });
    check('automation deleted', r.status === 200);

    events = await allEvents(3310, token);
    for (const type of ['automation.created', 'automation.updated', 'automation.deleted', 'automation.enabled', 'automation.disabled', 'automation.execution.success', 'automation.execution.failure']) {
      check(`${type} recorded`, Boolean(eventOf(events, type)));
    }
    check('automation events have correct severities', eventOf(events, 'automation.execution.failure')?.severity === 'ERROR' && eventOf(events, 'automation.created')?.severity === 'INFO' && eventOf(events, 'automation.execution.success')?.severity === 'INFO');
    check('automation events include resourceId', events.filter((e) => e.eventType.startsWith('automation.')).every((e) => typeof e.resourceId === 'string' && e.resourceId.length > 0));

    console.log('\n===== F. Invalid input + audit API access/validation =====');
    r = await request(3310, '/api/auth/login', { method: 'POST', origin: ALLOWED_ORIGIN, ip: '203.0.113.50', body: { email: 'not-an-email', password: 'x' } });
    check('invalid login body -> 400', r.status === 400);
    r = await request(3310, '/api/auth/login', { method: 'POST', origin: ALLOWED_ORIGIN, ip: '203.0.113.50', headers: { 'Content-Type': 'application/json' }, body: '{bad json' });
    check('invalid JSON -> 400', r.status === 400);
    events = await allEvents(3310, token);
    check('security.invalid_input recorded', Boolean(eventOf(events, 'security.invalid_input')) && eventOf(events, 'security.invalid_input')?.severity === 'WARN' && eventOf(events, 'security.invalid_input')?.result === 'FAILURE');

    r = await request(3310, '/api/security/audit/events', { origin: ALLOWED_ORIGIN, ip: '203.0.113.51' });
    check('audit API without token -> 401', r.status === 401);
    r = await request(3310, '/api/security/audit/events', { token: 'forged.token.value', origin: ALLOWED_ORIGIN, ip: '203.0.113.51' });
    check('audit API with forged token -> 401', r.status === 401);
    const nonAdminToken = jwt.sign({ sub: 'other@stage4.test', email: 'other@stage4.test', jti: crypto.randomUUID() }, TEST_SECRET, { algorithm: 'HS256', expiresIn: '5m' });
    r = await request(3310, '/api/security/audit/events', { token: nonAdminToken, origin: ALLOWED_ORIGIN, ip: '203.0.113.51' });
    check('audit API with non-admin token -> 403', r.status === 403 && r.body?.error === 'Administrator access required', `${r.status} ${JSON.stringify(r.body)}`);

    r = await auditEvents(3310, token, '');
    check('audit events list -> 200', r.status === 200 && r.body?.success === true && Array.isArray(r.body?.events));
    check('audit events list Cache-Control no-store', (r.headers.get('cache-control') || '').includes('no-store'));
    const all = await allEvents(3310, token);
    check('all fetched events contain required fields', all.every((e) => e.id && e.timestamp && e.eventType && e.severity && e.requestId && e.action && e.result && typeof e.metadata === 'object'));
    check('all event timestamps are UTC ISO', all.every((e) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.timestamp)));
    check('all event severities match mapping', all.every((e) => EXPECTED_SEVERITY[e.eventType] === e.severity));
    check('events include INFO/WARN/ERROR severities', ['INFO', 'WARN', 'ERROR'].every((s) => all.some((e) => e.severity === s)));
    check('audit events expose no raw Redis keys or secrets', !JSON.stringify(all).includes('nexa:sec:audit:') && !JSON.stringify(all).includes(TEST_PASSWORD) && !JSON.stringify(all).includes(TEST_SECRET) && !JSON.stringify(all).includes(HA_TOKEN));
    check('audit events expose no raw ticket/JWT', !JSON.stringify(all).includes(token) && issuedTickets.every((t) => !JSON.stringify(all).includes(t)));
    check('audit events expose no raw client IPs', !['198.51.100.10', '203.0.113.21', '203.0.113.40'].some((ip) => JSON.stringify(all).includes(ip)));

    // Filters and pagination.
    let filtered = await auditEvents(3310, token, '?eventType=automation.created&severity=INFO&pageSize=2&page=1');
    check('filter by eventType + severity works', filtered.status === 200 && filtered.body.events.length >= 1 && filtered.body.events.every((e) => e.eventType === 'automation.created' && e.severity === 'INFO'));
    check('pagination total/totalPages fields present', typeof filtered.body.total === 'number' && typeof filtered.body.totalPages === 'number' && filtered.body.page === 1 && filtered.body.pageSize === 2);
    const paged1 = await auditEvents(3310, token, '?page=1&pageSize=5');
    const paged2 = await auditEvents(3310, token, '?page=2&pageSize=5');
    check('pagination returns different pages with newest first', paged1.body.events.length === 5 && paged2.body.events.length === 5 && paged1.body.events[0].id !== paged2.body.events[0].id && Date.parse(paged1.body.events[0].timestamp) >= Date.parse(paged1.body.events[4].timestamp));
    filtered = await auditEvents(3310, token, '?severity=ERROR&pageSize=100');
    check('filter by severity ERROR works', filtered.status === 200 && filtered.body.events.length >= 1 && filtered.body.events.every((e) => e.severity === 'ERROR'));
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    filtered = await auditEvents(3310, token, `?from=${encodeURIComponent(past)}&to=${encodeURIComponent(future)}&pageSize=100`);
    check('filter by date range includes events', filtered.status === 200 && filtered.body.total > 0);
    const farFuture = new Date(Date.now() + 24 * 3600_000).toISOString();
    filtered = await auditEvents(3310, token, `?from=${encodeURIComponent(farFuture)}`);
    check('filter by future from returns zero events', filtered.status === 200 && filtered.body.total === 0);
    const today = new Date().toISOString().slice(0, 10);
    filtered = await auditEvents(3310, token, `?from=${today}&to=${today}&pageSize=5`);
    check('date-only from/to accepted', filtered.status === 200 && filtered.body.total > 0);

    for (const [label, qs] of [
      ['invalid eventType', '?eventType=unknown.event'],
      ['invalid severity', '?severity=DEBUG'],
      ['invalid date', '?from=not-a-date'],
      ['impossible date', '?from=2026-02-31'],
      ['from after to', '?from=2099-01-02&to=2099-01-01'],
      ['page zero', '?page=0'],
      ['page non-numeric', '?page=abc'],
      ['pageSize too large', '?pageSize=101'],
      ['unknown query param', '?foo=bar'],
    ]) {
      r = await auditEvents(3310, token, qs);
      check(`audit events ${label} -> 400`, r.status === 400 && r.body?.success === false, `${r.status} ${JSON.stringify(r.body)}`);
    }

    console.log('\n===== G. Alerts API and summary =====');
    r = await auditAlerts(3310, token, '');
    check('alerts list -> 200', r.status === 200 && Array.isArray(r.body?.alerts) && typeof r.body?.summary === 'object');
    check('alerts expose no personal/secret fields', !JSON.stringify(r.body?.alerts || []).includes(TEST_EMAIL) && !JSON.stringify(r.body?.alerts || []).includes(TEST_PASSWORD) && !JSON.stringify(r.body?.alerts || []).includes('203.0.113'));
    r = await auditAlerts(3310, token, '?alertType=alert.repeated_failed_login');
    check('filter alerts by alertType', r.status === 200 && r.body.alerts.length >= 1 && r.body.alerts.every((a) => a.alertType === 'alert.repeated_failed_login'));
    r = await auditAlerts(3310, token, '?severity=ERROR');
    check('filter alerts by severity', r.status === 200 && r.body.alerts.length >= 1 && r.body.alerts.every((a) => a.severity === 'ERROR'));
    r = await request(3310, '/api/security/audit/alerts/summary', { token, origin: ALLOWED_ORIGIN });
    check('alert summary endpoint -> 200', r.status === 200 && r.body?.summary?.totalAlerts >= 4 && typeof r.body.summary.byType === 'object' && typeof r.body.summary.bySeverity === 'object');
    check('alert summary includes expected alert types', ['alert.repeated_failed_login', 'alert.account_locked', 'alert.ws_ticket_reuse', 'alert.repeated_unauthorized', 'alert.unexpected_auth_failures'].every((t) => (r.body.summary.byType || {})[t] >= 1));
    r = await auditAlerts(3310, token, '?alertType=bad');
    check('invalid alertType -> 400', r.status === 400);
    r = await auditAlerts(3310, token, '?page=0');
    check('invalid alerts pagination -> 400', r.status === 400);
    r = await request(3310, '/api/security/audit/alerts/summary?foo=1', { token, origin: ALLOWED_ORIGIN });
    check('summary unknown query param -> 400', r.status === 400);

    console.log('\n===== H. Redis storage, namespace, logs and hygiene =====');
    const allKeys = await redis.keys('nexa:sec:audit:*');
    check('audit namespace contains keys', allKeys.some((k) => k === 'nexa:sec:audit:events') && allKeys.some((k) => k.startsWith('nexa:sec:audit:event:')), allKeys.slice(0, 10).join(','));
    const eventKeys = allKeys.filter((k) => k.startsWith('nexa:sec:audit:event:'));
    const ttl = eventKeys.length ? await redis.pttl(eventKeys[0]) : -1;
    check('audit event key has bounded TTL', ttl > 0 && ttl <= 30 * 24 * 3600_000, `ttl=${ttl}`);
    const values = await Promise.all(allKeys.filter((k) => k.startsWith('nexa:sec:audit:event:') || k.startsWith('nexa:sec:audit:alert:')).map((k) => redis.get(k)));
    const allAuditValues = values.filter(Boolean).join('\n');
    check('Redis audit payloads contain no password/JWT/HA token/raw ticket/secret input', !allAuditValues.includes(TEST_PASSWORD) && !allAuditValues.includes(TEST_SECRET) && !allAuditValues.includes(HA_TOKEN) && !allAuditValues.includes(token) && issuedTickets.every((t) => !allAuditValues.includes(t)) && !allAuditValues.includes('top-secret-value'));
    const allAuditKeysText = allKeys.join('\n');
    check('Redis audit keys contain no raw email/IP/ticket', !allAuditKeysText.includes(TEST_EMAIL) && !allAuditKeysText.includes('203.0.113.21') && issuedTickets.every((t) => !allAuditKeysText.includes(t)));

    const logs = mainBackend.logs();
    check('backend logs contain no password/JWT secret/HA token/JWT/raw tickets', !logs.includes(TEST_PASSWORD) && !logs.includes(TEST_SECRET) && !logs.includes(HA_TOKEN) && !logs.includes(token) && issuedTokens.every((t) => !logs.includes(t)) && issuedTickets.every((t) => !logs.includes(t)));
    check('backend logs contain no redacted secret input', !logs.includes('top-secret-value'));
    const auditLogLines = logs.split(/\r?\n/).filter((line) => line.trim().startsWith('{') && line.includes('"logKind":"audit"'));
    check('structured JSON audit log lines present', auditLogLines.length > 0);
    let parsedLogsOk = false;
    let injectionLogSafe = false;
    for (const line of auditLogLines) {
      try {
        const obj = JSON.parse(line);
        if (obj.eventType === 'auth.login.success' && obj.severity === 'INFO') parsedLogsOk = true;
        if (obj.eventType === 'device.light.invalid_entity' && String(obj.metadata?.entityId || '').includes('injected')) {
          injectionLogSafe = !hasControlChars(obj.metadata.entityId);
        }
      } catch {}
    }
    check('audit log line parses as JSON with fields', parsedLogsOk);
    check('log-injection value is sanitized in JSON log', injectionLogSafe);
    check('log line contains no raw newline injection', !auditLogLines.some((line) => line.includes('{"injected":true}\n')));

    console.log('\n===== I. Bounded retention + concurrent writes =====');
    await stopBackend(mainBackend);
    mainBackend = null;
    await testRedis.flush();
    const bounded = await startBackend(3312, {
      REDIS_URL: testRedis.url,
      AUDIT_MAX_EVENTS: '10',
      AUDIT_MAX_ALERTS: '10',
      AUDIT_RETENTION_DAYS: '1',
      AUDIT_API_RATE_LIMIT_MAX: '100',
    });
    check('bounded backend starts', bounded.ok, bounded.logs().slice(-300));
    const boundedLogin = await login(3312, { ip: '198.51.100.70' });
    check('bounded backend login works', boundedLogin.status === 200);
    const boundedToken = boundedLogin.token;
    issuedTokens.push(boundedToken);

    // 14 concurrent unauthorized requests (no token) -> concurrent audit writes.
    await Promise.all(Array.from({ length: 14 }, (_, i) => request(3312, '/api/auth/me', {
      origin: ALLOWED_ORIGIN,
      ip: `203.0.113.${80 + i}`,
      headers: { 'X-Request-Id': `stage4-concurrent-${i}` },
    })));
    const boundedEventsRes = await auditEvents(3312, boundedToken, '?page=1&pageSize=100');
    check('concurrent audit writes succeed and stay bounded', boundedEventsRes.status === 200 && boundedEventsRes.body.total <= 10 && boundedEventsRes.body.total >= 8, `total=${boundedEventsRes.body?.total}`);
    check('bounded event count in Redis <= configured max', (await redis.zcard('nexa:sec:audit:events')) <= 10);
    const boundedEvents = await allEvents(3312, boundedToken);
    check('bounded events have unique IDs', new Set(boundedEvents.map((e) => e.id)).size === boundedEvents.length);
    check('concurrent request IDs preserved', boundedEvents.some((e) => String(e.requestId).startsWith('stage4-concurrent-')));
    const sampleEventKey = (await redis.keys('nexa:sec:audit:event:*'))[0];
    const sampleTtl = sampleEventKey ? await redis.pttl(sampleEventKey) : -1;
    check('retention TTL is bounded (1 day config)', sampleTtl > 0 && sampleTtl <= 24 * 3600_000, `ttl=${sampleTtl}`);

    // Retention cleanup: move one indexed event far into the past, write a new event.
    const members = await redis.zrange('nexa:sec:audit:events', 0, 0);
    const oldMember = members[0];
    const oldId = oldMember ? oldMember.slice(oldMember.lastIndexOf('|') + 1) : '';
    if (oldMember) await redis.zadd('nexa:sec:audit:events', Date.now() - 3 * 24 * 3600_000, oldMember);
    await request(3312, '/api/auth/me', { origin: ALLOWED_ORIGIN, ip: '203.0.113.99' });
    const stillIndexed = oldId ? await redis.zscore('nexa:sec:audit:events', oldMember) : null;
    const oldKeyExists = oldId ? await redis.exists(`nexa:sec:audit:event:${oldId}`) : 0;
    check('retention cleanup removes expired event from index and storage', !oldMember || (stillIndexed === null && oldKeyExists === 0), `${stillIndexed} ${oldKeyExists}`);
    check('retention cleanup keeps newest events', (await redis.zcard('nexa:sec:audit:events')) <= 10);

    console.log('\n===== J. Rate limiting and rate-limit alert =====');
    await stopBackend(bounded);
    await testRedis.flush();
    const rateBackend = await startBackend(3313, {
      RATE_LIMIT_SENSITIVE_MAX: '1',
      AUDIT_API_RATE_LIMIT_MAX: '1',
      AUDIT_ALERT_RATE_LIMIT_THRESHOLD: '2',
      AUDIT_ALERT_FAILED_LOGIN_THRESHOLD: '50',
      AUDIT_ALERT_UNAUTHORIZED_THRESHOLD: '50',
      AUDIT_ALERT_AUTH_FAILURE_THRESHOLD: '50',
    });
    check('rate-limit backend starts', rateBackend.ok, rateBackend.logs().slice(-300));
    const rateLogin = await login(3313, { ip: '198.51.100.80' });
    check('rate-limit backend login works', rateLogin.status === 200);
    const rateToken = rateLogin.token;
    issuedTokens.push(rateToken);

    // Audit API limit 1: first allowed, next two 429 -> alert on second 429.
    r = await auditEvents(3313, rateToken, '');
    check('audit API first request allowed', r.status === 200, `status=${r.status}`);
    r = await auditEvents(3313, rateToken, '');
    check('audit API second request rate-limited 429', r.status === 429, `status=${r.status}`);
    r = await auditEvents(3313, rateToken, '');
    check('audit API third request rate-limited 429', r.status === 429, `status=${r.status}`);
    const rateEvents = await allEvents(3313, rateToken, '198.51.100.82');
    check('security.rate_limit.exceeded recorded WARN', rateEvents.filter((e) => e.eventType === 'security.rate_limit.exceeded' && e.severity === 'WARN' && e.result === 'FAILURE').length >= 2);
    check('rate limit event metadata has limiter name', rateEvents.some((e) => e.eventType === 'security.rate_limit.exceeded' && e.metadata?.limiter === 'audit-api'));
    const rateAlerts = await auditAlerts(3313, rateToken, '', '198.51.100.83');
    check('excessive rate-limit alert emitted', (rateAlerts.body?.alerts || []).some((a) => a.alertType === 'alert.excessive_rate_limit'), JSON.stringify(rateAlerts.body).slice(0, 300));

    // Sensitive route limiter 1: first toggle allowed, next two 429.
    r = await request(3313, '/api/ha/lights/light.kitchen/toggle', { method: 'POST', token: rateToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('sensitive route first request allowed', r.status === 200, `status=${r.status}`);
    r = await request(3313, '/api/ha/lights/light.kitchen/toggle', { method: 'POST', token: rateToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('sensitive route second request limited 429', r.status === 429, `status=${r.status}`);
    r = await request(3313, '/api/ha/lights/light.kitchen/toggle', { method: 'POST', token: rateToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('sensitive route third request limited 429', r.status === 429, `status=${r.status}`);

    console.log('\n===== K. Redis security-store failure handling =====');
    await stopBackend(rateBackend);
    await testRedis.flush();
    const REDIS_SECRET = 'stage4-super-secret-redis-password';
    const broken = await startBackend(3314, {
      REDIS_URL: `redis://:${REDIS_SECRET}@127.0.0.1:6398`,
      AUDIT_API_RATE_LIMIT_MAX: '100',
    });
    check('backend starts with unreachable password-protected Redis', broken.ok, broken.logs().slice(-300));
    r = await request(3314, '/health');
    check('/health stays 200 when Redis is down', r.status === 200);
    r = await request(3314, '/api/auth/login', {
      method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.90',
      body: { email: TEST_EMAIL, password: TEST_PASSWORD },
    });
    check('login fails closed 503 when Redis is down', r.status === 503 && r.body?.error === 'Security service unavailable', `${r.status} ${JSON.stringify(r.body)}`);
    r = await request(3314, '/health');
    check('/health still 200 after failed login', r.status === 200);
    const brokenLogs = broken.logs();
    check('Redis failure produces fallback security.store.failure log', brokenLogs.includes('"eventType":"security.store.failure"') && brokenLogs.includes('"severity":"CRITICAL"') && brokenLogs.includes('"logKind":"audit_fallback"'));
    check('Redis failure fallback emits store-failure alert line', brokenLogs.includes('"alertType":"alert.security_store_failure"') && brokenLogs.includes('"severity":"CRITICAL"'));
    check('Redis password never appears in logs', !brokenLogs.includes(REDIS_SECRET));
    check('Redis URL/password never appears in failure metadata', !brokenLogs.includes('redis://') || !brokenLogs.includes(REDIS_SECRET));

    console.log('\n===== L. Severity coverage and summary =====');
    // Re-verify all required event types from main test + rate + store sections
    const mainTypes = new Set([
      'auth.login.success', 'auth.login.failed', 'auth.account.locked', 'auth.logout.success',
      'auth.token.invalid', 'auth.token.revoked', 'session.ws_ticket.issued', 'session.ws_auth.failure',
      'session.ws_connection.rejected', 'session.ws_ticket.reuse_suspected', 'session.revoked',
      'device.light.on', 'device.light.off', 'device.light.unauthorized', 'device.light.invalid_entity',
      'device.light.control_failed', 'automation.created', 'automation.updated', 'automation.deleted',
      'automation.enabled', 'automation.disabled', 'automation.execution.success',
      'automation.execution.failure', 'security.invalid_input', 'security.auth_failures.repeated',
      'security.request.suspicious',
    ]);
    check('main section captured all required event types except rate/store', [...mainTypes].every((t) => Boolean(eventOf(all, t))), [...mainTypes].filter((t) => !eventOf(all, t)).join(','));
    check('rate section captured security.rate_limit.exceeded', Boolean(eventOf(rateEvents, 'security.rate_limit.exceeded')));
    check('store failure section captured security.store.failure', brokenLogs.includes('"eventType":"security.store.failure"'));
  } finally {
    for (const backend of allBackends) await stopBackend(backend);
    try { await stopFakeHa(); } catch {}
    try { redis?.disconnect(); } catch {}
    if (testRedis) await testRedis.stop();
  }

  console.log(`\n${passes} passed, ${failures} failed`);
  console.log(failures === 0 ? 'ALL STAGE 4 CHECKS PASSED' : 'STAGE 4 CHECKS FAILED');
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
