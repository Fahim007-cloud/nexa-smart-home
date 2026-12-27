// Smoke test for Home Assistant traffic through the optional SOCKS5 proxy.
// Runs a local mock SOCKS5 proxy, a mock Home Assistant (REST + WebSocket)
// and a mock AI endpoint, then starts the real backend in three modes:
//   1. SOCKS_PROXY_URL set      -> HA REST, service calls and WS use the proxy
//   2. SOCKS_PROXY_URL empty    -> HA traffic goes directly (no proxy)
//   3. SOCKS_PROXY_URL dead     -> HA calls fail with an error, server stays up
// AI requests must never go through the proxy.
// No real secrets are printed; the JWT secret is read from backend/.env.
import net from 'node:net';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { ensureTestRedis } from './test-redis.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');
const { WebSocketServer } = require('ws');

function loadEnvFile(file) {
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const envFile = loadEnvFile(path.join(backendDir, '.env'));
const jwtSecret = envFile.JWT_SECRET || '';
if (!jwtSecret) throw new Error('JWT_SECRET missing in backend/.env');
const token = jwt.sign(
  { sub: envFile.AUTH_ADMIN_EMAIL || 'admin@nexa.local', email: envFile.AUTH_ADMIN_EMAIL || 'admin@nexa.local', jti: 'smoke-test-1' },
  jwtSecret,
  { algorithm: 'HS256', expiresIn: '10m' },
);

let testRedis;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ' -> ' + extra : ''}`);
  }
}

// ===== Mock SOCKS5 proxy (no auth, CONNECT only) =====
const proxyStats = { connections: [], channels: 0 };
const proxyServer = net.createServer((client) => {
  let phase = 0;
  let buf = Buffer.alloc(0);
  const upstream = { socket: null };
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
      proxyStats.connections.push(`${host}:${port}`);
      const socket = net.connect(port, host, () => {
        client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        if (buf.length) socket.write(buf);
        client.pipe(socket);
        socket.pipe(client);
      });
      socket.on('error', () => client.destroy());
      client.on('error', () => socket.destroy());
      upstream.socket = socket;
    }
  });
});

// ===== Mock Home Assistant REST + WebSocket =====
const haState = { state: 'off', calls: 0 };
const haServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/' || req.url === '/api') {
      res.writeHead(200);
      res.end(JSON.stringify({ message: 'API running.' }));
    } else if (req.url === '/api/states') {
      res.writeHead(200);
      res.end(JSON.stringify([
        { entity_id: 'light.test', state: haState.state, attributes: { friendly_name: 'Test Light', room: 'Test' }, last_changed: new Date().toISOString() },
      ]));
    } else if (req.url === '/api/states/light.test') {
      res.writeHead(200);
      res.end(JSON.stringify({ entity_id: 'light.test', state: haState.state, attributes: { friendly_name: 'Test Light' } }));
    } else if (req.url === '/api/auth') {
      res.writeHead(200, { 'x-ha-user': 'mock-user' });
      res.end(JSON.stringify({ message: 'ok' }));
    } else if (req.method === 'POST' && req.url.startsWith('/api/services/light/')) {
      haState.calls += 1;
      haState.state = req.url.endsWith('turn_on') ? 'on' : 'off';
      res.writeHead(200);
      res.end(JSON.stringify([]));
    } else {
      res.writeHead(404);
      res.end(JSON.stringify({ error: 'not found' }));
    }
  });
});
const haWss = new WebSocketServer({ server: haServer, path: '/api/websocket' });
const haWsStats = { connections: 0, authenticated: 0 };
haWss.on('connection', (ws) => {
  haWsStats.connections += 1;
  ws.send(JSON.stringify({ type: 'auth_required' }));
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'auth') {
      haWsStats.authenticated += 1;
      ws.send(JSON.stringify({ type: 'auth_ok' }));
    } else if (msg.type === 'ping') {
      ws.send(JSON.stringify({ id: msg.id, type: 'pong' }));
    } else if (msg.id !== undefined) {
      ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result: null }));
    }
  });
});

// ===== Mock AI endpoint =====
const aiCalls = { count: 0 };
const aiServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    aiCalls.count += 1;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'Mock AI reply' }, finish_reason: 'stop' }],
    }));
  });
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

async function waitForHealth(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startBackend(port, extraEnv) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-smoke-'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      // Always use the disposable test Redis, never a production REDIS_URL.
      REDIS_URL: testRedis ? testRedis.url : '',
      ALLOWED_LIGHT_ENTITIES: 'light.test',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d));
  child.stderr.on('data', (d) => (logs += d));
  const ok = await waitForHealth(port);
  return { child, ok, getLogs: () => logs, dataDir };
}

async function stopBackend(b) {
  if (!b || !b.child || b.child.exitCode !== null) return;
  b.child.kill();
  await new Promise((resolve) => {
    b.child.once('exit', resolve);
    setTimeout(() => { try { b.child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
  });
  try { fs.rmSync(b.dataDir, { recursive: true, force: true }); } catch {}
}

function api(port, p, init = {}) {
  return fetch(`http://127.0.0.1:${port}${p}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

