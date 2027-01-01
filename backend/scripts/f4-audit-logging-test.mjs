// F4 security audit logging tests: schedules, timers, manual overrides,
// deletions, AI proposal/confirmation/action execution, failures and rejection,
// access control, filtering, retention and secret privacy.
// Uses a fake Home Assistant, a mock AI provider, a disposable Redis and
// temporary data directories only.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { WebSocketServer, WebSocket } = require('ws');
const ioredisModule = require('ioredis');
const Redis = ioredisModule.Redis || ioredisModule.default || ioredisModule;

const TEST_SECRET = 'f4-test-only-jwt-secret-0123456789abcdef0123456789';
const TEST_EMAIL = 'admin@f4.test';
const OTHER_EMAIL = 'other@f4.test';
const FAKE_API_KEY = 'sk-f4-configured-secret-key-7c2e9a';
const PROVIDER_PATH_SECRET = 'PROVIDER_URL_SECRET_F4_9d2a';
const HA_ACCESS_TOKEN = 'mock-ha-token-f4-secret';
const PROMPT_MARKER = 'F4_PRIVATE_PROMPT_MARKER_77';
const HA_FAIL_SECRET = 'FAKE_HA_F4_FAILURE_MARKER';

const ALLOWED_CATEGORIES = [
  'auth',
  'session',
  'device',
  'automation',
  'schedule',
  'timer',
  'override',
  'ai',
  'activity',
  'security',
];
const ALLOWED_ACTOR_TYPES = ['admin', 'ai', 'automation', 'scheduler', 'system'];
const ALLOWED_RESULTS = ['SUCCESS', 'FAILURE', 'REJECTED'];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let passes = 0;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 500)}` : ''}`);
  }
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
  });
}

// ===== Fake Home Assistant =====

const haEntities = new Map([
  ['light.allowed', { entity_id: 'light.allowed', state: 'off', attributes: { friendly_name: 'Allowed Light', room: 'Test' } }],
  ['light.allowed_two', { entity_id: 'light.allowed_two', state: 'off', attributes: { friendly_name: 'Allowed Two', room: 'Test' } }],
  ['light.allowed_three', { entity_id: 'light.allowed_three', state: 'off', attributes: { friendly_name: 'Allowed Three', room: 'Test' } }],
  ['light.other', { entity_id: 'light.other', state: 'off', attributes: { friendly_name: 'Other Light', room: 'Test' } }],
  ['light.offline', { entity_id: 'light.offline', state: 'unavailable', attributes: { friendly_name: 'Offline Light', room: 'Test' } }],
  ['binary_sensor.hall_motion', { entity_id: 'binary_sensor.hall_motion', state: 'off', attributes: { friendly_name: 'Hall Motion' } }],
  ['sun.sun', { entity_id: 'sun.sun', state: 'above_horizon', attributes: {} }],
]);
const haState = { failEntities: new Set(['light.allowed_two']), serviceCalls: [], failStatesAfter: null };
const haSockets = new Set();
let haServer;
let haWss;
let haUrl;
let haWsUrl;

async function startFakeHa() {
  haServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/') return json(200, { message: 'API running.' });
    if (url.pathname === '/api/states' && req.method === 'GET') {
      if (haState.failStatesAfter !== null) {
        if (haState.failStatesAfter <= 0) {
          return json(500, { error: HA_FAIL_SECRET });
        }
        haState.failStatesAfter -= 1;
      }
      return json(200, [...haEntities.values()]);
    }
    if (url.pathname.startsWith('/api/states/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/states/'.length));
      const entity = haEntities.get(id);
      if (!entity) return json(404, { message: 'Entity not found' });
      return json(200, entity);
    }
    if (url.pathname.startsWith('/api/services/') && req.method === 'POST') {
      const rawBody = await readBody(req);
      let body = {};
      try { body = JSON.parse(rawBody || '{}'); } catch {}
      const entityId = String(body.entity_id || '');
      haState.serviceCalls.push({ path: url.pathname, entityId, at: Date.now() });
      if (haState.failEntities.has(entityId)) {
        return json(500, { error: HA_FAIL_SECRET });
      }
      const [, , , domain, service] = url.pathname.split('/');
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
  haWss = new WebSocketServer({ server: haServer, path: '/api/websocket' });
  haWss.on('connection', (ws) => {
    ws.send(JSON.stringify({ type: 'auth_required' }));
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'auth') {
          haSockets.add(ws);
          ws.send(JSON.stringify({ type: 'auth_ok' }));
        } else if (msg.type === 'subscribe_events') {
          ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: null }));
        }
      } catch {}
    });
    ws.on('close', () => haSockets.delete(ws));
  });
  const port = await listen(haServer);
  haUrl = `http://127.0.0.1:${port}`;
  haWsUrl = `ws://127.0.0.1:${port}/api/websocket`;
}

async function waitForHaSocket(timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (haSockets.size > 0) return true;
    await sleep(100);
  }
  return false;
}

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
        new_state: {
          entity_id: entityId,
          state: newState,
          attributes: entity?.attributes || {},
          last_changed: now,
        },
      },
    },
  });
  for (const socket of haSockets) {
    try { socket.send(payload); } catch {}
  }
}

// ===== Mock AI provider =====

let aiServer;
let aiUrl;
const aiSockets = new Set();

function startMockAi() {
  return new Promise((resolve) => {
    aiServer = http.createServer(async (req, res) => {
      const raw = await readBody(req);
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = String(messages.find((message) => message.role === 'system')?.content || '');
      const user = [...messages].reverse().find((message) => message.role === 'user');
      const command = String(user?.content || '');
      const hasToolMessage = messages.some((message) => message.role === 'tool');
      const writeJson = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const assistantPayload = (message) => writeJson(200, { choices: [{ message }] });
      const toolCall = (entityIds, action = 'on', extra = {}) => assistantPayload({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_f4',
            type: 'function',
            function: {
              name: 'control_lights',
              arguments: JSON.stringify({ entity_ids: entityIds, action, ...extra }),
            },
          },
        ],
      });
      const arbitraryToolCall = (name) => assistantPayload({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_f4_unknown',
            type: 'function',
            function: { name, arguments: '{}' },
          },
        ],
      });

      if (system.includes('Convert a smart home request into one NEXA automation')) {
        if (command.includes('f4-reject')) {
          return assistantPayload({
            role: 'assistant',
            content: JSON.stringify({
              name: 'F4 Rejected Preview',
              description: 'Generated by the F4 mock provider',
              trigger: { type: 'time', time: '23:59' },
              conditions: [],
              actions: [{ type: 'turn_on', entityId: 'light.other' }],
              cooldownSeconds: 0,
            }),
          });
        }
        return assistantPayload({
          role: 'assistant',
          content: JSON.stringify({ error: 'not clear enough' }),
        });
      }

      if (hasToolMessage) {
        return assistantPayload({ role: 'assistant', content: 'F4 action completed.' });
      }
      if (command === 'f4-proposal-allfail') return toolCall(['light.allowed_two', 'light.allowed_three']);
      if (command.startsWith('f4-proposal-fail')) return toolCall(['light.allowed_two', 'light.allowed']);
      if (command.startsWith('f4-proposal')) return toolCall(['light.allowed', 'light.allowed_three']);
      if (command === 'f4-tool-too-many') return toolCall(Array.from({ length: 21 }, () => 'light.allowed'));
      if (command === 'f4-tool-unknown-action') return toolCall(['light.allowed'], 'explode');
      if (command === 'f4-tool-bad-brightness') return toolCall(['light.allowed'], 'set_brightness', { brightness: 150 });
      if (command === 'f4-tool-unknown-tool') return arbitraryToolCall('delete_everything');
      if (command === 'f4-direct-on') return toolCall(['light.allowed']);
      if (command === 'f4-direct-fail') return toolCall(['light.allowed_two']);
      if (command === 'f4-direct-reject') return toolCall(['light.other']);
      return assistantPayload({ role: 'assistant', content: 'Assistant reply.' });
    });
    aiServer.on('connection', (socket) => {
      aiSockets.add(socket);
      socket.on('close', () => aiSockets.delete(socket));
    });
    listen(aiServer).then((port) => {
      aiUrl = `http://127.0.0.1:${port}/${PROVIDER_PATH_SECRET}`;
      resolve();
    });
  });
}

// ===== Backend process helpers =====

const backends = [];
let testRedis;

function makeToken(email = TEST_EMAIL) {
  return jwt.sign(
    { sub: email, email, jti: randomUUID() },
    TEST_SECRET,
    { algorithm: 'HS256', expiresIn: '10m' },
  );
}

