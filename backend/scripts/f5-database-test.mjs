// F5.1 persistent database migration tests.
// Uses pg-mem (an in-process PostgreSQL-compatible engine), a disposable Redis
// and temporary data directories only. No real database, Home Assistant,
// production data or paid service is touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { newDb } from 'pg-mem';
import { ensureTestRedis } from './test-redis.mjs';
import { createIsolatedEnv, enableTestIsolation } from './test-isolation.mjs';
import {
  PostgresStore,
  DataValidationError,
  normalizeActivityRecord,
  normalizeAutomation,
  normalizeHistoryEntry,
  normalizeOverride,
  normalizeSchedule,
  normalizeEnergySample,
  normalizeTimer,
} from '../postgresStore.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const migrationsDir = path.join(backendDir, 'migrations');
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
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 500)}` : ''}`);
  }
}

const nowIso = () => new Date().toISOString();

function makeAutomation(id, overrides = {}) {
  return {
    id,
    name: `Rule ${id}`,
    description: '',
    trigger: { type: 'light_on', entityId: 'light.allowed', entityName: 'Allowed' },
    conditions: [],
    actions: [{ type: 'turn_on', entityId: 'light.allowed', entityName: 'Allowed' }],
    enabled: true,
    createdAt: nowIso(),
    lastExecuted: null,
    lastResult: null,
    cooldownSeconds: 5,
    lastTimeKey: null,
    ...overrides,
  };
}

function makeSchedule(id, overrides = {}) {
  return {
    id,
    name: `Schedule ${id}`,
    lightId: 'light.allowed',
    lightName: 'Allowed',
    action: 'on',
    time: '03:15',
    days: [1, 2],
    enabled: true,
    createdAt: nowIso(),
    lastRunKey: null,
    lastRunAt: null,
    ...overrides,
  };
}

function makeOverride(id, overrides = {}) {
  return {
    id,
    entityId: 'light.allowed',
    entityName: 'Allowed',
    automationIds: ['auto_seed_1'],
    until: new Date(Date.now() + 3600_000).toISOString(),
    createdAt: nowIso(),
    ...overrides,
  };
}

function makeHistory(id, overrides = {}) {
  return {
    id,
    timestamp: nowIso(),
    automationId: 'auto_seed_1',
    automationName: 'Rule auto_seed_1',
    event: 'manual_execution',
    result: 'success',
    message: 'Manual run',
    ...overrides,
  };
}

function makeActivity(id, overrides = {}) {
  return {
    id,
    timestamp: nowIso(),
    type: 'motion_detected',
    entityId: 'binary_sensor.motion',
    entityName: 'Motion',
    room: 'Hall',
    state: 'on',
    description: 'Motion detected',
    ...overrides,
  };
}

function makeTimer(id, overrides = {}) {
  return {
    id,
    lightId: 'light.allowed',
    lightName: 'Allowed',
    room: 'Hall',
    delayMinutes: 5,
    isEnabled: true,
    ...overrides,
  };
}

function makeMemoryPool(initialFail = false) {
  const memory = newDb();
  const { Pool } = memory.adapters.createPg();
  const base = new Pool();
  const state = { fail: initialFail, queries: 0 };
  const assertUp = () => {
    state.queries += 1;
    if (state.fail) {
      const error = new Error('connect ECONNREFUSED 127.0.0.1:1');
      error.code = 'ECONNREFUSED';
      throw error;
    }
  };
  const pool = {
    async query(text, params) {
      assertUp();
      return base.query(text, params);
    },
    async connect() {
      assertUp();
      const client = await base.connect();
      return {
        query: (text, params) => client.query(text, params),
        release: () => client.release(),
      };
    },
    async end() {
      return base.end();
    },
    on() {},
  };
  return { pool, state, base };
}

function listenFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port, timeoutMs = 25000) {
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

// ===== A. Schema migrations, CRUD and validation =====

async function testSchemaAndCrud() {
  console.log('\n===== A. Schema migration idempotency, CRUD and validation =====');
  const { pool, base } = makeMemoryPool();
  const store = new PostgresStore(pool);
  try {
    const first = await store.migrate({ skipSupabaseRls: true });
    check(
      'initial schema and retention migrations apply once',
      first.applied.includes('001_initial_schema.sql') &&
        first.applied.includes('003_retention_indexes.sql') &&
        first.applied.length === 2,
      JSON.stringify(first),
    );
    const second = await store.migrate({ skipSupabaseRls: true });
    check(
      'second migration run is idempotent and applies nothing',
      second.applied.length === 0 &&
        second.skipped.includes('001_initial_schema.sql') &&
        second.skipped.includes('003_retention_indexes.sql'),
      JSON.stringify(second),
    );
    const ledger = await base.query('SELECT COUNT(*)::int AS count FROM nexa_schema_migrations');
    check('migration ledger contains one row per applied file', ledger.rows[0]?.count === 2, JSON.stringify(ledger.rows));
    const sqlFiles = fs.readdirSync(migrationsDir).filter((file) => file.endsWith('.sql'));
    check(
      'Supabase RLS and retention migration files exist and are separate',
      sqlFiles.includes('001_initial_schema.sql') &&
        sqlFiles.includes('002_supabase_rls.sql') &&
        sqlFiles.includes('003_retention_indexes.sql'),
      JSON.stringify(sqlFiles),
    );
    const rlsSql = fs.readFileSync(path.join(migrationsDir, '002_supabase_rls.sql'), 'utf8');
    check(
      'RLS migration enables row-level security on all NEXA tables',
      ['nexa_activity_events', 'nexa_automations', 'nexa_schedules', 'nexa_manual_overrides', 'nexa_automation_history', 'nexa_energy_samples', 'nexa_light_timers'].every(
        (table) => rlsSql.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),
      ),
    );

    // Activity CRUD
    await store.upsertActivity(makeActivity('act_1'));
    await store.upsertActivity(makeActivity('act_1', { description: 'Updated motion' }));
    let activities = await store.loadActivities();
    check(
      'activity upsert updates by id without duplicates',
      activities.length === 1 && activities[0]?.description === 'Updated motion',
      JSON.stringify(activities),
    );
    await store.clearActivities();
    activities = await store.loadActivities();
    check('activity clear removes rows', activities.length === 0);

    // Automation CRUD
    await store.upsertAutomation(makeAutomation('auto_1'), 0);
    await store.upsertAutomation(makeAutomation('auto_1', { name: 'Updated Rule', enabled: false }), 0);
    let automations = await store.loadAutomations();
    check(
      'automation upsert preserves one row and updates fields',
      automations.length === 1 && automations[0]?.name === 'Updated Rule' && automations[0]?.enabled === false,
      JSON.stringify(automations),
    );
    await store.upsertAutomation(makeAutomation('auto_2'), 1);
    await store.deleteAutomation('auto_1');
    automations = await store.loadAutomations();
    check('automation delete removes only the target', automations.length === 1 && automations[0]?.id === 'auto_2');

    // Schedule CRUD
    await store.upsertSchedule(makeSchedule('sched_1'));
    await store.upsertSchedule(makeSchedule('sched_1', { time: '04:30', enabled: false }), 0);
    let schedules = await store.loadSchedules();
    check(
      'schedule upsert updates and keeps array fields',
      schedules.length === 1 && schedules[0]?.time === '04:30' && schedules[0]?.days.length === 2 && schedules[0]?.enabled === false,
      JSON.stringify(schedules),
    );
    await store.deleteSchedule('sched_1');
    schedules = await store.loadSchedules();
    check('schedule delete removes the row', schedules.length === 0);

    // Override CRUD
    await store.upsertOverride(makeOverride('ovr_1'));
    await store.upsertOverride(makeOverride('ovr_1', { automationIds: ['auto_2'], entityName: 'Updated' }));
    let overrides = await store.loadOverrides();
    check(
      'override upsert updates automation ids',
      overrides.length === 1 && overrides[0]?.entityName === 'Updated' && overrides[0]?.automationIds[0] === 'auto_2',
      JSON.stringify(overrides),
    );
    await store.deleteOverride('ovr_1');
    overrides = await store.loadOverrides();
    check('override delete removes the row', overrides.length === 0);

    // History CRUD
    await store.insertHistory(makeHistory('hist_1'));
    await store.insertHistory(makeHistory('hist_1'));
    let history = await store.loadHistory();
    check('history insert is idempotent by id', history.length === 1, JSON.stringify(history));
    await store.clearHistory();
    history = await store.loadHistory();
    check('history clear removes rows', history.length === 0);

    // Energy CRUD and deduplication
    const sampleTime = '2026-12-20T10:00:00.000Z';
    await store.insertEnergySamples([
      { entityId: 'sensor.power', timestamp: sampleTime, value: 10 },
      { entityId: 'sensor.power', timestamp: sampleTime, value: 10 },
      { entityId: 'sensor.power', timestamp: '2026-12-20T10:05:00.000Z', value: 12 },
    ]);
    const energy = await store.loadEnergySamples();
    check('energy samples keep unique entity+timestamp', energy.length === 2, JSON.stringify(energy));

    // Timer CRUD
    await store.upsertTimer(makeTimer('timer_1'), 0);
    await store.upsertTimer(makeTimer('timer_1', { delayMinutes: 15, isEnabled: false }), 0);
    let timers = await store.loadTimers();
    check(
      'timer upsert updates delay and enabled state',
      timers.length === 1 && timers[0]?.delayMinutes === 15 && timers[0]?.isEnabled === false,
      JSON.stringify(timers),
    );
    await store.deleteTimer('timer_1');
    timers = await store.loadTimers();
    check('timer delete removes the row', timers.length === 0);

    // Data validation at the database boundary
    const invalidCases = [
      ['activity missing id', () => normalizeActivityRecord({ timestamp: nowIso(), type: 'system', entityId: 'light.allowed' })],
      ['automation missing trigger', () => normalizeAutomation({ id: 'bad', name: 'Bad', actions: [] })],
      ['schedule invalid light id', () => normalizeSchedule(makeSchedule('bad', { lightId: 'switch.bad' }))],
      ['schedule invalid time', () => normalizeSchedule(makeSchedule('bad', { time: '25:00' }))],
      ['override missing entity', () => normalizeOverride(makeOverride('bad', { entityId: 'light' }))],
      ['history invalid result', () => normalizeHistoryEntry(makeHistory('bad', { result: 'unknown' }))],
      ['energy non-finite value', () => normalizeEnergySample({ entityId: 'sensor.power', timestamp: nowIso(), value: Number.NaN })],
      ['timer delay out of range', () => normalizeTimer(makeTimer('bad', { delayMinutes: 0 }))],
    ];
    let allRejected = true;
    for (const [label, run] of invalidCases) {
      let rejected = false;
      try {
        run();
      } catch (error) {
        rejected = error instanceof DataValidationError;
      }
      if (!rejected) {
        allRejected = false;
        console.log(`      validation did not reject: ${label}`);
      }
    }
    check('all invalid records are rejected with DataValidationError', allRejected);
    let storeRejected = false;
    try {
      await store.upsertTimer(makeTimer('timer_bad', { delayMinutes: 9999 }));
    } catch (error) {
      storeRejected = error instanceof DataValidationError;
    }
    check('store rejects invalid timer before SQL write', storeRejected);
    timers = await store.loadTimers();
    check('rejected write leaves no partial row', timers.length === 0);
  } finally {
    await pool.end();
  }
}