async function main() {
  const proxyPort = await listen(proxyServer);
  const haPort = await listen(haServer);
  const aiPort = await listen(aiServer);
  const haBase = `http://127.0.0.1:${haPort}`;
  console.log(`mock socks5=127.0.0.1:${proxyPort} mock HA=${haBase} mock AI=http://127.0.0.1:${aiPort}`);

  let backend;
  testRedis = await ensureTestRedis();
  try {
    // ----- Mode 1: proxy enabled -----
    console.log('\nMode 1: SOCKS_PROXY_URL set');
    backend = await startBackend(3111, {
      HA_BASE_URL: haBase,
      WS_BASE_URL: `ws://127.0.0.1:${haPort}/api/websocket`,
      HA_ACCESS_TOKEN: 'mock-ha-token',
      SOCKS_PROXY_URL: `socks5://127.0.0.1:${proxyPort}`,
      AI_PROVIDER: 'openai',
      AI_API_KEY: 'mock-ai-key',
      AI_MODEL: 'mock-model',
      AI_BASE_URL: `http://127.0.0.1:${aiPort}`,
    });
    check('backend starts with proxy configured', backend.ok, backend.getLogs().slice(-400));
    check('startup log says SOCKS5 proxy is used', backend.getLogs().includes('configured SOCKS5 proxy'));

    let r = await api(3111, '/api/ha/lights');
    let json = await r.json();
    check('GET /api/ha/lights succeeds through proxy', r.status === 200 && json.lights?.length === 1, `status=${r.status}`);
    check('proxy forwarded the REST request to mock HA', proxyStats.connections.some((c) => c === `127.0.0.1:${haPort}`), proxyStats.connections.join(','));

    r = await api(3111, '/api/status');
    json = await r.json();
    check('GET /api/status reaches HA /api/ through proxy', r.status === 200 && json.ha?.rest === 'connected', JSON.stringify(json.ha?.rest));

    // Wait for the HA WebSocket to connect through the proxy.
    for (let i = 0; i < 40 && haWsStats.authenticated === 0; i += 1) await sleep(100);
    check('HA WebSocket authenticates through proxy', haWsStats.authenticated >= 1, `connections=${haWsStats.connections}`);
    r = await api(3111, '/api/status');
    json = await r.json();
    check('GET /api/status reports HA WebSocket connected', json.ha?.ws === 'connected', JSON.stringify(json.ha?.ws));

    const callsBefore = haState.calls;
    r = await api(3111, '/api/ha/lights/light.test/toggle', { method: 'POST' });
    check('toggle service call succeeds through proxy', r.status === 200 && haState.calls === callsBefore + 1, `status=${r.status}`);

    r = await api(3111, '/api/ha/test-connection');
    json = await r.json();
    check('test-connection succeeds through proxy', r.status === 200 && json.reachable === true && json.user === 'mock-user', JSON.stringify(json));

    const proxyCountBeforeAi = proxyStats.channels;
    r = await api(3111, '/api/ai/chat', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
    });
    check('AI chat still works', r.status === 200 && aiCalls.count === 1, `status=${r.status}`);
    const newConnections = proxyStats.connections.slice(proxyCountBeforeAi);
    check('AI request is not routed through the HA proxy', !newConnections.some((c) => c.endsWith(`:${aiPort}`)), newConnections.join(','));

    await stopBackend(backend);
    backend = null;

    // ----- Mode 2: direct connection -----
    console.log('\nMode 2: SOCKS_PROXY_URL empty (direct)');
    const channelsBefore = proxyStats.channels;
    const wsAuthBefore = haWsStats.authenticated;
    backend = await startBackend(3112, {
      HA_BASE_URL: haBase,
      WS_BASE_URL: `ws://127.0.0.1:${haPort}/api/websocket`,
      HA_ACCESS_TOKEN: 'mock-ha-token',
      SOCKS_PROXY_URL: '',
      AI_PROVIDER: 'openai',
      AI_API_KEY: 'mock-ai-key',
      AI_MODEL: 'mock-model',
      AI_BASE_URL: `http://127.0.0.1:${aiPort}`,
    });
    check('backend starts with empty SOCKS_PROXY_URL', backend.ok, backend.getLogs().slice(-400));
    check('startup log says direct connection', backend.getLogs().includes('direct connection'));

    r = await api(3112, '/api/ha/lights');
    check('GET /api/ha/lights succeeds directly', r.status === 200);
    r = await api(3112, '/api/ha/lights/light.test/toggle', { method: 'POST' });
    check('toggle service call succeeds directly', r.status === 200);
    for (let i = 0; i < 40 && haWsStats.authenticated === wsAuthBefore; i += 1) await sleep(100);
    check('HA WebSocket connects directly', haWsStats.authenticated > wsAuthBefore);
    check('proxy was not used in direct mode', proxyStats.channels === channelsBefore, `new channels=${proxyStats.channels - channelsBefore}`);

    await stopBackend(backend);
    backend = null;

    // ----- Mode 3: proxy enabled but not reachable -----
    console.log('\nMode 3: SOCKS_PROXY_URL points to a dead proxy');
    const deadProxy = net.createServer();
    const deadPort = await listen(deadProxy);
    await new Promise((resolve) => deadProxy.close(resolve));

    backend = await startBackend(3113, {
      HA_BASE_URL: haBase,
      WS_BASE_URL: `ws://127.0.0.1:${haPort}/api/websocket`,
      HA_ACCESS_TOKEN: 'mock-ha-token',
      SOCKS_PROXY_URL: `socks5://127.0.0.1:${deadPort}`,
    });
    check('backend starts even when the proxy is down', backend.ok);
    const t0 = Date.now();
    r = await api(3113, '/api/ha/lights');
    const elapsed = Date.now() - t0;
    check('HA REST call fails cleanly when proxy is down', r.status === 500, `status=${r.status}`);
    check('failing call returns quickly (no 10s hang)', elapsed < 5000, `${elapsed}ms`);
    const authFree = await fetch('http://127.0.0.1:3113/health');
    check('server stays up after proxy failure', authFree.status === 200);

    await stopBackend(backend);
    backend = null;
  } finally {
    await stopBackend(backend);
    if (testRedis) await testRedis.stop();
    proxyServer.close();
    haWss.close();
    haServer.close();
    aiServer.close();
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('Test error:', err);
  process.exit(1);
});
