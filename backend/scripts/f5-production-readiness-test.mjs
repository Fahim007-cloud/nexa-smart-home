import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { validateRedisUrl, RedisConfigurationError } from '../redis.ts';
import { getDatabasePoolConfig } from '../database.ts';
import { ensureTestRedis } from './test-redis.mjs';
import { createProductionTestEnv, enableTestIsolation } from './test-isolation.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const require = createRequire(path.join(backendDir, 'package.json'));
const jwt = require('jsonwebtoken');

enableTestIsolation();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passes = 0;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 700)}` : ''}`);
  }
}

function redisCode(raw, options) {
  try {
    validateRedisUrl(raw, options);
    return 'accepted';
  } catch (error) {
    return error instanceof RedisConfigurationError ? error.code : 'unexpected';
  }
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

async function waitForHealth(port, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

function testRedisUrlValidation() {
  console.log('\n===== A. Redis URL policy =====');
  check('rediss remote URL accepted in production', redisCode('rediss://default:pw@example.upstash.io:6379', { production: true }) === 'accepted');
  check('plaintext remote URL rejected', redisCode('redis://example.com:6379', { production: false, allowInsecureLocal: true }) === 'remote_plaintext_forbidden');
  check('plaintext remote URL never bypassed by local opt-in', redisCode('redis://user:secret@example.com:6379', { production: true, allowInsecureLocal: true }) === 'remote_plaintext_forbidden');
  check('plaintext localhost accepted outside production', redisCode('redis://localhost:6379', { production: false }) === 'accepted');
  check('plaintext 127.0.0.1 accepted outside production', redisCode('redis://127.0.0.1:6379', { production: false }) === 'accepted');
  check('plaintext IPv6 loopback accepted outside production', redisCode('redis://[::1]:6379', { production: false }) === 'accepted');
  check('plaintext loopback rejected in production without opt-in', redisCode('redis://127.0.0.1:6379', { production: true, allowInsecureLocal: false }) === 'production_plaintext_forbidden');
  check('plaintext loopback accepted in production with opt-in', redisCode('redis://127.0.0.1:6379', { production: true, allowInsecureLocal: true }) === 'accepted');
  check('malformed URL rejected', redisCode('not a redis url', { production: false }) === 'invalid_url');
  check('unsupported protocol rejected', redisCode('http://127.0.0.1:6379', { production: false }) === 'unsupported_protocol');
}

function testPoolConfig() {
  console.log('\n===== B. Database pool configuration =====');
  const keys = ['DATABASE_POOL_MAX', 'DATABASE_IDLE_TIMEOUT_MS', 'DATABASE_CONNECT_TIMEOUT_MS'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    let config = getDatabasePoolConfig();
    check('pool defaults are max 5 / idle 30000 / connect 10000', config.max === 5 && config.idleTimeoutMillis === 30000 && config.connectionTimeoutMillis === 10000, JSON.stringify(config));
    process.env.DATABASE_POOL_MAX = '1';
    check('pool max below 2 is raised to 2', getDatabasePoolConfig().max === 2);
    process.env.DATABASE_POOL_MAX = '99';
    check('pool max above 20 is capped at 20', getDatabasePoolConfig().max === 20);
    process.env.DATABASE_POOL_MAX = 'not-a-number';
    check('invalid pool max falls back to 5', getDatabasePoolConfig().max === 5);
    process.env.DATABASE_POOL_MAX = '9';
    check('valid pool max is honored', getDatabasePoolConfig().max === 9);
    process.env.DATABASE_IDLE_TIMEOUT_MS = '10';
    process.env.DATABASE_CONNECT_TIMEOUT_MS = '999999';
    config = getDatabasePoolConfig();
    check('pool timeouts respect their bounds', config.idleTimeoutMillis === 1000 && config.connectionTimeoutMillis === 60000, JSON.stringify(config));
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

function seedDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-prod-'));
  const now = new Date().toISOString();
  const activity = [{
    id: 'act_seed_1',
    timestamp: now,
    type: 'motion_detected',
    entityId: 'binary_sensor.hall_motion',
    entityName: 'Hall Motion',
    room: 'Hall',
    state: 'on',
    description: 'Seed activity',
  }];
  const timer = [{ id: 'timer_seed', lightId: 'light.allowed', lightName: 'Allowed Light', room: 'Hall', delayMinutes: 5, isEnabled: true }];
  const automationState = {
    automations: [{
      id: 'auto_custom_1',
      name: 'Seed rule',
      description: '',
      trigger: { type: 'light_on', entityId: 'light.allowed', entityName: 'Allowed Light' },
      conditions: [],
      actions: [{ type: 'turn_off', entityId: 'light.allowed', entityName: 'Allowed Light' }],
      enabled: true,
      createdAt: now,
      lastExecuted: null,
      lastResult: null,
      cooldownSeconds: 5,
      lastTimeKey: null,
    }],
    schedules: [{
      id: 'schedule_seed_1',
      name: 'Seed schedule',
      lightId: 'light.allowed',
      lightName: 'Allowed Light',
      action: 'on',
      time: '03:15',
      days: [1, 2],
      enabled: true,
      createdAt: now,
      lastRunKey: null,
      lastRunAt: null,
    }],
    overrides: [],
    history: [{
      id: 'hist_seed_1',
      timestamp: now,
      automationId: 'auto_custom_1',
      automationName: 'Seed rule',
      event: 'manual_execution',
      result: 'success',
      message: 'Seed history',
    }],
  };
  fs.writeFileSync(path.join(dir, 'activity.json'), JSON.stringify(activity));
  fs.writeFileSync(path.join(dir, 'timers.json'), JSON.stringify(timer));
  fs.writeFileSync(path.join(dir, 'energy.json'), '[]');
  fs.writeFileSync(path.join(dir, 'automations.json'), JSON.stringify(automationState));
  return dir;
}

async function testProductionStrictWrites() {
  console.log('\n===== C. Production strict persistence and readiness =====');
  const testRedis = await ensureTestRedis();
  const dataDir = seedDataDir();
  const ADMIN = 'admin@prod-ready.test';
  const SECRET = 'f5-prod-ready-test-secret-0123456789abcdef0123456789';
  const DB_PASSWORD = 'PROD_READY_SECRET_PW_7c2f';
  const ALLOWED = 'https://nexa-prod-ready.test';
  const port = await freePort();
  const makeToken = () => jwt.sign(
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
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env: createProductionTestEnv({
      PORT: String(port),
      DATA_DIR: dataDir,
      CORS_ORIGINS: ALLOWED,
      AUTH_ADMIN_EMAIL: ADMIN,
      JWT_SECRET: SECRET,
      JWT_EXPIRES_IN: '10m',
      HA_BASE_URL: 'http://127.0.0.1:1',
      HA_ACCESS_TOKEN: 'test-only-ha-token',
      WS_BASE_URL: '',
      SOCKS_PROXY_URL: 'socks5://127.0.0.1:1055',
      ALLOWED_LIGHT_ENTITIES: 'light.allowed',
      REDIS_URL: testRedis.url,
      STORAGE_BACKEND: '',
      DATABASE_URL: `postgres://nexa:${DB_PASSWORD}@127.0.0.1:1/nexa`,
      DATABASE_CONNECT_TIMEOUT_MS: '1000',
      DB_RETRY_INTERVAL_MS: '60000',
      DATABASE_SKIP_RLS_MIGRATION: 'true',
      DB_RETENTION_ENABLED: 'false',
      RATE_LIMIT_GLOBAL_MAX: '5000',
      RATE_LIMIT_SENSITIVE_MAX: '2000',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));
  const healthy = await waitForHealth(port);
  const token = makeToken();
  async function api(route, options = {}) {
    const headers = { Origin: ALLOWED };
    if (options.auth !== false) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    let body = null;
    try { body = await response.json(); } catch {}
    return { status: response.status, body, text: JSON.stringify(body ?? {}) };
  }
  const isStorageUnavailable = (res) =>
    res.status === 503 && res.body?.success === false && res.body?.error === 'Persistent storage is unavailable';

  try {
    check('production backend stays alive with unreachable database', healthy, logs.slice(-700));
    if (healthy) {
      const health = await api('/health', { auth: false });
      check('liveness stays 200 during production database outage', health.status === 200 && health.body?.status === 'ok', health.text);
      const ready = await api('/ready', { auth: false });
      const storage = ready.body?.storage || {};
      check(
        'readiness returns 503 with strict diagnostics for configured disconnected production database',
        ready.status === 503 &&
          ready.body?.status === 'degraded' &&
          ready.body?.ready === false &&
          Array.isArray(ready.body?.issues) &&
          ready.body.issues.includes('storage_unavailable') &&
          ready.body?.securityStore?.required === true &&
          ready.body?.securityStore?.configured === true &&
          ready.body?.tailscale?.required === true &&
          storage.configured === true &&
          storage.connected === false &&
          storage.strictMode === true &&
          storage.writesAvailable === false &&
          storage.activeBackend === 'json-fallback',
        ready.text,
      );
      check('readiness exposes no database secrets', !ready.text.includes(DB_PASSWORD) && !ready.text.includes('postgres://'), ready.text);
      const before = await api('/api/automations');
      check('authenticated API reads still work during strict outage', before.status === 200 && before.body?.rules?.[0]?.id === 'auto_custom_1', before.text);

      let res = await api('/api/automations/auto_custom_1/enable', { method: 'POST', body: { enabled: false } });
      check('automation enable returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      let state = await api('/api/automations');
      check('rejected automation enable leaves state unchanged', state.body?.rules?.find((r) => r.id === 'auto_custom_1')?.enabled === true, state.text);

      res = await api('/api/automations/auto_custom_1', { method: 'DELETE' });
      check('automation delete returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/automations');
      check('rejected automation delete leaves state unchanged', state.body?.rules?.some((r) => r.id === 'auto_custom_1') === true, state.text);

      res = await api('/api/timers', { method: 'POST', body: { id: 'timer_seed', lightId: 'light.allowed', lightName: 'Allowed Light', room: 'Hall', delayMinutes: 7, isEnabled: false } });
      check('timer update returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/timers');
      const timerState = state.body?.timers?.[0];
      check('rejected timer update leaves state unchanged', timerState?.id === 'timer_seed' && timerState?.delayMinutes === 5 && timerState?.isEnabled === true, state.text);

      res = await api('/api/timers/timer_seed', { method: 'DELETE' });
      check('timer delete returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/timers');
      check('rejected timer delete leaves state unchanged', state.body?.timers?.some((t) => t.id === 'timer_seed') === true, state.text);

      res = await api('/api/schedules/schedule_seed_1/enable', { method: 'POST', body: { enabled: false } });
      check('schedule enable returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/schedules');
      check('rejected schedule enable leaves state unchanged', state.body?.schedules?.find((s) => s.id === 'schedule_seed_1')?.enabled === true, state.text);

      res = await api('/api/schedules/schedule_seed_1', { method: 'DELETE' });
      check('schedule delete returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/schedules');
      check('rejected schedule delete leaves state unchanged', state.body?.schedules?.some((s) => s.id === 'schedule_seed_1') === true, state.text);

      res = await api('/api/automations/history', { method: 'DELETE' });
      check('history clear returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/automations/history');
      check('rejected history clear leaves history unchanged', state.body?.count === 1 && state.body?.entries?.[0]?.id === 'hist_seed_1', state.text);

      res = await api('/api/activity', { method: 'DELETE' });
      check('activity clear returns safe 503 when strict storage is unavailable', isStorageUnavailable(res), `${res.status} ${res.text}`);
      state = await api('/api/activity');
      check('rejected activity clear leaves activity unchanged', state.body?.count === 1 && state.body?.events?.[0]?.id === 'act_seed_1', state.text);

      check('rejected writes do not create an outbox file', !fs.existsSync(path.join(dataDir, 'db-outbox.json')));
      check('strict write failures logged with safe code and no database secrets', logs.includes('DATABASE_PERSISTENCE_UNAVAILABLE') && !logs.includes(DB_PASSWORD) && !logs.includes('postgres://'), logs.slice(-900));
    }
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise((resolve) => {
        child.once('exit', resolve);
        setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
      });
    }
    try { await testRedis.stop(); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
}

async function stopChild(child) {
  if (child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => {
      child.once('exit', resolve);
      setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
        resolve();
      }, 3000);
    });
  }
}

async function spawnExpectStartupRefusal(env, timeoutMs = 15000) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));
  let exited = false;
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => {
      exited = true;
      clearTimeout(timer);
      resolve();
    });
  });
  if (!exited) await stopChild(child);
  return { exited, exitCode: child.exitCode, logs };
}

