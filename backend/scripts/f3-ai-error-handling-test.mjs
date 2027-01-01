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
const { WebSocketServer } = require('ws');

const TEST_SECRET = 'f3-test-only-jwt-secret-0123456789abcdef0123456789';
const TEST_EMAIL = 'admin@f3.test';
const FAKE_API_KEY = 'sk-f3-configured-secret-key-9f7c1d';
const MOCK_MODEL = 'mock-model';
const PROVIDER_BASE_PATH = '/PROVIDER_URL_SECRET_6a4e';
const HA_ACCESS_TOKEN = 'mock-ha-token';

const SECRETS = {
  authBody: 'PROVIDER_SECRET_BODY_AUTH_71d3',
  authHeader: 'PROVIDER_SECRET_HEADER_AUTH_92bf',
  rateBody: 'PROVIDER_SECRET_BODY_RATE_44ac',
  serverBody: 'PROVIDER_SECRET_BODY_500_e81f',
  badJson: 'PROVIDER_SECRET_BODY_BADJSON_27c6',
  malformedTool: 'PROVIDER_SECRET_TOOL_ARGS_5ad0',
  automationEcho: 'PROVIDER_SECRET_AUTOMATION_ECHO_8c11',
  validatorTrigger: 'PROVIDER_SECRET_TRIGGER_3f9a',
  haBody: 'HA_SECRET_BODY_4b7e',
};

const GENERIC_MESSAGES = {
  unavailable: 'AI service is temporarily unavailable. Please try again later.',
  rateLimited: 'AI service is busy. Please try again shortly.',
  invalidResponse: 'AI service returned an unreadable response. Please try again later.',
  timeout: 'AI service timed out. Please try again.',
  notConfigured: 'AI assistant is not configured.',
  requestFailed: 'Unable to complete the request',
};

