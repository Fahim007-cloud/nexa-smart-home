import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');

const TEST_SECRET = 'f2-test-only-jwt-secret-0123456789abcdef0123456789';
const TEST_EMAIL = 'admin@f2.test';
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

const haEntities = new Map([
  ['light.allowed', { entity_id: 'light.allowed', state: 'off', attributes: { friendly_name: 'Allowed Light', room: 'Test' } }],
  ['light.allowed_two', { entity_id: 'light.allowed_two', state: 'off', attributes: { friendly_name: 'Allowed Two', room: 'Test' } }],
  ['light.offline', { entity_id: 'light.offline', state: 'unavailable', attributes: { friendly_name: 'Offline Light', room: 'Test' } }],
  ['light.other', { entity_id: 'light.other', state: 'off', attributes: { friendly_name: 'Other Light', room: 'Test' } }],
  ['switch.bad', { entity_id: 'switch.bad', state: 'off', attributes: { friendly_name: 'Bad Switch' } }],
  ['scene.movie', { entity_id: 'scene.movie', state: 'scening', attributes: { friendly_name: 'Movie Scene' } }],
  ['scene.party', { entity_id: 'scene.party', state: 'scening', attributes: { friendly_name: 'Party Scene' } }],
  ['binary_sensor.hall_motion', { entity_id: 'binary_sensor.hall_motion', state: 'off', attributes: { friendly_name: 'Hall Motion' } }],
  ['sun.sun', { entity_id: 'sun.sun', state: 'above_horizon', attributes: {} }],
]);
const haServiceCalls = [];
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
    if (url.pathname === '/api/states' && req.method === 'GET') return json(200, [...haEntities.values()]);
    if (url.pathname.startsWith('/api/states/') && req.method === 'GET') {
      const id = decodeURIComponent(url.pathname.slice('/api/states/'.length));
      const entity = haEntities.get(id);
      if (!entity) return json(404, { message: 'Entity not found' });
      return json(200, entity);
    }
    if (url.pathname.startsWith('/api/services/') && req.method === 'POST') {
      const [, , , domain, service] = url.pathname.split('/');
      const rawBody = await readBody(req);
      let body = {};
      try { body = JSON.parse(rawBody || '{}'); } catch {}
      haServiceCalls.push({ domain, service, body });
      const entity = haEntities.get(body.entity_id);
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
        if (msg.type === 'auth') ws.send(JSON.stringify({ type: 'auth_ok' }));
      } catch {}
    });
  });
  const port = await listen(haServer);
  haUrl = `http://127.0.0.1:${port}`;
  haWsUrl = `ws://127.0.0.1:${port}/api/websocket`;
}

let aiServer;
let aiUrl;
const aiState = { calls: 0, systemPrompts: [] };

function aiToolCall(command) {
  const toolCalls = {
    'ai-single-allowed': { entity_ids: ['light.allowed'], action: 'set_brightness', brightness: 42 },
    'ai-single-other': { entity_ids: ['light.other'], action: 'toggle' },
    'ai-multi-mixed': { entity_ids: ['light.allowed', 'light.other'], action: 'on' },
    'ai-multi-allowed': { entity_ids: ['light.allowed', 'light.allowed_two'], action: 'off' },
    'ai-uppercase': { entity_ids: ['LIGHT.ALLOWED'], action: 'on' },
    'ai-missing': { entity_ids: ['light.missing'], action: 'on' },
  };
  const args = toolCalls[command];
  if (!args) return null;
  return {
    id: `call_${command}`,
    type: 'function',
    function: { name: 'control_lights', arguments: JSON.stringify(args) },
  };
}

function aiAutomationJson(command) {
  if (command === 'ai-automation-other') {
    return {
      name: 'AI Other Automation',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.other' }],
      cooldownSeconds: 0,
    };
  }
  if (command === 'ai-automation-allowed') {
    return {
      name: 'AI Allowed Automation',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.allowed' }],
      cooldownSeconds: 0,
    };
  }
  if (command === 'ai-automation-scene-allowed') {
    return {
      name: 'AI Allowed Scene Automation',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'activate_scene', entityId: 'scene.movie' }],
      cooldownSeconds: 0,
    };
  }
  if (command === 'ai-automation-scene-other') {
    return {
      name: 'AI Other Scene Automation',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'activate_scene', entityId: 'scene.party' }],
      cooldownSeconds: 0,
    };
  }
  return null;
}

