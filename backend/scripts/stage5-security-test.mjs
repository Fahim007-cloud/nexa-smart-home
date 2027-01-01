// Stage 5 security tests: short-lived access tokens, refresh-token rotation and
// reuse detection with family revocation, TOTP MFA (enrollment, replay
// protection, single-use recovery codes, lockout, disable), admin-only MFA
// management, rate limits, Redis fail-closed behaviour and privacy checks.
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
import { createIsolatedEnv, createProductionTestEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { WebSocket, WebSocketServer } = require('ws');
const ioredisModule = require('ioredis');
const Redis = ioredisModule.Redis || ioredisModule.default || ioredisModule;

const TEST_EMAIL = 'admin@stage5.test';
const OTHER_EMAIL = 'intruder@stage5.test';
const TEST_PASSWORD = 'Stage5-Test-Password-12345';
const TEST_SECRET = 'stage5-test-only-jwt-secret-0123456789abcdef0123456789';
const MFA_KEY = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const MFA_ISSUER = 'NEXA Stage5 Test';
const ISS = 'nexa-stage5-issuer';
const AUD = 'nexa-stage5-audience';
const HA_TOKEN = 'test-ha-token-stage5';
const ALLOWED_ORIGIN = 'https://app.stage5.test';
const PREFIX = 'nexa:sec:';
const EMAIL_HASH = crypto.createHash('sha256').update(TEST_EMAIL.toLowerCase()).digest('hex');
const ADMIN_MFA_KEY = `${PREFIX}mfa:admin:${EMAIL_HASH}`;
const PENDING_KEY = `${PREFIX}mfa:pending:${EMAIL_HASH}`;
const LASTSTEP_PREFIX = `${PREFIX}mfa:laststep:${EMAIL_HASH}:`;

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
const b64url = (value) => Buffer.from(value).toString('base64url');
const decodeJwt = (token) => {
  try {
    return jwt.decode(token);
  } catch {
    return null;
  }
};

// ---------- Independent TOTP implementation (RFC 6238 / SHA1 / 6 digits / 30s) ----------
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(input) {
  const cleaned = input.toUpperCase().replace(/=+$/g, '').replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of cleaned) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
function totpCode(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, '0');
}
const currentStep = () => Math.floor(Date.now() / 1000 / 30);