const ALL_SENSITIVE = [
  FAKE_API_KEY,
  PROVIDER_BASE_PATH,
  HA_ACCESS_TOKEN,
  ...Object.values(SECRETS),
  'AI_API_KEY',
  'BYTEPLUS_API_KEY',
  'AI_MODEL',
  'BYTEPLUS_MODEL',
  'backend/.env',
];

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
  ['binary_sensor.hall_motion', { entity_id: 'binary_sensor.hall_motion', state: 'off', attributes: { friendly_name: 'Hall Motion' } }],
  ['sun.sun', { entity_id: 'sun.sun', state: 'above_horizon', attributes: {} }],
]);
const haState = { failStates: false, failService: false, serviceCalls: 0 };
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
      if (haState.failStates) return json(500, { error: SECRETS.haBody, authorization: `Bearer ${HA_ACCESS_TOKEN}` });
      return json(200, [...haEntities.values()]);
    }
    if (url.pathname.startsWith('/api/states/') && req.method === 'GET') {
      if (haState.failStates) return json(500, { error: SECRETS.haBody, authorization: `Bearer ${HA_ACCESS_TOKEN}` });
      const id = decodeURIComponent(url.pathname.slice('/api/states/'.length));
      const entity = haEntities.get(id);
      if (!entity) return json(404, { message: 'Entity not found' });
      return json(200, entity);
    }
    if (url.pathname.startsWith('/api/services/') && req.method === 'POST') {
      const rawBody = await readBody(req);
      let body = {};
      try { body = JSON.parse(rawBody || '{}'); } catch {}
      if (haState.failService) return json(500, { error: SECRETS.haBody, authorization: `Bearer ${HA_ACCESS_TOKEN}` });
      haState.serviceCalls += 1;
      const [, , , domain, service] = url.pathname.split('/');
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
const aiSockets = new Set();
const aiState = {
  mode: 'ok',
  requests: 0,
  authOk: true,
  pathOk: true,
  lastToolContent: '',
};

function startMockAi() {
  return new Promise((resolve) => {
    aiServer = http.createServer(async (req, res) => {
      const raw = await readBody(req);
      aiState.requests += 1;
      aiState.authOk = req.headers.authorization === `Bearer ${FAKE_API_KEY}`;
      aiState.pathOk = req.url === `${PROVIDER_BASE_PATH}/chat/completions`;
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const system = messages.find((message) => message.role === 'system');
      const user = [...messages].reverse().find((message) => message.role === 'user');
      const command = String(user?.content || '');
      const toolMessages = messages.filter((message) => message.role === 'tool');
      const hasToolMessage = toolMessages.length > 0;
      if (hasToolMessage) aiState.lastToolContent = String(toolMessages.at(-1)?.content || '');

      const writeJson = (status, payload, extraHeaders = {}) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
        res.end(JSON.stringify(payload));
      };
      const assistantPayload = (message) => writeJson(200, { choices: [{ message }] });

      const mode = aiState.mode;
      if (mode === 'hang') return;
      if (mode === 'auth_fail') {
        return writeJson(
          401,
          {
            error: { message: `${SECRETS.authBody} invalid api key ${FAKE_API_KEY}` },
            authorization: `Bearer ${FAKE_API_KEY}`,
          },
          {
            'WWW-Authenticate': `Bearer error="invalid_token", error_description="${SECRETS.authHeader}"`,
            'X-Provider-Debug': SECRETS.authHeader,
          },
        );
      }
      if (mode === 'rate_limit') {
        return writeJson(429, { error: { message: `${SECRETS.rateBody} quota exceeded for ${FAKE_API_KEY}` } });
      }
      if (mode === 'provider_500') {
        return writeJson(500, { error: { message: `${SECRETS.serverBody} upstream request ${PROVIDER_BASE_PATH}` } });
      }
      if (mode === 'bad_json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(`{"choices":[{"message":{"content":"${SECRETS.badJson}"}}`);
        return;
      }
      if (mode === 'empty_choices') {
        return writeJson(200, { choices: [], debug: SECRETS.serverBody });
      }
      if (mode === 'missing_message') {
        return writeJson(200, { choices: [{}] });
      }
      if (mode === 'tool_bad_args') {
        if (!hasToolMessage) {
          return assistantPayload({
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_bad_args',
                type: 'function',
                function: {
                  name: 'control_lights',
                  arguments: `{"entity_ids":["light.allowed"],"secret":"${SECRETS.malformedTool}"`,
                },
              },
            ],
          });
        }
        return assistantPayload({ role: 'assistant', content: 'Recovered after tool error.' });
      }
      if (mode === 'automation_echo_error') {
        return assistantPayload({
          role: 'assistant',
          content: JSON.stringify({ error: `${SECRETS.automationEcho} cannot build that` }),
        });
      }
      if (mode === 'automation_bad_shape') {
        return assistantPayload({
          role: 'assistant',
          content: JSON.stringify({
            name: 'Bad shape automation',
            trigger: { type: SECRETS.validatorTrigger, entityId: 'light.allowed' },
            conditions: [],
            actions: [{ type: 'turn_on', entityId: 'light.allowed' }],
            cooldownSeconds: 0,
          }),
        });
      }
      if (mode === 'automation_missing_content') {
        return assistantPayload({ role: 'assistant', content: '' });
      }

      if (String(system?.content || '').includes('You write short smart home observations')) {
        return assistantPayload({
          role: 'assistant',
          content: 'Kitchen lights stayed stable today.\nNo motion was recorded this evening.',
        });
      }
      if (String(system?.content || '').includes('Convert a smart home request into one NEXA automation')) {
        if (command.includes('valid automation')) {
          return assistantPayload({
            role: 'assistant',
            content: JSON.stringify({
              name: 'F3 Preview Automation',
              description: 'Generated by the F3 mock provider',
              trigger: { type: 'time', time: '23:59' },
              conditions: [],
              actions: [{ type: 'turn_on', entityId: 'light.allowed' }],
              cooldownSeconds: 0,
            }),
          });
        }
        return assistantPayload({
          role: 'assistant',
          content: JSON.stringify({ error: 'not clear enough' }),
        });
      }

      if (command === 'ai-proposal' && !hasToolMessage) {
        return assistantPayload({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_proposal',
              type: 'function',
              function: {
                name: 'control_lights',
                arguments: JSON.stringify({
                  entity_ids: ['light.allowed', 'light.allowed_two'],
                  action: 'on',
                }),
              },
            },
          ],
        });
      }
      if (hasToolMessage) {
        return assistantPayload({ role: 'assistant', content: 'Proposal ready.' });
      }
      return assistantPayload({ role: 'assistant', content: 'Assistant reply.' });
    });
    aiServer.on('connection', (socket) => {
      aiSockets.add(socket);
      socket.on('close', () => aiSockets.delete(socket));
    });
    listen(aiServer).then((port) => {
      aiUrl = `http://127.0.0.1:${port}${PROVIDER_BASE_PATH}`;
      resolve();
    });
  });
}