async function testInvalidRedisFailClosed() {
  console.log('\n===== D. Production configuration refusal and runtime Redis outage =====');
  const REDIS_PASSWORD = 'REDIS_SECRET_91b4';
  const badRedis = await spawnExpectStartupRefusal(createProductionTestEnv({
    REDIS_URL: `redis://redis_user:${REDIS_PASSWORD}@redis.example.invalid:6379`,
  }));
  check(
    'production backend refuses to start with rejected remote plaintext Redis URL',
    badRedis.exited && badRedis.exitCode !== 0 && badRedis.logs.includes('REDIS_URL') && badRedis.logs.includes('invalid_url'),
    badRedis.logs.slice(-800),
  );
  check(
    'production Redis refusal logs no credentials, host, or connection URL',
    !badRedis.logs.includes(REDIS_PASSWORD) && !badRedis.logs.includes('redis.example.invalid') && !badRedis.logs.includes('redis://'),
    badRedis.logs.slice(-800),
  );

  const jsonStorage = await spawnExpectStartupRefusal(createProductionTestEnv({
    STORAGE_BACKEND: 'json',
    DATABASE_URL: undefined,
  }));
  check(
    'production backend refuses STORAGE_BACKEND=json before listening',
    jsonStorage.exited && jsonStorage.exitCode !== 0 && jsonStorage.logs.includes('STORAGE_BACKEND') && jsonStorage.logs.includes('invalid_storage_backend'),
    jsonStorage.logs.slice(-800),
  );

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-badredis-'));
  const ADMIN = 'admin@badredis.test';
  const SECRET = 'f5-badredis-test-secret-0123456789abcdef0123456789';
  const DB_PASSWORD = 'RUNTIME_OUTAGE_DB_SECRET_51f2';
  const ALLOWED = 'https://nexa-badredis.test';
  const port = await freePort();
  const token = jwt.sign(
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
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: backendDir,
    env: createProductionTestEnv({
      PORT: String(port),
      DATA_DIR: dataDir,
      CORS_ORIGINS: ALLOWED,
      AUTH_ADMIN_EMAIL: ADMIN,
      JWT_SECRET: SECRET,
      JWT_EXPIRES_IN: '10m',
      HA_BASE_URL: 'http://127.0.0.1:1',
      HA_ACCESS_TOKEN: 'test-only-ha-token',
      WS_BASE_URL: '',
      SOCKS_PROXY_URL: 'socks5://127.0.0.1:1055',
      ALLOWED_LIGHT_ENTITIES: 'light.allowed',
      REDIS_URL: 'rediss://127.0.0.1:1',
      STORAGE_BACKEND: '',
      DATABASE_URL: `postgres://nexa:${DB_PASSWORD}@127.0.0.1:1/nexa`,
      DATABASE_CONNECT_TIMEOUT_MS: '500',
      DB_RETRY_INTERVAL_MS: '60000',
      DATABASE_SKIP_RLS_MIGRATION: 'true',
      DB_RETENTION_ENABLED: 'false',
      RATE_LIMIT_GLOBAL_MAX: '5000',
      RATE_LIMIT_SENSITIVE_MAX: '2000',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => (logs += chunk));
  child.stderr.on('data', (chunk) => (logs += chunk));
  const healthy = await waitForHealth(port);
  try {
    check('backend stays alive with a valid but unreachable Redis URL', healthy, logs.slice(-700));
    if (healthy) {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      check('liveness remains 200 during Redis and storage outages', health.status === 200);
      const readyRes = await fetch(`http://127.0.0.1:${port}/ready`);
      const ready = await readyRes.json();
      const readyText = JSON.stringify(ready);
      check(
        'readiness reports 503 and safe Redis diagnostics for runtime Redis outage',
        readyRes.status === 503 &&
          ready?.ready === false &&
          ready?.securityStore?.configured === true &&
          ready?.securityStore?.required === true &&
          ready?.securityStore?.ready === false &&
          ready?.securityStore?.status !== 'connected' &&
          Array.isArray(ready?.issues) &&
          ready.issues.includes('security_store_unavailable'),
        readyText,
      );
      check(
        'readiness does not expose Redis or database secrets',
        !readyText.includes(DB_PASSWORD) && !readyText.includes('rediss://') && !readyText.includes('postgres://') && !readyText.includes('127.0.0.1'),
        readyText,
      );
      const res = await fetch(`http://127.0.0.1:${port}/api/automations`, {
        headers: { Origin: ALLOWED, Authorization: `Bearer ${token}` },
      });
      let body = null;
      try { body = await res.json(); } catch {}
      check(
        'secured API fails closed with 503 when security store is unreachable at runtime',
        res.status === 503 && body?.success === false && body?.error === 'Security service unavailable',
        `${res.status} ${JSON.stringify(body)}`,
      );
      check(
        'runtime Redis outage logs no credentials or connection URLs',
        !logs.includes(DB_PASSWORD) && !logs.includes('rediss://') && !logs.includes('postgres://'),
        logs.slice(-900),
      );
    }
  } finally {
    await stopChild(child);
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
}

async function main() {
  testRedisUrlValidation();
  testPoolConfig();
  await testProductionStrictWrites();
  await testInvalidRedisFailClosed();
}

main()
  .catch((error) => {
    failures += 1;
    console.log('FAIL  test crashed ->', error?.stack || error);
  })
  .finally(() => {
    console.log(`\nRESULT: ${passes} passed, ${failures} failed`);
    process.exit(failures > 0 ? 1 : 0);
  });