async function startBackend(envOverrides = {}, options = {}) {
  if (options.flush !== false) await testRedis.flush();
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f4-'));
  if (options.seedAutomations) {
    fs.writeFileSync(path.join(dataDir, 'automations.json'), JSON.stringify(options.seedAutomations, null, 2), 'utf8');
  }
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env: {
      ...createIsolatedEnv(),
      NODE_ENV: 'test',
      PORT: String(port),
      DATA_DIR: dataDir,
      CORS_ORIGINS: '',
      AUTH_ADMIN_EMAIL: TEST_EMAIL,
      JWT_SECRET: TEST_SECRET,
      JWT_EXPIRES_IN: '10m',
      HA_BASE_URL: haUrl,
      WS_BASE_URL: haWsUrl,
      HA_ACCESS_TOKEN,
      SOCKS_PROXY_URL: '',
      AI_PROVIDER: 'openai',
      AI_API_KEY: FAKE_API_KEY,
      AI_MODEL: 'mock-model',
      AI_BASE_URL: aiUrl,
      BYTEPLUS_API_KEY: '',
      BYTEPLUS_MODEL: '',
      BYTEPLUS_BASE_URL: '',
      REDIS_URL: testRedis.url,
      ALLOWED_LIGHT_ENTITIES: 'light.allowed,light.allowed_two,light.allowed_three',
      RATE_LIMIT_GLOBAL_MAX: '5000',
      RATE_LIMIT_SENSITIVE_MAX: '2000',
      RATE_LIMIT_LOGIN_MAX: '1000',
      RATE_LIMIT_WS_TICKET_MAX: '1000',
      RATE_LIMIT_REFRESH_MAX: '1000',
      RATE_LIMIT_MFA_MAX: '1000',
      RATE_LIMIT_MFA_MANAGE_MAX: '1000',
      AUDIT_API_RATE_LIMIT_MAX: '5000',
      ...envOverrides,
    },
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
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        healthy = true;
        break;
      }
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

async function api(backend, route, options = {}) {
  const hasBody = options.body !== undefined;
  const headers = { ...(options.headers || {}) };
  if (options.token !== null) headers.Authorization = `Bearer ${options.token || makeToken()}`;
  if (hasBody) headers['Content-Type'] = 'application/json';
  const response = await fetch(`http://127.0.0.1:${backend.port}${route}`, {
    method: options.method || 'GET',
    headers,
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body, headers: response.headers };
}

async function auditEvents(backend, token, query = '', page = 1, pageSize = 100) {
  const qs = `?page=${page}&pageSize=${pageSize}${query ? `&${query}` : ''}`;
  return api(backend, `/api/security/audit/events${qs}`, { token });
}

async function allEvents(backend, token, query = '') {
  const out = [];
  for (let page = 1; page <= 50; page += 1) {
    const response = await auditEvents(backend, token, query, page, 100);
    if (response.status !== 200) return out;
    out.push(...(response.body?.events || []));
    const totalPages = response.body?.totalPages || 1;
    if (page >= totalPages || !(response.body?.events || []).length) break;
  }
  return out;
}

function eventOf(events, eventType) {
  return events.find((event) => event.eventType === eventType);
}

function eventById(events, eventType, resourceId) {
  return events.find((event) => event.eventType === eventType && event.resourceId === resourceId);
}

const frontendWsClients = new Set();

async function openFrontendWs(backend, token) {
  const ticketResponse = await api(backend, '/api/auth/ws-ticket', { method: 'POST', token });
  const ticket = ticketResponse.body?.ticket;
  const messages = [];
  if (ticketResponse.status !== 200 || typeof ticket !== 'string' || !ticket) {
    return { ws: null, messages };
  }
  const ws = new WebSocket(`ws://127.0.0.1:${backend.port}/ws?ticket=${encodeURIComponent(ticket)}`);
  frontendWsClients.add(ws);
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch {}
  });
  ws.on('close', () => frontendWsClients.delete(ws));
  ws.on('error', () => {});
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    ws.once('open', () => { clearTimeout(timer); resolve(); });
    ws.once('error', () => { clearTimeout(timer); resolve(); });
  });
  return { ws, messages };
}

async function waitForEvent(backend, token, predicate, timeoutMs = 15000) {
  const start = Date.now();
  let events = [];
  while (Date.now() - start < timeoutMs) {
    events = await allEvents(backend, token);
    const event = events.find(predicate);
    if (event) return { event, events };
    await sleep(400);
  }
  events = await allEvents(backend, token);
  return { event: null, events };
}

function hasControlChars(value) {
  return Array.from(String(value)).some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
  });
}

