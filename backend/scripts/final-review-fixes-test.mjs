// Regression tests for the final code-review findings:
// - HA URL normalization and derived WS_BASE_URL at runtime
// - Manual light toggle persists before HA and rolls back on HA failure
// - Automatic timer persists before HA and rolls back on HA failure
// - Strict production persistence failure never calls the HA service
//
// Uses only local fake Home Assistant, local SOCKS5 proxy and disposable
// test Redis/spawned backend processes. Never reads backend/.env and never
// connects to external services.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv, createProductionTestEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');

const ADMIN = 'admin@final-review.test';
const SECRET = 'final-review-test-secret-0123456789abcdef0123456789';
const HA_TOKEN = 'final-review-ha-token';
const ALLOWED = 'https://final-review.test';
const ALLOWED_LIGHTS = [
  'light.norm',
  'light.toggle_new',
  'light.toggle_existing',
  'light.strict_toggle',
  'light.strict_timer',
  'light.rollback_timer',
  'light.crash_on',
  'light.crash_off',
  'light.crash_retry',
  'light.crash_update',
  'light.crash_fail_fetch',
  'light.crash_disabled',
].join(',');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passes = 0;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 800)}` : ''}`);
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
  });
}

function makeToken() {
  return jwt.sign(
    {
      sub: ADMIN,
      email: ADMIN,
      jti: randomUUID(),
      iss: 'nexa-smart-home-backend',
      aud: 'nexa-smart-home',
      me: 0,
    },
    SECRET,
    { algorithm: 'HS256', expiresIn: '10m' },
  );
}

// ===== Local fake Home Assistant =====
const haEntities = new Map(
  ALLOWED_LIGHTS.split(',').map((id) => [
    id,
    { entity_id: id, state: 'off', attributes: { friendly_name: id, room: 'Test' } },
  ]),
);
haEntities.get('light.crash_on').state = 'on';
haEntities.get('light.crash_retry').state = 'on';
haEntities.get('light.crash_update').state = 'on';
haEntities.get('light.crash_disabled').state = 'on';
const haState = {
  failEntities: new Set(),
  serviceCalls: [],
  allServiceCalls: [],
  httpPaths: [],
  sockets: new Set(),
  authenticated: 0,
  stateResponseQueue: new Map([
    ['light.crash_retry', ['unknown']],
    ['light.crash_fail_fetch', [500]],
  ]),
  stateRequestCounts: new Map(),
  crashUpdateGate: null,
  crashUpdateRequested: false,
};
const haServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  haState.httpPaths.push(req.url || '');
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/api/') return json(200, { message: 'API running.' });
  if (url.pathname === '/api/auth') {
    res.setHeader('x-ha-user', 'mock-user');
    return json(200, { message: 'ok' });
  }
  if (url.pathname === '/api/states' && req.method === 'GET') return json(200, [...haEntities.values()]);
  if (url.pathname.startsWith('/api/states/') && req.method === 'GET') {
    const id = decodeURIComponent(url.pathname.slice('/api/states/'.length));
    haState.stateRequestCounts.set(id, (haState.stateRequestCounts.get(id) || 0) + 1);
    const entity = haEntities.get(id);
    if (id === 'light.crash_update' && haState.crashUpdateGate) {
      haState.crashUpdateRequested = true;
      await haState.crashUpdateGate;
      haState.crashUpdateGate = null;
    }
    const queued = haState.stateResponseQueue.get(id);
    if (queued && queued.length > 0) {
      const next = queued.shift();
      if (next === 500) return json(500, { message: 'Injected HA state failure' });
      if (typeof next === 'string') {
        return json(200, { ...(entity || { entity_id: id }), state: next });
      }
    }
    return entity ? json(200, entity) : json(404, { message: 'Entity not found' });
  }
  if (url.pathname.startsWith('/api/services/') && req.method === 'POST') {
    const rawBody = await readBody(req);
    let body = {};
    try { body = JSON.parse(rawBody || '{}'); } catch {}
    const entityId = String(body.entity_id || '');
    const [, , , domain, service] = url.pathname.split('/');
    const serviceCall = { path: url.pathname, domain, service, entityId, at: Date.now() };
    haState.serviceCalls.push(serviceCall);
    haState.allServiceCalls.push(serviceCall);
    if (haState.failEntities.has(entityId)) return json(500, { message: 'Injected HA service failure' });
    const entity = haEntities.get(entityId);
    if (entity && domain === 'light') {
      if (service === 'turn_on') entity.state = 'on';
      else if (service === 'turn_off') entity.state = 'off';
      else if (service === 'toggle') entity.state = entity.state === 'on' ? 'off' : 'on';
    }
    return json(200, []);
  }
  return json(404, { message: 'Not found' });
});
const haWss = new WebSocketServer({ server: haServer, path: '/api/websocket' });
haWss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'auth_required' }));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'auth') {
      haState.authenticated += 1;
      haState.sockets.add(ws);
      ws.send(JSON.stringify({ type: 'auth_ok' }));
    } else if (msg.type === 'subscribe_events') {
      ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: null }));
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
    } else if (msg.id !== undefined) {
      ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: null }));
    }
  });
  ws.on('close', () => haState.sockets.delete(ws));
});