const backends = [];
let testRedis;

function makeToken() {
  return jwt.sign(
    { sub: TEST_EMAIL, email: TEST_EMAIL, jti: randomUUID() },
    TEST_SECRET,
    { algorithm: 'HS256', expiresIn: '10m' },
  );
}

async function startBackend(envOverrides = {}) {
  await testRedis.flush();
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f3-'));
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
      AI_MODEL: MOCK_MODEL,
      AI_BASE_URL: aiUrl,
      BYTEPLUS_API_KEY: '',
      BYTEPLUS_MODEL: '',
      BYTEPLUS_BASE_URL: '',
      REDIS_URL: testRedis.url,
      ALLOWED_LIGHT_ENTITIES: 'light.allowed,light.allowed_two',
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
      Authorization: `Bearer ${makeToken()}`,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body };
}

function responseText(result) {
  return JSON.stringify(result.body ?? null);
}

function checkNoSecrets(label, backend, result) {
  const text = responseText(result);
  check(
    `${label}: client response carries no sensitive data`,
    !ALL_SENSITIVE.some((token) => text.includes(token)),
    text.slice(0, 400),
  );
  const logs = backend.logs();
  check(
    `${label}: logs carry no provider or HA secrets`,
    !ALL_SENSITIVE.some((token) => logs.includes(token)),
    'sensitive token found in backend logs',
  );
}

function checkErrorShape(label, result, status, message) {
  check(
    `${label}: HTTP ${status} generic error`,
    result.status === status &&
      result.body?.success === false &&
      result.body?.error === message,
    `status=${result.status} body=${JSON.stringify(result.body).slice(0, 300)}`,
  );
}

const chatBody = (content) => ({ messages: [{ role: 'user', content }] });
const automationBody = (description) => ({ description });