// ===== B. Idempotent import and no duplicate rows =====

async function testImportIdempotency() {
  console.log('\n===== B. Migration import idempotency and duplicate prevention =====');
  const { pool } = makeMemoryPool();
  const store = new PostgresStore(pool);
  try {
    await store.migrate({ skipSupabaseRls: true });
    const duplicateEnergy = { entityId: 'sensor.power', timestamp: '2026-12-20T10:00:00.000Z', value: 10 };
    const snapshot = {
      activities: [makeActivity('act_m1'), makeActivity('act_m2')],
      automations: [makeAutomation('auto_m1')],
      schedules: [makeSchedule('sched_m1')],
      overrides: [makeOverride('ovr_m1')],
      history: [makeHistory('hist_m1')],
      energySamples: [duplicateEnergy, { ...duplicateEnergy }, { entityId: 'sensor.power', timestamp: '2026-12-20T10:05:00.000Z', value: 11 }],
      timers: [makeTimer('timer_m1')],
    };
    const first = await store.importSnapshot(snapshot);
    const afterFirst = await store.loadAll();
    const second = await store.importSnapshot(snapshot);
    const afterSecond = await store.loadAll();
    check(
      'first import writes all valid records',
      afterFirst.activities.length === 2 &&
        afterFirst.automations.length === 1 &&
        afterFirst.schedules.length === 1 &&
        afterFirst.overrides.length === 1 &&
        afterFirst.history.length === 1 &&
        afterFirst.energySamples.length === 2 &&
        afterFirst.timers.length === 1,
      JSON.stringify({ first: first.imported, counts: Object.fromEntries(Object.entries(afterFirst).map(([k, v]) => [k, v.length])) }),
    );
    check(
      'duplicate energy sample inside one import is stored once',
      afterFirst.energySamples.length === 2,
      JSON.stringify(afterFirst.energySamples),
    );
    check(
      'second import is idempotent and creates no duplicate records',
      JSON.stringify(Object.fromEntries(Object.entries(afterSecond).map(([k, v]) => [k, v.length]))) ===
        JSON.stringify(Object.fromEntries(Object.entries(afterFirst).map(([k, v]) => [k, v.length]))) &&
        second.imported.energySamples === 3 &&
        afterSecond.activities.length === 2 &&
        afterSecond.automations.length === 1 &&
        afterSecond.history.length === 1 &&
        afterSecond.timers.length === 1,
      JSON.stringify({ second: second.imported, counts: Object.fromEntries(Object.entries(afterSecond).map(([k, v]) => [k, v.length])) }),
    );
  } finally {
    await pool.end();
  }
}