// ---------- Fake Home Assistant (minimal REST + WS) ----------
const haEntities = new Map([
  ['light.kitchen', { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen Light', room: 'Kitchen' } }],
  ['light.living_room', { entity_id: 'light.living_room', state: 'off', attributes: { friendly_name: 'Living Room Light', room: 'Living Room' } }],
  ['light.desk', { entity_id: 'light.desk', state: 'off', attributes: { friendly_name: 'Desk Light' } }],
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
      const entity = haEntities.get(body.entity_id);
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
const allSockets = [];
let testRedis;
let redis;
let adminHash = '';

async function startBackend(port, extraEnv = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-s5-'));
  const baseEnv = {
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
    AUTH_LOGIN_MAX_ATTEMPTS: '10',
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
    AUDIT_ALERT_REFRESH_REUSE_THRESHOLD: '1',
    AUDIT_ALERT_REFRESH_REUSE_WINDOW_MINUTES: '5',
    AUDIT_ALERT_COOLDOWN_MINUTES: '5',
    MFA_ENCRYPTION_KEY: MFA_KEY,
    MFA_ISSUER,
    MFA_CHALLENGE_TTL_MINUTES: '5',
    MFA_ENROLLMENT_TTL_MINUTES: '10',
    MFA_MAX_ATTEMPTS: '3',
    HA_BASE_URL: haUrl,
    WS_BASE_URL: haWsUrl,
    HA_ACCESS_TOKEN: HA_TOKEN,
    AI_PROVIDER: '',
    AI_API_KEY: '',
    AI_MODEL: '',
    SOCKS_PROXY_URL: '',
    ALLOWED_LIGHT_ENTITIES: 'light.kitchen,light.living_room,light.desk',
    REDIS_URL: testRedis.url,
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
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  const backend = { child, port, dataDir, logs: () => logs, stopped: false };
  allBackends.push(backend);
  const start = Date.now();
  let ok = false;
  while (Date.now() - start < 20000) {
    if (backend.child.exitCode !== null) break;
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

async function login(port, { email = TEST_EMAIL, password = TEST_PASSWORD, ip = '198.51.100.10' } = {}) {
  const r = await request(port, '/api/auth/login', {
    method: 'POST',
    origin: ALLOWED_ORIGIN,
    ip,
    body: { email, password },
  });
  const token = r.body?.token || '';
  return { ...r, token, claims: token ? decodeJwt(token) : null, cookie: r.setCookie.cleared ? '' : r.setCookie.value };
}

async function refresh(port, cookie, { ip = '198.51.100.20' } = {}) {
  const headers = { Origin: ALLOWED_ORIGIN, 'X-Forwarded-For': ip, 'Content-Type': 'application/json' };
  if (cookie !== undefined && cookie !== null) headers.Cookie = `nexa_refresh_token=${cookie}`;
  const res = await fetch(`http://127.0.0.1:${port}/api/auth/refresh`, { method: 'POST', headers });
  let body = null;
  try { body = await res.json(); } catch {}
  const sc = parseRefreshSetCookie(res);
  const token = body?.token || '';
  return { res, status: res.status, body, headers: res.headers, setCookie: sc, cookie: sc.cleared ? '' : sc.value, token, claims: token ? decodeJwt(token) : null };
}

async function mfaVerify(port, mfaToken, code, ip = '198.51.100.30') {
  const r = await request(port, '/api/auth/mfa/verify', {
    method: 'POST',
    origin: ALLOWED_ORIGIN,
    ip,
    body: { mfaToken, code },
  });
  const token = r.body?.token || '';
  return { ...r, token, claims: token ? decodeJwt(token) : null, cookie: r.setCookie.cleared ? '' : r.setCookie.value };
}

function signAccess(overrides = {}, signOptions = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    sub: TEST_EMAIL,
    email: TEST_EMAIL,
    jti: crypto.randomUUID(),
    iss: ISS,
    aud: AUD,
    me: 0,
    exp: nowSec + 300,
    ...overrides,
  };
  for (const key of Object.keys(claims)) {
    if (claims[key] === undefined) delete claims[key];
  }
  return jwt.sign(claims, TEST_SECRET, { algorithm: 'HS256', ...signOptions });
}

async function auditEvents(port, token, query = '', ip) {
  return request(port, `/api/security/audit/events${query}`, { token, origin: ALLOWED_ORIGIN, ...(ip ? { ip } : {}) });
}
async function auditAlerts(port, token, query = '', ip) {
  return request(port, `/api/security/audit/alerts${query}`, { token, origin: ALLOWED_ORIGIN, ...(ip ? { ip } : {}) });
}

async function allEvents(port, token, ip) {
  const first = await auditEvents(port, token, '?page=1&pageSize=100', ip);
  const out = [...(first.body?.events || [])];
  if (first.status !== 200) return out;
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
function eventsOf(events, type) {
  return events.filter((e) => e.eventType === type);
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
      closedInfo = { code, reason: (reason && reason.toString()) || '' };
      waiters.splice(0).forEach((fn) => fn(closedInfo));
    });
    const waitClosed = (ms = 2500) =>
      closedInfo
        ? Promise.resolve(closedInfo)
        : new Promise((res) => {
            const timer = setTimeout(() => res(null), ms);
            waiters.push((info) => { clearTimeout(timer); res(info); });
          });
    ws.on('open', () => resolve({ opened: true, ws, waitClosed }));
    ws.on('error', () => resolve({ opened: false, ws, status: 0, waitClosed: async () => null }));
    ws.on('unexpected-response', (_req, res) => resolve({ opened: false, ws, status: res.statusCode, waitClosed: async () => null }));
  });
}

async function openSessionWs(port, token, ip) {
  const r = await request(port, '/api/auth/ws-ticket', { method: 'POST', token, origin: ALLOWED_ORIGIN, ip });
  if (r.status !== 200 || !r.body?.ticket) return { opened: false, ticket: '', ticketStatus: r.status, ws: null, waitClosed: async () => null };
  const ws = await openAuthedWs(port, r.body.ticket, ip);
  return { ...ws, ticket: r.body.ticket };
}

async function redisDump() {
  const keys = await redis.keys('*');
  const parts = [];
  for (const key of keys) {
    parts.push(key);
    const type = await redis.type(key);
    if (type === 'string') parts.push((await redis.get(key)) || '');
    else if (type === 'zset') parts.push(...(await redis.zrange(key, 0, -1)));
    else if (type === 'hash') {
      const obj = await redis.hgetall(key);
      parts.push(...Object.keys(obj), ...Object.values(obj));
    } else if (type === 'set') parts.push(...(await redis.smembers(key)));
    else if (type === 'list') parts.push(...(await redis.lrange(key, 0, -1)));
  }
  return { keys, text: parts.join('\n') };
}

function baseClaims(overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const claims = {
    sub: TEST_EMAIL,
    email: TEST_EMAIL,
    jti: crypto.randomUUID(),
    iss: ISS,
    aud: AUD,
    me: 0,
    iat: nowSec,
    exp: nowSec + 300,
    ...overrides,
  };
  for (const key of Object.keys(claims)) {
    if (claims[key] === undefined) delete claims[key];
  }
  return claims;
}

async function main() {
  adminHash = await bcrypt.hash(TEST_PASSWORD, 4);
  testRedis = await ensureTestRedis();
  redis = new Redis(testRedis.url, { maxRetriesPerRequest: 1 });
  redis.on('error', () => {});
  await startFakeHa();
  let mainBackend;

  try {
    console.log('\n===== A. Startup, login, access-token claims, refresh cookie, Redis layout =====');
    mainBackend = await startBackend(3320);
    check('main backend starts with fake HA and test Redis', mainBackend.ok, mainBackend.logs().slice(-800));
    check('/health returns 200', (await request(3320, '/health')).status === 200);
    check('/api/auth/me without token -> 401', (await request(3320, '/api/auth/me')).status === 401);

    const aLogin = await login(3320, { ip: '198.51.100.10' });
    const adminToken = aLogin.token;
    const aClaims = aLogin.claims || {};
    check('login succeeds', aLogin.status === 200 && aLogin.body?.success === true && typeof adminToken === 'string' && adminToken.split('.').length === 3, `status=${aLogin.status}`);
    check('login response has no refresh token', Boolean(aLogin.body && !('refreshToken' in aLogin.body) && !JSON.stringify(aLogin.body).includes(aLogin.cookie) && !aLogin.setCookie.raw.includes(adminToken)));
    check('login response sets Cache-Control no-store', (aLogin.headers.get('cache-control') || '').includes('no-store'));
    check('login sets refresh cookie (not cleared)', aLogin.setCookie.present && !aLogin.setCookie.cleared && aLogin.cookie.length >= 43, `len=${aLogin.cookie.length}`);
    const aCookieLower = aLogin.setCookie.raw.toLowerCase();
    check('refresh cookie is HttpOnly, Path=/api/auth, SameSite=Lax', aCookieLower.includes('httponly') && aCookieLower.includes('path=/api/auth') && aCookieLower.includes('samesite=lax') && !aCookieLower.includes('secure'), aLogin.setCookie.raw);
    const aMaxAge = Number((/max-age=(\d+)/i.exec(aLogin.setCookie.raw) || [])[1] || 0);
    check('refresh cookie Max-Age is ~7 days', aMaxAge >= 604000 && aMaxAge <= 604800, `maxAge=${aMaxAge}`);
    check('refresh cookie value differs from access token', aLogin.cookie !== adminToken && !adminToken.includes(aLogin.cookie));

    check('access token sub/email', aClaims.sub === TEST_EMAIL && aClaims.email === TEST_EMAIL);
    check('access token issuer/audience', aClaims.iss === ISS && aClaims.aud === AUD);
    check('access token default lifetime 300s', aClaims.exp - aClaims.iat === 300, `exp-iat=${aClaims.exp - aClaims.iat}`);
    check('access token has jti and fid', typeof aClaims.jti === 'string' && aClaims.jti.length >= 16 && /^[0-9a-f-]{36}$/i.test(aClaims.fid || ''));
    check('non-MFA access token has me=0 and amr=[pwd]', aClaims.me === 0 && Array.isArray(aClaims.amr) && aClaims.amr.length === 1 && aClaims.amr[0] === 'pwd');

    const cookieHashA = sha256(aLogin.cookie);
    const famKeyA = `${PREFIX}refresh-family:${sha256(aClaims.fid)}`;
    const recRawA = await redis.get(`${PREFIX}refresh:${cookieHashA}`);
    const famRawA = await redis.get(famKeyA);
    let recA = null;
    let famA = null;
    try { recA = JSON.parse(recRawA || 'null'); } catch {}
    try { famA = JSON.parse(famRawA || 'null'); } catch {}
    const recTtlA = await redis.ttl(`${PREFIX}refresh:${cookieHashA}`);
    check('Redis stores refresh record by SHA-256 hash only', Boolean(recRawA) && !recRawA.includes(aLogin.cookie) && !(await redis.exists(`${PREFIX}refresh:${aLogin.cookie}`)));
    check('refresh record fields match session', Boolean(recA && recA.familyId === aClaims.fid && recA.email === TEST_EMAIL && recA.emailHash === EMAIL_HASH && recA.mfaVerified === false && recA.mfaEpoch === 0 && recA.expiresAt > Date.now()));
    check('refresh record TTL is ~7 days', recTtlA >= 604000 && recTtlA <= 604800, `ttl=${recTtlA}`);
    check('refresh family record active', Boolean(famA && famA.status === 'active' && famA.currentHash === cookieHashA && famA.email === TEST_EMAIL && famA.mfaVerified === false && famA.mfaEpoch === 0));
    check('no used marker or lock left after login', (await redis.exists(`${PREFIX}refresh-used:${cookieHashA}`)) === 0 && (await redis.exists(`${PREFIX}refresh-lock:${cookieHashA}`)) === 0);

    let r = await request(3320, '/api/auth/me', { token: adminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.10' });
    check('/api/auth/me returns authenticated user', r.status === 200 && r.body?.user?.email === TEST_EMAIL, JSON.stringify(r.body));
    r = await request(3320, '/api/auth/mfa/status', { token: adminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.10' });
    check('MFA status initially disabled and configured', r.status === 200 && r.body?.enabled === false && r.body?.recoveryCodesRemaining === 0 && r.body?.mfaConfigured === true, JSON.stringify(r.body));
    check('MFA status has Cache-Control no-store', (r.headers.get('cache-control') || '').includes('no-store'));

    const badLogin = await login(3320, { password: 'wrong-password-stage5', ip: '198.51.100.11' });
    check('invalid password login -> 401, no token/cookie', badLogin.status === 401 && !badLogin.token && !badLogin.setCookie.present && badLogin.body?.error === 'Invalid email or password', `status=${badLogin.status}`);
    const missingEmail = await login(3320, { email: 'nobody@stage5.test', ip: '198.51.100.12' });
    check('unknown account login -> 401, no token/cookie', missingEmail.status === 401 && !missingEmail.token && !missingEmail.setCookie.present);

    let events = await allEvents(3320, adminToken);
    let ev = eventOf(events, 'auth.login.success');
    check('auth.login.success audited with mfaEnabled=false', Boolean(ev && ev.actor === TEST_EMAIL && ev.result === 'SUCCESS' && ev.metadata?.mfaEnabled === false));
    check('login audit hashes session id and masks IP', Boolean(ev && ev.sessionId === sha256(aClaims.jti) && ev.sessionId !== aClaims.jti && ev.clientIp === '198.51.100.x'));
    check('login audit contains no token/password/hash', Boolean(ev && !JSON.stringify(events).includes(adminToken) && !JSON.stringify(events).includes(TEST_PASSWORD) && !JSON.stringify(events).includes('$2')));
    check('auth.login.failed audited', eventsOf(events, 'auth.login.failed').length >= 1 && eventsOf(events, 'auth.login.failed')[0]?.metadata?.reason === 'invalid_credentials');

    console.log('\n===== B. Refresh rotation, reuse detection, family revocation, concurrency =====');
    const bLogin = await login(3320, { ip: '198.51.100.20' });
    check('B login succeeds', bLogin.status === 200 && Boolean(bLogin.cookie));
    const bFid = bLogin.claims.fid;
    const bFamKey = `${PREFIX}refresh-family:${sha256(bFid)}`;
    const bCookie1 = bLogin.cookie;

    const bR1 = await refresh(3320, bCookie1, { ip: '198.51.100.21' });
    const bClaims1 = bR1.claims || {};
    const bCookie2 = bR1.cookie;
    check('refresh #1 -> 200 with new access token and rotated cookie', bR1.status === 200 && bR1.body?.success === true && Boolean(bR1.token) && Boolean(bCookie2) && bCookie2 !== bCookie1, `status=${bR1.status}`);
    check('refresh #1 response returns no refresh token in JSON', !('refreshToken' in (bR1.body || {})) && !JSON.stringify(bR1.body || {}).includes(bCookie2) && !bR1.setCookie.raw.includes(bR1.token));
    check('refresh #1 preserves family, rotates jti', bClaims1.fid === bFid && bClaims1.jti !== bLogin.claims.jti && bClaims1.email === TEST_EMAIL);
    check('refresh #1 claims keep iss/aud/me/amr/300s lifetime', bClaims1.iss === ISS && bClaims1.aud === AUD && bClaims1.me === 0 && Array.isArray(bClaims1.amr) && bClaims1.amr.join(',') === 'pwd' && bClaims1.exp - bClaims1.iat === 300);
    check('old refresh key deleted, used marker records family', (await redis.get(`${PREFIX}refresh:${sha256(bCookie1)}`)) === null && (await redis.get(`${PREFIX}refresh-used:${sha256(bCookie1)}`)) === bFid);
    check('used marker has ~7 day TTL', (await redis.ttl(`${PREFIX}refresh-used:${sha256(bCookie1)}`)) >= 604000);
    check('new refresh key stored and family currentHash rotated', Boolean(await redis.get(`${PREFIX}refresh:${sha256(bCookie2)}`)) && JSON.parse(await redis.get(bFamKey)).currentHash === sha256(bCookie2));
    check('no lock remains after refresh', (await redis.exists(`${PREFIX}refresh-lock:${sha256(bCookie1)}`)) === 0);

    const bR2 = await refresh(3320, bCookie2, { ip: '198.51.100.21' });
    const bCookie3 = bR2.cookie;
    check('refresh #2 -> 200, family preserved', bR2.status === 200 && bR2.claims?.fid === bFid && Boolean(bCookie3) && bCookie3 !== bCookie2 && bCookie3 !== bCookie1);
    check('family currentHash is third token', JSON.parse(await redis.get(bFamKey)).currentHash === sha256(bCookie3));
    check('used markers exist for first two tokens', (await redis.get(`${PREFIX}refresh-used:${sha256(bCookie1)}`)) === bFid && (await redis.get(`${PREFIX}refresh-used:${sha256(bCookie2)}`)) === bFid);

    const bWs = await openSessionWs(3320, bR1.token, '198.51.100.22');
    check('WebSocket opens with ticket from rotated access token', bWs.opened === true, `status=${bWs.status}`);

    const bReuse = await refresh(3320, bCookie1, { ip: '198.51.100.21' });
    check('replay of old refresh token -> 401 and clears cookie', bReuse.status === 401 && bReuse.body?.error === 'Authentication required' && bReuse.setCookie.cleared === true && !bReuse.token, `status=${bReuse.status}`);
    check('reuse response has Cache-Control no-store', (bReuse.headers.get('cache-control') || '').includes('no-store'));
    const bClosed = await bWs.waitClosed(2500);
    check('reuse detection closes WebSocket with 4401', Boolean(bClosed && bClosed.code === 4401), JSON.stringify(bClosed));
    const bFamAfter = JSON.parse((await redis.get(bFamKey)) || 'null');
    check('family marked revoked and current token deleted', Boolean(bFamAfter && bFamAfter.status === 'revoked' && bFamAfter.currentHash === '' && typeof bFamAfter.revokedAt === 'number') && (await redis.get(`${PREFIX}refresh:${sha256(bCookie3)}`)) === null);
    check('used marker for replayed token retained', (await redis.get(`${PREFIX}refresh-used:${sha256(bCookie1)}`)) === bFid);
    r = await request(3320, '/api/auth/me', { token: bR1.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.21' });
    check('access token of revoked family -> 401 revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked', `status=${r.status} reason=${r.headers.get('x-auth-reason')}`);
    r = await request(3320, '/api/auth/me', { token: bR2.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.21' });
    check('newest access token also rejected after family revocation', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    const bAfterReuse = await refresh(3320, bCookie3, { ip: '198.51.100.21' });
    check('newest refresh token rejected after family revocation', bAfterReuse.status === 401 && bAfterReuse.setCookie.cleared === true);

    events = await allEvents(3320, adminToken);
    ev = eventOf(events, 'auth.refresh.reuse_detected');
    check('auth.refresh.reuse_detected audited', Boolean(ev && ev.actor === TEST_EMAIL && ev.result === 'FAILURE' && ev.metadata?.reason === 'refresh_token_reuse' && ev.metadata?.familyRevoked === true), JSON.stringify(ev));
    check('auth.refresh.failed reason reused audited', eventsOf(events, 'auth.refresh.failed').some((e) => e.metadata?.reason === 'reused'));
    check('auth.refresh.rotated audited', eventsOf(events, 'auth.refresh.rotated').length >= 2 && eventsOf(events, 'auth.refresh.rotated')[0]?.severity === 'INFO' && eventsOf(events, 'auth.refresh.rotated')[0]?.metadata?.mfaVerified === false);
    const alertsRes = await auditAlerts(3320, adminToken, '?page=1&pageSize=100');
    check('alerts API shows refresh token reuse alert', alertsRes.status === 200 && (alertsRes.body?.alerts || []).some((a) => a.alertType === 'alert.refresh_token_reuse'), JSON.stringify(alertsRes.body?.alerts || []).slice(0, 300));
    const reuseAlert = (alertsRes.body?.alerts || []).find((a) => a.alertType === 'alert.refresh_token_reuse');
    check('reuse alert metadata has no refresh token', Boolean(reuseAlert && !JSON.stringify(reuseAlert).includes(bCookie1) && !JSON.stringify(reuseAlert).includes(bCookie2) && !JSON.stringify(reuseAlert).includes(bCookie3)));

    // Lock-held concurrency: duplicate requests must see 409 in_progress, never reuse.
    const lockLogin = await login(3320, { ip: '198.51.100.30' });
    const lockFid = lockLogin.claims.fid;
    const lockFamKey = `${PREFIX}refresh-family:${sha256(lockFid)}`;
    const lockKey = `${PREFIX}refresh-lock:${sha256(lockLogin.cookie)}`;
    await redis.set(lockKey, 'held-by-test', 'PX', 5000);
    const heldResponses = await Promise.all(Array.from({ length: 4 }, () => refresh(3320, lockLogin.cookie, { ip: '198.51.100.31' })));
    check('requests while refresh lock held all -> 409', heldResponses.every((x) => x.status === 409 && x.body?.error === 'Refresh already in progress'), heldResponses.map((x) => x.status).join(','));
    check('409 in_progress includes Retry-After: 1 and no-store', heldResponses.every((x) => x.headers.get('retry-after') === '1' && (x.headers.get('cache-control') || '').includes('no-store')));
    check('409 in_progress does not clear cookie or return token', heldResponses.every((x) => !x.setCookie.cleared && !x.token));
    check('lock-held duplicates do not revoke family or consume token', JSON.parse(await redis.get(lockFamKey)).status === 'active' && Boolean(await redis.get(`${PREFIX}refresh:${sha256(lockLogin.cookie)}`)) && (await redis.exists(`${PREFIX}refresh-used:${sha256(lockLogin.cookie)}`)) === 0);
    await redis.del(lockKey);
    const afterLock = await refresh(3320, lockLogin.cookie, { ip: '198.51.100.31' });
    check('after lock release refresh succeeds', afterLock.status === 200 && Boolean(afterLock.cookie) && afterLock.cookie !== lockLogin.cookie && afterLock.claims?.fid === lockFid);
    check('lock key removed after successful refresh', (await redis.exists(lockKey)) === 0);

    // Unlocked parallel burst: at most one rotation; late duplicates may 409 or be treated as reuse.
    const burstLogin = await login(3320, { ip: '198.51.100.32' });
    const burst = await Promise.all(Array.from({ length: 6 }, () => refresh(3320, burstLogin.cookie, { ip: '198.51.100.33' })));
    const burstStatuses = burst.map((x) => x.status);
    check('unlocked parallel burst returns exactly one 200', burstStatuses.filter((s) => s === 200).length === 1, burstStatuses.join(','));
    check('unlocked parallel burst only returns 200/409/401', burstStatuses.every((s) => s === 200 || s === 409 || s === 401), burstStatuses.join(','));
    console.log(`INFO  unlocked parallel burst statuses: ${burstStatuses.join(',')}`);

    // Missing / invalid / overlong refresh tokens.
    const noCookie = await refresh(3320, null, { ip: '198.51.100.40' });
    check('refresh without cookie -> 401, cleared cookie', noCookie.status === 401 && noCookie.setCookie.cleared === true && !noCookie.token);
    const randomRefresh = await refresh(3320, crypto.randomBytes(48).toString('base64url'), { ip: '198.51.100.40' });
    check('refresh with unknown token -> 401, cleared cookie', randomRefresh.status === 401 && randomRefresh.setCookie.cleared === true);
    const longRefresh = await refresh(3320, 'a'.repeat(300), { ip: '198.51.100.40' });
    check('refresh with overlong token -> 401 (treated as missing)', longRefresh.status === 401 && longRefresh.setCookie.cleared === true);

    // Expired refresh record.
    const expLogin = await login(3320, { ip: '198.51.100.41' });
    const expKey = `${PREFIX}refresh:${sha256(expLogin.cookie)}`;
    const expRec = JSON.parse(await redis.get(expKey));
    expRec.expiresAt = Date.now() - 5000;
    await redis.set(expKey, JSON.stringify(expRec));
    const expiredRefresh = await refresh(3320, expLogin.cookie, { ip: '198.51.100.41' });
    check('refresh with expired record -> 401, record deleted', expiredRefresh.status === 401 && expiredRefresh.setCookie.cleared === true && (await redis.get(expKey)) === null);

    // Family record missing -> revoked.
    const noFamLogin = await login(3320, { ip: '198.51.100.42' });
    const noFamKey = `${PREFIX}refresh-family:${sha256(noFamLogin.claims.fid)}`;
    await redis.del(noFamKey);
    const noFamRefresh = await refresh(3320, noFamLogin.cookie, { ip: '198.51.100.42' });
    check('refresh when family record missing -> 401, token deleted', noFamRefresh.status === 401 && noFamRefresh.setCookie.cleared === true && (await redis.get(`${PREFIX}refresh:${sha256(noFamLogin.cookie)}`)) === null);

    events = await allEvents(3320, adminToken);
    const failedRefreshReasons = eventsOf(events, 'auth.refresh.failed').map((e) => e.metadata?.reason);
    check('refresh failure audit covers missing/invalid/expired/revoked/reused', ['missing', 'invalid', 'expired', 'revoked', 'reused'].every((reason) => failedRefreshReasons.includes(reason)), failedRefreshReasons.join(','));

    console.log('\n===== C. Logout revocation, WebSocket close, cookie clearing =====');
    const cLogin = await login(3320, { ip: '198.51.100.50' });
    check('C login succeeds', cLogin.status === 200 && Boolean(cLogin.cookie));
    const cFamKey = `${PREFIX}refresh-family:${sha256(cLogin.claims.fid)}`;
    const cWs = await openSessionWs(3320, cLogin.token, '198.51.100.51');
    check('C WebSocket opens before logout', cWs.opened === true, `status=${cWs.status}`);
    const cLogout = await request(3320, '/api/auth/logout', {
      method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.50', token: cLogin.token, cookie: cLogin.cookie,
    });
    check('logout with bearer + cookie -> 200 and clears cookie', cLogout.status === 200 && cLogout.body?.success === true && cLogout.setCookie.cleared === true, `status=${cLogout.status}`);
    check('logout response has Cache-Control no-store', (cLogout.headers.get('cache-control') || '').includes('no-store'));
    const cClosed = await cWs.waitClosed(2500);
    check('logout closes WebSocket with 4401', Boolean(cClosed && cClosed.code === 4401), JSON.stringify(cClosed));
    r = await request(3320, '/api/auth/me', { token: cLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.50' });
    check('access token rejected after logout -> 401 revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    const cRefresh = await refresh(3320, cLogin.cookie, { ip: '198.51.100.50' });
    check('refresh cookie rejected after logout', cRefresh.status === 401 && cRefresh.setCookie.cleared === true);
    check('logout revokes refresh family', JSON.parse(await redis.get(cFamKey)).status === 'revoked');
    const revokedKeyC = `${PREFIX}revoked:${sha256(cLogin.claims.jti)}`;
    const revokedTtlC = await redis.pttl(revokedKeyC);
    check('revoked access-token marker stored with bounded TTL', revokedTtlC > 0 && revokedTtlC <= 305000, `pttl=${revokedTtlC}`);

    events = await allEvents(3320, adminToken);
    check('logout audited with refreshSessionRevoked=true', eventsOf(events, 'auth.logout.success').some((e) => e.metadata?.refreshSessionRevoked === true));
    check('session.revoked audited with reason=logout', eventsOf(events, 'session.revoked').some((e) => e.metadata?.reason === 'logout'));

    // Bearer-only logout (no cookie) still revokes the family via the fid claim.
    const cBearerLogin = await login(3320, { ip: '198.51.100.52' });
    const cBearerFamKey = `${PREFIX}refresh-family:${sha256(cBearerLogin.claims.fid)}`;
    const cBearerLogout = await request(3320, '/api/auth/logout', {
      method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.52', token: cBearerLogin.token,
    });
    check('logout with bearer only -> 200 and revokes family via fid', cBearerLogout.status === 200 && JSON.parse(await redis.get(cBearerFamKey)).status === 'revoked');
    const cBearerRefresh = await refresh(3320, cBearerLogin.cookie, { ip: '198.51.100.52' });
    check('refresh token rejected after bearer-only logout', cBearerRefresh.status === 401);
    r = await request(3320, '/api/auth/me', { token: cBearerLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.52' });
    check('access token rejected after bearer-only logout', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');

    // Logout with no credentials is idempotent and still clears the cookie.
    const cEmptyLogout = await request(3320, '/api/auth/logout', { method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.52' });
    check('logout without credentials -> 200 and clears cookie', cEmptyLogout.status === 200 && cEmptyLogout.body?.success === true && cEmptyLogout.setCookie.cleared === true);

    // Logout with an invalid/expired bearer but a valid refresh cookie still revokes the refresh session.
    const cBadBearerLogin = await login(3320, { ip: '198.51.100.53' });
    const cBadBearerFamKey = `${PREFIX}refresh-family:${sha256(cBadBearerLogin.claims.fid)}`;
    const cBadBearerLogout = await request(3320, '/api/auth/logout', {
      method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.53', token: 'not-a-valid-jwt', cookie: cBadBearerLogin.cookie,
    });
    check('logout with invalid bearer + valid cookie -> 200, revokes family', cBadBearerLogout.status === 200 && cBadBearerLogout.setCookie.cleared === true && JSON.parse(await redis.get(cBadBearerFamKey)).status === 'revoked');
    r = await request(3320, '/api/auth/me', { token: cBadBearerLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.53' });
    check('old access token rejected after refresh-cookie logout', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    events = await allEvents(3320, adminToken);
    check('idempotent empty logout audited with refreshSessionRevoked=false', eventsOf(events, 'auth.logout.success').some((e) => e.metadata?.refreshSessionRevoked === false));

    console.log('\n===== D. JWT validation and administrator-only MFA/audit access =====');
    const meCall = (token, ip = '198.51.100.60', extra = {}) =>
      request(3320, '/api/auth/me', { origin: ALLOWED_ORIGIN, ip, ...(token === undefined ? {} : { token }), ...extra });
    const dLogin = await login(3320, { ip: '198.51.100.60' });
    check('D baseline access token works', (await meCall(dLogin.token)).status === 200);

    const wrongSecretToken = jwt.sign(baseClaims(), 'another-secret-0123456789abcdef0123456789', { algorithm: 'HS256' });
    r = await meCall(wrongSecretToken);
    check('JWT signed with wrong secret -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    const noneToken = `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(baseClaims()))}.`;
    r = await meCall(noneToken);
    check('alg=none token -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    const hs384Token = jwt.sign(baseClaims(), TEST_SECRET, { algorithm: 'HS384' });
    r = await meCall(hs384Token);
    check('HS384 token signed with same secret -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    r = await meCall(signAccess({ iss: 'other-issuer' }));
    check('wrong issuer -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    r = await meCall(signAccess({ iss: undefined }));
    check('missing issuer (strict mode) -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    r = await meCall(signAccess({ aud: 'other-audience' }));
    check('wrong audience -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    r = await meCall(signAccess({ aud: undefined }));
    check('missing audience (strict mode) -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');

    const dParts = dLogin.token.split('.');
    const tamperedPayload = JSON.parse(Buffer.from(dParts[1], 'base64url').toString('utf8'));
    tamperedPayload.email = OTHER_EMAIL;
    tamperedPayload.sub = OTHER_EMAIL;
    const tamperedToken = `${dParts[0]}.${b64url(JSON.stringify(tamperedPayload))}.${dParts[2]}`;
    r = await meCall(tamperedToken);
    check('tampered JWT payload -> 401 invalid', r.status === 401 && r.headers.get('x-auth-reason') === 'invalid');
    r = await meCall(signAccess({ exp: Math.floor(Date.now() / 1000) - 10 }));
    check('expired JWT -> 401 expired', r.status === 401 && r.headers.get('x-auth-reason') === 'expired');
    r = await meCall(signAccess({ fid: crypto.randomUUID() }));
    check('JWT with unknown family id -> 401 revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    r = await meCall(signAccess({ me: 1 }));
    check('JWT with wrong MFA epoch -> 401 revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');

    const dRevokedLogin = await login(3320, { ip: '198.51.100.61' });
    await request(3320, '/api/auth/logout', { method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.61', token: dRevokedLogin.token, cookie: dRevokedLogin.cookie });
    const resignedRevokedJti = signAccess({ jti: dRevokedLogin.claims.jti, fid: dRevokedLogin.claims.fid });
    r = await meCall(resignedRevokedJti);
    check('revoked jti re-signed into a fresh token -> 401 revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');

    const forgedAdmin = signAccess({});
    r = await meCall(forgedAdmin);
    check('validly signed legacy-style token (no fid) accepted', r.status === 200 && r.body?.user?.email === TEST_EMAIL, `status=${r.status}`);
    r = await request(3320, '/api/security/audit/events?page=1&pageSize=10', { token: forgedAdmin, origin: ALLOWED_ORIGIN, ip: '198.51.100.60' });
    check('validly signed admin token can read audit events', r.status === 200);

    const intruder = signAccess({ sub: OTHER_EMAIL, email: OTHER_EMAIL });
    r = await meCall(intruder);
    check('validly signed non-admin token authenticates as its own account', r.status === 200 && r.body?.user?.email === OTHER_EMAIL);
    r = await request(3320, '/api/security/audit/events?page=1&pageSize=10', { token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.60' });
    check('non-admin audit API -> 403', r.status === 403 && r.body?.error === 'Administrator access required', `status=${r.status}`);
    r = await request(3320, '/api/auth/mfa/status', { token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.60' });
    check('non-admin MFA status -> 403', r.status === 403 && r.body?.error === 'Administrator access required');
    r = await request(3320, '/api/auth/mfa/enroll/start', { method: 'POST', token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.60' });
    check('non-admin MFA enroll start -> 403', r.status === 403 && r.body?.error === 'Administrator access required');
    r = await request(3320, '/api/auth/mfa/enroll/confirm', { method: 'POST', token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.60', body: { code: '123456' } });
    check('non-admin MFA enroll confirm -> 403', r.status === 403 && r.body?.error === 'Administrator access required');
    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.60', body: { password: 'whatever-password', code: '123456' } });
    check('non-admin MFA disable -> 403', r.status === 403 && r.body?.error === 'Administrator access required');

    events = await allEvents(3320, forgedAdmin);
    check('non-admin MFA/audit attempts audited as suspicious admin.authorize', eventsOf(events, 'security.request.suspicious').filter((e) => e.action === 'admin.authorize' && e.metadata?.reason === 'administrator_required' && e.actor === OTHER_EMAIL).length >= 5);

    r = await request(3320, `/api/auth/me?token=${encodeURIComponent(dLogin.token)}`, { origin: ALLOWED_ORIGIN, ip: '198.51.100.60' });
    check('access token in URL query is ignored -> 401 missing', r.status === 401 && r.headers.get('x-auth-reason') === 'missing');
    r = await request(3320, '/api/auth/me', { origin: ALLOWED_ORIGIN, ip: '198.51.100.60', headers: { Authorization: `Basic ${dLogin.token}` } });
    check('non-Bearer Authorization scheme -> 401 missing', r.status === 401 && r.headers.get('x-auth-reason') === 'missing');
    r = await meCall('');
    check('empty bearer token -> 401 missing', r.status === 401 && r.headers.get('x-auth-reason') === 'missing');

    console.log('\n===== H. Production cookie settings, default issuer/audience, legacy tokens, MFA key policy =====');
    const settingsBackend = await startBackend(3323, {
      NODE_ENV: 'production',
      CORS_ORIGINS: ALLOWED_ORIGIN,
      AUTH_ADMIN_EMAIL: TEST_EMAIL,
      AUTH_ADMIN_PASSWORD_HASH: adminHash,
      JWT_SECRET: TEST_SECRET,
      JWT_EXPIRES_IN: '',
      JWT_REQUIRE_ISSUER_AUDIENCE: '',
      JWT_ISSUER: '',
      JWT_AUDIENCE: '',
      AUTH_REFRESH_COOKIE_SAMESITE: 'none',
      AUTH_REFRESH_COOKIE_SECURE: '',
      REDIS_URL: testRedis.url,
      REDIS_ALLOW_INSECURE_LOCAL: 'true',
    });
    check('SETTINGS backend starts', settingsBackend.ok, settingsBackend.logs().slice(-800));
    const hLogin = await login(3323, { ip: '198.51.100.70' });
    const hCookieLower = hLogin.setCookie.raw.toLowerCase();
    check('production SameSite=None cookie forces Secure + HttpOnly', hLogin.status === 200 && hCookieLower.includes('samesite=none') && hCookieLower.includes('secure') && hCookieLower.includes('httponly') && hCookieLower.includes('path=/api/auth'), hLogin.setCookie.raw);
    check('default issuer/audience used when env unset', hLogin.claims?.iss === 'nexa-smart-home-backend' && hLogin.claims?.aud === 'nexa-smart-home', `${hLogin.claims?.iss} / ${hLogin.claims?.aud}`);
    check('default access lifetime still 300s', hLogin.claims?.exp - hLogin.claims?.iat === 300);

    const legacyNoIssuerAud = jwt.sign(
      { sub: TEST_EMAIL, email: TEST_EMAIL, jti: crypto.randomUUID(), exp: Math.floor(Date.now() / 1000) + 300 },
      TEST_SECRET,
      { algorithm: 'HS256' },
    );
    r = await request(3323, '/api/auth/me', { token: legacyNoIssuerAud, origin: ALLOWED_ORIGIN, ip: '198.51.100.70' });
    check('legacy token without iss/aud/fid/me accepted when strict mode unset', r.status === 200 && r.body?.user?.email === TEST_EMAIL, `status=${r.status} reason=${r.headers.get('x-auth-reason')}`);
    await stopBackend(settingsBackend);

    const noMfaProd = await startBackend(3326, {
      NODE_ENV: 'production',
      CORS_ORIGINS: ALLOWED_ORIGIN,
      AUTH_ADMIN_EMAIL: TEST_EMAIL,
      AUTH_ADMIN_PASSWORD_HASH: adminHash,
      JWT_SECRET: TEST_SECRET,
      REDIS_URL: testRedis.url,
      MFA_ENCRYPTION_KEY: '',
    });
    const noMfaProdLogs = noMfaProd.logs();
    check(
      'production backend refuses to start without MFA_ENCRYPTION_KEY',
      !noMfaProd.ok && noMfaProd.child.exitCode !== null && noMfaProd.child.exitCode !== 0 && /MFA_ENCRYPTION_KEY/.test(noMfaProdLogs) && !noMfaProdLogs.includes(TEST_SECRET) && !noMfaProdLogs.includes(adminHash),
      noMfaProdLogs.slice(-500),
    );
    await stopBackend(noMfaProd);

    const noMfaDev = await startBackend(3326, {
      NODE_ENV: 'test',
      MFA_ENCRYPTION_KEY: '',
      REDIS_URL: testRedis.url,
    });
    check('non-production backend still starts without MFA_ENCRYPTION_KEY for route-level checks', noMfaDev.ok, noMfaDev.logs().slice(-800));
    const hmLogin = await login(3326, { ip: '198.51.100.71' });
    r = await request(3326, '/api/auth/mfa/status', { token: hmLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.71' });
    check('MFA status reports mfaConfigured=false without encryption key', r.status === 200 && r.body?.enabled === false && r.body?.mfaConfigured === false, JSON.stringify(r.body));
    r = await request(3326, '/api/auth/mfa/enroll/start', { method: 'POST', token: hmLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.71' });
    check('enroll/start without MFA encryption key -> 503 MFA service unavailable', r.status === 503 && r.body?.error === 'MFA service unavailable', `status=${r.status} body=${JSON.stringify(r.body)}`);
    check('no pending enrollment record created without key', (await redis.exists(PENDING_KEY)) === 0);
    await stopBackend(noMfaDev);

    console.log('\n===== I. Access-token lifetime cap and short expiry with refresh recovery =====');
    const capBackend = await startBackend(3322, { JWT_EXPIRES_IN: '1h' });
    check('CAP backend starts', capBackend.ok, capBackend.logs().slice(-800));
    const capLogin = await login(3322, { ip: '198.51.100.80' });
    check('JWT_EXPIRES_IN=1h is capped at 600s', capLogin.status === 200 && capLogin.claims?.exp - capLogin.claims?.iat === 600 && capLogin.body?.expiresInSeconds === 600, `exp-iat=${capLogin.claims?.exp - capLogin.claims?.iat} body=${capLogin.body?.expiresInSeconds}`);
    await stopBackend(capBackend);

    const shortBackend = await startBackend(3321, { JWT_EXPIRES_IN: '1s' });
    check('SHORT backend starts', shortBackend.ok, shortBackend.logs().slice(-800));
    const shortLogin = await login(3321, { ip: '198.51.100.81' });
    check('JWT_EXPIRES_IN=1s issues 1s token', shortLogin.status === 200 && shortLogin.claims?.exp - shortLogin.claims?.iat === 1 && shortLogin.body?.expiresInSeconds === 1, `exp-iat=${shortLogin.claims?.exp - shortLogin.claims?.iat}`);
    r = await request(3321, '/api/auth/me', { token: shortLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('short-lived token works before expiry', r.status === 200, `status=${r.status} reason=${r.headers.get('x-auth-reason')}`);
    await sleep(1700);
    r = await request(3321, '/api/auth/me', { token: shortLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('expired access token -> 401 x-auth-reason expired', r.status === 401 && r.headers.get('x-auth-reason') === 'expired', `status=${r.status} reason=${r.headers.get('x-auth-reason')}`);
    const shortRefresh = await refresh(3321, shortLogin.cookie, { ip: '198.51.100.82' });
    check('refresh recovers an expired access token with a fresh 1s token', shortRefresh.status === 200 && shortRefresh.claims?.exp - shortRefresh.claims?.iat === 1 && shortRefresh.claims?.fid === shortLogin.claims?.fid, `status=${shortRefresh.status}`);
    r = await request(3321, '/api/auth/me', { token: shortRefresh.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('refreshed short-lived token works', r.status === 200);
    r = await request(3321, '/api/auth/me', { token: shortLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.81' });
    check('old expired token still expired (not revoked) after refresh', r.status === 401 && r.headers.get('x-auth-reason') === 'expired');
    await stopBackend(shortBackend);

    console.log('\n===== E. MFA enrollment: QR/otpauth, encrypted pending secret, lockout, confirm =====');
    const waitForStep = async (minStep, timeoutMs = 45000) => {
      const start = Date.now();
      while (currentStep() < minStep) {
        if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for TOTP step ${minStep}`);
        await sleep(150);
      }
    };
    const eAdminLogin = await login(3320, { ip: '198.51.100.90' });
    const eAdminToken = eAdminLogin.token;
    const eAdminCookie = eAdminLogin.cookie;
    const eOldFamilyKey = `${PREFIX}refresh-family:${sha256(eAdminLogin.claims.fid)}`;
    check('E admin login (MFA not yet enabled) returns token directly', eAdminLogin.status === 200 && Boolean(eAdminToken) && !eAdminLogin.body?.mfaRequired && Boolean(eAdminCookie));

    const eStart = await request(3320, '/api/auth/mfa/enroll/start', { method: 'POST', token: eAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.90' });
    check('enroll/start -> 200 with otpauth URL, QR data URL, expiry', eStart.status === 200 && typeof eStart.body?.otpauthUrl === 'string' && typeof eStart.body?.qrCodeDataUrl === 'string' && eStart.body?.expiresInSeconds === 600, `status=${eStart.status} body=${JSON.stringify(eStart.body).slice(0, 200)}`);
    let otp = null;
    try { otp = new URL(eStart.body?.otpauthUrl || ''); } catch {}
    const eSecret = otp?.searchParams?.get('secret') || '';
    check('otpauth URL has totp scheme, issuer, SHA1, 6 digits, 30s period', Boolean(otp && otp.protocol === 'otpauth:' && otp.hostname === 'totp' && otp.searchParams.get('issuer') === MFA_ISSUER && otp.searchParams.get('algorithm') === 'SHA1' && otp.searchParams.get('digits') === '6' && otp.searchParams.get('period') === '30'), eStart.body?.otpauthUrl);
    check('otpauth secret is 32-char base32', /^[A-Z2-7]{32}$/.test(eSecret), `secretLen=${eSecret.length}`);
    check('otpauth label encodes issuer and account', Boolean(otp && decodeURIComponent(otp.pathname.slice(1)) === `${MFA_ISSUER}:${TEST_EMAIL}`), otp?.pathname);
    const qrMatch = /^data:image\/png;base64,(.+)$/.exec(eStart.body?.qrCodeDataUrl || '');
    let qrMagicOk = false;
    try { qrMagicOk = Boolean(qrMatch && Buffer.from(qrMatch[1], 'base64').subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))); } catch {}
    check('QR code is a PNG data URL', Boolean(qrMatch && qrMatch[1].length > 200 && qrMagicOk));
    check('enroll/start response has Cache-Control no-store', (eStart.headers.get('cache-control') || '').includes('no-store'));

    const pendingRaw1 = await redis.get(PENDING_KEY);
    let pending1 = null;
    try { pending1 = JSON.parse(pendingRaw1 || 'null'); } catch {}
    const pendingParts1 = typeof pending1?.secretEncrypted === 'string' ? pending1.secretEncrypted.split(':') : [];
    check('pending enrollment stored with TTL and expiresAt', Boolean(pendingRaw1) && pending1?.expiresAt > Date.now());
    const pendingTtl1 = await redis.ttl(PENDING_KEY);
    check('pending TTL ~10 minutes', pendingTtl1 >= 590 && pendingTtl1 <= 600, `ttl=${pendingTtl1}`);
    check('pending secret encrypted as v1:iv:tag:ciphertext (4 parts) and not plaintext', pendingParts1.length === 4 && pendingParts1[0] === 'v1' && pendingParts1.slice(1).every((p) => p.length > 0) && pendingParts1.every((p) => /^[A-Za-z0-9+/=]+$/.test(p)) && !pendingRaw1.includes(eSecret));
    check('pending record has no plaintext TOTP secret field', Boolean(pending1) && Object.keys(pending1).sort().join(',') === 'expiresAt,secretEncrypted' && !JSON.stringify(eStart.body).includes(pending1.secretEncrypted));
    check('MFA not enabled before confirm', (await redis.exists(ADMIN_MFA_KEY)) === 0);

    events = await allEvents(3320, eAdminToken);
    ev = eventOf(events, 'auth.mfa.enrollment.started');
    check('auth.mfa.enrollment.started audited without secret', Boolean(ev && ev.actor === TEST_EMAIL && ev.metadata?.method === 'totp' && ev.metadata?.expiresInSeconds === 600 && !JSON.stringify(events).includes(eSecret)));

    const wrongEnrollCode = String((Number(totpCode(eSecret, currentStep())) + 1) % 1000000).padStart(6, '0');
    const confirmCall = (code, ip = '198.51.100.90') => request(3320, '/api/auth/mfa/enroll/confirm', { method: 'POST', token: eAdminToken, origin: ALLOWED_ORIGIN, ip, body: { code } });
    let eConfirmWrong = await confirmCall(wrongEnrollCode);
    check('wrong confirm code #1 -> 400, pending kept', eConfirmWrong.status === 400 && eConfirmWrong.body?.error === 'Invalid verification code' && Boolean(await redis.get(PENDING_KEY)), `status=${eConfirmWrong.status}`);
    eConfirmWrong = await confirmCall(wrongEnrollCode);
    check('wrong confirm code #2 -> 400, pending kept', eConfirmWrong.status === 400 && eConfirmWrong.body?.error === 'Invalid verification code' && Boolean(await redis.get(PENDING_KEY)), `status=${eConfirmWrong.status}`);
    eConfirmWrong = await confirmCall(wrongEnrollCode);
    check('wrong confirm code #3 -> 429 locked', eConfirmWrong.status === 429 && /Too many verification attempts/.test(eConfirmWrong.body?.error || ''), `status=${eConfirmWrong.status}`);
    check('locked enrollment deletes pending record', (await redis.exists(PENDING_KEY)) === 0);
    check('MFA still not enabled after failed confirmations', (await redis.exists(ADMIN_MFA_KEY)) === 0);

    events = await allEvents(3320, eAdminToken);
    check('enrollment lockout audited', eventsOf(events, 'auth.mfa.locked').some((e) => e.action === 'mfa.enroll.confirm' && e.metadata?.reason === 'attempt_limit') && eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.enroll.confirm' && e.metadata?.reason === 'attempt_limit'));

    const eStart2 = await request(3320, '/api/auth/mfa/enroll/start', { method: 'POST', token: eAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.90' });
    let otp2 = null;
    try { otp2 = new URL(eStart2.body?.otpauthUrl || ''); } catch {}
    const mfaSecret = otp2?.searchParams?.get('secret') || '';
    check('re-enroll/start after lockout succeeds with fresh secret', eStart2.status === 200 && /^[A-Z2-7]{32}$/.test(mfaSecret) && mfaSecret !== eSecret && Boolean(await redis.get(PENDING_KEY)));
    const enrollStep = currentStep();
    const enrollCode = totpCode(mfaSecret, enrollStep);
    const eConfirm = await confirmCall(enrollCode);
    const recoveryCodes = Array.isArray(eConfirm.body?.recoveryCodes) ? eConfirm.body.recoveryCodes : [];
    check('valid TOTP confirm -> 200 with 10 unique formatted recovery codes', eConfirm.status === 200 && eConfirm.body?.success === true && eConfirm.body?.mfaEnabled === true && recoveryCodes.length === 10 && new Set(recoveryCodes).size === 10 && recoveryCodes.every((c) => /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(c)), `status=${eConfirm.status} n=${recoveryCodes.length}`);
    check('confirm returns no TOTP secret or encrypted secret', Boolean(eConfirm.body && !('secret' in eConfirm.body) && !('otpauthUrl' in eConfirm.body) && !JSON.stringify(eConfirm.body).includes(mfaSecret)));
    const mfaAdminToken = eConfirm.body?.token || '';
    const mfaAdminCookie = eConfirm.setCookie.cleared ? '' : eConfirm.setCookie.value;
    const mfaAdminClaims = mfaAdminToken ? decodeJwt(mfaAdminToken) : null;
    check('confirm issues new MFA-verified session and cookie', Boolean(mfaAdminToken) && mfaAdminCookie && !eConfirm.setCookie.cleared && eConfirm.setCookie.value === mfaAdminCookie, `status=${eConfirm.status}`);
    check('confirm access token has me=1, amr=[pwd,mfa], new fid', Boolean(mfaAdminClaims) && mfaAdminClaims.me === 1 && Array.isArray(mfaAdminClaims.amr) && mfaAdminClaims.amr.includes('pwd') && mfaAdminClaims.amr.includes('mfa') && mfaAdminClaims.fid !== eAdminLogin.claims.fid && /^[0-9a-f-]{36}$/i.test(mfaAdminClaims.fid), JSON.stringify(mfaAdminClaims));
    check('confirm response has Cache-Control no-store', (eConfirm.headers.get('cache-control') || '').includes('no-store'));
    check('pre-enrollment family revoked and old token/cookie rejected', JSON.parse(await redis.get(eOldFamilyKey)).status === 'revoked' && (await request(3320, '/api/auth/me', { token: eAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.90' })).status === 401 && (await refresh(3320, eAdminCookie, { ip: '198.51.100.90' })).status === 401);
    check('pending record removed after confirm', (await redis.exists(PENDING_KEY)) === 0);

    const adminMfaRaw = await redis.get(ADMIN_MFA_KEY);
    let adminMfaRec = null;
    try { adminMfaRec = JSON.parse(adminMfaRaw || 'null'); } catch {}
    const storedHashes = Array.isArray(adminMfaRec?.recoveryCodes) ? adminMfaRec.recoveryCodes : [];
    const expectedHashes = recoveryCodes.map((c) => sha256(c.replace(/-/g, '')));
    check('MFA record enabled with encrypted secret and 10 hashed recovery codes', Boolean(adminMfaRec) && adminMfaRec.enabled === true && typeof adminMfaRec.secretEncrypted === 'string' && adminMfaRec.secretEncrypted.split(':').length === 4 && adminMfaRec.secretEncrypted.startsWith('v1:') && storedHashes.length === 10 && expectedHashes.every((h) => storedHashes.includes(h)), `hashMatch=${expectedHashes.filter((h) => storedHashes.includes(h)).length}`);
    check('MFA record contains no plaintext secret or recovery codes', Boolean(adminMfaRaw) && !adminMfaRaw.includes(mfaSecret) && recoveryCodes.every((c) => !adminMfaRaw.includes(c) && !adminMfaRaw.includes(c.replace(/-/g, ''))));
    check('MFA record has no expiry (persistent until disabled)', (await redis.ttl(ADMIN_MFA_KEY)) === -1);
    check('MFA epoch incremented to 1', (await redis.get(`${PREFIX}mfa:epoch:${EMAIL_HASH}`)) === '1');
    const lastStepKeys = await redis.keys(`${LASTSTEP_PREFIX}*`);
    check('TOTP replay marker stored per secret with bounded TTL', lastStepKeys.length === 1 && (await redis.get(lastStepKeys[0])) === String(enrollStep) && (await redis.ttl(lastStepKeys[0])) > 0 && (await redis.ttl(lastStepKeys[0])) <= 300, `keys=${lastStepKeys.length}`);
    check('old access token rejected after MFA epoch change', (await request(3320, '/api/auth/me', { token: eAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.90' })).headers.get('x-auth-reason') === 'revoked');

    r = await request(3320, '/api/auth/mfa/status', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.90' });
    check('MFA status now enabled with 10 recovery codes', r.status === 200 && r.body?.enabled === true && r.body?.recoveryCodesRemaining === 10 && r.body?.mfaConfigured === true, JSON.stringify(r.body));

    events = await allEvents(3320, mfaAdminToken);
    ev = eventOf(events, 'auth.mfa.enrollment.confirmed');
    check('auth.mfa.enrollment.confirmed audited without secrets', Boolean(ev && ev.actor === TEST_EMAIL && ev.metadata?.recoveryRemaining === 10 && ev.metadata?.mfaEpoch === 1 && !JSON.stringify(events).includes(mfaSecret) && recoveryCodes.every((c) => !JSON.stringify(events).includes(c))));

    console.log('\n===== F. MFA login: TOTP, replay protection, recovery codes, lockout =====');
    await waitForStep(enrollStep + 1);
    const stepF = currentStep();
    const codeF = totpCode(mfaSecret, stepF);
    check('waited until TOTP step newer than enrollment step', stepF > enrollStep, `${enrollStep} -> ${stepF}`);

    const fLogin1 = await login(3320, { ip: '198.51.100.100' });
    const fToken1 = fLogin1.body?.mfaToken || '';
    check('password login with MFA enabled -> 200 mfaRequired, no access token, no cookie', fLogin1.status === 200 && fLogin1.body?.success === true && fLogin1.body?.mfaRequired === true && Boolean(fToken1) && fLogin1.body?.expiresInSeconds === 300 && !fLogin1.body?.token && !fLogin1.body?.user && !fLogin1.setCookie.present, `status=${fLogin1.status} body=${JSON.stringify(fLogin1.body).slice(0, 160)}`);
    check('MFA challenge response has Cache-Control no-store', (fLogin1.headers.get('cache-control') || '').includes('no-store'));
    const fChallengeKey1 = `${PREFIX}mfa:challenge:${sha256(fToken1)}`;
    const fChallengeRaw1 = await redis.get(fChallengeKey1);
    let fChallengeRec1 = null;
    try { fChallengeRec1 = JSON.parse(fChallengeRaw1 || 'null'); } catch {}
    const fChallengeTtl1 = await redis.ttl(fChallengeKey1);
    check('MFA challenge stored hashed in Redis with 5 minute TTL and no raw token', Boolean(fChallengeRec1) && fChallengeRec1.email === TEST_EMAIL && fChallengeRec1.expiresAt > Date.now() && fChallengeTtl1 >= 290 && fChallengeTtl1 <= 300 && !fChallengeRaw1.includes(fToken1), `ttl=${fChallengeTtl1}`);

    const fVerify1 = await mfaVerify(3320, fToken1, codeF, '198.51.100.101');
    const fClaims1 = fVerify1.claims || {};
    check('valid TOTP verify -> 200 with token, cookie, mfaVerified', fVerify1.status === 200 && fVerify1.body?.success === true && fVerify1.body?.mfaVerified === true && Boolean(fVerify1.token) && Boolean(fVerify1.cookie) && !fVerify1.setCookie.cleared, `status=${fVerify1.status}`);
    check('MFA login response exposes no recovery codes/refresh token', Boolean(fVerify1.body && !('recoveryCodes' in fVerify1.body) && !('refreshToken' in fVerify1.body) && !JSON.stringify(fVerify1.body).includes(fVerify1.cookie)));
    check('MFA access token has me=1, amr=[pwd,mfa], new fid, 300s lifetime', fClaims1.me === 1 && Array.isArray(fClaims1.amr) && fClaims1.amr.includes('pwd') && fClaims1.amr.includes('mfa') && fClaims1.fid !== mfaAdminClaims.fid && /^[0-9a-f-]{36}$/i.test(fClaims1.fid || '') && fClaims1.iss === ISS && fClaims1.aud === AUD && fClaims1.exp - fClaims1.iat === 300, JSON.stringify(fClaims1));
    check('challenge consumed after successful verify', (await redis.exists(fChallengeKey1)) === 0 && (await redis.exists(`${PREFIX}mfa:challenge-tries:${sha256(fToken1)}`)) === 0);
    const fFamKey1 = `${PREFIX}refresh-family:${sha256(fClaims1.fid)}`;
    const fFam1 = JSON.parse((await redis.get(fFamKey1)) || 'null');
    const fRec1 = JSON.parse((await redis.get(`${PREFIX}refresh:${sha256(fVerify1.cookie)}`)) || 'null');
    check('MFA session family and refresh record carry mfaVerified=true, mfaEpoch=1', Boolean(fFam1 && fFam1.status === 'active' && fFam1.mfaVerified === true && fFam1.mfaEpoch === 1) && Boolean(fRec1 && fRec1.mfaVerified === true && fRec1.mfaEpoch === 1 && fRec1.familyId === fClaims1.fid));

    events = await allEvents(3320, mfaAdminToken);
    check('challenge issued audit recorded', eventsOf(events, 'auth.mfa.challenge.issued').some((e) => e.metadata?.mfaRequired === true && e.metadata?.expiresInSeconds === 300));
    check('TOTP login audits verify.success and login.success with mfaVerified', eventsOf(events, 'auth.mfa.verify.success').some((e) => e.action === 'mfa.verify' && e.metadata?.method === 'totp' && e.metadata?.recoveryRemaining === 10) && eventsOf(events, 'auth.login.success').some((e) => e.metadata?.mfaVerified === true && e.metadata?.method === 'totp'));

    const fReplay = await mfaVerify(3320, fToken1, codeF, '198.51.100.101');
    check('replaying consumed mfaToken -> 401, no token/cookie', fReplay.status === 401 && fReplay.body?.error === 'Verification challenge expired. Sign in again.' && !fReplay.token && !fReplay.setCookie.present, `status=${fReplay.status}`);

    const fLogin2 = await login(3320, { ip: '198.51.100.102' });
    const fToken2 = fLogin2.body?.mfaToken || '';
    check('second MFA challenge issued', fLogin2.status === 200 && fLogin2.body?.mfaRequired === true && Boolean(fToken2));
    const fTotpReplay = await mfaVerify(3320, fToken2, codeF, '198.51.100.103');
    const fTriesKey2 = `${PREFIX}mfa:challenge-tries:${sha256(fToken2)}`;
    check('replaying already-used TOTP code on new challenge -> 401', fTotpReplay.status === 401 && fTotpReplay.body?.error === 'Invalid verification code' && !fTotpReplay.token && !fTotpReplay.setCookie.present, `status=${fTotpReplay.status}`);
    check('TOTP replay counts as one failed challenge attempt', (await redis.get(fTriesKey2)) === '1' && Boolean(await redis.get(`${PREFIX}mfa:challenge:${sha256(fToken2)}`)));
    events = await allEvents(3320, mfaAdminToken);
    check('TOTP replay audited with attempts=1, locked=false', eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.verify' && e.metadata?.attempts === 1 && e.metadata?.locked === false) && eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.metadata?.reason === 'invalid_challenge'));

    // Recovery code: lowercase/no-dash normalization, single use.
    const RC = recoveryCodes;
    const rc0VerifyLogin = await login(3320, { ip: '198.51.100.104' });
    check('recovery challenge issued', rc0VerifyLogin.status === 200 && Boolean(rc0VerifyLogin.body?.mfaToken));
    const rc0Verify = await mfaVerify(3320, rc0VerifyLogin.body.mfaToken, RC[0].toLowerCase().replace(/-/g, ''), '198.51.100.105');
    let adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('recovery code accepted lowercase/no-dash -> 200, token, cookie', rc0Verify.status === 200 && rc0Verify.body?.mfaVerified === true && Boolean(rc0Verify.token) && Boolean(rc0Verify.cookie) && rc0Verify.claims?.me === 1 && Array.isArray(rc0Verify.claims?.amr) && rc0Verify.claims.amr.includes('mfa'), `status=${rc0Verify.status}`);
    check('recovery code response exposes no recovery codes', Boolean(rc0Verify.body && !('recoveryCodes' in rc0Verify.body) && !JSON.stringify(rc0Verify.body).includes(RC[0])));
    check('recovery code consumed: 9 hashes remain', adminRecNow?.recoveryCodes?.length === 9 && !adminRecNow.recoveryCodes.includes(sha256(RC[0].replace(/-/g, ''))));
    events = await allEvents(3320, mfaAdminToken);
    let recUsedEvents = eventsOf(events, 'auth.mfa.recovery.used');
    check('recovery login audited with recoveryRemaining=9', recUsedEvents.length === 1 && recUsedEvents[0]?.metadata?.recoveryRemaining === 9 && recUsedEvents[0]?.actor === TEST_EMAIL);
    check('recovery login verify.success method=recovery_code remaining=9', eventsOf(events, 'auth.mfa.verify.success').some((e) => e.metadata?.method === 'recovery_code' && e.metadata?.recoveryRemaining === 9));

    const fLogin4 = await login(3320, { ip: '198.51.100.106' });
    const fToken4 = fLogin4.body?.mfaToken || '';
    const rc0Reuse = await mfaVerify(3320, fToken4, RC[0], '198.51.100.107');
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('reusing consumed recovery code -> 401 and count unchanged', rc0Reuse.status === 401 && rc0Reuse.body?.error === 'Invalid verification code' && !rc0Reuse.token && adminRecNow?.recoveryCodes?.length === 9, `status=${rc0Reuse.status}`);
    check('failed recovery attempt increments challenge tries to 1', (await redis.get(`${PREFIX}mfa:challenge-tries:${sha256(fToken4)}`)) === '1');

    const rc1Verify = await mfaVerify(3320, fToken4, RC[1], '198.51.100.107');
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('next recovery code on same challenge succeeds -> 200, 8 remain', rc1Verify.status === 200 && Boolean(rc1Verify.token) && Boolean(rc1Verify.cookie) && adminRecNow?.recoveryCodes?.length === 8 && rc1Verify.claims?.me === 1, `status=${rc1Verify.status} remaining=${adminRecNow?.recoveryCodes?.length}`);
    check('RC[2] still unused after attempt failure', adminRecNow?.recoveryCodes?.includes(sha256(RC[2].replace(/-/g, ''))));

    const rc2OnConsumed = await mfaVerify(3320, fToken4, RC[2], '198.51.100.107');
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('consumed mfaToken cannot be reused with another recovery code', rc2OnConsumed.status === 401 && rc2OnConsumed.body?.error === 'Verification challenge expired. Sign in again.' && !rc2OnConsumed.token);
    check('rejected replay did not consume RC[2] (still 8 remain)', adminRecNow?.recoveryCodes?.length === 8 && adminRecNow.recoveryCodes.includes(sha256(RC[2].replace(/-/g, ''))));

    const fLogin5 = await login(3320, { ip: '198.51.100.108' });
    const rc2Verify = await mfaVerify(3320, fLogin5.body?.mfaToken || '', RC[2], '198.51.100.109');
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('RC[2] valid on fresh challenge -> 200, 7 remain', rc2Verify.status === 200 && Boolean(rc2Verify.token) && adminRecNow?.recoveryCodes?.length === 7, `status=${rc2Verify.status} remaining=${adminRecNow?.recoveryCodes?.length}`);
    events = await allEvents(3320, mfaAdminToken);
    recUsedEvents = eventsOf(events, 'auth.mfa.recovery.used');
    check('recovery usage audits report remaining 9, 8, 7', recUsedEvents.length === 3 && recUsedEvents.map((e) => e.metadata?.recoveryRemaining).sort((a, b) => b - a).join(',') === '9,8,7', recUsedEvents.map((e) => e.metadata?.recoveryRemaining).join(','));

    // Brute-force lockout: 3 wrong codes on one challenge.
    const fLockLogin = await login(3320, { ip: '198.51.100.110' });
    const fLockToken = fLockLogin.body?.mfaToken || '';
    const fLockKey = `${PREFIX}mfa:challenge:${sha256(fLockToken)}`;
    const fLockTriesKey = `${PREFIX}mfa:challenge-tries:${sha256(fLockToken)}`;
    const badCodes = ['AAAA-AAAA-AAAA', 'BBBB-BBBB-BBBB', 'CCCC-CCCC-CCCC'];
    const lockAttempts = [];
    lockAttempts.push(await mfaVerify(3320, fLockToken, badCodes[0], '198.51.100.111'));
    check('wrong MFA code #1 -> 401, attempts=1', lockAttempts[0].status === 401 && lockAttempts[0].body?.error === 'Invalid verification code' && (await redis.get(fLockTriesKey)) === '1');
    lockAttempts.push(await mfaVerify(3320, fLockToken, badCodes[1], '198.51.100.111'));
    check('wrong MFA code #2 -> 401, attempts=2', lockAttempts[1].status === 401 && lockAttempts[1].body?.error === 'Invalid verification code' && (await redis.get(fLockTriesKey)) === '2' && Boolean(await redis.get(fLockKey)));
    lockAttempts.push(await mfaVerify(3320, fLockToken, badCodes[2], '198.51.100.111'));
    check('wrong MFA code #3 -> 429 locked', lockAttempts[2].status === 429 && /Too many verification attempts/.test(lockAttempts[2].body?.error || '') && !lockAttempts[2].token && !lockAttempts[2].setCookie.present, `status=${lockAttempts[2].status}`);
    check('lockout deletes challenge and attempt counter', (await redis.exists(fLockKey)) === 0 && (await redis.exists(fLockTriesKey)) === 0);
    const rc3AfterLock = await mfaVerify(3320, fLockToken, RC[3], '198.51.100.111');
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('locked challenge cannot be used even with valid RC[3]', rc3AfterLock.status === 401 && !rc3AfterLock.token);
    check('lockout did not consume RC[3] (7 remain)', adminRecNow?.recoveryCodes?.length === 7 && adminRecNow.recoveryCodes.includes(sha256(RC[3].replace(/-/g, ''))));

    events = await allEvents(3320, mfaAdminToken);
    check('MFA lockout audited (attempts=3)', eventsOf(events, 'auth.mfa.locked').some((e) => e.action === 'mfa.verify' && e.metadata?.attempts === 3) && eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.verify' && e.metadata?.attempts === 3 && e.metadata?.locked === true));
    r = await request(3320, '/api/auth/mfa/status', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.110' });
    check('MFA status still reports 7 recovery codes after lockout', r.status === 200 && r.body?.enabled === true && r.body?.recoveryCodesRemaining === 7);

    // Refreshing an MFA session preserves the MFA claims.
    const fRefresh = await refresh(3320, fVerify1.cookie, { ip: '198.51.100.112' });
    check('refresh of MFA session keeps me=1, amr=[pwd,mfa], same fid', fRefresh.status === 200 && fRefresh.claims?.me === 1 && Array.isArray(fRefresh.claims?.amr) && fRefresh.claims.amr.includes('pwd') && fRefresh.claims.amr.includes('mfa') && fRefresh.claims?.fid === fClaims1.fid && Boolean(fRefresh.cookie) && fRefresh.cookie !== fVerify1.cookie, `status=${fRefresh.status}`);
    events = await allEvents(3320, mfaAdminToken);
    check('MFA refresh audited with mfaVerified=true', eventsOf(events, 'auth.refresh.rotated').some((e) => e.metadata?.mfaVerified === true));

    r = await request(3320, '/api/auth/mfa/enroll/start', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.110' });
    check('enroll/start while MFA enabled -> 409', r.status === 409 && r.body?.error === 'MFA is already enabled' && (await redis.exists(PENDING_KEY)) === 0, `status=${r.status}`);

    events = await allEvents(3320, mfaAdminToken);
    const eventJsonF = JSON.stringify(events);
    check('audit events contain no TOTP secret, recovery codes, mfaTokens or access tokens', !eventJsonF.includes(mfaSecret) && RC.every((c) => !eventJsonF.includes(c) && !eventJsonF.includes(c.replace(/-/g, ''))) && ![fToken1, fToken2, fLogin4.body?.mfaToken, fLockToken, fVerify1.token, rc0Verify.token, rc1Verify.token, rc2Verify.token, mfaAdminToken].filter(Boolean).some((t) => eventJsonF.includes(t)));

    console.log('\n===== G. MFA disable: authorization, password, recovery code, session invalidation =====');
    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', origin: ALLOWED_ORIGIN, ip: '198.51.100.120', body: { password: TEST_PASSWORD, code: RC[3] } });
    check('unauthenticated MFA disable -> 401', r.status === 401, `status=${r.status}`);
    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: intruder, origin: ALLOWED_ORIGIN, ip: '198.51.100.120', body: { password: TEST_PASSWORD, code: RC[3] } });
    check('non-admin MFA disable with valid credentials -> 403', r.status === 403 && r.body?.error === 'Administrator access required', `status=${r.status}`);
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('unauthorized disable attempts did not consume RC[3]', adminRecNow?.recoveryCodes?.length === 7 && adminRecNow.recoveryCodes.includes(sha256(RC[3].replace(/-/g, ''))));

    // Wrong password must fail before touching the recovery code.
    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.120', body: { password: `${TEST_PASSWORD}-wrong`, code: RC[3] } });
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('disable with wrong password -> 401 invalid password/code', r.status === 401 && r.body?.error === 'Invalid password or verification code' && !r.setCookie.present && !r.body?.token, `status=${r.status} body=${JSON.stringify(r.body)}`);
    check('wrong-password disable did not consume RC[3]', adminRecNow?.recoveryCodes?.length === 7 && adminRecNow.recoveryCodes.includes(sha256(RC[3].replace(/-/g, ''))));
    events = await allEvents(3320, mfaAdminToken);
    check('wrong-password disable audited action=mfa.disable reason=invalid_password', eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.disable' && e.metadata?.reason === 'invalid_password'));

    // Correct password with wrong code must not disable.
    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.120', body: { password: TEST_PASSWORD, code: 'AAAA-AAAA-AAAA' } });
    adminRecNow = JSON.parse((await redis.get(ADMIN_MFA_KEY)) || 'null');
    check('disable with wrong code (password ok) -> 401', r.status === 401 && r.body?.error === 'Invalid password or verification code' && !r.body?.token, `status=${r.status}`);
    check('wrong-code disable did not consume RC[3] or disable MFA', adminRecNow?.enabled === true && adminRecNow?.recoveryCodes?.length === 7 && adminRecNow.recoveryCodes.includes(sha256(RC[3].replace(/-/g, ''))));
    events = await allEvents(3320, mfaAdminToken);
    check('wrong-code disable audited action=mfa.disable reason=invalid_code', eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.disable' && e.metadata?.reason === 'invalid_code'));

    // Open a WebSocket for a separate MFA session; disable must close it.
    const gWs = await openSessionWs(3320, rc1Verify.token, '198.51.100.121');
    check('MFA session WebSocket opens before disable', gWs.opened === true, `status=${gWs.status}`);

    const gDisable = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.122', body: { password: TEST_PASSWORD, code: RC[3] } });
    const gDisabledToken = gDisable.body?.token || '';
    const gDisabledClaims = gDisabledToken ? decodeJwt(gDisabledToken) : null;
    const gDisabledCookie = gDisable.setCookie.cleared ? '' : gDisable.setCookie.value;
    check('disable with password + RC[3] -> 200 mfaEnabled=false, new token/cookie', gDisable.status === 200 && gDisable.body?.success === true && gDisable.body?.mfaEnabled === false && Boolean(gDisabledToken) && Boolean(gDisabledCookie), `status=${gDisable.status} body=${JSON.stringify(gDisable.body).slice(0, 200)}`);
    check('disable response has Cache-Control no-store', (gDisable.headers.get('cache-control') || '').includes('no-store'));
    check('disabled token has me=2, amr=[pwd] only, new fid, 300s lifetime', Boolean(gDisabledClaims) && gDisabledClaims.me === 2 && Array.isArray(gDisabledClaims.amr) && gDisabledClaims.amr.length === 1 && gDisabledClaims.amr[0] === 'pwd' && gDisabledClaims.fid !== mfaAdminClaims.fid && gDisabledClaims.exp - gDisabledClaims.iat === 300 && gDisabledClaims.iss === ISS && gDisabledClaims.aud === AUD, JSON.stringify(gDisabledClaims));
    check('disable response exposes no recovery codes or TOTP secret', Boolean(gDisable.body && !('recoveryCodes' in gDisable.body) && !JSON.stringify(gDisable.body).includes(RC[3]) && !JSON.stringify(gDisable.body).includes(mfaSecret)));

    const gClosed = await gWs.waitClosed(2500);
    check('MFA disable closes existing WebSocket with 4401', Boolean(gClosed && gClosed.code === 4401), JSON.stringify(gClosed));

    r = await request(3320, '/api/auth/me', { token: gDisabledToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('new post-disable access token works', r.status === 200 && r.body?.user?.email === TEST_EMAIL);
    r = await request(3320, '/api/auth/mfa/status', { token: gDisabledToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('MFA status after disable: disabled, 0 recovery codes', r.status === 200 && r.body?.enabled === false && r.body?.recoveryCodesRemaining === 0, JSON.stringify(r.body));

    check('MFA admin record deleted after disable', (await redis.exists(ADMIN_MFA_KEY)) === 0 && (await redis.exists(PENDING_KEY)) === 0);
    check('MFA epoch incremented to 2', (await redis.get(`${PREFIX}mfa:epoch:${EMAIL_HASH}`)) === '2');
    const gFamKey = `${PREFIX}refresh-family:${sha256(gDisabledClaims?.fid)}`;
    const gFam = JSON.parse((await redis.get(gFamKey)) || 'null');
    check('post-disable family is active with mfaVerified=false, mfaEpoch=2', Boolean(gFam && gFam.status === 'active' && gFam.mfaVerified === false && gFam.mfaEpoch === 2), JSON.stringify(gFam));

    // All older sessions are invalid immediately.
    r = await request(3320, '/api/auth/me', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('old MFA admin token rejected after disable -> revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked', `status=${r.status} reason=${r.headers.get('x-auth-reason')}`);
    const gOldAdminRefresh = await refresh(3320, mfaAdminCookie, { ip: '198.51.100.122' });
    check('old MFA admin refresh cookie rejected after disable', gOldAdminRefresh.status === 401 && gOldAdminRefresh.setCookie.cleared === true);
    r = await request(3320, '/api/auth/me', { token: rc1Verify.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('other MFA login token rejected after disable -> revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    const gOldMfaRefresh = await refresh(3320, rc1Verify.cookie, { ip: '198.51.100.122' });
    check('other MFA login refresh cookie rejected after disable', gOldMfaRefresh.status === 401 && gOldMfaRefresh.setCookie.cleared === true);
    r = await request(3320, '/api/auth/me', { token: rc2Verify.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('recovery-code MFA token rejected after disable -> revoked', r.status === 401 && r.headers.get('x-auth-reason') === 'revoked');
    const gOldRefreshedRefresh = await refresh(3320, fRefresh.cookie, { ip: '198.51.100.122' });
    check('refreshed MFA family cookie rejected after disable', gOldRefreshedRefresh.status === 401 && gOldRefreshedRefresh.setCookie.cleared === true);
    r = await request(3320, '/api/auth/mfa/status', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.122' });
    check('old MFA admin token cannot call MFA status -> 401', r.status === 401);

    events = await allEvents(3320, gDisabledToken);
    const gDisabledEvents = eventsOf(events, 'auth.mfa.disabled');
    check('disable audited with method=recovery_code and sessionsInvalidated=true', gDisabledEvents.length === 1 && gDisabledEvents[0]?.actor === TEST_EMAIL && gDisabledEvents[0]?.metadata?.method === 'recovery_code' && gDisabledEvents[0]?.metadata?.sessionsInvalidated === true, JSON.stringify(gDisabledEvents[0]));
    const gDisableRecUsed = eventsOf(events, 'auth.mfa.recovery.used').filter((e) => e.metadata?.context === 'mfa_disable');
    check('disable recovery use audited with context=mfa_disable and remaining=6', gDisableRecUsed.length === 1 && gDisableRecUsed[0]?.metadata?.recoveryRemaining === 6, JSON.stringify(gDisableRecUsed[0]));
    check('disable failures audited for invalid_password and invalid_code', eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.disable' && e.metadata?.reason === 'invalid_password') && eventsOf(events, 'auth.mfa.verify.failed').some((e) => e.action === 'mfa.disable' && e.metadata?.reason === 'invalid_code'));
    check('post-disable audit events contain no secrets/recovery codes/tokens', !JSON.stringify(events).includes(mfaSecret) && RC.every((c) => !JSON.stringify(events).includes(c)) && !JSON.stringify(events).includes(gDisabledToken) && !JSON.stringify(events).includes(RC[3]));

    const gLogin = await login(3320, { ip: '198.51.100.123' });
    check('login after disable returns access token directly, no MFA challenge', gLogin.status === 200 && Boolean(gLogin.token) && Boolean(gLogin.cookie) && !gLogin.body?.mfaRequired && gLogin.claims?.me === 2 && Array.isArray(gLogin.claims?.amr) && gLogin.claims.amr.length === 1 && gLogin.claims.amr[0] === 'pwd' && !('mfaVerified' in (gLogin.body || {})), `status=${gLogin.status} body=${JSON.stringify(gLogin.body).slice(0, 160)}`);
    check('post-disable login token has 300s lifetime', Boolean(gLogin.claims && gLogin.claims.exp - gLogin.claims.iat === 300));

    const gRefresh = await refresh(3320, gLogin.cookie, { ip: '198.51.100.124' });
    check('refresh after disable keeps me=2 and non-MFA amr', gRefresh.status === 200 && gRefresh.claims?.me === 2 && Array.isArray(gRefresh.claims?.amr) && !gRefresh.claims.amr.includes('mfa') && gRefresh.claims?.fid === gLogin.claims?.fid && Boolean(gRefresh.cookie), `status=${gRefresh.status}`);
    events = await allEvents(3320, gLogin.token);
    check('post-disable refresh audited with mfaVerified=false', eventsOf(events, 'auth.refresh.rotated').some((e) => e.metadata?.mfaVerified === false));

    r = await request(3320, '/api/auth/mfa/disable', { method: 'POST', token: gLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.123', body: { password: TEST_PASSWORD, code: RC[4] } });
    check('disable when MFA is not enabled -> 400', r.status === 400 && r.body?.error === 'MFA is not enabled' && (await redis.exists(ADMIN_MFA_KEY)) === 0, `status=${r.status} body=${JSON.stringify(r.body)}`);

    console.log('\n===== J. Redis-backed rate limits: refresh, MFA verify, MFA manage =====');
    const limitsBackend = await startBackend(3324, {
      RATE_LIMIT_REFRESH_MAX: '2',
      RATE_LIMIT_MFA_MAX: '2',
      RATE_LIMIT_MFA_MANAGE_MAX: '2',
    });
    check('LIMITS backend starts', limitsBackend.ok, limitsBackend.logs().slice(-800));
    const limLogin = await login(3324, { ip: '198.51.100.130' });
    check('LIMITS admin login succeeds (MFA disabled)', limLogin.status === 200 && Boolean(limLogin.token) && Boolean(limLogin.cookie) && limLogin.claims?.me === 2, `status=${limLogin.status}`);

    const limR1 = await refresh(3324, limLogin.cookie, { ip: '198.51.100.131' });
    const limR2 = await refresh(3324, limR1.cookie, { ip: '198.51.100.131' });
    check('refresh rate limit allows first two refreshes (limit=2)', limR1.status === 200 && limR2.status === 200 && Boolean(limR1.cookie) && Boolean(limR2.cookie) && limR2.claims?.fid === limLogin.claims?.fid, `${limR1.status},${limR2.status}`);
    const limR3 = await refresh(3324, limR2.cookie, { ip: '198.51.100.131' });
    check('third refresh from same IP -> 429 with Retry-After and no-store', limR3.status === 429 && limR3.body?.error === 'Too many session refresh requests. Please wait a minute and try again.' && !limR3.token && Number(limR3.headers.get('retry-after')) >= 1 && (limR3.headers.get('cache-control') || '').includes('no-store'), `status=${limR3.status} body=${JSON.stringify(limR3.body)}`);
    check('429 rate-limit headers report limit=2, remaining=0, cookie not cleared', limR3.headers.get('x-ratelimit-limit') === '2' && limR3.headers.get('x-ratelimit-remaining') === '0' && limR3.setCookie.cleared === false && limR3.body?.retryAfterSeconds >= 1);
    check('rate-limited refresh did not consume/rotate the cookie', JSON.parse(await redis.get(`${PREFIX}refresh-family:${sha256(limLogin.claims.fid)}`)).currentHash === sha256(limR2.cookie));

    const badChallengeToken = 'x'.repeat(32);
    const limMfa1 = await mfaVerify(3324, badChallengeToken, '123456', '198.51.100.132');
    const limMfa2 = await mfaVerify(3324, badChallengeToken, '123456', '198.51.100.132');
    check('MFA verify rate limit allows first two attempts -> 401 challenge expired', limMfa1.status === 401 && limMfa2.status === 401 && limMfa1.body?.error === 'Verification challenge expired. Sign in again.' && limMfa2.body?.error === 'Verification challenge expired. Sign in again.', `${limMfa1.status},${limMfa2.status}`);
    const limMfa3 = await mfaVerify(3324, badChallengeToken, '123456', '198.51.100.132');
    check('third MFA verify from same IP -> 429', limMfa3.status === 429 && limMfa3.body?.error === 'Too many verification attempts. Please wait a minute and try again.' && !limMfa3.token && limMfa3.headers.get('x-ratelimit-limit') === '2' && limMfa3.headers.get('x-ratelimit-remaining') === '0' && Number(limMfa3.headers.get('retry-after')) >= 1, `status=${limMfa3.status} body=${JSON.stringify(limMfa3.body)}`);

    const limEnroll = () => request(3324, '/api/auth/mfa/enroll/start', { method: 'POST', token: limLogin.token, origin: ALLOWED_ORIGIN, ip: '198.51.100.130' });
    const limE1 = await limEnroll();
    const limE2 = await limEnroll();
    check('MFA manage limit allows first two enroll/start calls with same session', limE1.status === 200 && limE2.status === 200 && Boolean(limE1.body?.otpauthUrl) && Boolean(limE2.body?.otpauthUrl), `${limE1.status},${limE2.status}`);
    const limE3 = await limEnroll();
    check('third MFA manage call for same session+IP -> 429', limE3.status === 429 && limE3.body?.error === 'Too many MFA requests. Please wait a minute and try again.' && limE3.headers.get('x-ratelimit-limit') === '2' && limE3.headers.get('x-ratelimit-remaining') === '0' && Number(limE3.headers.get('retry-after')) >= 1, `status=${limE3.status} body=${JSON.stringify(limE3.body)}`);
    const limPendingRaw = await redis.get(PENDING_KEY);
    let limPending = null;
    try { limPending = JSON.parse(limPendingRaw || 'null'); } catch {}
    const limOtp = (() => { try { return new URL(limE2.body?.otpauthUrl || ''); } catch { return null; } })();
    const limSecret = limOtp?.searchParams?.get('secret') || '';
    check('limited enroll/start still stores only encrypted pending secret', Boolean(limPending && typeof limPending.secretEncrypted === 'string' && limPending.secretEncrypted.startsWith('v1:') && limPending.secretEncrypted.split(':').length === 4) && Boolean(limSecret) && !limPendingRaw.includes(limSecret) && (await redis.ttl(PENDING_KEY)) > 0, `ttl=${await redis.ttl(PENDING_KEY)}`);

    events = await allEvents(3324, limLogin.token, '198.51.100.134');
    const rlEvents = eventsOf(events, 'security.rate_limit.exceeded');
    const rlLimiters = rlEvents.map((e) => e.metadata?.limiter);
    check('rate-limit audits recorded for refresh-ip, mfa-verify-ip, mfa-manage', ['refresh-ip', 'mfa-verify-ip', 'mfa-manage'].every((name) => rlLimiters.includes(name)), rlLimiters.join(','));
    const rlManageEvents = rlEvents.filter((e) => e.metadata?.limiter === 'mfa-manage');
    const rlUnauthedEvents = rlEvents.filter((e) => e.metadata?.limiter !== 'mfa-manage');
    check('rate-limit audit metadata has limit=2, bounded retryAfterSeconds and actor for authenticated limiter', rlEvents.length === 3 && rlEvents.every((e) => e.action === 'rate_limit.enforce' && e.result === 'FAILURE' && e.metadata?.limit === 2 && Number.isFinite(e.metadata?.retryAfterSeconds) && e.metadata.retryAfterSeconds >= 1 && e.metadata.retryAfterSeconds <= 60) && rlManageEvents.length === 1 && rlManageEvents[0]?.actor === TEST_EMAIL && rlUnauthedEvents.every((e) => e.actor === undefined), JSON.stringify(rlEvents.map((e) => ({ limiter: e.metadata?.limiter, actor: e.actor }))));
    check('rate-limit audit events contain no tokens, cookies or secrets', Boolean(limLogin.token) && !JSON.stringify(events).includes(limLogin.token) && ![limLogin.cookie, limR1.cookie, limR2.cookie, limSecret].filter(Boolean).some((s) => JSON.stringify(events).includes(s)));
    await stopBackend(limitsBackend);

    console.log('\n===== K. Redis unavailable: secured endpoints fail closed, health stays up =====');
    const downSecret = 'stage5-down-secret-DO-NOT-LEAK';
    const downBackend = await startBackend(3325, { REDIS_URL: `redis://:${downSecret}@127.0.0.1:6398` });
    check('DOWN backend starts without reachable Redis', downBackend.ok, downBackend.logs().slice(-1200));
    r = await request(3325, '/health');
    check('/health returns 200 with Redis unreachable', r.status === 200, `status=${r.status}`);

    const downLogin = await login(3325, { ip: '198.51.100.140' });
    check('login with Redis down -> 503 Security service unavailable, no token/cookie', downLogin.status === 503 && downLogin.body?.success === false && downLogin.body?.error === 'Security service unavailable' && !downLogin.token && !downLogin.setCookie.present, `status=${downLogin.status} body=${JSON.stringify(downLogin.body)}`);
    r = await request(3325, '/api/auth/mfa/status', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.141' });
    check('MFA status with Redis down -> 503 fail closed', r.status === 503 && r.body?.error === 'Security service unavailable', `status=${r.status}`);
    const downRefresh = await refresh(3325, 'any-refresh-cookie-value', { ip: '198.51.100.141' });
    check('refresh with Redis down -> 503 fail closed, no token', downRefresh.status === 503 && downRefresh.body?.error === 'Security service unavailable' && !downRefresh.token, `status=${downRefresh.status}`);
    const downWsTicket = await request(3325, '/api/auth/ws-ticket', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.142' });
    check('WS ticket with Redis down -> 503 fail closed', downWsTicket.status === 503 && downWsTicket.body?.error === 'Security service unavailable' && !downWsTicket.body?.ticket, `status=${downWsTicket.status}`);
    r = await request(3325, '/api/auth/logout', { method: 'POST', token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.142', cookie: mfaAdminCookie });
    check('logout with Redis down -> 503 fail closed', r.status === 503 && r.body?.error === 'Security service unavailable', `status=${r.status}`);
    r = await request(3325, '/api/auth/me', { token: mfaAdminToken, origin: ALLOWED_ORIGIN, ip: '198.51.100.143' });
    check('/api/auth/me with Redis down -> 503 fail closed', r.status === 503 && r.body?.error === 'Security service unavailable', `status=${r.status}`);
    r = await request(3325, '/health');
    check('/health still 200 after failed secured requests', r.status === 200, `status=${r.status}`);

    await sleep(200);
    const downLogs = downBackend.logs();
    check('DOWN logs contain security.store.failure CRITICAL fallback and alert lines', downLogs.includes('"eventType":"security.store.failure"') && downLogs.includes('"severity":"CRITICAL"') && downLogs.includes('"fallbackReason":"security_store_unavailable"') && downLogs.includes('"alertType":"alert.security_store_failure"'), downLogs.slice(-1500));
    check('DOWN logs report Redis unreachable at startup', downLogs.includes('Security store (Redis) is unreachable at startup'), downLogs.slice(-800));
    check('DOWN logs never contain Redis credentials or test secrets', !downLogs.includes(downSecret) && !downLogs.includes(TEST_SECRET) && !downLogs.includes(MFA_KEY) && !downLogs.includes(TEST_PASSWORD));
    await stopBackend(downBackend);

    console.log('\n===== L. Privacy scan: Redis, logs and audit events contain no plaintext secrets =====');
    const finalLogin = await login(3320, { ip: '198.51.100.150' });
    check('final main login succeeds after all scenarios', finalLogin.status === 200 && Boolean(finalLogin.token) && Boolean(finalLogin.cookie) && finalLogin.claims?.me === 2, `status=${finalLogin.status}`);
    const finalEvents = await allEvents(3320, finalLogin.token, '198.51.100.151');
    check('final audit query returns events', finalEvents.length >= 30, `count=${finalEvents.length}`);

    const dump = await redisDump();
    const nonStringKeys = [];
    const auditIndexKey = (key) => key === `${PREFIX}audit:events` || key === `${PREFIX}audit:alerts` || key.startsWith(`${PREFIX}audit:type:`) || key.startsWith(`${PREFIX}audit:severity:`);
    for (const key of dump.keys) {
      const type = await redis.type(key);
      if (type !== 'string' && !(type === 'zset' && auditIndexKey(key))) nonStringKeys.push(`${key}:${type}`);
    }
    check('Redis contains security state', dump.keys.length >= 20, `keys=${dump.keys.length}`);
    check('security state keys are string-only (audit indexes zsets) and all keys are in the security prefix', nonStringKeys.length === 0 && dump.keys.every((k) => k.startsWith(PREFIX)), nonStringKeys.join(',').slice(0, 300));
    check('Redis stores refresh state by SHA-256 hash only', dump.keys.includes(`${PREFIX}refresh:${sha256(finalLogin.cookie)}`) && dump.keys.includes(`${PREFIX}refresh-family:${sha256(finalLogin.claims.fid)}`) && !dump.text.includes(finalLogin.cookie));

    const sensitiveValues = [
      TEST_PASSWORD, `${TEST_PASSWORD}-wrong`, 'wrong-password-stage5', TEST_SECRET, MFA_KEY, HA_TOKEN, adminHash, downSecret,
      mfaSecret, eSecret, limSecret,
      eStart.body?.otpauthUrl, eStart2.body?.otpauthUrl, limE2.body?.otpauthUrl,
      ...RC.flatMap((c) => [c, c.replace(/-/g, ''), c.toLowerCase(), c.toLowerCase().replace(/-/g, '')]),
      ...[
        adminToken, bLogin.token, bR1.token, bR2.token, cLogin.token, cBearerLogin.token, cBadBearerLogin.token,
        dLogin.token, dRevokedLogin.token, forgedAdmin, intruder, eAdminToken, hLogin.token, capLogin.token,
        shortLogin.token, shortRefresh.token, mfaAdminToken, fVerify1.token, rc0Verify.token, rc1Verify.token,
        rc2Verify.token, fRefresh.token, gDisabledToken, gLogin.token, gRefresh.token, limLogin.token, limR1.token,
        limR2.token, finalLogin.token,
      ],
      ...[
        aLogin.cookie, bCookie1, bCookie2, bCookie3, lockLogin.cookie, afterLock.cookie, burstLogin.cookie,
        expLogin.cookie, noFamLogin.cookie, cLogin.cookie, cBearerLogin.cookie, cBadBearerLogin.cookie,
        dLogin.cookie, dRevokedLogin.cookie, eAdminCookie, hLogin.cookie, capLogin.cookie, shortLogin.cookie,
        shortRefresh.cookie, mfaAdminCookie, fVerify1.cookie, fRefresh.cookie, rc0Verify.cookie, rc1Verify.cookie,
        rc2Verify.cookie, gDisabledCookie, gLogin.cookie, gRefresh.cookie, limLogin.cookie, limR1.cookie,
        limR2.cookie, finalLogin.cookie,
      ],
      ...[fToken1, fToken2, fToken4, rc0VerifyLogin.body?.mfaToken, fLogin5.body?.mfaToken, fLockToken],
      ...[bWs.ticket, cWs.ticket, gWs.ticket],
    ].filter((v) => typeof v === 'string' && v.length >= 8);
    const redisLeaks = sensitiveValues.filter((v) => dump.text.includes(v));
    check('Redis dump contains no passwords, JWT secrets, MFA keys/secrets, recovery codes, tokens, cookies or WS tickets', redisLeaks.length === 0, `leaks=${redisLeaks.length}`);

    const allLogs = allBackends.map((b) => b.logs()).join('\n');
    const logLeaks = sensitiveValues.filter((v) => allLogs.includes(v));
    check('backend logs (all instances) contain no plaintext secrets/tokens/cookies/codes', logLeaks.length === 0, `leaks=${logLeaks.length} logBytes=${allLogs.length}`);
    check('backend logs contain no bcrypt password hash', !allLogs.includes('$2a$') && !allLogs.includes('$2b$') && !allLogs.includes('$2y$'));

    const auditJson = JSON.stringify(finalEvents);
    const auditLeaks = sensitiveValues.filter((v) => auditJson.includes(v));
    check('audit events contain no plaintext passwords, JWT secrets, MFA keys/secrets, recovery codes, tokens, cookies or WS tickets', auditLeaks.length === 0, `leaks=${auditLeaks.length}`);
    check('audit events contain no bcrypt password hash', !auditJson.includes('$2a$') && !auditJson.includes('$2b$') && !auditJson.includes('$2y$'));
    check('audit event JSON contains no raw TOTP secret or otpauth URL', !auditJson.includes('otpauth://') && !auditJson.includes('secret=') && !auditJson.includes(mfaSecret) && !auditJson.includes(eSecret));
  } catch (error) {
    failures += 1;
    console.error('Stage 5 test run crashed:', error);
  } finally {
    for (const ws of allSockets) {
      try { ws.terminate(); } catch { try { ws.close(); } catch {} }
    }
    try { await redis?.quit(); } catch { try { redis?.disconnect(); } catch {} }
    for (const backend of allBackends) {
      try { await stopBackend(backend); } catch {}
    }
    try { await stopFakeHa(); } catch {}
    try { await testRedis?.stop?.(); } catch {}
    console.log(`\nStage 5 summary: ${passes} passed, ${failures} failed`);
    if (failures > 0) process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error('Stage 5 test failed to run:', error);
  process.exitCode = 1;
});