function broadcastStateChange(entityId, oldState, newState) {
  const entity = haEntities.get(entityId);
  const now = new Date().toISOString();
  if (entity) entity.state = newState;
  const payload = JSON.stringify({
    type: 'event',
    event: {
      event_type: 'state_changed',
      data: {
        entity_id: entityId,
        old_state: { entity_id: entityId, state: oldState, attributes: {} },
        new_state: { entity_id: entityId, state: newState, attributes: entity?.attributes || {}, last_changed: now },
      },
    },
  });
  for (const socket of haState.sockets) {
    try { socket.send(payload); } catch {}
  }
}

// ===== Local no-auth SOCKS5 CONNECT proxy (for production HA traffic) =====
const proxyStats = { channels: 0 };
const proxyServer = net.createServer((client) => {
  let phase = 0;
  let buf = Buffer.alloc(0);
  client.on('error', () => {});
  client.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (phase === 0) {
      if (buf.length < 2) return;
      const n = buf[1];
      if (buf.length < 2 + n) return;
      client.write(Buffer.from([0x05, 0x00]));
      buf = buf.subarray(2 + n);
      phase = 1;
    }
    if (phase === 1) {
      if (buf.length < 5) return;
      const atyp = buf[3];
      let host = '';
      let offset = 0;
      if (atyp === 0x01) {
        if (buf.length < 10) return;
        host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
        offset = 8;
      } else if (atyp === 0x03) {
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        host = buf.subarray(5, 5 + len).toString();
        offset = 5 + len;
      } else {
        client.destroy();
        return;
      }
      const port = buf.readUInt16BE(offset);
      buf = buf.subarray(offset + 2);
      phase = 2;
      proxyStats.channels += 1;
      const socket = net.connect(port, host, () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        if (buf.length) socket.write(buf);
        client.pipe(socket);
        socket.pipe(client);
      });
      socket.on('error', () => client.destroy());
      client.on('error', () => socket.destroy());
    }
  });
});

function makeTimer(lightId, extra = {}) {
  return {
    id: `timer_${lightId.replace('.', '_')}`,
    lightId,
    lightName: lightId,
    room: 'Test',
    delayMinutes: 1,
    isEnabled: true,
    ...extra,
  };
}

function seedDataDir(prefix, entities, timers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const now = new Date().toISOString();
  const automations = entities.map((entityId, index) => ({
    id: `auto_final_${index}`,
    name: `Final review rule ${index}`,
    description: '',
    trigger: { type: 'light_on', entityId, entityName: entityId },
    conditions: [],
    actions: [{ type: 'turn_off', entityId, entityName: entityId }],
    enabled: true,
    createdAt: now,
    lastExecuted: null,
    lastResult: null,
    cooldownSeconds: 5,
    lastTimeKey: null,
  }));
  fs.writeFileSync(path.join(dir, 'automations.json'), JSON.stringify({ automations, schedules: [], overrides: [], history: [] }));
  fs.writeFileSync(path.join(dir, 'timers.json'), JSON.stringify(timers));
  fs.writeFileSync(path.join(dir, 'activity.json'), '[]');
  fs.writeFileSync(path.join(dir, 'energy.json'), '[]');
  return dir;
}