async function main() {
  testRedis = await ensureTestRedis();
  await startFakeHa();
  await startMockAi();

  let backend = await startBackend();
  check('F3 backend starts with mock provider', backend.healthy, backend.logs().slice(-500));
  if (!backend.healthy) return;

  let r = await api(backend, '/api/ai/config');
  check(
    'AI config stays public and reports configured model',
    r.status === 200 && r.body?.success === true && r.body?.configured === true && r.body?.model === MOCK_MODEL,
    JSON.stringify(r.body),
  );
  checkNoSecrets('AI config', backend, r);

  aiState.mode = 'ok';
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-ok') });
  check(
    'successful AI chat is preserved',
    r.status === 200 && r.body?.success === true && r.body?.reply === 'Assistant reply.',
    JSON.stringify(r.body).slice(0, 300),
  );
  check(
    'successful AI chat sends configured auth and base URL only to provider',
    aiState.authOk && aiState.pathOk,
    `authOk=${aiState.authOk} pathOk=${aiState.pathOk}`,
  );
  checkNoSecrets('AI chat success', backend, r);

  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    body: automationBody('Please create a valid automation preview'),
  });
  check(
    'successful AI automation preview is preserved',
    r.status === 200 &&
      r.body?.success === true &&
      r.body?.saved === false &&
      r.body?.automation?.actions?.[0]?.entityId === 'light.allowed',
    JSON.stringify(r.body).slice(0, 400),
  );
  checkNoSecrets('AI automation success', backend, r);

  r = await api(backend, '/api/ai/insights/observation', { method: 'POST', body: {} });
  check(
    'successful AI observation is preserved',
    r.status === 200 && r.body?.success === true && r.body?.observations?.length === 2,
    JSON.stringify(r.body).slice(0, 400),
  );
  checkNoSecrets('AI observation success', backend, r);

  const providerFailures = [
    {
      label: 'provider authentication failure',
      mode: 'auth_fail',
      status: 502,
      message: GENERIC_MESSAGES.unavailable,
      log: 'AI chat error: auth_failed (HTTP 502): AI provider rejected credentials (HTTP 401)',
    },
    {
      label: 'provider quota/rate limit',
      mode: 'rate_limit',
      status: 429,
      message: GENERIC_MESSAGES.rateLimited,
      log: 'AI chat error: rate_limited (HTTP 429): AI provider rate limit reached (HTTP 429)',
    },
    {
      label: 'provider HTTP 500',
      mode: 'provider_500',
      status: 502,
      message: GENERIC_MESSAGES.unavailable,
      log: 'AI chat error: provider_error (HTTP 502): AI provider returned HTTP 500',
    },
    {
      label: 'malformed provider JSON',
      mode: 'bad_json',
      status: 502,
      message: GENERIC_MESSAGES.invalidResponse,
      log: 'AI chat error: invalid_response (HTTP 502): AI provider returned invalid JSON',
    },
    {
      label: 'empty provider choices',
      mode: 'empty_choices',
      status: 502,
      message: GENERIC_MESSAGES.invalidResponse,
      log: 'AI chat error: invalid_response (HTTP 502): AI provider returned an unexpected response shape',
    },
    {
      label: 'missing provider message',
      mode: 'missing_message',
      status: 502,
      message: GENERIC_MESSAGES.invalidResponse,
      log: 'AI chat error: invalid_response (HTTP 502): AI provider returned an empty response',
    },
  ];

  for (const scenario of providerFailures) {
    aiState.mode = scenario.mode;
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-ok') });
    checkErrorShape(scenario.label, r, scenario.status, scenario.message);
    check(
      `${scenario.label}: safe diagnostic logged server-side`,
      backend.logs().includes(scenario.log),
      backend.logs().slice(-400),
    );
    checkNoSecrets(scenario.label, backend, r);
  }

  aiState.mode = 'auth_fail';
  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    body: automationBody('Please create a valid automation preview'),
  });
  checkErrorShape('automation provider authentication failure', r, 502, GENERIC_MESSAGES.unavailable);
  check(
    'automation failure: safe diagnostic logged server-side',
    backend.logs().includes('AI automation generation error: auth_failed (HTTP 502): AI provider rejected credentials (HTTP 401)'),
  );
  checkNoSecrets('automation provider authentication failure', backend, r);

  aiState.mode = 'rate_limit';
  r = await api(backend, '/api/ai/insights/observation', { method: 'POST', body: {} });
  checkErrorShape('observation provider rate limit', r, 429, GENERIC_MESSAGES.rateLimited);
  check(
    'observation failure: safe diagnostic logged server-side',
    backend.logs().includes('AI observation error: rate_limited (HTTP 429): AI provider rate limit reached (HTTP 429)'),
  );
  checkNoSecrets('observation provider rate limit', backend, r);

  aiState.mode = 'automation_echo_error';
  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    body: automationBody('Please create a valid automation preview'),
  });
  checkErrorShape(
    'automation provider-supplied rejection text is not echoed',
    r,
    422,
    'The AI could not create an automation from that description. Try a clearer description.',
  );
  checkNoSecrets('automation provider-supplied rejection text', backend, r);

  aiState.mode = 'automation_bad_shape';
  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    body: automationBody('Please create a valid automation preview'),
  });
  checkErrorShape(
    'automation validation details are not echoed',
    r,
    422,
    'The AI suggestion was invalid. Try a clearer description.',
  );
  checkNoSecrets('automation validation details', backend, r);

  aiState.mode = 'automation_missing_content';
  r = await api(backend, '/api/ai/automation', {
    method: 'POST',
    body: automationBody('Please create a valid automation preview'),
  });
  checkErrorShape(
    'automation missing provider content returns generic 422',
    r,
    422,
    'The AI response was not valid JSON. Try a clearer description.',
  );
  checkNoSecrets('automation missing provider content', backend, r);

  aiState.mode = 'tool_bad_args';
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-tool-bad-args') });
  check(
    'unexpected tool exception is contained and chat still succeeds',
    r.status === 200 && r.body?.success === true && r.body?.reply === 'Recovered after tool error.',
    JSON.stringify(r.body).slice(0, 300),
  );
  check(
    'unexpected tool exception logs only the error name',
    backend.logs().includes('AI tool failed: unexpected SyntaxError'),
  );
  check(
    'unexpected tool exception reaches provider as a generic tool failure',
    aiState.lastToolContent === 'ERROR: tool failed',
    aiState.lastToolContent,
  );
  checkNoSecrets('unexpected tool exception', backend, r);

  aiState.mode = 'ok';
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-proposal') });
  const proposalToken = r.body?.token;
  check(
    'AI proposal creation remains intact',
    r.status === 200 && r.body?.success === true && r.body?.proposals?.length === 2 && typeof proposalToken === 'string',
    JSON.stringify(r.body).slice(0, 500),
  );
  checkNoSecrets('AI proposal creation', backend, r);

  haState.failService = true;
  r = await api(backend, '/api/ai/actions/execute', { method: 'POST', body: { token: proposalToken } });
  check(
    'proposal execution service error returns safe per-action failure',
    r.status === 200 &&
      r.body?.success === false &&
      r.body?.partialFailure === false &&
      r.body?.failedCount === 2 &&
      r.body?.successfulCount === 0 &&
      r.body?.rolledBack === false &&
      r.body?.results?.length === 2 &&
      r.body.results.every((result) => result.ok === false && result.message === 'Action failed'),
    JSON.stringify(r.body).slice(0, 500),
  );
  check(
    'proposal execution service error logs only the unexpected error name',
    backend.logs().includes('Light action failed: unexpected Error'),
  );
  checkNoSecrets('proposal execution service error', backend, r);
  haState.failService = false;

  aiState.mode = 'hang';
  console.log('...waiting for provider timeout test (about 30 seconds)');
  r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-ok') });
  checkErrorShape('provider timeout', r, 504, GENERIC_MESSAGES.timeout);
  check(
    'provider timeout: safe diagnostic logged server-side',
    backend.logs().includes('AI chat error: timeout (HTTP 504): AI provider request timed out'),
  );
  checkNoSecrets('provider timeout', backend, r);
  aiState.mode = 'ok';

  await stopBackend(backend);

  backend = await startBackend({
    AI_API_KEY: '',
    AI_MODEL: '',
    BYTEPLUS_API_KEY: '',
    BYTEPLUS_MODEL: '',
  });
  check('F3 unconfigured backend starts', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    r = await api(backend, '/api/ai/config');
    check(
      'unconfigured AI config reports disabled without configuration names',
      r.status === 200 && r.body?.success === true && r.body?.configured === false,
      JSON.stringify(r.body),
    );
    checkNoSecrets('unconfigured AI config', backend, r);

    r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-ok') });
    checkErrorShape('unconfigured AI chat', r, 503, GENERIC_MESSAGES.notConfigured);
    check(
      'unconfigured AI chat preserves configured=false',
      r.body?.configured === false,
      JSON.stringify(r.body),
    );
    checkNoSecrets('unconfigured AI chat', backend, r);

    r = await api(backend, '/api/ai/automation', {
      method: 'POST',
      body: automationBody('Please create a valid automation preview'),
    });
    checkErrorShape('unconfigured AI automation', r, 503, GENERIC_MESSAGES.notConfigured);
    checkNoSecrets('unconfigured AI automation', backend, r);

    r = await api(backend, '/api/ai/insights/observation', { method: 'POST', body: {} });
    checkErrorShape('unconfigured AI observation', r, 503, GENERIC_MESSAGES.notConfigured);
    checkNoSecrets('unconfigured AI observation', backend, r);
  }
  await stopBackend(backend);

  const closedPort = await freePort();
  backend = await startBackend({
    AI_BASE_URL: `http://127.0.0.1:${closedPort}${PROVIDER_BASE_PATH}`,
  });
  check('F3 backend with unreachable provider starts', backend.healthy, backend.logs().slice(-500));
  if (backend.healthy) {
    r = await api(backend, '/api/ai/chat', { method: 'POST', body: chatBody('ai-ok') });
    checkErrorShape('provider network failure', r, 502, GENERIC_MESSAGES.unavailable);
    check(
      'provider network failure logs a sanitized diagnostic code',
      /AI chat error: network_error \(HTTP 502\): AI provider request failed \([A-Za-z0-9_.-]{1,40}\)/.test(backend.logs()),
      backend.logs().slice(-400),
    );
    checkNoSecrets('provider network failure', backend, r);
    check(
      'provider network failure logs contain no provider URL',
      !backend.logs().includes(`:${closedPort}`),
    );
  }
  await stopBackend(backend);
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