async function main() {
  testRedis = await ensureTestRedis();
  await startFakeHa();
  await startMockAi();

  const expiredOverride = {
    id: 'override_expired_seed',
    entityId: 'light.allowed',
    entityName: 'Allowed Light',
    automationIds: ['auto_seed'],
    until: new Date(Date.now() - 60_000).toISOString(),
    createdAt: new Date(Date.now() - 120_000).toISOString(),
  };

  const backend = await startBackend(
    {},
    {
      seedAutomations: { automations: [], schedules: [], overrides: [expiredOverride], history: [] },
    },
  );
  check('F4 backend starts with fake HA, mock AI and seeded override', backend.healthy, backend.logs().slice(-500));
  if (!backend.healthy) return;
  const haConnected = await waitForHaSocket();
  check('backend connected to fake Home Assistant WebSocket', haConnected, backend.logs().slice(-300));

  const token = makeToken();
  const nonAdminToken = makeToken(OTHER_EMAIL);

  console.log('\n===== A. Audit API access control =====');
  let r = await auditEvents(backend, null);
  check('audit events without token -> 401', r.status === 401, `status=${r.status}`);
  r = await auditEvents(backend, nonAdminToken);
  check('audit events with non-admin token -> 403', r.status === 403, `status=${r.status}`);
  r = await api(backend, '/api/security/audit/alerts', { token: null });
  check('audit alerts without token -> 401', r.status === 401, `status=${r.status}`);
  r = await api(backend, '/api/security/audit/alerts/summary', { token: null });
  check('audit alert summary without token -> 401', r.status === 401, `status=${r.status}`);

  r = await auditEvents(backend, token);
  check('audit events with admin token -> 200', r.status === 200 && Array.isArray(r.body?.events), `status=${r.status}`);
  check('audit events response has Cache-Control no-store', String(r.headers.get('cache-control') || '').includes('no-store'), r.headers.get('cache-control'));

  console.log('\n===== B. Override expiration and duplicate prevention =====');
  r = await api(backend, '/api/automations/overrides', { token });
  check('seeded expired override pruned on list -> 200', r.status === 200 && !(r.body?.overrides || []).some((o) => o.id === expiredOverride.id), JSON.stringify(r.body));
  await api(backend, '/api/automations/overrides', { token });
  const expired = await waitForEvent(backend, token, (event) => event.eventType === 'override.expired', 5000);
  const expiredEvents = expired.events.filter((event) => event.eventType === 'override.expired');
  check('override.expired recorded exactly once', expiredEvents.length === 1 && expiredEvents[0].resourceId === expiredOverride.id, `count=${expiredEvents.length}`);
  check(
    'override.expired fields are sanitized and system actor',
    expiredEvents[0]?.category === 'override' &&
      expiredEvents[0]?.actorType === 'system' &&
      expiredEvents[0]?.result === 'SUCCESS' &&
      expiredEvents[0]?.metadata?.entityId === 'light.allowed',
    JSON.stringify(expiredEvents[0]),
  );

  console.log('\n===== C. Schedules CRUD and rejection =====');
  r = await api(backend, '/api/schedules', {
    method: 'POST',
    token,
    body: { name: 'F4 Schedule', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1, 2, 3], enabled: true },
  });
  const scheduleId = r.body?.schedule?.id || '';
  const scheduleRequestId = r.headers.get('x-request-id') || '';
  check('schedule created -> 200', r.status === 200 && Boolean(scheduleId), JSON.stringify(r.body).slice(0, 300));
  let events = await allEvents(backend, token);
  let ev = eventById(events, 'schedule.created', scheduleId);
  check(
    'schedule.created audit has category, admin actor, entity and request correlation',
    Boolean(ev) &&
      ev.category === 'schedule' &&
      ev.actorType === 'admin' &&
      ev.actor === TEST_EMAIL &&
      ev.result === 'SUCCESS' &&
      ev.metadata?.entityId === 'light.allowed' &&
      ev.requestId === scheduleRequestId &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(ev.timestamp),
    JSON.stringify(ev),
  );

  r = await api(backend, '/api/schedules', {
    method: 'POST',
    token,
    body: { id: scheduleId, name: 'F4 Schedule Updated', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:16', days: [1], enabled: true },
  });
  check('schedule updated -> 200', r.status === 200);
  r = await api(backend, `/api/schedules/${scheduleId}/enable`, { method: 'POST', token, body: { enabled: false } });
  check('schedule disabled -> 200', r.status === 200);
  r = await api(backend, `/api/schedules/${scheduleId}/enable`, { method: 'POST', token, body: { enabled: true } });
  check('schedule enabled -> 200', r.status === 200);
  r = await api(backend, `/api/schedules/${scheduleId}`, { method: 'DELETE', token });
  check('schedule deleted -> 200', r.status === 200);
  events = await allEvents(backend, token);
  check(
    'schedule.updated, disabled, enabled and deleted recorded',
    Boolean(eventById(events, 'schedule.updated', scheduleId)) &&
      Boolean(eventById(events, 'schedule.disabled', scheduleId)) &&
      Boolean(eventById(events, 'schedule.enabled', scheduleId)) &&
      Boolean(eventById(events, 'schedule.deleted', scheduleId)),
  );

  r = await api(backend, '/api/schedules', {
    method: 'POST',
    token,
    body: { name: 'F4 Rejected Schedule', lightId: 'light.other', lightName: 'Other Light', action: 'on', time: '03:15', days: [1], enabled: true },
  });
  check('non-allowlisted schedule creation -> 400', r.status === 400, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = eventOf(events, 'schedule.rejected');
  check(
    'schedule.rejected recorded as REJECTED with reason code',
    Boolean(ev) &&
      ev.result === 'REJECTED' &&
      ev.reasonCode === 'entity_not_allowlisted' &&
      ev.metadata?.entityId === 'light.other' &&
      ev.actorType === 'admin',
    JSON.stringify(ev),
  );

  console.log('\n===== D. Schedule execution success and failure =====');
  // Start near the beginning of a minute so the next 15 s scheduler tick still
  // falls inside the current HH:MM.
  let now = new Date();
  if (now.getSeconds() > 35) {
    await sleep((61 - now.getSeconds()) * 1000);
    now = new Date();
  }
  const localTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const days = Array.from(new Set([now.getDay(), (now.getDay() + 1) % 7]));
  r = await api(backend, '/api/schedules', {
    method: 'POST',
    token,
    body: { name: 'F4 Exec Success', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: localTime, days, enabled: true },
  });
  const successScheduleId = r.body?.schedule?.id || '';
  r = await api(backend, '/api/schedules', {
    method: 'POST',
    token,
    body: { name: 'F4 Exec Failure', lightId: 'light.allowed_two', lightName: 'Allowed Two', action: 'on', time: localTime, days, enabled: true },
  });
  const failureScheduleId = r.body?.schedule?.id || '';
  check('execution test schedules created', Boolean(successScheduleId && failureScheduleId));
  const schedWait = await waitForEvent(
    backend,
    token,
    (event) =>
      event.eventType === 'schedule.execution.success' &&
      event.metadata?.scheduleId === successScheduleId,
    22000,
  );
  check(
    'successful schedule execution recorded with scheduler actor and target entity',
    Boolean(schedWait.event) &&
      schedWait.event.category === 'schedule' &&
      schedWait.event.actorType === 'scheduler' &&
      schedWait.event.result === 'SUCCESS' &&
      schedWait.event.resourceId === 'light.allowed',
    JSON.stringify(schedWait.event),
  );
  const failSchedWait = await waitForEvent(
    backend,
    token,
    (event) =>
      event.eventType === 'schedule.execution.failure' &&
      event.metadata?.scheduleId === failureScheduleId,
    10000,
  );
  check(
    'failed schedule execution recorded with failure outcome and reason code',
    Boolean(failSchedWait.event) &&
      failSchedWait.event.actorType === 'scheduler' &&
      failSchedWait.event.result === 'FAILURE' &&
      failSchedWait.event.reasonCode === 'home_assistant_request_failed' &&
      failSchedWait.event.resourceId === 'light.allowed_two',
    JSON.stringify(failSchedWait.event),
  );
  const successForFailedSchedule = failSchedWait.events.filter(
    (event) =>
      event.eventType === 'schedule.execution.success' &&
      event.metadata?.scheduleId === failureScheduleId,
  );
  check('no success event recorded for failed schedule execution', successForFailedSchedule.length === 0);

  // Remove the execution schedules so later ticks do not repeat them.
  await api(backend, `/api/schedules/${successScheduleId}`, { method: 'DELETE', token });
  await api(backend, `/api/schedules/${failureScheduleId}`, { method: 'DELETE', token });

  console.log('\n===== E. Timers CRUD, cancellation and execution =====');
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed', lightName: 'Allowed Light', delayMinutes: 1, isEnabled: true },
  });
  const timerId = r.body?.timer?.id || '';
  check('timer created -> 200', r.status === 200 && Boolean(timerId), JSON.stringify(r.body));
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { id: timerId, lightId: 'light.allowed', lightName: 'Allowed Light', delayMinutes: 1, isEnabled: true },
  });
  check('timer updated -> 200', r.status === 200);
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed_two', lightName: 'Allowed Two', delayMinutes: 1, isEnabled: true },
  });
  const failTimerId = r.body?.timer?.id || '';
  check('second timer created for failure path', r.status === 200 && Boolean(failTimerId));

  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed_three', lightName: 'Allowed Three', delayMinutes: 5, isEnabled: true },
  });
  const cancelTimerId = r.body?.timer?.id || '';
  r = await api(backend, `/api/timers/${cancelTimerId}`, { method: 'DELETE', token });
  check('timer cancelled -> 200', r.status === 200);
  events = await allEvents(backend, token);
  check(
    'timer.created and timer.updated recorded',
    Boolean(eventById(events, 'timer.created', timerId)) &&
      Boolean(eventById(events, 'timer.updated', timerId)),
  );
  ev = eventById(events, 'timer.cancelled', cancelTimerId);
  check(
    'timer.cancelled recorded with admin actor and target entity',
    Boolean(ev) &&
      ev.category === 'timer' &&
      ev.actorType === 'admin' &&
      ev.result === 'SUCCESS' &&
      ev.metadata?.entityId === 'light.allowed_three',
    JSON.stringify(ev),
  );

  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.other', lightName: 'Other Light', delayMinutes: 1, isEnabled: true },
  });
  check('non-allowlisted timer creation -> 400', r.status === 400, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = eventOf(events, 'timer.rejected');
  check(
    'timer.rejected recorded as REJECTED with reason code',
    Boolean(ev) && ev.result === 'REJECTED' && ev.reasonCode === 'entity_not_allowlisted' && ev.metadata?.entityId === 'light.other',
    JSON.stringify(ev),
  );

  // Unrelated state changes on a non-allowlisted light must not create timer
  // rejection events when no timer targets that entity.
  broadcastStateChange('light.other', 'off', 'on');
  broadcastStateChange('light.other', 'on', 'off');
  await sleep(400);
  events = await allEvents(backend, token);
  check(
    'unrelated non-allowlisted light changes generate no timer rejection',
    events.filter((event) => event.eventType === 'timer.execution.rejected').length === 0,
    JSON.stringify(events.filter((event) => event.eventType === 'timer.execution.rejected')),
  );

  // Regression timers armed on light.allowed_three, then deleted, updated and
  // disabled before expiry. None of them may execute.
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed_three', lightName: 'Allowed Three', delayMinutes: 1, isEnabled: true },
  });
  const deletedArmedTimerId = r.body?.timer?.id || '';
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed_three', lightName: 'Allowed Three', delayMinutes: 1, isEnabled: true },
  });
  const updatedArmedTimerId = r.body?.timer?.id || '';
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { lightId: 'light.allowed_three', lightName: 'Allowed Three', delayMinutes: 1, isEnabled: true },
  });
  const disabledArmedTimerId = r.body?.timer?.id || '';
  check(
    'armed cancellation timers created',
    Boolean(deletedArmedTimerId && updatedArmedTimerId && disabledArmedTimerId),
    JSON.stringify({ deletedArmedTimerId, updatedArmedTimerId, disabledArmedTimerId }),
  );

  const frontendWs = await openFrontendWs(backend, token);
  check(
    'frontend WebSocket connected for timer event checks',
    Boolean(frontendWs.ws) && frontendWs.ws.readyState === WebSocket.OPEN,
  );

  // Arm all three timers on light.allowed_three, then cancel/change them.
  broadcastStateChange('light.allowed_three', 'off', 'on');
  await sleep(1000);
  r = await api(backend, `/api/timers/${deletedArmedTimerId}`, { method: 'DELETE', token });
  check('armed timer deleted before expiry -> 200', r.status === 200, `status=${r.status}`);
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { id: updatedArmedTimerId, lightId: 'light.allowed_three', lightName: 'Allowed Three Updated', delayMinutes: 5, isEnabled: true },
  });
  check('armed timer updated before expiry -> 200', r.status === 200, `status=${r.status}`);
  r = await api(backend, '/api/timers', {
    method: 'POST',
    token,
    body: { id: disabledArmedTimerId, lightId: 'light.allowed_three', lightName: 'Allowed Three', delayMinutes: 1, isEnabled: false },
  });
  check('armed timer disabled before expiry -> 200', r.status === 200, `status=${r.status}`);

  // Trigger the real timers and send repeated light-on events to check that
  // duplicate timeouts are not created. Timer callbacks run after one minute;
  // other checks run while waiting.
  const timerTriggeredAt = Date.now();
  broadcastStateChange('light.allowed', 'off', 'on');
  await sleep(100);
  broadcastStateChange('light.allowed', 'off', 'on');
  await sleep(100);
  broadcastStateChange('light.allowed', 'off', 'on');
  broadcastStateChange('light.allowed_two', 'off', 'on');

  console.log('\n===== F. Automations and manual overrides =====');
  r = await api(backend, '/api/automations', {
    method: 'POST',
    token,
    body: {
      name: 'F4 Override Automation',
      description: 'Targets allowed light for override tests',
      trigger: { type: 'sunset' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.allowed', entityName: 'Allowed Light' }],
      cooldownSeconds: 0,
      enabled: true,
    },
  });
  const automationId = r.body?.automation?.id || r.body?.rule?.id || '';
  check('override test automation created', r.status === 200 && Boolean(automationId), JSON.stringify(r.body).slice(0, 300));

  r = await api(backend, '/api/automations/overrides', {
    method: 'POST',
    token,
    body: { entityId: 'light.allowed', entityName: 'Allowed Light', minutes: 30 },
  });
  const overrideId = r.body?.override?.id || '';
  check('manual override created -> 200', r.status === 200 && Boolean(overrideId), JSON.stringify(r.body));
  r = await api(backend, '/api/automations/overrides', {
    method: 'POST',
    token,
    body: { entityId: 'light.allowed', entityName: 'Allowed Light', minutes: 30 },
  });
  check('manual override updated -> 200', r.status === 200 && r.body?.override?.id === overrideId);

  events = await allEvents(backend, token);
  ev = eventById(events, 'override.created', overrideId);
  check(
    'override.created recorded with admin actor and target entity',
    Boolean(ev) &&
      ev.category === 'override' &&
      ev.actorType === 'admin' &&
      ev.result === 'SUCCESS' &&
      ev.metadata?.entityId === 'light.allowed',
    JSON.stringify(ev),
  );
  check('override.updated recorded for the same override', Boolean(eventById(events, 'override.updated', overrideId)));

  r = await api(backend, `/api/automations/overrides/${overrideId}`, { method: 'DELETE', token });
  check('manual override deleted -> 200', r.status === 200);
  events = await allEvents(backend, token);
  ev = eventById(events, 'override.deleted', overrideId);
  check(
    'override.deleted recorded',
    Boolean(ev) && ev.actorType === 'admin' && ev.result === 'SUCCESS' && ev.metadata?.entityId === 'light.allowed',
    JSON.stringify(ev),
  );

  r = await api(backend, '/api/automations/overrides', {
    method: 'POST',
    token,
    body: { entityId: 'light.other', entityName: 'Other Light', minutes: 30 },
  });
  check('non-allowlisted override creation -> 400', r.status === 400, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = eventOf(events, 'override.rejected');
  check(
    'override.rejected recorded as REJECTED with reason code',
    Boolean(ev) && ev.result === 'REJECTED' && ev.reasonCode === 'entity_not_allowlisted' && ev.metadata?.entityId === 'light.other',
    JSON.stringify(ev),
  );

  // Manual light control creates an override for the automation target.
  r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST', token });
  check('manual light toggle with automation target -> 200', r.status === 200, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = events.find(
    (event) =>
      event.eventType === 'override.created' &&
      event.metadata?.entityId === 'light.allowed' &&
      event.metadata?.source === 'manual_toggle',
  );
  check(
    'manual toggle automatic override creation recorded',
    Boolean(ev) && ev.actorType === 'admin' && ev.result === 'SUCCESS',
    JSON.stringify(ev),
  );
  r = await api(backend, '/api/automations/overrides', { token });
  const activeOverride = (r.body?.overrides || []).find((override) => override.entityId === 'light.allowed');
  if (activeOverride) {
    await api(backend, `/api/automations/overrides/${activeOverride.id}`, { method: 'DELETE', token });
  }

  console.log('\n===== G. AI proposal creation, confirmation and direct execution =====');
  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: `f4-proposal ${PROMPT_MARKER}` }] },
  });
  const proposalToken = r.body?.token || '';
  check(
    'AI multi-light proposal created -> 200 with token',
    r.status === 200 && r.body?.success === true && r.body?.proposals?.length === 2 && typeof proposalToken === 'string',
    JSON.stringify(r.body).slice(0, 400),
  );
  events = await allEvents(backend, token);
  ev = eventOf(events, 'ai.proposal.created');
  check(
    'ai.proposal.created recorded with AI actor and target metadata',
    Boolean(ev) &&
      ev.category === 'ai' &&
      ev.actorType === 'ai' &&
      ev.actor === TEST_EMAIL &&
      ev.result === 'SUCCESS' &&
      ev.metadata?.targetCount === 2 &&
      String(ev.metadata?.targets || '').includes('light.allowed') &&
      String(ev.metadata?.targets || '').includes('light.allowed_three'),
    JSON.stringify(ev),
  );

  r = await api(backend, '/api/ai/actions/execute', {
    method: 'POST',
    token,
    body: { token: proposalToken },
  });
  const confirmSuccessRequestId = r.headers.get('x-request-id') || '';
  check(
    'AI proposal confirmation with all actions successful reports success true and counts',
    r.status === 200 &&
      r.body?.success === true &&
      r.body?.partialFailure === false &&
      r.body?.failedCount === 0 &&
      r.body?.successfulCount === 2 &&
      r.body?.rolledBack === false &&
      r.body?.results?.length === 2 &&
      r.body.results.every((result) => result.ok === true),
    JSON.stringify(r.body).slice(0, 400),
  );
  events = await allEvents(backend, token);
  ev = events.find(
    (event) => event.eventType === 'ai.proposal.confirmed' && event.requestId === confirmSuccessRequestId,
  );
  check(
    'ai.proposal.confirmed recorded with SUCCESS after actions execute',
    Boolean(ev) &&
      ev.actorType === 'ai' &&
      ev.result === 'SUCCESS' &&
      ev.metadata?.targetCount === 2 &&
      ev.reasonCode === undefined,
    JSON.stringify(ev),
  );
  const confirmedExecuted = events.filter(
    (event) =>
      event.eventType === 'ai.action.executed' &&
      event.metadata?.source === 'confirmation',
  );
  check(
    'confirmation recorded one ai.action.executed event per action (no duplicates)',
    confirmedExecuted.length === 2 &&
      confirmedExecuted.some((event) => event.resourceId === 'light.allowed') &&
      confirmedExecuted.some((event) => event.resourceId === 'light.allowed_three') &&
      confirmedExecuted.every((event) => event.actorType === 'ai' && event.result === 'SUCCESS'),
    `count=${confirmedExecuted.length} ${JSON.stringify(confirmedExecuted)}`,
  );

  r = await api(backend, '/api/ai/actions/execute', {
    method: 'POST',
    token,
    body: { token: 'prop_unknown_f4_token' },
  });
  const rejectedConfirmRequestId = r.headers.get('x-request-id') || '';
  check('unknown AI confirmation token -> 400', r.status === 400, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = events.find(
    (event) => event.eventType === 'ai.proposal.rejected' && event.requestId === rejectedConfirmRequestId,
  );
  check(
    'ai.proposal.rejected recorded as REJECTED with safe reason',
    Boolean(ev) && ev.result === 'REJECTED' && ev.reasonCode === 'proposal_unknown' && ev.actorType === 'ai',
    JSON.stringify(ev),
  );
  check(
    'rejected confirmation never records ai.proposal.confirmed',
    events.filter(
      (event) => event.eventType === 'ai.proposal.confirmed' && event.requestId === rejectedConfirmRequestId,
    ).length === 0,
  );

  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-proposal-fail' }] },
  });
  const failProposalToken = r.body?.token || '';
  check('AI proposal for failure confirmation created -> 200', r.status === 200 && typeof failProposalToken === 'string' && failProposalToken.length > 0, JSON.stringify(r.body).slice(0, 300));
  r = await api(backend, '/api/ai/actions/execute', {
    method: 'POST',
    token,
    body: { token: failProposalToken },
  });
  const confirmFailRequestId = r.headers.get('x-request-id') || '';
  check(
    'AI confirmation with one failed HA action returns success false and partialFailure true',
    r.status === 200 &&
      r.body?.success === false &&
      r.body?.partialFailure === true &&
      r.body?.failedCount === 1 &&
      r.body?.successfulCount === 1 &&
      r.body?.rolledBack === false &&
      typeof r.body?.message === 'string' &&
      r.body.message.includes('not automatically rolled back') &&
      r.body?.results?.length === 2 &&
      r.body.results.some((result) => result.ok === false) &&
      r.body.results.some((result) => result.ok === true),
    JSON.stringify(r.body).slice(0, 500),
  );
  events = await allEvents(backend, token);
  const failedConfirm = events.find(
    (event) => event.eventType === 'ai.proposal.confirmed' && event.requestId === confirmFailRequestId,
  );
  check(
    'failed AI confirmation records ai.proposal.confirmed as FAILURE, not SUCCESS',
    Boolean(failedConfirm) &&
      failedConfirm.result === 'FAILURE' &&
      failedConfirm.reasonCode === 'action_failed' &&
      failedConfirm.metadata?.failedCount === 1,
    JSON.stringify(failedConfirm),
  );
  check(
    'failed AI confirmation keeps action-level failure and success events',
    events.some(
      (event) =>
        event.eventType === 'ai.action.failed' &&
        event.resourceId === 'light.allowed_two' &&
        event.metadata?.source === 'confirmation',
    ) &&
      events.some(
        (event) =>
          event.eventType === 'ai.action.executed' &&
          event.resourceId === 'light.allowed' &&
          event.metadata?.source === 'confirmation',
      ),
  );

  haState.failEntities.add('light.allowed_three');
  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-proposal-allfail' }] },
  });
  const allFailProposalToken = r.body?.token || '';
  r = await api(backend, '/api/ai/actions/execute', {
    method: 'POST',
    token,
    body: { token: allFailProposalToken },
  });
  haState.failEntities.delete('light.allowed_three');
  const confirmAllFailRequestId = r.headers.get('x-request-id') || '';
  check(
    'AI confirmation with all actions failed returns success false and no partialFailure',
    r.status === 200 &&
      r.body?.success === false &&
      r.body?.partialFailure === false &&
      r.body?.failedCount === 2 &&
      r.body?.successfulCount === 0 &&
      r.body?.rolledBack === false &&
      r.body?.results?.length === 2 &&
      r.body.results.every((result) => result.ok === false),
    JSON.stringify(r.body).slice(0, 500),
  );
  events = await allEvents(backend, token);
  const allFailConfirm = events.find(
    (event) => event.eventType === 'ai.proposal.confirmed' && event.requestId === confirmAllFailRequestId,
  );
  check(
    'all-failed AI confirmation records FAILURE with failedCount 2',
    Boolean(allFailConfirm) &&
      allFailConfirm.result === 'FAILURE' &&
      allFailConfirm.reasonCode === 'action_failed' &&
      allFailConfirm.metadata?.failedCount === 2 &&
      allFailConfirm.metadata?.successfulCount === 0,
    JSON.stringify(allFailConfirm),
  );

  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-direct-on' }] },
  });
  check('direct single-light AI action succeeds -> 200', r.status === 200 && r.body?.success === true, JSON.stringify(r.body).slice(0, 300));
  events = await allEvents(backend, token);
  ev = events.find(
    (event) =>
      event.eventType === 'ai.action.executed' &&
      event.metadata?.source === 'direct' &&
      event.resourceId === 'light.allowed',
  );
  check(
    'direct AI action execution recorded with AI actor',
    Boolean(ev) && ev.actorType === 'ai' && ev.actor === TEST_EMAIL && ev.result === 'SUCCESS',
    JSON.stringify(ev),
  );

  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-direct-fail' }] },
  });
  events = await allEvents(backend, token);
  ev = events.find(
    (event) =>
      event.eventType === 'ai.action.failed' &&
      event.resourceId === 'light.allowed_two' &&
      event.metadata?.source === 'direct',
  );
  check(
    'failed HA service call during direct AI action recorded as FAILURE',
    Boolean(ev) &&
      ev.actorType === 'ai' &&
      ev.result === 'FAILURE' &&
      ev.reasonCode === 'home_assistant_request_failed',
    JSON.stringify(ev),
  );
  check(
    'no ai.action.executed recorded for failed direct action',
    events.filter((event) => event.eventType === 'ai.action.executed' && event.resourceId === 'light.allowed_two').length === 0,
  );

  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-direct-reject' }] },
  });
  events = await allEvents(backend, token);
  ev = events.find(
    (event) =>
      event.eventType === 'ai.action.rejected' &&
      event.resourceId === 'light.other' &&
      event.metadata?.stage === 'validation',
  );
  check(
    'non-allowlisted AI light request recorded as REJECTED',
    Boolean(ev) &&
      ev.actorType === 'ai' &&
      ev.result === 'REJECTED' &&
      ev.reasonCode === 'entity_not_allowlisted',
    JSON.stringify(ev),
  );
  check(
    'rejected AI light request made no HA service call',
    !haState.serviceCalls.some((call) => call.entityId === 'light.other'),
  );

  for (const [command, reason] of [
    ['f4-tool-too-many', 'invalid_target_count'],
    ['f4-tool-unknown-action', 'invalid_action'],
    ['f4-tool-bad-brightness', 'invalid_brightness'],
    ['f4-tool-unknown-tool', 'unknown_tool'],
  ]) {
    r = await api(backend, '/api/ai/chat', {
      method: 'POST',
      token,
      body: { messages: [{ role: 'user', content: command }] },
    });
    const reqId = r.headers.get('x-request-id') || '';
    events = await allEvents(backend, token);
    const matches = events.filter(
      (event) =>
        event.eventType === 'ai.action.rejected' &&
        event.requestId === reqId &&
        event.reasonCode === reason &&
        event.metadata?.reason === reason &&
        event.metadata?.stage === 'tool',
    );
    check(
      `AI tool rejection recorded once for ${reason}`,
      r.status === 200 && matches.length === 1 && matches[0].result === 'REJECTED' && matches[0].actorType === 'ai',
      `status=${r.status} matches=${JSON.stringify(matches)}`,
    );
  }

  haState.failStatesAfter = 1;
  r = await api(backend, '/api/ai/chat', {
    method: 'POST',
    token,
    body: { messages: [{ role: 'user', content: 'f4-direct-on' }] },
  });
  haState.failStatesAfter = null;
  const fetchFailureRequestId = r.headers.get('x-request-id') || '';
  events = await allEvents(backend, token);
  const fetchFailures = events.filter(
    (event) =>
      event.eventType === 'ai.action.failed' &&
      event.requestId === fetchFailureRequestId &&
      event.reasonCode === 'home_assistant_unavailable' &&
      event.metadata?.stage === 'validation',
  );
  check(
    'HA state-fetch failure during AI target validation recorded once',
    r.status === 200 &&
      fetchFailures.length === 1 &&
      fetchFailures[0].result === 'FAILURE' &&
      fetchFailures[0].actorType === 'ai',
    `status=${r.status} matches=${JSON.stringify(fetchFailures)}`,
  );
  check(
    'state-fetch validation failure records no AI action execution',
    events.filter(
      (event) => event.eventType === 'ai.action.executed' && event.requestId === fetchFailureRequestId,
    ).length === 0,
  );

  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    token,
    body: { description: 'f4-reject automation preview' },
  });
  check('AI automation preview targeting non-allowlisted light -> 422', r.status === 422, `status=${r.status}`);
  events = await allEvents(backend, token);
  ev = eventOf(events, 'automation.rejected');
  check(
    'automation.rejected recorded for AI preview allowlist rejection',
    Boolean(ev) &&
      ev.category === 'automation' &&
      ev.actorType === 'ai' &&
      ev.result === 'REJECTED' &&
      ev.resourceId === 'light.other' &&
      ev.reasonCode === 'entity_not_allowlisted',
    JSON.stringify(ev),
  );

  console.log('\n===== H. History deletions =====');
  r = await api(backend, '/api/automations/history', { method: 'DELETE', token });
  check('automation history cleared -> 200', r.status === 200);
  r = await api(backend, '/api/activity', { method: 'DELETE', token });
  check('activity history cleared -> 200', r.status === 200);
  events = await allEvents(backend, token);
  ev = eventOf(events, 'automation.history.cleared');
  check(
    'automation.history.cleared recorded',
    Boolean(ev) && ev.category === 'automation' && ev.actorType === 'admin' && ev.result === 'SUCCESS',
    JSON.stringify(ev),
  );
  ev = eventOf(events, 'activity.cleared');
  check(
    'activity.cleared recorded',
    Boolean(ev) && ev.category === 'activity' && ev.actorType === 'admin' && ev.result === 'SUCCESS',
    JSON.stringify(ev),
  );

  console.log('\n===== I. Timer execution success and failure =====');
  const preExecutionAllowedTurnOffCount = haState.serviceCalls.filter(
    (call) => call.entityId === 'light.allowed' && call.path.endsWith('/light/turn_off'),
  ).length;
  const remainingTimerWait = Math.max(1000, timerTriggeredAt + 68_000 - Date.now());
  const timerSuccessWait = await waitForEvent(
    backend,
    token,
    (event) =>
      event.eventType === 'timer.execution.success' &&
      event.metadata?.timerId === timerId,
    remainingTimerWait,
  );
  check(
    'timer execution success recorded after HA call succeeds',
    Boolean(timerSuccessWait.event) &&
      timerSuccessWait.event.category === 'timer' &&
      timerSuccessWait.event.actorType === 'scheduler' &&
      timerSuccessWait.event.result === 'SUCCESS' &&
      timerSuccessWait.event.resourceId === 'light.allowed',
    JSON.stringify(timerSuccessWait.event),
  );
  const timerFailureWait = await waitForEvent(
    backend,
    token,
    (event) =>
      event.eventType === 'timer.execution.failure' &&
      event.metadata?.timerId === failTimerId,
    10000,
  );
  check(
    'timer execution failure recorded after HA call fails',
    Boolean(timerFailureWait.event) &&
      timerFailureWait.event.actorType === 'scheduler' &&
      timerFailureWait.event.result === 'FAILURE' &&
      timerFailureWait.event.reasonCode === 'home_assistant_request_failed' &&
      timerFailureWait.event.resourceId === 'light.allowed_two',
    JSON.stringify(timerFailureWait.event),
  );
  check(
    'no timer.execution.success recorded for failed timer entity',
    timerFailureWait.events.filter(
      (event) =>
        event.eventType === 'timer.execution.success' &&
        event.resourceId === 'light.allowed_two',
    ).length === 0,
  );

  // Wait for any late duplicate timeout callbacks or WebSocket frames.
  await sleep(800);
  events = await allEvents(backend, token);
  const allowedOffTurnOffCallsAfterI = haState.serviceCalls.filter(
    (call) => call.entityId === 'light.allowed' && call.path.endsWith('/light/turn_off'),
  ).length;
  const allowedOffTurnOffCallsDuringWait = allowedOffTurnOffCallsAfterI - preExecutionAllowedTurnOffCount;
  const successEventsForTimer = events.filter(
    (event) => event.eventType === 'timer.execution.success' && event.metadata?.timerId === timerId,
  );
  check(
    'multiple light-on events arm only one timeout',
    allowedOffTurnOffCallsDuringWait === 1 && successEventsForTimer.length === 1,
    `deltaCalls=${allowedOffTurnOffCallsDuringWait} events=${successEventsForTimer.length}`,
  );

  const autoOffResponse = await api(backend, '/api/activity?limit=500', { token });
  const autoOffActivities = (autoOffResponse.body?.events || []).filter(
    (event) => typeof event.description === 'string' && event.description.startsWith('Auto-off timer:'),
  );
  check(
    'successful timer records activity only after HA success',
    autoOffActivities.some((event) => event.entityId === 'light.allowed' && event.type === 'light_off') &&
      !autoOffActivities.some((event) => event.entityId === 'light.allowed_two'),
    JSON.stringify(autoOffActivities),
  );

  const timerWsEvents = frontendWs.messages.filter((message) => message.type === 'timer_triggered');
  check(
    'timer_triggered broadcast only after successful timer execution',
    timerWsEvents.some((message) => message.timerId === timerId && message.lightId === 'light.allowed') &&
      !timerWsEvents.some((message) => message.timerId === failTimerId),
    JSON.stringify(timerWsEvents),
  );

  const allowedThreeTimerIds = new Set([deletedArmedTimerId, updatedArmedTimerId, disabledArmedTimerId]);
  const allowedThreeTurnOffCalls = haState.serviceCalls.filter(
    (call) => call.entityId === 'light.allowed_three' && call.path.endsWith('/light/turn_off'),
  );
  const cancelledTimerAuditIds = new Set(
    events
      .filter(
        (event) =>
          (event.eventType === 'timer.execution.success' || event.eventType === 'timer.execution.failure') &&
          allowedThreeTimerIds.has(event.metadata?.timerId),
      )
      .map((event) => event.metadata?.timerId),
  );
  const cancelledTimerWsIds = new Set(
    timerWsEvents.map((message) => message.timerId).filter((id) => allowedThreeTimerIds.has(id)),
  );
  check(
    'armed timer deleted before expiry makes no HA call',
    allowedThreeTurnOffCalls.length === 0,
    JSON.stringify(allowedThreeTurnOffCalls),
  );
  check(
    'deleted armed timer has no execution audit or WebSocket event',
    !cancelledTimerAuditIds.has(deletedArmedTimerId) && !cancelledTimerWsIds.has(deletedArmedTimerId),
  );
  check(
    'updated armed timer old timeout does not execute',
    !cancelledTimerAuditIds.has(updatedArmedTimerId) && !cancelledTimerWsIds.has(updatedArmedTimerId),
  );
  check(
    'disabled armed timer does not execute',
    !cancelledTimerAuditIds.has(disabledArmedTimerId) && !cancelledTimerWsIds.has(disabledArmedTimerId),
  );

  for (const id of allowedThreeTimerIds) {
    await api(backend, `/api/timers/${id}`, { method: 'DELETE', token });
  }
  try { frontendWs.ws?.close(); } catch {}

  console.log('\n===== J. Audit fields, filtering, privacy and log safety =====');
  events = await allEvents(backend, token);
  check(
    'all audit events have required F4 fields',
    events.length > 0 &&
      events.every(
        (event) =>
          typeof event.id === 'string' &&
          event.id.length > 0 &&
          /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.timestamp) &&
          typeof event.eventType === 'string' &&
          ALLOWED_CATEGORIES.includes(event.category) &&
          typeof event.severity === 'string' &&
          typeof event.requestId === 'string' &&
          ALLOWED_ACTOR_TYPES.includes(event.actorType) &&
          typeof event.action === 'string' &&
          ALLOWED_RESULTS.includes(event.result) &&
          event.metadata &&
          typeof event.metadata === 'object',
      ),
    JSON.stringify(events[0]),
  );
  check(
    'all audit event IDs are unique',
    new Set(events.map((event) => event.id)).size === events.length,
  );
  check(
    'F4 events carry outcome, actor type and safe reason code where expected',
    events.some((event) => event.eventType === 'schedule.rejected' && event.result === 'REJECTED' && event.reasonCode === 'entity_not_allowlisted') &&
      events.some((event) => event.eventType === 'timer.execution.success' && event.actorType === 'scheduler') &&
      events.some((event) => event.eventType === 'ai.action.executed' && event.actorType === 'ai') &&
      events.some((event) => event.eventType === 'override.expired' && event.actorType === 'system'),
  );

  r = await auditEvents(backend, token, 'category=schedule&actorType=admin&result=SUCCESS');
  check(
    'audit filter by category + actorType + result works',
    r.status === 200 &&
      r.body.events.length >= 4 &&
      r.body.events.every(
        (event) => event.category === 'schedule' && event.actorType === 'admin' && event.result === 'SUCCESS',
      ),
    JSON.stringify(r.body).slice(0, 400),
  );
  r = await auditEvents(backend, token, 'category=ai&actorType=ai&result=REJECTED');
  check(
    'audit filter for rejected AI events works',
    r.status === 200 &&
      r.body.events.length >= 2 &&
      r.body.events.every((event) => event.category === 'ai' && event.actorType === 'ai' && event.result === 'REJECTED'),
    JSON.stringify(r.body).slice(0, 400),
  );
  r = await auditEvents(backend, token, 'result=REJECTED');
  check(
    'audit filter by result=REJECTED works',
    r.status === 200 && r.body.events.length >= 4 && r.body.events.every((event) => event.result === 'REJECTED'),
  );
  for (const [label, query] of [
    ['invalid category', 'category=unknown'],
    ['invalid actorType', 'actorType=robot'],
    ['invalid result', 'result=MAYBE'],
    ['unknown query parameter', 'foo=bar'],
  ]) {
    r = await auditEvents(backend, token, query);
    check(`audit events ${label} -> 400`, r.status === 400 && r.body?.success === false, `${r.status} ${JSON.stringify(r.body)}`);
  }

  const auditJson = JSON.stringify(events);
  const sensitiveValues = [
    TEST_SECRET,
    FAKE_API_KEY,
    PROVIDER_PATH_SECRET,
    HA_ACCESS_TOKEN,
    HA_FAIL_SECRET,
    PROMPT_MARKER,
    token,
    proposalToken,
    'prop_unknown_f4_token',
  ].filter(Boolean);
  check(
    'audit records contain no secrets, tokens, provider URL or raw AI prompt',
    sensitiveValues.every((value) => !auditJson.includes(value)),
    sensitiveValues.filter((value) => auditJson.includes(value)).join(','),
  );
  check('audit records contain no Bearer credentials', !/Bearer\s+[A-Za-z0-9._-]+/.test(auditJson));
  check(
    'audit records contain no control characters (log injection safe)',
    events.every((event) => {
      const walk = (value) => {
        if (typeof value === 'string') return !hasControlChars(value);
        if (Array.isArray(value)) return value.every(walk);
        if (value && typeof value === 'object') return Object.entries(value).every(([key, item]) => walk(key) && walk(item));
        return true;
      };
      return walk(event);
    }),
  );
  const logText = backend.logs();
  check(
    'backend logs contain no JWT secret, API key or HA token',
    !logText.includes(TEST_SECRET) && !logText.includes(FAKE_API_KEY) && !logText.includes(HA_ACCESS_TOKEN),
    [TEST_SECRET, FAKE_API_KEY, HA_ACCESS_TOKEN].filter((value) => logText.includes(value)).join(','),
  );

  await stopBackend(backend);

  console.log('\n===== K. Retention limits and malformed record handling =====');
  const bounded = await startBackend({ AUDIT_MAX_EVENTS: '10', AUDIT_RETENTION_DAYS: '1' });
  check('bounded F4 backend starts', bounded.healthy, bounded.logs().slice(-500));
  if (bounded.healthy) {
    const boundedToken = makeToken();
    for (let i = 0; i < 12; i += 1) {
      await api(bounded, '/api/schedules', {
        method: 'POST',
        token: boundedToken,
        body: { name: `Bounded Schedule ${i}`, lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
      });
    }
    r = await auditEvents(bounded, boundedToken);
    check(
      'audit event count stays within configured retention limit',
      r.status === 200 && r.body.total <= 10 && r.body.total >= 8,
      `total=${r.body?.total}`,
    );
    const redis = new Redis(testRedis.url);
    const zcard = await redis.zcard('nexa:sec:audit:events');
    check('Redis audit index stays bounded', zcard <= 10, `zcard=${zcard}`);
    const keys = await redis.keys('nexa:sec:audit:event:*');
    const ttl = keys[0] ? await redis.pttl(keys[0]) : -1;
    check('audit events have a bounded TTL', ttl > 0 && ttl <= 24 * 3600_000 + 5000, `ttl=${ttl}`);
    check('ten audit event keys exist for malformed record tests', keys.length === 10, `keys=${keys.length}`);

    if (keys.length >= 10) {
      const nowIso = new Date().toISOString();
      const validBase = {
        timestamp: nowIso,
        severity: 'INFO',
        requestId: 'req_f4_malformed',
        action: 'schedule.create',
        result: 'SUCCESS',
        metadata: {},
      };
      const oldId = keys[8].slice(keys[8].lastIndexOf(':') + 1);
      const malformedPayloads = [
        // Missing eventType
        JSON.stringify({ ...validBase, id: 'mal_missing_event_type' }),
        // Numeric eventType
        JSON.stringify({ ...validBase, id: 'mal_numeric_event_type', eventType: 123 }),
        // Missing id
        JSON.stringify({ ...validBase, eventType: 'schedule.created' }),
        // Numeric id
        JSON.stringify({ ...validBase, id: 456, eventType: 'schedule.created' }),
        // Null required values
        JSON.stringify({ id: null, timestamp: null, eventType: null, severity: null, requestId: null, action: null, result: null, metadata: null }),
        // Incorrect actor, result, category and actorType types
        JSON.stringify({ ...validBase, id: 'mal_bad_actor_result_category', eventType: 'schedule.created', actor: 123, result: 7, category: false, actorType: 1 }),
        // Malformed optional fields
        JSON.stringify({ ...validBase, id: 'mal_bad_optional_fields', eventType: 'schedule.created', category: 'schedule', actorType: 'admin', resourceId: {}, sessionId: [], clientIp: null, reasonCode: 42, actor: [] }),
        // Malformed metadata value
        JSON.stringify({ ...validBase, id: 'mal_nested_metadata', eventType: 'schedule.created', metadata: { nested: { bad: true } } }),
      ];
      for (let i = 0; i < malformedPayloads.length; i += 1) {
        await redis.set(keys[i], malformedPayloads[i]);
      }
      const legacyRecord = JSON.stringify({
        id: oldId,
        timestamp: nowIso,
        eventType: 'schedule.created',
        severity: 'INFO',
        requestId: 'req_f4_legacy',
        actor: 'admin@f4.test',
        action: 'schedule.create',
        result: 'SUCCESS',
        metadata: { entityId: 'light.allowed' },
      });
      await redis.set(keys[8], legacyRecord);

      r = await auditEvents(bounded, boundedToken);
      check(
        'audit endpoint handles valid JSON malformed records safely -> 200',
        r.status === 200 && Array.isArray(r.body?.events) && r.body.events.length === 2,
        `status=${r.status} body=${JSON.stringify(r.body).slice(0, 500)}`,
      );
      const malformedIds = [
        'mal_missing_event_type',
        'mal_numeric_event_type',
        'mal_bad_actor_result_category',
        'mal_bad_optional_fields',
        'mal_nested_metadata',
      ];
      check(
        'all malformed stored records are skipped',
        r.status === 200 &&
          r.body.events.every(
            (event) =>
              typeof event.id === 'string' &&
              event.id.length > 0 &&
              typeof event.eventType === 'string' &&
              typeof event.result === 'string' &&
              typeof event.category === 'string' &&
              typeof event.actorType === 'string' &&
              typeof event.metadata === 'object',
          ) &&
          !JSON.stringify(r.body.events).includes('mal_') &&
          !JSON.stringify(r.body.events).includes('"id":456') &&
          !r.body.events.some((event) => malformedIds.includes(event.id)),
        JSON.stringify(r.body).slice(0, 500),
      );
      const legacy = r.body.events.find((event) => event.requestId === 'req_f4_legacy');
      check(
        'legitimate older record without category/actorType remains readable',
        Boolean(legacy) &&
          legacy.id === oldId &&
          legacy.category === 'schedule' &&
          legacy.actorType === 'admin' &&
          legacy.actor === 'admin@f4.test',
        JSON.stringify(legacy),
      );
      r = await auditEvents(bounded, boundedToken, 'category=schedule&actorType=admin&result=SUCCESS');
      check(
        'filters work safely alongside malformed stored records',
        r.status === 200 && r.body.events.length === 2 && r.body.events.every((event) => event.category === 'schedule' && event.actorType === 'admin'),
        `status=${r.status} body=${JSON.stringify(r.body).slice(0, 300)}`,
      );

      await redis.set(keys[9], '{not valid json');
      r = await auditEvents(bounded, boundedToken);
      check(
        'invalid JSON stored audit record is skipped safely',
        r.status === 200 && Array.isArray(r.body?.events) && r.body.events.length === 1,
        `status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`,
      );
    }
    redis.disconnect();
  }
  await stopBackend(bounded);

  console.log('\n===== L. Audit storage failure handling =====');
  const closedPort = await freePort();
  const down = await startBackend(
    { REDIS_URL: `redis://127.0.0.1:${closedPort}` },
    { flush: false },
  );
  check('backend starts with unreachable Redis (audit fallback path)', down.healthy, down.logs().slice(-500));
  if (down.healthy) {
    const downToken = makeToken();
    r = await api(down, '/api/schedules', {
      method: 'POST',
      token: downToken,
      body: { name: 'F4 Down', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    check('protected operation fails closed with 503 while Redis is unavailable', r.status === 503, `status=${r.status}`);
    await sleep(500);
    const downLogs = down.logs();
    check(
      'audit storage failure fallback is logged without changing the security outcome',
      downLogs.includes('security.store.failure') || downLogs.includes('audit_fallback'),
    );
  }
  await stopBackend(down);

  console.log('\n===== M. Audit write failure, fallback logs, bounded queue and retry =====');
  const auditFail = await startBackend({
    AUDIT_KEY_PREFIX: 'nexa:f4audit',
    AUDIT_RETRY_BASE_DELAY_MS: '20',
    AUDIT_RETRY_MAX_DELAY_MS: '40',
    AUDIT_RETRY_MAX_ATTEMPTS: '8',
  });
  check('audit-failure backend starts', auditFail.healthy, auditFail.logs().slice(-500));
  if (auditFail.healthy) {
    const auditFailToken = makeToken();
    const failureRedis = new Redis(testRedis.url);
    await failureRedis.set('nexa:f4audit:events', 'wrong-type');
    r = await api(auditFail, '/api/schedules', {
      method: 'POST',
      token: auditFailToken,
      body: { name: 'F4 Audit Write Failure', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    const failedAuditScheduleId = r.body?.schedule?.id || '';
    const fallbackSecrets = [
      TEST_SECRET,
      FAKE_API_KEY,
      PROVIDER_PATH_SECRET,
      HA_ACCESS_TOKEN,
      HA_FAIL_SECRET,
      PROMPT_MARKER,
      auditFailToken,
    ];
    check(
      'allowed operation succeeds when audit write fails',
      r.status === 200 && Boolean(failedAuditScheduleId),
      `status=${r.status} body=${JSON.stringify(r.body).slice(0, 200)}`,
    );

    // Force all eight retry attempts to fail.
    let exhaustedLogged = false;
    const exhaustStart = Date.now();
    while (Date.now() - exhaustStart < 8000) {
      if (auditFail.logs().includes('audit_pending_retry_exhausted')) {
        exhaustedLogged = true;
        break;
      }
      await sleep(100);
    }
    check(
      'all eight audit retry attempts fail and exhaustion is logged',
      exhaustedLogged,
      auditFail.logs().slice(-700),
    );
    await sleep(150);
    let auditFailLogs = auditFail.logs();
    check(
      'audit write failure emits sanitized fallback line',
      auditFailLogs.includes('"logKind":"audit_fallback"') && auditFailLogs.includes('"eventType":"schedule.created"'),
      auditFailLogs.slice(-500),
    );
    check(
      'fallback log lines contain no secrets or tokens',
      fallbackSecrets.every((value) => !auditFailLogs.includes(value)) && !/Bearer\s+[A-Za-z0-9._-]+/.test(auditFailLogs),
      fallbackSecrets.filter((value) => auditFailLogs.includes(value)).join(','),
    );

    // Fix the store without restarting or emitting a security-store-ready event.
    // The periodic retry after exhaustion must persist the queued event.
    await failureRedis.del('nexa:f4audit:events');
    let recoveredAfterExhaustion = null;
    const exhaustionRecoveryStart = Date.now();
    while (Date.now() - exhaustionRecoveryStart < 5000) {
      const attempt = await auditEvents(auditFail, auditFailToken);
      const found = (attempt.body?.events || []).some(
        (event) => event.eventType === 'schedule.created' && event.resourceId === failedAuditScheduleId,
      );
      if (attempt.status === 200 && found) {
        recoveredAfterExhaustion = attempt.body;
        break;
      }
      await sleep(100);
    }
    check(
      'pending audit events recover after all eight retries fail without ready event',
      Boolean(recoveredAfterExhaustion),
      JSON.stringify(recoveredAfterExhaustion).slice(0, 300),
    );

    // Queue limit stress: fail writes again and queue 205 operations.
    await failureRedis.set('nexa:f4audit:events', 'wrong-type');
    const queuedScheduleIds = [];
    for (let i = 0; i < 205; i += 1) {
      r = await api(auditFail, '/api/schedules', {
        method: 'POST',
        token: auditFailToken,
        body: { name: `F4 Queue ${i}`, lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
      });
      if (r.status === 200 && r.body?.schedule?.id) queuedScheduleIds.push(r.body.schedule.id);
    }
    check('205 operations queued while audit writes fail', queuedScheduleIds.length === 205, `count=${queuedScheduleIds.length}`);

    await failureRedis.del('nexa:f4audit:events');
    let recovered = null;
    const recoveryStart = Date.now();
    while (Date.now() - recoveryStart < 25000) {
      const attempt = await auditEvents(auditFail, auditFailToken);
      if (attempt.status === 200 && attempt.body?.total === 200) {
        recovered = attempt.body;
        break;
      }
      await sleep(300);
    }
    check(
      'bounded retry flushes newest 200 queued events after recovery',
      Boolean(recovered) && recovered.total === 200,
      JSON.stringify(recovered).slice(0, 200),
    );
    const recoveredEvents = await allEvents(auditFail, auditFailToken);
    const firstFiveIds = new Set(queuedScheduleIds.slice(0, 5));
    const newestId = queuedScheduleIds[queuedScheduleIds.length - 1];
    check(
      'bounded queue retains newest events and drops oldest',
      recoveredEvents.length === 200 &&
        recoveredEvents.every((event) => !firstFiveIds.has(event.resourceId)) &&
        recoveredEvents.some((event) => event.resourceId === newestId),
      `length=${recoveredEvents.length}`,
    );
    const recoveredScheduleEvents = recoveredEvents.filter((event) => event.eventType === 'schedule.created');
    const recoveredScheduleResourceIds = recoveredScheduleEvents.map((event) => event.resourceId);
    check(
      'recovered events are unique and not duplicated',
      new Set(recoveredEvents.map((event) => event.id)).size === recoveredEvents.length &&
        new Set(recoveredScheduleResourceIds).size === recoveredScheduleResourceIds.length &&
        recoveredScheduleEvents.length >= 195,
      `scheduleCount=${recoveredScheduleEvents.length}`,
    );
    auditFailLogs = auditFail.logs();
    check(
      'fallback logs contain no secrets after queue stress',
      fallbackSecrets.every((value) => !auditFailLogs.includes(value)) && !/Bearer\s+[A-Za-z0-9._-]+/.test(auditFailLogs),
      fallbackSecrets.filter((value) => auditFailLogs.includes(value)).join(','),
    );
    failureRedis.disconnect();
  }
  await stopBackend(auditFail);

  console.log('\n===== N. Audit retry recovery triggered by a successful new write =====');
  const auditTrigger = await startBackend({
    AUDIT_KEY_PREFIX: 'nexa:f4trigger',
    AUDIT_RETRY_BASE_DELAY_MS: '5000',
    AUDIT_RETRY_MAX_DELAY_MS: '5000',
    AUDIT_RETRY_MAX_ATTEMPTS: '8',
  });
  check('audit-trigger backend starts', auditTrigger.healthy, auditTrigger.logs().slice(-500));
  if (auditTrigger.healthy) {
    const triggerToken = makeToken();
    const triggerRedis = new Redis(testRedis.url);
    await triggerRedis.set('nexa:f4trigger:events', 'wrong-type');
    r = await api(auditTrigger, '/api/schedules', {
      method: 'POST',
      token: triggerToken,
      body: { name: 'F4 Trigger Old', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    const pendingOldId = r.body?.schedule?.id || '';
    check('failed audit write queues old event', r.status === 200 && Boolean(pendingOldId), `status=${r.status}`);
    await sleep(250);
    // Store is fixed without restarting or a ready event. The scheduled retry
    // is still about 5 seconds away.
    await triggerRedis.del('nexa:f4trigger:events');
    r = await api(auditTrigger, '/api/schedules', {
      method: 'POST',
      token: triggerToken,
      body: { name: 'F4 Trigger New', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:16', days: [1], enabled: true },
    });
    const newScheduleId = r.body?.schedule?.id || '';
    check('new operation succeeds and writes audit after store fix', r.status === 200 && Boolean(newScheduleId), `status=${r.status}`);
    let resolvedByNewWrite = null;
    const triggerStart = Date.now();
    while (Date.now() - triggerStart < 3000) {
      const attempt = await auditEvents(auditTrigger, triggerToken);
      const foundEvents = attempt.body?.events || [];
      const hasOld = foundEvents.some((event) => event.eventType === 'schedule.created' && event.resourceId === pendingOldId);
      const hasNew = foundEvents.some((event) => event.eventType === 'schedule.created' && event.resourceId === newScheduleId);
      if (attempt.status === 200 && hasOld && hasNew) {
        resolvedByNewWrite = attempt.body;
        break;
      }
      await sleep(100);
    }
    check(
      'successful new audit write triggers pending queue recovery',
      Boolean(resolvedByNewWrite),
      JSON.stringify(resolvedByNewWrite).slice(0, 300),
    );
    const triggerEvents = await allEvents(auditTrigger, triggerToken);
    const oldCount = triggerEvents.filter(
      (event) => event.eventType === 'schedule.created' && event.resourceId === pendingOldId,
    ).length;
    const newCount = triggerEvents.filter(
      (event) => event.eventType === 'schedule.created' && event.resourceId === newScheduleId,
    ).length;
    check(
      'successful-write recovery stores no duplicate audit events',
      oldCount === 1 && newCount === 1 && new Set(triggerEvents.map((event) => event.id)).size === triggerEvents.length,
      `old=${oldCount} new=${newCount} total=${triggerEvents.length}`,
    );
    triggerRedis.disconnect();
  }
  await stopBackend(auditTrigger);

  console.log('\n===== O. Pending audit events exceeding max retry age are logged =====');
  const auditAge = await startBackend({
    AUDIT_KEY_PREFIX: 'nexa:f4age',
    AUDIT_PENDING_MAX_AGE_MS: '150',
    AUDIT_RETRY_BASE_DELAY_MS: '300',
    AUDIT_RETRY_MAX_DELAY_MS: '300',
    AUDIT_RETRY_MAX_ATTEMPTS: '8',
  });
  check('audit-age backend starts', auditAge.healthy, auditAge.logs().slice(-500));
  if (auditAge.healthy) {
    const ageToken = makeToken();
    const ageRedis = new Redis(testRedis.url);
    await ageRedis.set('nexa:f4age:events', 'wrong-type');
    r = await api(auditAge, '/api/schedules', {
      method: 'POST',
      token: ageToken,
      body: { name: 'F4 Age Old', lightId: 'light.allowed', lightName: 'Allowed Light', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    const ageOldId = r.body?.schedule?.id || '';
    let ageExpiredLogged = false;
    const ageStart = Date.now();
    while (Date.now() - ageStart < 3000) {
      const logs = auditAge.logs();
      if (logs.includes('pending_retry_age_exceeded') && logs.includes(ageOldId)) {
        ageExpiredLogged = true;
        break;
      }
      await sleep(100);
    }
    check(
      'pending audit events exceeding max retry age are logged and not silently discarded',
      Boolean(ageOldId) && ageExpiredLogged,
      auditAge.logs().slice(-700),
    );
    await ageRedis.del('nexa:f4age:events');
    await sleep(400);
    const ageEvents = await auditEvents(auditAge, ageToken);
    check(
      'expired pending event is not stored after max retry age',
      ageEvents.status === 200 && ageEvents.body?.total === 0,
      JSON.stringify(ageEvents.body).slice(0, 300),
    );
    ageRedis.disconnect();
  }
  await stopBackend(auditAge);
}

main()
  .catch((error) => {
    failures += 1;
    console.log('FAIL  test crashed ->', error?.stack || error);
  })
  .finally(async () => {
    for (const backend of backends) {
      try { await stopBackend(backend); } catch {}
    }
    for (const socket of frontendWsClients) {
      try { socket.close(); } catch {}
    }
    for (const socket of aiSockets) {
      try { socket.destroy(); } catch {}
    }
    try { haWss?.close(); } catch {}
    await new Promise((resolve) => { try { haServer?.close(resolve); } catch { resolve(); } });
    await new Promise((resolve) => { try { aiServer?.close(resolve); } catch { resolve(); } });
    if (testRedis) {
      try { await testRedis.stop(); } catch {}
    }
    console.log(`\nRESULT: ${passes} passed, ${failures} failed`);
    process.exit(failures > 0 ? 1 : 0);
  });