async function startMockAi() {
  aiServer = http.createServer(async (req, res) => {
    const body = JSON.parse((await readBody(req)) || '{}');
    aiState.calls += 1;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const system = messages.find((message) => message.role === 'system');
    if (system?.content) aiState.systemPrompts.push(String(system.content));
    const user = [...messages].reverse().find((message) => message.role === 'user');
    const command = String(user?.content || '');
    const hasToolResult = messages.some((message) => message.role === 'tool');
    const automation = aiAutomationJson(command);
    let message;
    if (automation) {
      message = { role: 'assistant', content: JSON.stringify(automation) };
    } else if (!hasToolResult) {
      const toolCall = aiToolCall(command);
      message = toolCall
        ? { role: 'assistant', content: null, tool_calls: [toolCall] }
        : { role: 'assistant', content: 'Done.' };
    } else {
      message = { role: 'assistant', content: 'Done.' };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  const port = await listen(aiServer);
  aiUrl = `http://127.0.0.1:${port}`;
}

const backends = [];
const clockPreloadUrl = pathToFileURL(path.join(here, 'test-clock-preload.mjs')).href;
let testRedis;
let token;
let expiryClockFile;

async function startBackend(envOverrides = {}) {
  await testRedis.flush();
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f2-'));
  const env = {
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
    HA_ACCESS_TOKEN: 'mock-ha-token',
    SOCKS_PROXY_URL: '',
    AI_PROVIDER: 'openai',
    AI_API_KEY: 'mock-ai-key',
    AI_MODEL: 'mock-model',
    AI_BASE_URL: aiUrl,
    REDIS_URL: testRedis.url,
    STORAGE_BACKEND: 'json',
    ALLOWED_LIGHT_ENTITIES: '',
    ALLOWED_SCENE_ENTITIES: '',
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  const nodeArgs = env.TEST_CLOCK_FILE
    ? ['--import', clockPreloadUrl, '--import', 'tsx', 'server.ts']
    : ['--import', 'tsx', 'server.ts'];
  const child = spawn(process.execPath, nodeArgs, {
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
  while (Date.now() - start < 20000) {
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
  const response = await fetch(`http://127.0.0.1:${backend.port}${route}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body };
}

function serviceCalls() {
  return haServiceCalls.slice();
}

function resetCalls() {
  haServiceCalls.length = 0;
}

async function verifyDenyAllControls(label, envOverrides) {
  const backend = await startBackend(envOverrides);
  check(`${label} backend starts`, backend.healthy, backend.logs().slice(-500));
  if (!backend.healthy) {
    await stopBackend(backend);
    return;
  }
  try {
    check(`${label} is not treated as an invalid configured allowlist`, !backend.logs().includes('contains invalid entries'));

    resetCalls();
    let r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
    check(
      `${label}: direct light toggle denied`,
      r.status === 400 && r.body?.error === 'Invalid light entity id' && serviceCalls().length === 0,
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    resetCalls();
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-single-allowed' }] } });
    check(
      `${label}: AI light control denied`,
      r.status === 200 && r.body?.proposals?.length === 0 && r.body?.token === null && serviceCalls().length === 0,
      `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
    );

    resetCalls();
    r = await api(backend, '/api/schedules', {
      method: 'POST',
      body: { name: `${label} schedule`, lightId: 'light.allowed', action: 'on', time: '23:59', days: [1], enabled: true },
    });
    check(`${label}: schedule creation denied`, r.status === 400 && serviceCalls().length === 0, `${r.status} ${JSON.stringify(r.body)}`);

    resetCalls();
    r = await api(backend, '/api/timers', {
      method: 'POST',
      body: { lightId: 'light.allowed', lightName: 'Allowed Light', delayMinutes: 1, isEnabled: true },
    });
    check(`${label}: timer creation denied`, r.status === 400 && serviceCalls().length === 0, `${r.status} ${JSON.stringify(r.body)}`);

    resetCalls();
    r = await api(backend, '/api/automations/overrides', {
      method: 'POST',
      body: { entityId: 'light.allowed', entityName: 'Allowed Light', minutes: 5 },
    });
    check(
      `${label}: override creation denied`,
      r.status === 400 && r.body?.error === 'Invalid light entity id' && serviceCalls().length === 0,
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-allowed' } });
    check(
      `${label}: AI automation light preview rejected`,
      r.status === 422 && serviceCalls().length === 0 && !String(r.body?.error || '').includes('light.allowed'),
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-allowed' } });
    check(
      `${label}: AI automation scene preview rejected`,
      r.status === 422 && serviceCalls().length === 0 && !String(r.body?.error || '').includes('scene.movie'),
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    const runCases = [
      {
        name: `${label} light automation`,
        body: {
          name: `${label} light automation`,
          trigger: { type: 'time', time: '23:59' },
          conditions: [],
          actions: [{ type: 'turn_on', entityId: 'light.allowed' }],
          enabled: true,
        },
      },
      {
        name: `${label} scene automation`,
        body: {
          name: `${label} scene automation`,
          trigger: { type: 'time', time: '23:59' },
          conditions: [],
          actions: [{ type: 'activate_scene', entityId: 'scene.movie' }],
          enabled: true,
        },
      },
    ];
    for (const runCase of runCases) {
      resetCalls();
      r = await api(backend, '/api/automations', { method: 'POST', body: runCase.body });
      const automationId = r.body?.automation?.id || r.body?.rule?.id;
      check(
        `${runCase.name} creation still accepted`,
        r.status === 200 && Boolean(automationId),
        `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`,
      );
      if (automationId) {
        resetCalls();
        r = await api(backend, `/api/automations/${automationId}/run`, { method: 'POST' });
        check(
          `${runCase.name} run fails without HA call`,
          r.status === 200 && r.body?.result === 'failed' && serviceCalls().length === 0,
          `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
        );
      }
    }
  } finally {
    await stopBackend(backend);
  }
}

async function main() {
  testRedis = await ensureTestRedis();
  token = jwt.sign(
    { sub: TEST_EMAIL, email: TEST_EMAIL, jti: randomUUID() },
    TEST_SECRET,
    { algorithm: 'HS256', expiresIn: '10m' },
  );
  await startFakeHa();
  await startMockAi();

  const allowlist = ' light.allowed , light.allowed_two,light.offline ';
  let backend = await startBackend({
    ALLOWED_LIGHT_ENTITIES: allowlist,
    ALLOWED_SCENE_ENTITIES: 'scene.movie',
  });
  check('configured backend starts', backend.healthy, backend.logs().slice(-500));
  if (!backend.healthy) return;

  resetCalls();
  let r = await api(backend, '/api/ha/lights/light.other/toggle', { method: 'POST' });
  check('direct unauthorized light -> 400 generic', r.status === 400 && r.body?.error === 'Invalid light entity id', JSON.stringify(r.body));
  check('direct unauthorized light made no HA call', serviceCalls().length === 0, JSON.stringify(serviceCalls()));

  r = await api(backend, '/api/ha/lights/switch.bad/toggle', { method: 'POST' });
  check('direct non-light entity -> 400', r.status === 400 && serviceCalls().length === 0);

  r = await api(backend, '/api/ha/lights/LIGHT.ALLOWED/toggle', { method: 'POST' });
  check('direct uppercase light -> 400', r.status === 400 && serviceCalls().length === 0);

  r = await api(backend, '/api/ha/lights/light.allowed%0A%7B%22entity_id%22%3A%22switch.bad%22%7D/toggle', { method: 'POST' });
  check('direct injection path -> 400', r.status === 400 && serviceCalls().length === 0);

  r = await api(backend, '/api/ha/lights/light.offline/toggle', { method: 'POST' });
  check('direct allowlisted unavailable light -> 409', r.status === 409 && serviceCalls().length === 0, JSON.stringify(r.body));

  resetCalls();
  r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
  check('direct allowlisted light -> 200', r.status === 200 && r.body?.newState === 'on', JSON.stringify(r.body));
  check('direct allowlisted light reached HA', serviceCalls().length === 1 && serviceCalls()[0].service === 'turn_on' && serviceCalls()[0].body.entity_id === 'light.allowed', JSON.stringify(serviceCalls()));

  resetCalls();
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-single-allowed' }] } });
  check('AI single allowed action -> 200 executed', r.status === 200 && r.body?.success === true && r.body?.proposals?.length === 0 && serviceCalls().length === 1, JSON.stringify(r.body).slice(0, 400));
  check('AI single allowed reached HA with brightness', serviceCalls()[0]?.service === 'turn_on' && serviceCalls()[0]?.body.entity_id === 'light.allowed' && serviceCalls()[0]?.body.brightness_pct === 42, JSON.stringify(serviceCalls()));

  for (const command of ['ai-single-other', 'ai-multi-mixed', 'ai-uppercase', 'ai-missing']) {
    resetCalls();
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: command }] } });
    check(`AI ${command} produced no service call`, r.status === 200 && serviceCalls().length === 0, `status=${r.status} calls=${JSON.stringify(serviceCalls())}`);
    check(`AI ${command} produced no proposal/token`, r.body?.success === true && r.body?.proposals?.length === 0 && r.body?.token === null, JSON.stringify(r.body).slice(0, 400));
  }

  resetCalls();
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-multi-allowed' }] } });
  const proposalToken = r.body?.token;
  const proposalTokenPattern = /^prop_[A-Za-z0-9_-]{43}$/;
  check('AI multi allowed returns proposal only', r.status === 200 && r.body?.success === true && r.body?.proposals?.length === 2 && typeof proposalToken === 'string' && serviceCalls().length === 0, JSON.stringify(r.body).slice(0, 500));
  check('AI proposal token has 256-bit crypto-random format', typeof proposalToken === 'string' && proposalTokenPattern.test(proposalToken), String(proposalToken));
  check('AI proposal token lifetime is five minutes', r.body?.expiresInSeconds === 300, String(r.body?.expiresInSeconds));
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-multi-allowed' }] } });
  const secondProposalToken = r.body?.token;
  check(
    'AI proposal tokens are unique across proposals',
    r.status === 200 && typeof secondProposalToken === 'string' && proposalTokenPattern.test(secondProposalToken) && secondProposalToken !== proposalToken,
    String(secondProposalToken),
  );
  r = await api(backend, '/api/ai/actions/execute', { method: 'POST', body: { token: proposalToken } });
  check('AI confirmed multi action executes -> 200', r.status === 200 && r.body?.success === true && r.body?.results?.length === 2 && r.body.results.every((result) => result.ok), JSON.stringify(r.body).slice(0, 500));
  check('AI confirmed multi action called HA for both lights', serviceCalls().length === 2 && serviceCalls().every((call) => call.service === 'turn_off'), JSON.stringify(serviceCalls()));
  r = await api(backend, '/api/ai/actions/execute', { method: 'POST', body: { token: proposalToken } });
  check(
    'AI proposal token is single-use',
    r.status === 400 && r.body?.error === 'This confirmation expired or is unknown. Ask again.' && serviceCalls().length === 2,
    `status=${r.status} calls=${serviceCalls().length} body=${JSON.stringify(r.body)}`,
  );
  const guessedToken = `prop_${'A'.repeat(43)}`;
  r = await api(backend, '/api/ai/actions/execute', { method: 'POST', body: { token: guessedToken } });
  check(
    'AI guessed confirmation token with valid shape is rejected',
    r.status === 400 && r.body?.error === 'This confirmation expired or is unknown. Ask again.' && serviceCalls().length === 2,
    `status=${r.status} calls=${serviceCalls().length} body=${JSON.stringify(r.body)}`,
  );

  resetCalls();
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-snapshot-probe' }] } });
  const systemPrompt = aiState.systemPrompts.at(-1) || '';
  const snapshotMarker = 'Current home snapshot: ';
  const snapshotText = systemPrompt.slice(systemPrompt.lastIndexOf(snapshotMarker) + snapshotMarker.length);
  let snapshot = null;
  try { snapshot = JSON.parse(snapshotText); } catch {}
  check('AI snapshot is built', r.status === 200 && Boolean(snapshot), snapshotText.slice(0, 300));
  check('AI snapshot excludes non-allowlisted light', snapshot && !snapshot.lights.some((light) => light.entity_id === 'light.other'), JSON.stringify(snapshot?.lights));
  check('AI snapshot includes allowlisted lights and hides non-allowlisted unavailable devices', snapshot && snapshot.lights.some((light) => light.entity_id === 'light.allowed') && !snapshot.unavailableDevices.some((device) => device.entity_id === 'light.other'), JSON.stringify(snapshot));

  resetCalls();
  r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-other' } });
  check('AI automation targeting unauthorized light -> 422', r.status === 422 && !String(r.body?.error || '').includes('light.other'), JSON.stringify(r.body));
  check('AI automated rejection made no HA call', serviceCalls().length === 0);
  resetCalls();
  r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-allowed' } });
  check('AI automation targeting allowed light -> 200 preview', r.status === 200 && r.body?.automation?.actions?.[0]?.entityId === 'light.allowed' && r.body?.saved === false, JSON.stringify(r.body).slice(0, 400));

  resetCalls();
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 unauthorized action',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.other' }],
      enabled: true,
    },
  });
  const unauthorizedAutomationId = r.body?.automation?.id || r.body?.rule?.id;
  check('automation with unauthorized light creation still accepted', r.status === 200 && Boolean(unauthorizedAutomationId), JSON.stringify(r.body).slice(0, 300));
  if (unauthorizedAutomationId) {
    resetCalls();
    r = await api(backend, `/api/automations/${unauthorizedAutomationId}/run`, { method: 'POST' });
    check('running unauthorized automation -> failed and no HA call', r.status === 200 && r.body?.result === 'failed' && serviceCalls().length === 0, JSON.stringify(r.body).slice(0, 400));
  }
  resetCalls();
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 malformed action',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.BAD' }],
      enabled: true,
    },
  });
  check('automation with malformed light id -> 400', r.status === 400, JSON.stringify(r.body));
  resetCalls();
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 allowed action',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.allowed' }],
      enabled: true,
    },
  });
  const allowedAutomationId = r.body?.automation?.id || r.body?.rule?.id;
  check('automation with allowed light creation -> 200', r.status === 200 && Boolean(allowedAutomationId), JSON.stringify(r.body).slice(0, 300));
  if (allowedAutomationId) {
    resetCalls();
    r = await api(backend, `/api/automations/${allowedAutomationId}/run`, { method: 'POST' });
    check('running allowed automation -> success and HA call', r.status === 200 && r.body?.result === 'success' && serviceCalls().length === 1 && serviceCalls()[0].body.entity_id === 'light.allowed', JSON.stringify(r.body).slice(0, 400));
  }

  resetCalls();
  r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-allowed' } });
  const automationPrompt = aiState.systemPrompts.at(-1) || '';
  const devicesMarker = 'Devices: ';
  let aiDevices = null;
  try { aiDevices = JSON.parse(automationPrompt.slice(automationPrompt.lastIndexOf(devicesMarker) + devicesMarker.length)); } catch {}
  check(
    'AI automation device list includes only allowlisted scenes',
    aiDevices && aiDevices.scenes.some((scene) => scene.id === 'scene.movie') && !aiDevices.scenes.some((scene) => scene.id === 'scene.party'),
    JSON.stringify(aiDevices?.scenes),
  );
  check(
    'AI automation targeting allowed scene -> 200 preview',
    r.status === 200 && r.body?.automation?.actions?.[0]?.type === 'activate_scene' && r.body?.automation?.actions?.[0]?.entityId === 'scene.movie' && r.body?.saved === false && serviceCalls().length === 0,
    `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
  );

  resetCalls();
  r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-other' } });
  check(
    'AI automation targeting unauthorized scene -> 422 generic',
    r.status === 422 && !String(r.body?.error || '').includes('scene.party') && serviceCalls().length === 0,
    `${r.status} ${JSON.stringify(r.body)}`,
  );

  resetCalls();
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 unauthorized scene action',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'activate_scene', entityId: 'scene.party' }],
      enabled: true,
    },
  });
  const unauthorizedSceneAutomationId = r.body?.automation?.id || r.body?.rule?.id;
  check('automation with unauthorized scene creation still accepted', r.status === 200 && Boolean(unauthorizedSceneAutomationId), JSON.stringify(r.body).slice(0, 300));
  if (unauthorizedSceneAutomationId) {
    resetCalls();
    r = await api(backend, `/api/automations/${unauthorizedSceneAutomationId}/run`, { method: 'POST' });
    check('running unauthorized scene automation -> failed and no HA call', r.status === 200 && r.body?.result === 'failed' && serviceCalls().length === 0, JSON.stringify(r.body).slice(0, 400));
  }

  resetCalls();
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 allowed scene action',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'activate_scene', entityId: 'scene.movie' }],
      enabled: true,
    },
  });
  const allowedSceneAutomationId = r.body?.automation?.id || r.body?.rule?.id;
  check('automation with allowed scene creation -> 200', r.status === 200 && Boolean(allowedSceneAutomationId), JSON.stringify(r.body).slice(0, 300));
  if (allowedSceneAutomationId) {
    resetCalls();
    r = await api(backend, `/api/automations/${allowedSceneAutomationId}/run`, { method: 'POST' });
    check(
      'running allowed scene automation -> success and scene HA call',
      r.status === 200 && r.body?.result === 'success' && serviceCalls().length === 1 && serviceCalls()[0].domain === 'scene' && serviceCalls()[0].service === 'turn_on' && serviceCalls()[0].body.entity_id === 'scene.movie',
      JSON.stringify(r.body).slice(0, 400),
    );
  }

  resetCalls();
  r = await api(backend, '/api/schedules', {
    method: 'POST',
    body: { name: 'F2 bad schedule', lightId: 'light.other', action: 'on', time: '23:59', days: [1], enabled: true },
  });
  check('schedule for unauthorized light -> 400 and no HA call', r.status === 400 && serviceCalls().length === 0, JSON.stringify(r.body));
  r = await api(backend, '/api/schedules', {
    method: 'POST',
    body: { name: 'F2 good schedule', lightId: 'light.allowed', action: 'on', time: '23:59', days: [1], enabled: true },
  });
  check('schedule for allowed light -> 200', r.status === 200 && r.body?.schedule?.lightId === 'light.allowed', JSON.stringify(r.body).slice(0, 300));

  resetCalls();
  r = await api(backend, '/api/timers', {
    method: 'POST',
    body: { lightId: 'light.other', lightName: 'Other Light', delayMinutes: 1, isEnabled: true },
  });
  check('timer for unauthorized light -> 400 and no HA call', r.status === 400 && serviceCalls().length === 0, JSON.stringify(r.body));
  r = await api(backend, '/api/timers', {
    method: 'POST',
    body: { lightId: 'light.allowed', lightName: 'Allowed Light', delayMinutes: 1, isEnabled: true },
  });
  check('timer for allowed light -> 200', r.status === 200 && r.body?.timer?.lightId === 'light.allowed', JSON.stringify(r.body).slice(0, 300));

  resetCalls();
  r = await api(backend, '/api/automations/overrides', {
    method: 'POST',
    body: { entityId: 'light.other', entityName: 'Other Light', minutes: 5 },
  });
  check('override for unauthorized light -> 400', r.status === 400 && r.body?.error === 'Invalid light entity id', JSON.stringify(r.body));
  r = await api(backend, '/api/automations/overrides');
  check('unauthorized override was not stored', !(r.body?.overrides || []).some((override) => override.entityId === 'light.other'), JSON.stringify(r.body));
  r = await api(backend, '/api/automations', {
    method: 'POST',
    body: {
      name: 'F2 override target',
      trigger: { type: 'time', time: '23:59' },
      conditions: [],
      actions: [{ type: 'turn_on', entityId: 'light.allowed_two' }],
      enabled: true,
    },
  });
  r = await api(backend, '/api/automations/overrides', {
    method: 'POST',
    body: { entityId: 'light.allowed_two', entityName: 'Allowed Two', minutes: 5 },
  });
  check('override for allowed light -> 200', r.status === 200 && r.body?.override?.entityId === 'light.allowed_two', JSON.stringify(r.body).slice(0, 300));

  await stopBackend(backend);

  backend = await startBackend({
    ALLOWED_LIGHT_ENTITIES: 'light.allowed,scene.movie',
    ALLOWED_SCENE_ENTITIES: undefined,
  });
  check(
    'shared allowlist accepts light and scene ids without config error',
    backend.healthy && !backend.logs().includes('contains invalid entries'),
    backend.logs().slice(-500),
  );
  if (backend.healthy) {
    resetCalls();
    r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
    check(
      'shared allowlist allows listed light -> 200',
      r.status === 200 && serviceCalls().length === 1 && serviceCalls()[0].body.entity_id === 'light.allowed',
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-allowed' } });
    check(
      'shared allowlist allows listed scene in AI preview -> 200',
      r.status === 200 && r.body?.automation?.actions?.[0]?.type === 'activate_scene' && r.body?.automation?.actions?.[0]?.entityId === 'scene.movie' && serviceCalls().length === 0,
      `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
    );

    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-other' } });
    check(
      'shared allowlist rejects unlisted scene in AI preview -> 422',
      r.status === 422 && serviceCalls().length === 0 && !String(r.body?.error || '').includes('scene.party'),
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    r = await api(backend, '/api/automations', {
      method: 'POST',
      body: {
        name: 'F2 shared allowlist scene',
        trigger: { type: 'time', time: '23:59' },
        conditions: [],
        actions: [{ type: 'activate_scene', entityId: 'scene.movie' }],
        enabled: true,
      },
    });
    const sharedSceneAutomationId = r.body?.automation?.id || r.body?.rule?.id;
    if (sharedSceneAutomationId) {
      resetCalls();
      r = await api(backend, `/api/automations/${sharedSceneAutomationId}/run`, { method: 'POST' });
      check(
        'shared allowlist allows listed scene automation -> success with scene call',
        r.status === 200 && r.body?.result === 'success' && serviceCalls().length === 1 && serviceCalls()[0].domain === 'scene' && serviceCalls()[0].body.entity_id === 'scene.movie',
        JSON.stringify(r.body).slice(0, 400),
      );
    } else {
      check('shared allowlist scene automation creation -> 200', false, JSON.stringify(r.body));
    }
  }
  await stopBackend(backend);

  backend = await startBackend({ ALLOWED_LIGHT_ENTITIES: 'light.allowed,scene.movie,switch.bad' });
  check('backend with invalid allowlist entry starts fail-closed', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    resetCalls();
    r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
    check('invalid allowlist entry blocks even valid entry -> 400 no call', r.status === 400 && serviceCalls().length === 0, `${r.status} ${JSON.stringify(r.body)}`);
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-single-allowed' }] } });
    check('invalid allowlist entry blocks AI control -> no call', r.status === 200 && serviceCalls().length === 0, `${r.status} ${JSON.stringify(serviceCalls())}`);
    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-allowed' } });
    check(
      'invalid shared allowlist ignores its scene entry -> 422 no call',
      r.status === 422 && serviceCalls().length === 0 && !String(r.body?.error || '').includes('scene.movie'),
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    const invalidSharedLogLine = backend.logs().split(/\r?\n/).find((line) => line.includes('ALLOWED_LIGHT_ENTITIES contains invalid entries')) || '';
    check(
      'invalid allowlist startup log is generic',
      invalidSharedLogLine === 'ALLOWED_LIGHT_ENTITIES contains invalid entries; light control is disabled until the configuration is corrected.',
      invalidSharedLogLine,
    );
  }
  await stopBackend(backend);

  backend = await startBackend({
    ALLOWED_LIGHT_ENTITIES: 'light.allowed',
    ALLOWED_SCENE_ENTITIES: 'scene.movie,switch.bad',
  });
  check('backend with invalid scene allowlist starts fail-closed for scenes only', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    resetCalls();
    r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
    check(
      'invalid scene allowlist does not disable valid light allowlist',
      r.status === 200 && serviceCalls().length === 1 && serviceCalls()[0].body.entity_id === 'light.allowed',
      `${r.status} ${JSON.stringify(r.body)}`,
    );

    resetCalls();
    r = await api(backend, '/api/automations', {
      method: 'POST',
      body: {
        name: 'Invalid scene allowlist automation',
        trigger: { type: 'time', time: '23:59' },
        conditions: [],
        actions: [{ type: 'activate_scene', entityId: 'scene.movie' }],
        enabled: true,
      },
    });
    const invalidSceneAutomationId = r.body?.automation?.id || r.body?.rule?.id;
    if (invalidSceneAutomationId) {
      r = await api(backend, `/api/automations/${invalidSceneAutomationId}/run`, { method: 'POST' });
      check(
        'invalid scene allowlist blocks even valid scene entry -> failed no call',
        r.status === 200 && r.body?.result === 'failed' && serviceCalls().length === 0,
        `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
      );
    } else {
      check('invalid scene allowlist automation creation still accepted for runtime denial', false, JSON.stringify(r.body));
    }

    resetCalls();
    r = await api(backend, '/api/ai/automation', { method: 'POST', body: { description: 'ai-automation-scene-allowed' } });
    check(
      'invalid scene allowlist blocks AI scene preview -> 422 no call',
      r.status === 422 && serviceCalls().length === 0,
      `${r.status} ${JSON.stringify(r.body)}`,
    );
    check(
      'invalid scene allowlist startup log is generic',
      backend.logs().includes('ALLOWED_SCENE_ENTITIES contains invalid entries') && !backend.logs().includes('switch.bad'),
    );
  }
  await stopBackend(backend);

  await verifyDenyAllControls('empty allowlists', { ALLOWED_LIGHT_ENTITIES: '', ALLOWED_SCENE_ENTITIES: '' });
  await verifyDenyAllControls('missing allowlists', {
    ALLOWED_LIGHT_ENTITIES: undefined,
    ALLOWED_SCENE_ENTITIES: undefined,
  });

  backend = await startBackend({ ALLOWED_LIGHT_ENTITIES: ',', ALLOWED_SCENE_ENTITIES: '' });
  check('backend with comma-only allowlist starts fail-closed', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    resetCalls();
    r = await api(backend, '/api/ha/lights/light.allowed/toggle', { method: 'POST' });
    check('comma-only allowlist blocks light -> 400 no call', r.status === 400 && serviceCalls().length === 0, `${r.status} ${JSON.stringify(r.body)}`);
  }
  await stopBackend(backend);
  backend = null;

  expiryClockFile = path.join(os.tmpdir(), `nexa-f2-clock-${process.pid}-${randomUUID()}.txt`);
  fs.writeFileSync(expiryClockFile, '0', 'utf8');
  backend = await startBackend({
    TEST_CLOCK_FILE: expiryClockFile,
    ALLOWED_LIGHT_ENTITIES: allowlist,
    ALLOWED_SCENE_ENTITIES: '',
  });
  check('clock-controlled backend starts', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    resetCalls();
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'ai-multi-allowed' }] } });
    const expiringToken = r.body?.token;
    check(
      'clock-controlled backend issues a valid proposal',
      r.status === 200 && typeof expiringToken === 'string' && /^prop_[A-Za-z0-9_-]{43}$/.test(expiringToken) && r.body?.expiresInSeconds === 300,
      `${r.status} ${JSON.stringify(r.body).slice(0, 400)}`,
    );
    fs.writeFileSync(expiryClockFile, String(5 * 60 * 1000 + 1000), 'utf8');
    r = await api(backend, '/api/ai/actions/execute', { method: 'POST', body: { token: expiringToken } });
    check(
      'AI proposal token expires after five minutes',
      r.status === 400 && r.body?.error === 'This confirmation expired or is unknown. Ask again.' && serviceCalls().length === 0,
      `status=${r.status} calls=${serviceCalls().length} body=${JSON.stringify(r.body)}`,
    );
  }
  await stopBackend(backend);
  backend = null;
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
    if (expiryClockFile) {
      try { fs.rmSync(expiryClockFile, { force: true }); } catch {}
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