// ===== C. Connection failure, JSON fallback, recovery =====

async function testFailureAndRecovery() {
  console.log('\n===== C. Database connection failure, JSON fallback and recovery =====');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-store-'));
  process.env.DATA_DIR = dataDir;
  process.env.STORAGE_BACKEND = '';
  process.env.DATABASE_SKIP_RLS_MIGRATION = 'true';
  process.env.DATABASE_URL = 'postgres://testuser:testsecret@127.0.0.1:1/testdb';
  process.env.DB_RETRY_INTERVAL_MS = '60000';

  fs.writeFileSync(path.join(dataDir, 'activity.json'), JSON.stringify([makeActivity('act_seed')], null, 2));
  fs.writeFileSync(path.join(dataDir, 'energy.json'), JSON.stringify([{ entityId: 'sensor.power', timestamp: '2026-12-20T09:00:00.000Z', value: 5 }]));
  fs.writeFileSync(
    path.join(dataDir, 'automations.json'),
    JSON.stringify({
      automations: [makeAutomation('auto_seed_1'), makeAutomation('auto_seed_2')],
      schedules: [makeSchedule('sched_seed')],
      overrides: [makeOverride('ovr_seed')],
      history: [makeHistory('hist_seed')],
    }),
  );
  fs.writeFileSync(path.join(dataDir, 'timers.json'), JSON.stringify([makeTimer('timer_seed')]));

  const { initDatabase, getPostgresStore, shutdownDatabase, retryDatabaseConnection, flushPendingDatabaseWrites, sanitizeDbError } = await import('../database.ts');
  const { loadActivityStore, addActivity, listActivities, flushNow } = await import('../activityStore.ts');
  const {
    loadAutomationStore,
    getAutomations,
    getSchedules,
    getOverrides,
    getHistory,
    upsertAutomation,
    removeAutomation,
    upsertSchedule,
    addHistory,
    flushStore,
  } = await import('../automationStore.ts');
  const { loadEnergyStore, addEnergySamples, listEnergySamples, flushEnergyStore } = await import('../energyStore.ts');
  const { loadTimerStore, upsertTimer, listTimers, flushTimerStore } = await import('../timerStore.ts');

  const { pool, state } = makeMemoryPool(true);
  try {
    const init = await initDatabase({ poolFactory: () => pool, skipSupabaseRls: true });
    check(
      'backend storage initialization reports JSON fallback when PostgreSQL is down',
      init.connected === false && init.mode === 'json',
      JSON.stringify(init),
    );
    await loadActivityStore();
    await loadAutomationStore();
    await loadEnergyStore();
    await loadTimerStore();
    check(
      'JSON fallback loads every existing store when database is unavailable',
      listActivities().length === 1 &&
        getAutomations().length === 2 &&
        getSchedules().length === 1 &&
        getOverrides().length === 1 &&
        getHistory().length === 1 &&
        listEnergySamples().length === 1 &&
        listTimers().length === 1,
      JSON.stringify({
        activities: listActivities().length,
        automations: getAutomations().length,
        schedules: getSchedules().length,
        overrides: getOverrides().length,
        history: getHistory().length,
        energy: listEnergySamples().length,
        timers: listTimers().length,
      }),
    );

    // Writes while the database is down must stay in memory and in JSON files.
    removeAutomation('auto_seed_2');
    upsertAutomation(makeAutomation('auto_recovered', { name: 'Recovered Rule' }));
    upsertSchedule(makeSchedule('sched_offline'));
    addHistory(makeHistory('hist_offline', { automationId: 'auto_recovered' }));
    addActivity(makeActivity('act_offline', { description: 'Offline motion' }));
    addEnergySamples([{ entityId: 'sensor.power', timestamp: '2026-12-20T09:05:00.000Z', value: 6 }]);
    upsertTimer(makeTimer('timer_offline', { delayMinutes: 10 }));
    await flushStore();
    await flushNow();
    await flushEnergyStore();
    await flushTimerStore();
    const automationsFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'automations.json'), 'utf8'));
    const timersFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'timers.json'), 'utf8'));
    check(
      'writes during outage are preserved in JSON fallback files',
      automationsFile.automations.some((rule) => rule.id === 'auto_recovered') &&
        !automationsFile.automations.some((rule) => rule.id === 'auto_seed_2') &&
        automationsFile.schedules.some((sched) => sched.id === 'sched_offline') &&
        timersFile.some((timer) => timer.id === 'timer_offline'),
    );
    const sanitized = sanitizeDbError(new Error('connect postgres://testuser:testsecret@127.0.0.1:1/testdb failed'));
    check('database error output hides connection strings', !sanitized.includes('testsecret') && sanitized.includes('redacted'), sanitized);

    // Seed one record that exists only in PostgreSQL to verify immediate
    // reconciliation of database-only rows after recovery.
    state.fail = false;
    const dbOnlyStore = new PostgresStore(pool);
    await dbOnlyStore.migrate({ skipSupabaseRls: true });
    await dbOnlyStore.upsertAutomation(makeAutomation('auto_db_only', { name: 'Database Only' }), 2);
    state.fail = true;

    // Database recovers: queued operations replay and full state resyncs.
    state.fail = false;
    const recovered = await retryDatabaseConnection({ poolFactory: () => pool, skipSupabaseRls: true });
    await flushPendingDatabaseWrites();
    check('background retry reconnects after database recovery', recovered.connected === true && recovered.mode === 'postgres', JSON.stringify(recovered));
    const dbStore = getPostgresStore();
    const loaded = dbStore ? await dbStore.loadAll() : null;
    check(
      'database-only records are reconciled into memory immediately after recovery',
      getAutomations().some((rule) => rule.id === 'auto_db_only'),
      JSON.stringify(getAutomations().map((rule) => rule.id)),
    );
    check(
      'recovery syncs state without duplicates and replays offline delete',
      Boolean(loaded) &&
        loaded.automations.length === 3 &&
        loaded.automations.some((rule) => rule.id === 'auto_seed_1') &&
        loaded.automations.some((rule) => rule.id === 'auto_recovered') &&
        loaded.automations.some((rule) => rule.id === 'auto_db_only') &&
        !loaded.automations.some((rule) => rule.id === 'auto_seed_2') &&
        loaded.schedules.length === 2 &&
        loaded.overrides.length === 1 &&
        loaded.history.length === 2 &&
        loaded.activities.length === 2 &&
        loaded.energySamples.length === 2 &&
        loaded.timers.length === 2,
      JSON.stringify(
        loaded
          ? {
              automations: loaded.automations.map((item) => item.id),
              schedules: loaded.schedules.map((item) => item.id),
              overrides: loaded.overrides.length,
              history: loaded.history.length,
              activities: loaded.activities.length,
              energy: loaded.energySamples.length,
              timers: loaded.timers.length,
            }
          : null,
      ),
    );
    check(
      'recovered database has no duplicate ids in any table',
      Boolean(loaded) &&
        new Set(loaded.automations.map((item) => item.id)).size === loaded.automations.length &&
        new Set(loaded.schedules.map((item) => item.id)).size === loaded.schedules.length &&
        new Set(loaded.activities.map((item) => item.id)).size === loaded.activities.length &&
        new Set(loaded.history.map((item) => item.id)).size === loaded.history.length,
    );
  } finally {
    await shutdownDatabase();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

// ===== D. Backend API compatibility, authorization and allowlist =====

async function testBackendApi() {
  console.log('\n===== D. Backend API compatibility, authorization and allowlist =====');
  const testRedis = await ensureTestRedis();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-api-'));
  const ADMIN = 'admin@f5.test';
  const OTHER = 'other@f5.test';
  const SECRET = 'f5-test-only-jwt-secret-0123456789abcdef0123456789';
  const DB_PASSWORD = 'TOPSECRET_F5_PASSWORD_9a7c';
  const databaseUrl = `postgres://nexa:${DB_PASSWORD}@127.0.0.1:1/nexa`;

  fs.writeFileSync(path.join(dataDir, 'activity.json'), JSON.stringify([makeActivity('act_api')], null, 2));
  fs.writeFileSync(path.join(dataDir, 'energy.json'), JSON.stringify([]));
  fs.writeFileSync(
    path.join(dataDir, 'automations.json'),
    JSON.stringify({
      automations: [makeAutomation('auto_api')],
      schedules: [makeSchedule('sched_api')],
      overrides: [makeOverride('ovr_api', { automationIds: ['auto_api'] })],
      history: [makeHistory('hist_api', { automationId: 'auto_api' })],
    }),
  );
  fs.writeFileSync(path.join(dataDir, 'timers.json'), JSON.stringify([makeTimer('timer_api')]));

  const makeToken = (email = ADMIN) =>
    jwt.sign({ sub: email, email, jti: randomUUID() }, SECRET, { algorithm: 'HS256', expiresIn: '10m' });

  const backends = [];
  async function startBackend() {
    await testRedis.flush();
    const port = await listenFreePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
      cwd: backendDir,
      env: {
        ...createIsolatedEnv(),
        NODE_ENV: 'test',
        PORT: String(port),
        DATA_DIR: dataDir,
        CORS_ORIGINS: '',
        AUTH_ADMIN_EMAIL: ADMIN,
        JWT_SECRET: SECRET,
        JWT_EXPIRES_IN: '10m',
        HA_BASE_URL: 'http://127.0.0.1:1',
        HA_ACCESS_TOKEN: '',
        WS_BASE_URL: '',
        SOCKS_PROXY_URL: '',
        ALLOWED_LIGHT_ENTITIES: 'light.allowed',
        REDIS_URL: testRedis.url,
        DATABASE_URL: databaseUrl,
        DATABASE_CONNECT_TIMEOUT_MS: '2000',
        DB_RETRY_INTERVAL_MS: '60000',
        DATABASE_SKIP_RLS_MIGRATION: 'true',
        RATE_LIMIT_GLOBAL_MAX: '5000',
        RATE_LIMIT_SENSITIVE_MAX: '2000',
        RATE_LIMIT_LOGIN_MAX: '1000',
        RATE_LIMIT_WS_TICKET_MAX: '1000',
        RATE_LIMIT_REFRESH_MAX: '1000',
        RATE_LIMIT_MFA_MAX: '1000',
        RATE_LIMIT_MFA_MANAGE_MAX: '1000',
        AUDIT_API_RATE_LIMIT_MAX: '5000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (chunk) => (logs += chunk));
    child.stderr.on('data', (chunk) => (logs += chunk));
    const backend = { port, child, logs: () => logs, stopped: false };
    backends.push(backend);
    backend.healthy = await waitForHealth(port);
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
          try {
            backend.child.kill('SIGKILL');
          } catch {}
          resolve();
        }, 3000);
      });
    }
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
    try {
      body = await response.json();
    } catch {}
    return { status: response.status, body };
  }

  try {
    const backend = await startBackend();
    check('backend starts and stays healthy while PostgreSQL is unreachable', backend.healthy, backend.logs().slice(-600));
    if (!backend.healthy) return;
    const logs = backend.logs();
    check(
      'startup logs do not expose the database URL or password',
      !logs.includes(DB_PASSWORD) && !logs.includes('postgres://'),
      logs.slice(-600),
    );
    check('startup logs show JSON fallback was selected', logs.includes('JSON fallback'), logs.slice(-600));

    const token = makeToken();
    const otherToken = makeToken(OTHER);

    let r = await api(backend, '/api/automations', { token: null });
    check('automations endpoint without token -> 401', r.status === 401, `status=${r.status}`);
    r = await api(backend, '/api/security/audit/events', { token: otherToken });
    check('non-admin token cannot read admin audit API -> 403', r.status === 403, `status=${r.status}`);

    r = await api(backend, '/api/automations', { token });
    check(
      'GET /api/automations keeps existing response shape from JSON fallback',
      r.status === 200 &&
        Array.isArray(r.body?.rules) &&
        r.body.rules.length === 1 &&
        r.body.rules[0]?.id === 'auto_api' &&
        Array.isArray(r.body?.overrides) &&
        typeof r.body?.timezone === 'string' &&
        r.body?.count === 1,
      JSON.stringify(r.body).slice(0, 400),
    );
    r = await api(backend, '/api/activity', { token });
    check(
      'GET /api/activity keeps existing response shape and seeded events',
      r.status === 200 && r.body?.success === true && r.body?.events?.length === 1 && r.body?.count === 1,
      JSON.stringify(r.body).slice(0, 300),
    );
    r = await api(backend, '/api/timers', { token });
    check(
      'GET /api/timers keeps existing response shape and seeded timer',
      r.status === 200 && r.body?.success === true && r.body?.timers?.[0]?.id === 'timer_api',
      JSON.stringify(r.body).slice(0, 300),
    );
    r = await api(backend, '/api/automations/history', { token });
    check(
      'GET /api/automations/history keeps existing response shape',
      r.status === 200 && r.body?.success === true && r.body?.entries?.length === 1,
      JSON.stringify(r.body).slice(0, 300),
    );
    r = await api(backend, '/api/automations/overrides', { token });
    check(
      'GET /api/automations/overrides keeps existing response shape',
      r.status === 200 && r.body?.success === true && r.body?.overrides?.length === 1,
      JSON.stringify(r.body).slice(0, 300),
    );

    r = await api(backend, '/api/schedules', {
      method: 'POST',
      token,
      body: { name: 'F5 Disallowed', lightId: 'light.other', lightName: 'Other', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    check('light allowlist still rejects disallowed schedule -> 400', r.status === 400, `status=${r.status} ${JSON.stringify(r.body)}`);
    r = await api(backend, '/api/schedules', {
      method: 'POST',
      token,
      body: { name: 'F5 Allowed', lightId: 'light.allowed', lightName: 'Allowed', action: 'on', time: '03:15', days: [1], enabled: true },
    });
    const scheduleId = r.body?.schedule?.id || '';
    check(
      'POST /api/schedules keeps response shape and accepts allowlisted light',
      r.status === 200 &&
        Boolean(scheduleId) &&
        r.body?.schedule?.lightId === 'light.allowed' &&
        typeof r.body?.schedule?.nextRun === 'string',
      JSON.stringify(r.body).slice(0, 400),
    );

    r = await api(backend, '/api/timers', {
      method: 'POST',
      token,
      body: { lightId: 'light.other', lightName: 'Other', room: 'Hall', delayMinutes: 5, isEnabled: true },
    });
    check('light allowlist still rejects disallowed timer -> 400', r.status === 400, `status=${r.status} ${JSON.stringify(r.body)}`);
    r = await api(backend, '/api/timers', {
      method: 'POST',
      token,
      body: { lightId: 'light.allowed', lightName: 'Allowed', room: 'Hall', delayMinutes: 5, isEnabled: true },
    });
    const timerId = r.body?.timer?.id || '';
    check(
      'POST /api/timers keeps response shape and accepts allowlisted light',
      r.status === 200 && Boolean(timerId) && r.body?.timer?.lightId === 'light.allowed',
      JSON.stringify(r.body).slice(0, 400),
    );

    await sleep(900);
    const automationsOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'automations.json'), 'utf8'));
    const timersOnDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'timers.json'), 'utf8'));
    check(
      'writes persist to JSON fallback files while PostgreSQL is down',
      automationsOnDisk.schedules.some((item) => item.id === scheduleId) &&
        timersOnDisk.some((item) => item.id === timerId),
      JSON.stringify({ schedules: automationsOnDisk.schedules.map((item) => item.id), timers: timersOnDisk.map((item) => item.id) }),
    );

    await stopBackend(backend);
    const restarted = await startBackend();
    check('backend restarts with JSON fallback data intact', restarted.healthy, restarted.logs().slice(-500));
    if (restarted.healthy) {
      const scheduleList = await api(restarted, '/api/schedules', { token: makeToken() });
      const timerList = await api(restarted, '/api/timers', { token: makeToken() });
      check(
        'schedule and timer survive restart through JSON fallback',
        scheduleList.status === 200 &&
          scheduleList.body?.schedules?.some((item) => item.id === scheduleId) &&
          timerList.status === 200 &&
          timerList.body?.timers?.some((item) => item.id === timerId),
        JSON.stringify({ schedules: scheduleList.body?.schedules?.map((item) => item.id), timers: timerList.body?.timers?.map((item) => item.id) }),
      );
    }
  } finally {
    for (const backend of backends) await stopBackend(backend);
    try {
      await testRedis.stop();
    } catch {}
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
}

async function main() {
  if (!fs.existsSync(path.join(migrationsDir, '001_initial_schema.sql'))) {
    throw new Error('Migration files are missing');
  }
  await testSchemaAndCrud();
  await testImportIdempotency();
  await testFailureAndRecovery();
  await testBackendApi();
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