const backends = [];
async function startBackend(port, env, dataDir) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));
  const backend = { port, child, dataDir, logs: () => logs, stopped: false };
  backends.push(backend);
  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 25000) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) { healthy = true; break; }
    } catch {}
    await sleep(150);
  }
  backend.healthy = healthy;
  return backend;
}

async function stopBackend(backend) {
  if (!backend || backend.stopped) return;
  backend.stopped = true;
  if (backend.child.exitCode === null) {
    backend.child.kill();
    await new Promise((resolve) => {
      backend.child.once('exit', resolve);
      setTimeout(() => {
        try { backend.child.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
    });
  }
  try { fs.rmSync(backend.dataDir, { recursive: true, force: true }); } catch {}
}

let token;
async function api(port, route, options = {}) {
  const hasBody = options.body !== undefined;
  const headers = { ...(options.headers || {}) };
  if (options.token !== null) headers.Authorization = `Bearer ${options.token || token}`;
  if (hasBody) headers['Content-Type'] = 'application/json';
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: options.method || 'GET',
    headers,
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
}

async function auditEvents(port, origin = '') {
  const res = await api(port, '/api/security/audit/events?page=1&pageSize=100', {
    headers: origin ? { Origin: origin } : {},
  });
  return res.status === 200 ? res.body?.events || [] : [];
}

let testRedis;
async function main() {
  testRedis = await ensureTestRedis();
  token = makeToken();
  const haPort = await listen(haServer);
  const proxyPort = await listen(proxyServer);
  const normalPort = await freePort();
  const prodPort = await freePort();
  let releaseCrashUpdate;
  haState.crashUpdateGate = new Promise((resolve) => { releaseCrashUpdate = resolve; });
  const crashMarker = new Date().toISOString();
  const normalData = seedDataDir('nexa-final-normal-', ['light.norm', 'light.toggle_new', 'light.toggle_existing'], [
    makeTimer('light.rollback_timer'),
    makeTimer('light.crash_on', { triggeredAt: crashMarker }),
    makeTimer('light.crash_off', { triggeredAt: crashMarker }),
    makeTimer('light.crash_retry', { triggeredAt: crashMarker }),
    makeTimer('light.crash_update', { triggeredAt: crashMarker }),
    makeTimer('light.crash_fail_fetch', { triggeredAt: crashMarker }),
    makeTimer('light.crash_disabled', { triggeredAt: crashMarker, isEnabled: false }),
  ]);
  const prodData = seedDataDir('nexa-final-prod-', ['light.strict_toggle'], [
    makeTimer('light.strict_timer'),
  ]);

  const normal = await startBackend(normalPort, createIsolatedEnv({
    NODE_ENV: 'test',
    PORT: String(normalPort),
    DATA_DIR: normalData,
    CORS_ORIGINS: '',
    AUTH_ADMIN_EMAIL: ADMIN,
    JWT_SECRET: SECRET,
    JWT_EXPIRES_IN: '10m',
    HA_BASE_URL: `  HTTP://127.0.0.1:${haPort}///  `,
    WS_BASE_URL: undefined,
    HA_ACCESS_TOKEN: HA_TOKEN,
    SOCKS_PROXY_URL: '',
    REDIS_URL: testRedis.url,
    STORAGE_BACKEND: 'json',
    ALLOWED_LIGHT_ENTITIES: ALLOWED_LIGHTS,
    RATE_LIMIT_GLOBAL_MAX: '5000',
    RATE_LIMIT_SENSITIVE_MAX: '2000',
    RATE_LIMIT_LOGIN_MAX: '1000',
    RATE_LIMIT_WS_TICKET_MAX: '1000',
    RATE_LIMIT_REFRESH_MAX: '1000',
    RATE_LIMIT_MFA_MAX: '1000',
    RATE_LIMIT_MFA_MANAGE_MAX: '1000',
    AUDIT_API_RATE_LIMIT_MAX: '5000',
  }), normalData);

  const prod = await startBackend(prodPort, createProductionTestEnv({
    PORT: String(prodPort),
    DATA_DIR: prodData,
    CORS_ORIGINS: ALLOWED,
    AUTH_ADMIN_EMAIL: ADMIN,
    JWT_SECRET: SECRET,
    JWT_EXPIRES_IN: '10m',
    HA_BASE_URL: `  HTTP://127.0.0.1:${haPort}///  `,
    WS_BASE_URL: '',
    HA_ACCESS_TOKEN: HA_TOKEN,
    SOCKS_PROXY_URL: `socks5://127.0.0.1:${proxyPort}`,
    ALLOWED_LIGHT_ENTITIES: ALLOWED_LIGHTS,
    REDIS_URL: testRedis.url,
    STORAGE_BACKEND: '',
    DATABASE_URL: 'postgres://nexa_final:test-only-password@127.0.0.1:1/nexa',
    DATABASE_CONNECT_TIMEOUT_MS: '1000',
    DB_RETRY_INTERVAL_MS: '60000',
    DATABASE_SKIP_RLS_MIGRATION: 'true',
    DB_RETENTION_ENABLED: 'false',
    RATE_LIMIT_GLOBAL_MAX: '5000',
    RATE_LIMIT_SENSITIVE_MAX: '2000',
    RATE_LIMIT_ADMIN_MAX: '5000',
    AUDIT_API_RATE_LIMIT_MAX: '5000',
  }), prodData);

  check('normal backend starts with trimmed uppercase HA_BASE_URL and omitted WS_BASE_URL', normal.healthy, normal.logs().slice(-700));
  check('production backend starts isolated with unreachable database and local SOCKS proxy', prod.healthy, prod.logs().slice(-700));

  const start = Date.now();
  while (Date.now() - start < 10000 && haState.authenticated < 2) await sleep(100);
  check(
    'both backends derive WebSocket URL, connect through local proxy/direct, and authenticate',
    haState.authenticated >= 2 && proxyStats.channels > 0,
    `authenticated=${haState.authenticated} proxyChannels=${proxyStats.channels}`,
  );
  check(
    'all HA HTTP paths use the normalized base URL without whitespace or double slashes',
    haState.httpPaths.length > 0 && haState.httpPaths.every((p) => !p.includes('//') && p.startsWith('/api/')),
    JSON.stringify(haState.httpPaths.slice(0, 20)),
  );
  const connRes = await api(normalPort, '/api/ha/test-connection');
  check('normalized REST base reaches /api/auth successfully', connRes.status === 200 && connRes.body?.reachable === true, JSON.stringify(connRes.body));

  // ===== Timer crash recovery on startup =====
  console.log('\n===== Timer crash recovery =====');
  const recoveryDeadline = Date.now() + 8000;
  let recoveryTimers = [];
  while (Date.now() < recoveryDeadline) {
    const timersRes = await api(normalPort, '/api/timers');
    recoveryTimers = timersRes.body?.timers || [];
    const onTimer = recoveryTimers.find((t) => t.id === 'timer_light_crash_on');
    const offTimer = recoveryTimers.find((t) => t.id === 'timer_light_crash_off');
    if (onTimer?.triggeredAt === undefined && offTimer?.triggeredAt === undefined &&
        haState.serviceCalls.some((c) => c.entityId === 'light.crash_on' && c.service === 'turn_off')) {
      break;
    }
    await sleep(100);
  }
  const recoveredOnTimer = recoveryTimers.find((t) => t.id === 'timer_light_crash_on');
  const recoveredOffTimer = recoveryTimers.find((t) => t.id === 'timer_light_crash_off');
  check(
    'startup recovery retries interrupted auto-off and clears the trigger marker',
    recoveredOnTimer?.triggeredAt === undefined &&
      haState.allServiceCalls.some((c) => c.entityId === 'light.crash_on' && c.service === 'turn_off') &&
      haEntities.get('light.crash_on')?.state === 'off',
    JSON.stringify({ recoveredOnTimer, calls: haState.allServiceCalls, state: haEntities.get('light.crash_on') }),
  );
  check(
    'startup recovery clears the marker without an HA call when the light is already off',
    recoveredOffTimer?.triggeredAt === undefined &&
      !haState.allServiceCalls.some((c) => c.entityId === 'light.crash_off'),
    JSON.stringify({ recoveredOffTimer, calls: haState.allServiceCalls }),
  );

  const gateDeadline = Date.now() + 5000;
  while (!haState.crashUpdateRequested && Date.now() < gateDeadline) await sleep(50);
  check('recovery queried HA for the concurrently updated timer', haState.crashUpdateRequested);
  const updateTimerRes = await api(normalPort, '/api/timers', {
    method: 'POST',
    body: {
      id: 'timer_light_crash_update',
      lightId: 'light.crash_update',
      lightName: 'light.crash_update',
      room: 'Test',
      delayMinutes: 5,
      isEnabled: true,
    },
  });
  releaseCrashUpdate();
  await sleep(1200);
  const afterRecoveryTimers = (await api(normalPort, '/api/timers')).body?.timers || [];
  const updatedCrashTimer = afterRecoveryTimers.find((t) => t.id === 'timer_light_crash_update');
  const disabledCrashTimer = afterRecoveryTimers.find((t) => t.id === 'timer_light_crash_disabled');
  check(
    'newer timer update is preserved and not overwritten by recovery',
    updateTimerRes.status === 200 &&
      updatedCrashTimer?.delayMinutes === 5 &&
      updatedCrashTimer?.triggeredAt === undefined &&
      !haState.allServiceCalls.some((c) => c.entityId === 'light.crash_update'),
    JSON.stringify({ status: updateTimerRes.status, updatedCrashTimer, calls: haState.allServiceCalls }),
  );
  check(
    'disabled timer with a trigger marker is never recovered',
    disabledCrashTimer?.isEnabled === false &&
      disabledCrashTimer?.triggeredAt === crashMarker &&
      !haState.allServiceCalls.some((c) => c.entityId === 'light.crash_disabled'),
    JSON.stringify({ disabledCrashTimer, calls: haState.allServiceCalls }),
  );
  const crashOnCallsEarly = haState.allServiceCalls.filter((c) => c.entityId === 'light.crash_on' && c.service === 'turn_off');
  const earlyEvents = await auditEvents(normalPort);
  const crashOnSuccessEarly = earlyEvents.filter(
    (e) => e.eventType === 'timer.execution.success' && e.metadata?.timerId === 'timer_light_crash_on',
  );
  check(
    'WebSocket-triggered recovery does not execute a timer twice',
    crashOnCallsEarly.length === 1 &&
      crashOnSuccessEarly.length === 1 &&
      haState.authenticated >= 2 &&
      normal.logs().includes('Timer recovery retrying interrupted auto-off for timer_light_crash_on'),
    JSON.stringify({ calls: crashOnCallsEarly, successEvents: crashOnSuccessEarly.length, auth: haState.authenticated }),
  );

  // ===== Manual toggle: success and rollback =====
  console.log('\n===== Manual toggle persistence and rollback =====');
  haState.serviceCalls.length = 0;
  let res = await api(normalPort, '/api/ha/lights/light.norm/toggle', { method: 'POST' });
  let overridesRes = await api(normalPort, '/api/automations/overrides');
  const normOverride = (overridesRes.body?.overrides || []).find((o) => o.entityId === 'light.norm');
  check(
    'successful manual toggle changes HA and persists the automation override',
    res.status === 200 && res.body?.newState === 'on' && Boolean(normOverride) &&
      haState.serviceCalls.some((c) => c.entityId === 'light.norm' && c.service === 'turn_on'),
    `${res.status} ${JSON.stringify(res.body)}`,
  );

  haState.failEntities.add('light.toggle_new');
  haState.serviceCalls.length = 0;
  res = await api(normalPort, '/api/ha/lights/light.toggle_new/toggle', { method: 'POST' });
  overridesRes = await api(normalPort, '/api/automations/overrides');
  let events = await auditEvents(normalPort);
  const failedToggleEvent = events.find(
    (event) => event.eventType === 'device.light.control_failed' && event.resourceId === 'light.toggle_new',
  );
  check(
    'HA failure after pre-persisted toggle rolls back newly created override',
    res.status === 500 && res.body?.success === false &&
      haState.serviceCalls.some((c) => c.entityId === 'light.toggle_new') &&
      !(overridesRes.body?.overrides || []).some((o) => o.entityId === 'light.toggle_new') &&
      failedToggleEvent?.metadata?.reason === 'home_assistant_request_failed',
    `status=${res.status} overrides=${JSON.stringify(overridesRes.body?.overrides)} event=${JSON.stringify(failedToggleEvent)}`,
  );

  let r = await api(normalPort, '/api/automations/overrides', {
    method: 'POST',
    body: { entityId: 'light.toggle_existing', entityName: 'Toggle Existing', minutes: 30 },
  });
  const previousOverride = r.body?.override;
  haState.failEntities.add('light.toggle_existing');
  res = await api(normalPort, '/api/ha/lights/light.toggle_existing/toggle', { method: 'POST' });
  overridesRes = await api(normalPort, '/api/automations/overrides');
  const restoredOverride = (overridesRes.body?.overrides || []).find((o) => o.entityId === 'light.toggle_existing');
  check(
    'HA failure after pre-persisted toggle restores the previous exact override',
    Boolean(previousOverride) && res.status === 500 &&
      restoredOverride?.id === previousOverride.id &&
      restoredOverride?.until === previousOverride.until &&
      JSON.stringify(restoredOverride?.automationIds) === JSON.stringify(previousOverride.automationIds),
    `status=${res.status} before=${JSON.stringify(previousOverride)} after=${JSON.stringify(restoredOverride)}`,
  );

  // ===== Strict production persistence failure before HA action =====
  console.log('\n===== Strict production persistence failure =====');
  haState.serviceCalls.length = 0;
  res = await api(prodPort, '/api/ha/lights/light.strict_toggle/toggle', {
    method: 'POST',
    headers: { Origin: ALLOWED },
  });
  check(
    'strict persistence failure on toggle returns 503 and makes no HA service call',
    res.status === 503 && res.body?.success === false && res.body?.error === 'Persistent storage is unavailable' &&
      !haState.serviceCalls.some((c) => c.entityId === 'light.strict_toggle'),
    `status=${res.status} body=${JSON.stringify(res.body)} calls=${JSON.stringify(haState.serviceCalls)}`,
  );
  check(
    'toggle state fetch still reached HA through normalized URL and local SOCKS proxy',
    haState.httpPaths.some((p) => p === '/api/states/light.strict_toggle'),
    JSON.stringify(haState.httpPaths.slice(-10)),
  );

  // ===== Timers: arm both concurrently and wait one minute once =====
  console.log('\n===== Timer persistence before HA and rollback =====');
  haState.failEntities.add('light.rollback_timer');
  broadcastStateChange('light.rollback_timer', 'off', 'on');
  broadcastStateChange('light.strict_timer', 'off', 'on');
  await sleep(500);
  const strictServiceBase = haState.serviceCalls.filter((c) => c.entityId === 'light.strict_timer').length;
  const rollbackServiceBase = haState.serviceCalls.filter((c) => c.entityId === 'light.rollback_timer').length;
  check(
    'timers are armed without premature HA service calls',
    strictServiceBase === 0 && rollbackServiceBase === 0,
    `strict=${strictServiceBase} rollback=${rollbackServiceBase}`,
  );

  const waitStart = Date.now();
  let strictFailureEvent = null;
  let rollbackFailureEvent = null;
  while (Date.now() - waitStart < 75000) {
    const normalEvents = await auditEvents(normalPort);
    const prodEvents = await auditEvents(prodPort, ALLOWED);
    strictFailureEvent = prodEvents.find(
      (event) => event.eventType === 'timer.execution.failure' && event.metadata?.timerId === 'timer_light_strict_timer',
    );
    rollbackFailureEvent = normalEvents.find(
      (event) => event.eventType === 'timer.execution.failure' && event.metadata?.timerId === 'timer_light_rollback_timer',
    );
    if (strictFailureEvent && rollbackFailureEvent) break;
    await sleep(1000);
  }
  await sleep(500);

  const strictCalls = haState.serviceCalls.filter((c) => c.entityId === 'light.strict_timer');
  const rollbackCalls = haState.serviceCalls.filter((c) => c.entityId === 'light.rollback_timer');
  check(
    'strict timer persistence failure records failure without calling HA',
    Boolean(strictFailureEvent) &&
      strictFailureEvent.result === 'FAILURE' &&
      strictFailureEvent.reasonCode === 'persistence_unavailable' &&
      strictCalls.length === 0,
    `event=${JSON.stringify(strictFailureEvent)} calls=${JSON.stringify(strictCalls)}`,
  );
  check(
    'HA failure after pre-persisted timer update records failure once',
    Boolean(rollbackFailureEvent) &&
      rollbackFailureEvent.result === 'FAILURE' &&
      rollbackFailureEvent.reasonCode === 'home_assistant_request_failed' &&
      rollbackCalls.length === rollbackServiceBase + 1 &&
      rollbackCalls[rollbackCalls.length - 1]?.service === 'turn_off',
    `event=${JSON.stringify(rollbackFailureEvent)} calls=${JSON.stringify(rollbackCalls)}`,
  );

  const normalTimers = await api(normalPort, '/api/timers');
  const rollbackTimer = (normalTimers.body?.timers || []).find((t) => t.id === 'timer_light_rollback_timer');
  const prodTimers = await api(prodPort, '/api/timers', { headers: { Origin: ALLOWED } });
  const strictTimer = (prodTimers.body?.timers || []).find((t) => t.id === 'timer_light_strict_timer');
  check(
    'timer triggeredAt is rolled back after HA failure and unchanged after persistence failure',
    rollbackTimer?.isEnabled === true && rollbackTimer?.triggeredAt === undefined &&
      strictTimer?.isEnabled === true && strictTimer?.triggeredAt === undefined,
    JSON.stringify({ rollbackTimer, strictTimer }),
  );

  const normalEvents = await auditEvents(normalPort);
  const prodEvents = await auditEvents(prodPort, ALLOWED);
  check(
    'failed timer runs record no success audit events',
    !normalEvents.some((e) => e.eventType === 'timer.execution.success' && e.metadata?.timerId === 'timer_light_rollback_timer') &&
      !prodEvents.some((e) => e.eventType === 'timer.execution.success' && e.metadata?.timerId === 'timer_light_strict_timer'),
  );

  const finalTimers = (await api(normalPort, '/api/timers')).body?.timers || [];
  const retryTimer = finalTimers.find((t) => t.id === 'timer_light_crash_retry');
  const failFetchTimer = finalTimers.find((t) => t.id === 'timer_light_crash_fail_fetch');
  const retryCalls = haState.allServiceCalls.filter((c) => c.entityId === 'light.crash_retry' && c.service === 'turn_off');
  const failFetchCalls = haState.allServiceCalls.filter((c) => c.entityId === 'light.crash_fail_fetch');
  const retrySuccessEvents = normalEvents.filter(
    (e) => e.eventType === 'timer.execution.success' && e.metadata?.timerId === 'timer_light_crash_retry',
  );
  const unknownFailureEvent = normalEvents.find(
    (e) => e.eventType === 'timer.execution.failure' && e.metadata?.timerId === 'timer_light_crash_retry',
  );
  const fetchFailureEvent = normalEvents.find(
    (e) => e.eventType === 'timer.execution.failure' && e.metadata?.timerId === 'timer_light_crash_fail_fetch',
  );
  check(
    'unknown HA state leaves the marker, records recovery failure, and retries successfully',
    retryTimer?.triggeredAt === undefined &&
      retryCalls.length === 1 &&
      retrySuccessEvents.length === 1 &&
      unknownFailureEvent?.metadata?.reason === 'recovery_state_unverified' &&
      unknownFailureEvent?.metadata?.stage === 'recovery',
    JSON.stringify({ retryTimer, retryCalls, retrySuccessEvents, unknownFailureEvent }),
  );
  check(
    'HA state request failure records recovery failure and retries to a safe marker clear',
    failFetchTimer?.triggeredAt === undefined &&
      failFetchCalls.length === 0 &&
      (haState.stateRequestCounts.get('light.crash_fail_fetch') || 0) >= 2 &&
      fetchFailureEvent?.metadata?.reason === 'recovery_state_unavailable' &&
      fetchFailureEvent?.metadata?.stage === 'recovery',
    JSON.stringify({ failFetchTimer, failFetchCalls, requests: haState.stateRequestCounts.get('light.crash_fail_fetch'), fetchFailureEvent }),
  );
}

try {
  await main();
} catch (error) {
  failures += 1;
  console.log(`FAIL  unexpected test error -> ${error?.stack || error}`);
} finally {
  for (const backend of backends) {
    await stopBackend(backend);
  }
  try { haWss.close(); } catch {}
  try { haServer.close(); } catch {}
  try { proxyServer.close(); } catch {}
  if (testRedis) {
    try { await testRedis.stop(); } catch {}
  }
}

console.log(`\nFinal review fixes summary: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
