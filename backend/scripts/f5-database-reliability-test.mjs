// F5.2 database reliability tests: durable outbox across restart, create/update/
// delete recovery, duplicate prevention, interrupted recovery, overflow
// compaction, reconnect diagnostics, retention boundaries, and readiness routes.
// Uses pg-mem (in-process PostgreSQL engine), disposable Redis and temp folders.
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
import { PostgresStore, normalizeActivityRecord, normalizeAutomation, normalizeHistoryEntry, normalizeOverride, normalizeSchedule, normalizeEnergySample, normalizeTimer } from '../postgresStore.ts';
import { runRetentionOnce, getRetentionConfig } from '../retention.ts';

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
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 600)}` : ''}`);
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
    automationIds: ['auto_update_seed'],
    until: new Date(Date.now() + 3600_000).toISOString(),
    createdAt: nowIso(),
    ...overrides,
  };
}

function makeHistory(id, overrides = {}) {
  return {
    id,
    timestamp: nowIso(),
    automationId: 'auto_update_seed',
    automationName: 'Rule auto_update_seed',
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
  const state = { fail: initialFail, failPattern: null, failOnMatch: 1, patternMatches: 0 };
  const check = (text) => {
    if (state.fail) {
      const error = new Error('connect ECONNREFUSED 127.0.0.1:1');
      error.code = 'ECONNREFUSED';
      throw error;
    }
    if (state.failPattern && state.failPattern.test(text)) {
      state.patternMatches += 1;
      if (state.patternMatches >= state.failOnMatch) {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:1');
        error.code = 'ECONNREFUSED';
        throw error;
      }
    }
  };
  const pool = {
    async query(text, params) {
      check(String(text));
      return base.query(text, params);
    },
    async connect() {
      check('');
      const client = await base.connect();
      return {
        query: (text, params) => {
          check(String(text));
          return client.query(text, params);
        },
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

function readOutbox(dataDir) {
  const file = path.join(dataDir, 'db-outbox.json');
  if (!fs.existsSync(file)) return { exists: false, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { exists: true, entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
  } catch {
    return { exists: true, entries: [], corrupt: true };
  }
}

function writeOutbox(dataDir, entries) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'db-outbox.json'),
    JSON.stringify({ version: 1, nextSeq: entries.length + 1, entries }, null, 2),
    'utf8',
  );
}

const ENV_KEYS = [
  'DATA_DIR',
  'DATABASE_URL',
  'STORAGE_BACKEND',
  'DATABASE_CONNECT_TIMEOUT_MS',
  'DB_RETRY_INTERVAL_MS',
  'DB_OUTBOX_MAX_OPERATIONS',
  'DATABASE_SKIP_RLS_MIGRATION',
  'DB_RETENTION_ENABLED',
  'DB_RETENTION_ACTIVITY_DAYS',
  'DB_RETENTION_HISTORY_DAYS',
  'DB_RETENTION_ENERGY_DAYS',
  'DB_RETENTION_BATCH_SIZE',
  'DB_RETENTION_MAX_BATCHES_PER_RUN',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}
function setBaseOutboxEnv(dataDir) {
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = 'postgres://testuser:testsecret@127.0.0.1:1/testdb';
  process.env.STORAGE_BACKEND = '';
  process.env.DATABASE_CONNECT_TIMEOUT_MS = '2000';
  process.env.DB_RETRY_INTERVAL_MS = '60000';
  process.env.DATABASE_SKIP_RLS_MIGRATION = 'true';
  process.env.DB_OUTBOX_MAX_OPERATIONS = '1000';
}

// ===== A. Retention disabled, boundaries, batching =====

async function testRetention() {
  console.log('\n===== A. Retention disabled, boundaries and batch limits =====');
  const { pool } = makeMemoryPool();
  const store = new PostgresStore(pool);
  const now = new Date('2026-12-24T12:00:00.000Z');
  const dayMs = 86_400_000;
  const before = (days) => new Date(now.getTime() - days * dayMs - 1).toISOString();
  const exactly = (days) => new Date(now.getTime() - days * dayMs).toISOString();
  const after = (days) => new Date(now.getTime() - days * dayMs + dayMs).toISOString();

  try {
    await store.migrate({ skipSupabaseRls: true });
    await store.upsertActivity(makeActivity('act_old_1', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_old_2', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_old_3', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_boundary', { timestamp: exactly(30) }));
    await store.upsertActivity(makeActivity('act_new', { timestamp: after(30) }));
    await store.insertHistory(makeHistory('hist_old', { timestamp: before(90) }));
    await store.insertHistory(makeHistory('hist_boundary', { timestamp: exactly(90) }));
    await store.insertHistory(makeHistory('hist_new', { timestamp: after(90) }));
    await store.insertEnergySamples([
      { entityId: 'sensor.power', timestamp: before(365), value: 1 },
      { entityId: 'sensor.power', timestamp: new Date(new Date(before(365)).getTime() - 1000).toISOString(), value: 2 },
      { entityId: 'sensor.power', timestamp: new Date(new Date(before(365)).getTime() - 2000).toISOString(), value: 3 },
      { entityId: 'sensor.power', timestamp: exactly(365), value: 4 },
      { entityId: 'sensor.power', timestamp: after(365), value: 5 },
    ]);

    // Environment default must be disabled.
    delete process.env.DB_RETENTION_ENABLED;
    check('retention is disabled by default', getRetentionConfig().enabled === false);
    process.env.DB_RETENTION_ENABLED = 'true';
    process.env.DB_RETENTION_ACTIVITY_DAYS = '45';
    process.env.DB_RETENTION_HISTORY_DAYS = '120';
    process.env.DB_RETENTION_ENERGY_DAYS = '400';
    const parsed = getRetentionConfig();
    check(
      'retention periods are configurable through environment',
      parsed.enabled === true && parsed.activityDays === 45 && parsed.historyDays === 120 && parsed.energyDays === 400,
      JSON.stringify(parsed),
    );
    delete process.env.DB_RETENTION_ENABLED;
    delete process.env.DB_RETENTION_ACTIVITY_DAYS;
    delete process.env.DB_RETENTION_HISTORY_DAYS;
    delete process.env.DB_RETENTION_ENERGY_DAYS;

    const disabledConfig = {
      enabled: false,
      activityDays: 30,
      historyDays: 90,
      energyDays: 365,
      intervalMinutes: 60,
      batchSize: 2,
      maxBatchesPerRun: 10,
    };
    const disabledResult = await runRetentionOnce(store, disabledConfig, now);
    const afterDisabled = await store.loadAll();
    check(
      'disabled retention deletes nothing',
      disabledResult.enabled === false &&
        disabledResult.deleted.activities === 0 &&
        disabledResult.deleted.history === 0 &&
        disabledResult.deleted.energySamples === 0 &&
        afterDisabled.activities.length === 5 &&
        afterDisabled.history.length === 3 &&
        afterDisabled.energySamples.length === 5,
      JSON.stringify({ deleted: disabledResult.deleted, counts: [afterDisabled.activities.length, afterDisabled.history.length, afterDisabled.energySamples.length] }),
    );

    const enabledConfig = { ...disabledConfig, enabled: true };
    const result = await runRetentionOnce(store, enabledConfig, now);
    const remaining = await store.loadAll();
    const activityIds = remaining.activities.map((item) => item.id).sort();
    const historyIds = remaining.history.map((item) => item.id).sort();
    check(
      'enabled retention deletes only records older than each cutoff',
      result.deleted.activities === 3 &&
        result.deleted.history === 1 &&
        result.deleted.energySamples === 3 &&
        JSON.stringify(activityIds) === JSON.stringify(['act_boundary', 'act_new']) &&
        JSON.stringify(historyIds) === JSON.stringify(['hist_boundary', 'hist_new']) &&
        remaining.energySamples.length === 2,
      JSON.stringify({ deleted: result.deleted, activityIds, historyIds, energy: remaining.energySamples.length }),
    );

    // Add more old rows and verify the per-run batch limit bounds one cycle.
    await store.upsertActivity(makeActivity('act_batch_1', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_batch_2', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_batch_3', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_batch_4', { timestamp: before(30) }));
    await store.upsertActivity(makeActivity('act_batch_5', { timestamp: before(30) }));
    const bounded = await runRetentionOnce(
      store,
      { ...enabledConfig, batchSize: 1, maxBatchesPerRun: 2 },
      now,
    );
    const afterBounded = await store.loadActivities();
    check(
      'one cleanup run respects batch size and max batches without blocking',
      bounded.deleted.activities === 2 && afterBounded.length === 5,
      JSON.stringify({ deleted: bounded.deleted.activities, remaining: afterBounded.length }),
    );
    const cleanupIndexes = fs.readFileSync(path.join(migrationsDir, '003_retention_indexes.sql'), 'utf8');
    check(
      'retention indexes exist for cleanup tables',
      cleanupIndexes.includes('idx_nexa_activity_cleanup') &&
        cleanupIndexes.includes('idx_nexa_history_cleanup') &&
        cleanupIndexes.includes('idx_nexa_energy_cleanup'),
    );
  } finally {
    await pool.end();
  }
}

// ===== B. Restart during outage, create/update/delete recovery =====

async function testRestartOutageOutbox() {
  console.log('\n===== B. Restart during outage and create/update/delete recovery =====');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f52-restart-'));
  const scenarioPath = path.join(os.tmpdir(), `nexa-f52-scenario-${Date.now()}.json`);
  const database = await import('../database.ts');
  await database.shutdownDatabase();
  setBaseOutboxEnv(dataDir);

  const { pool } = makeMemoryPool();
  const preStore = new PostgresStore(pool);
  try {
    // Database exists with records that the outage will update and delete.
    await preStore.migrate({ skipSupabaseRls: true });
    await preStore.upsertAutomation(makeAutomation('auto_update_seed', { name: 'Original Name' }), 0);
    await preStore.upsertAutomation(makeAutomation('auto_delete_seed'), 1);
    await preStore.upsertSchedule(makeSchedule('sched_delete_seed'), 0);
    await preStore.upsertOverride(makeOverride('ovr_delete_seed', { automationIds: ['auto_delete_seed'] }), 0);
    await preStore.upsertTimer(makeTimer('timer_delete_seed'), 0);

    const operations = [
      { type: 'automation.upsert', automation: makeAutomation('auto_create', { name: 'Created In Outage' }), sortOrder: 0 },
      { type: 'automation.upsert', automation: makeAutomation('auto_update_seed', { name: 'Updated In Outage' }), sortOrder: 1 },
      { type: 'automation.delete', id: 'auto_delete_seed' },
      { type: 'schedule.upsert', schedule: makeSchedule('sched_restart'), sortOrder: 0 },
      { type: 'schedule.delete', id: 'sched_delete_seed' },
      { type: 'override.upsert', override: makeOverride('ovr_restart', { automationIds: ['auto_update_seed'] }), sortOrder: 1 },
      { type: 'override.delete', id: 'ovr_delete_seed' },
      { type: 'history.insert', entry: makeHistory('hist_restart') },
      { type: 'activity.upsert', record: makeActivity('act_restart') },
      { type: 'energy.insert', samples: [{ entityId: 'sensor.power', timestamp: '2026-12-20T09:00:00.000Z', value: 5 }] },
      { type: 'timer.upsert', timer: makeTimer('timer_restart', { delayMinutes: 10 }), sortOrder: 0 },
      { type: 'timer.delete', id: 'timer_delete_seed' },
    ];
    fs.writeFileSync(scenarioPath, JSON.stringify(operations), 'utf8');

    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/f5-outbox-child.mjs', scenarioPath], {
      cwd: backendDir,
      env: {
        ...createIsolatedEnv(),
        DATA_DIR: dataDir,
        DATABASE_URL: 'postgres://child:childsecret@127.0.0.1:1/childdb',
        STORAGE_BACKEND: '',
        DATABASE_CONNECT_TIMEOUT_MS: '2000',
        DB_RETRY_INTERVAL_MS: '60000',
        DATABASE_SKIP_RLS_MIGRATION: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childLogs = '';
    child.stdout.on('data', (chunk) => (childLogs += chunk));
    child.stderr.on('data', (chunk) => (childLogs += chunk));
    const childExit = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        resolve(-1);
      }, 15000);
    });
    const afterChild = readOutbox(dataDir);
    check('outage writes are persisted to the durable outbox before process exit', childExit === 0 && afterChild.entries.length > 0, `exit=${childExit} entries=${afterChild.entries.length} ${childLogs.slice(-300)}`);

    // Simulate a fresh backend start with a working database in the same data folder.
    const init = await database.initDatabase({ poolFactory: () => pool, skipSupabaseRls: true });
    check('backend start drains durable outbox from the previous process', init.connected === true, JSON.stringify(init));
    const afterParent = readOutbox(dataDir);
    const loaded = await preStore.loadAll();
    const autoStates = Object.fromEntries(loaded.automations.map((rule) => [rule.id, rule]));
    check(
      'pending creates and updates recover after restart',
      Boolean(loaded) &&
        loaded.automations.length === 2 &&
        autoStates.auto_create?.name === 'Created In Outage' &&
        autoStates.auto_update_seed?.name === 'Updated In Outage',
      JSON.stringify(loaded.automations.map((rule) => ({ id: rule.id, name: rule.name }))),
    );
    check(
      'pending deletes survive outage and restart for all stores',
      !autoStates.auto_delete_seed &&
        !loaded.schedules.some((item) => item.id === 'sched_delete_seed') &&
        loaded.schedules.some((item) => item.id === 'sched_restart') &&
        !loaded.overrides.some((item) => item.id === 'ovr_delete_seed') &&
        loaded.overrides.some((item) => item.id === 'ovr_restart') &&
        !loaded.timers.some((item) => item.id === 'timer_delete_seed') &&
        loaded.timers.some((item) => item.id === 'timer_restart' && item.delayMinutes === 10),
      JSON.stringify({
        schedules: loaded.schedules.map((item) => item.id),
        overrides: loaded.overrides.map((item) => item.id),
        timers: loaded.timers.map((item) => item.id),
      }),
    );
    check(
      'activity, history and energy outbox operations recover after restart',
      loaded.activities.some((item) => item.id === 'act_restart') &&
        loaded.history.some((item) => item.id === 'hist_restart') &&
        loaded.energySamples.some((item) => item.entityId === 'sensor.power') &&
        afterParent.entries.length === 0,
      JSON.stringify({ activities: loaded.activities.length, history: loaded.history.length, energy: loaded.energySamples.length, outbox: afterParent.entries.length }),
    );
  } finally {
    await database.shutdownDatabase();
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(scenarioPath, { force: true });
    } catch {}
    restoreEnv();
  }
}

// ===== C. Duplicate prevention and interrupted recovery =====

async function testDuplicateAndInterruptedRecovery() {
  console.log('\n===== C. Duplicate prevention and interrupted recovery =====');
  const database = await import('../database.ts');
  try {
    // Duplicate opId entries are deduplicated on load; repeated upsert is idempotent.
    const dupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f52-dup-'));
    await database.shutdownDatabase();
    setBaseOutboxEnv(dupDir);
    writeOutbox(dupDir, [
      { opId: 'dup-1', seq: 1, createdAt: nowIso(), operation: { type: 'automation.upsert', automation: makeAutomation('auto_dup', { name: 'First' }) } },
      { opId: 'dup-1', seq: 2, createdAt: nowIso(), operation: { type: 'automation.upsert', automation: makeAutomation('auto_skip', { name: 'Should Not Run' }) } },
      { opId: 'op-2', seq: 3, createdAt: nowIso(), operation: { type: 'automation.upsert', automation: makeAutomation('auto_dup', { name: 'Second' }) } },
    ]);
    const dup = makeMemoryPool();
    const dupStore = new PostgresStore(dup.pool);
    try {
      const init = await database.initDatabase({ poolFactory: () => dup.pool, skipSupabaseRls: true });
      const dupLoaded = await dupStore.loadAll();
      check(
        'duplicate opIds are ignored and repeated upserts do not duplicate rows',
        init.connected === true &&
          dupLoaded.automations.length === 1 &&
          dupLoaded.automations[0]?.id === 'auto_dup' &&
          dupLoaded.automations[0]?.name === 'Second' &&
          !dupLoaded.automations.some((item) => item.id === 'auto_skip') &&
          readOutbox(dupDir).entries.length === 0,
        JSON.stringify(dupLoaded.automations),
      );
    } finally {
      await dup.pool.end();
      await database.shutdownDatabase();
      try {
        fs.rmSync(dupDir, { recursive: true, force: true });
      } catch {}
    }

    // Interrupted recovery: first write succeeds, second fails, outbox keeps it.
    const interruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f52-interrupt-'));
    setBaseOutboxEnv(interruptDir);
    writeOutbox(interruptDir, [
      { opId: 'int-1', seq: 1, createdAt: nowIso(), operation: { type: 'automation.upsert', automation: makeAutomation('auto_first') } },
      { opId: 'int-2', seq: 2, createdAt: nowIso(), operation: { type: 'automation.upsert', automation: makeAutomation('auto_second') } },
    ]);
    const broken = makeMemoryPool();
    broken.state.failPattern = /INSERT INTO nexa_automations/i;
    broken.state.failOnMatch = 2;
    broken.state.patternMatches = 0;
    try {
      const failed = await database.initDatabase({ poolFactory: () => broken.pool, skipSupabaseRls: true });
      const afterFail = readOutbox(interruptDir);
      const midStore = new PostgresStore(broken.pool);
      const midLoaded = await midStore.loadAutomations();
      const midDiag = database.getDatabaseDiagnostics();
      check(
        'interrupted recovery keeps the failed operation in the durable outbox',
        failed.connected === false &&
          midLoaded.length === 1 &&
          midLoaded[0]?.id === 'auto_first' &&
          afterFail.entries.length === 1 &&
          afterFail.entries[0]?.opId === 'int-2' &&
          midDiag.outboxPending === 1 &&
          midDiag.fallbackActive === true &&
          Boolean(midDiag.lastError),
        JSON.stringify({ connected: failed.connected, loaded: midLoaded.map((item) => item.id), outbox: afterFail.entries.map((item) => item.opId), diag: midDiag }),
      );

      // Repair the connection and retry: the remaining operation is applied once.
      broken.state.failPattern = null;
      broken.state.fail = false;
      const retried = await database.retryDatabaseConnection({ poolFactory: () => broken.pool, skipSupabaseRls: true });
      const finished = await midStore.loadAutomations();
      const finalDiag = database.getDatabaseDiagnostics();
      check(
        'database reconnect completes interrupted recovery without duplicates',
        retried.connected === true &&
          finished.length === 2 &&
          new Set(finished.map((item) => item.id)).size === 2 &&
          finished.some((item) => item.id === 'auto_first') &&
          finished.some((item) => item.id === 'auto_second') &&
          readOutbox(interruptDir).entries.length === 0 &&
          finalDiag.connected === true &&
          finalDiag.outboxPending === 0 &&
          finalDiag.lastError === null &&
          finalDiag.activeBackend === 'postgres',
        JSON.stringify({ retried, finished: finished.map((item) => item.id), outbox: readOutbox(interruptDir).entries.length, diag: finalDiag }),
      );
    } finally {
      await broken.pool.end();
      await database.shutdownDatabase();
      try {
        fs.rmSync(interruptDir, { recursive: true, force: true });
      } catch {}
    }
  } finally {
    restoreEnv();
  }
}

// ===== D. Durable queue overflow compaction =====

async function testOutboxOverflow() {
  console.log('\n===== D. Durable outbox overflow compaction =====');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f52-overflow-'));
  const database = await import('../database.ts');
  await database.shutdownDatabase();
  setBaseOutboxEnv(dataDir);
  process.env.DB_OUTBOX_MAX_OPERATIONS = '3';
  const controlled = makeMemoryPool(true);
  try {
    const down = await database.initDatabase({ poolFactory: () => controlled.pool, skipSupabaseRls: true });
    check('outbox overflow test starts in JSON fallback', down.connected === false && down.mode === 'json');
    for (let index = 1; index <= 7; index += 1) {
      database.queuePersist({ type: 'activity.upsert', record: makeActivity(`ovf_${index}`) });
    }
    const overflowDiag = database.getDatabaseDiagnostics();
    const overflowFile = readOutbox(dataDir);
    check(
      'durable outbox stays bounded when it reaches its limit',
      overflowDiag.outboxPending <= 3 &&
        overflowDiag.outboxOverflowCount >= 1 &&
        overflowFile.entries.length <= 3 &&
        overflowFile.entries.length >= 1,
      JSON.stringify({ pending: overflowDiag.outboxPending, overflows: overflowDiag.outboxOverflowCount, entries: overflowFile.entries.length }),
    );
    check(
      'overflow compaction uses one idempotent snapshot resync operation',
      overflowFile.entries.some((entry) => entry.operation.type === 'resync'),
      JSON.stringify(overflowFile.entries.map((entry) => entry.operation.type)),
    );

    controlled.state.fail = false;
    const recovered = await database.retryDatabaseConnection({ poolFactory: () => controlled.pool, skipSupabaseRls: true });
    const store = new PostgresStore(controlled.pool);
    const loaded = await store.loadActivities();
    const ids = loaded.map((item) => item.id).sort();
    check(
      'overflow compaction preserves every pending record after recovery',
      recovered.connected === true &&
        loaded.length === 7 &&
        Array.from({ length: 7 }, (_, index) => `ovf_${index + 1}`).every((id) => ids.includes(id)) &&
        readOutbox(dataDir).entries.length === 0,
      JSON.stringify({ recovered, ids, outbox: readOutbox(dataDir).entries.length }),
    );
  } finally {
    await database.shutdownDatabase();
    try {
      await controlled.pool.end();
    } catch {}
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
    restoreEnv();
  }
}

// ===== E. Readiness routes, logs and JSON fallback =====

async function listenFreePort() {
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

async function testReadinessRoutes() {
  console.log('\n===== E. Readiness routes, diagnostics and JSON fallback =====');
  const testRedis = await ensureTestRedis();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f52-ready-'));
  const ADMIN = 'admin@ready.test';
  const SECRET = 'f52-test-only-jwt-secret-0123456789abcdef0123456789';
  const DB_PASSWORD = 'READY_SECRET_PW_5b9d';
  fs.writeFileSync(path.join(dataDir, 'activity.json'), '[]');
  fs.writeFileSync(path.join(dataDir, 'energy.json'), '[]');
  fs.writeFileSync(path.join(dataDir, 'timers.json'), '[]');
  fs.writeFileSync(
    path.join(dataDir, 'automations.json'),
    JSON.stringify({ automations: [], schedules: [], overrides: [], history: [] }),
  );
  const makeToken = (email = ADMIN) =>
    jwt.sign({ sub: email, email, jti: randomUUID() }, SECRET, { algorithm: 'HS256', expiresIn: '10m' });
  const backends = [];

  async function startBackend(envOverrides) {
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
        DATABASE_CONNECT_TIMEOUT_MS: '2000',
        DB_RETRY_INTERVAL_MS: '60000',
        DATABASE_SKIP_RLS_MIGRATION: 'true',
        DB_RETENTION_ENABLED: 'false',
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
    const headers = { ...(options.headers || {}) };
    if (options.token !== null) headers.Authorization = `Bearer ${options.token || makeToken()}`;
    const response = await fetch(`http://127.0.0.1:${backend.port}${route}`, { headers });
    let body = null;
    try {
      body = await response.json();
    } catch {}
    return { status: response.status, body, text: JSON.stringify(body ?? {}) };
  }

  try {
    // Database configured but unreachable: JSON fallback is active and ready.
    const degraded = await startBackend({
      DATABASE_URL: `postgres://nexa:${DB_PASSWORD}@127.0.0.1:1/nexa`,
      STORAGE_BACKEND: '',
    });
    check('backend starts with unreachable database and stays alive', degraded.healthy, degraded.logs().slice(-500));
    if (degraded.healthy) {
      const health = await api(degraded, '/health', { token: null });
      check('liveness /health is 200 and does not fail on database outage', health.status === 200 && health.body?.status === 'ok', JSON.stringify(health.body));
      const ready = await api(degraded, '/ready', { token: null });
      const storage = ready.body?.storage || {};
      check(
        'readiness /ready reports degraded storage while JSON fallback stays usable',
        ready.status === 200 &&
          ready.body?.status === 'degraded' &&
          ready.body?.ready === true &&
          Array.isArray(ready.body?.issues) &&
          ready.body.issues.length === 0 &&
          ready.body?.securityStore?.configured === true &&
          ready.body?.securityStore?.required === true &&
          ready.body?.securityStore?.ready === true &&
          ready.body?.tailscale?.managed === false &&
          ready.body?.tailscale?.required === false &&
          ready.body?.homeAssistant?.configured === false &&
          ready.body?.homeAssistant?.required === false &&
          storage.configured === true &&
          storage.connected === false &&
          storage.mode === 'json' &&
          storage.activeBackend === 'json-fallback' &&
          storage.fallbackActive === true &&
          storage.outboxPending === 0,
        ready.text,
      );
      check('readiness response exposes no database secrets', !ready.text.includes(DB_PASSWORD) && !ready.text.includes('postgres://'), ready.text);
      let status = await api(degraded, '/api/database/status', { token: null });
      check('diagnostic endpoint requires authentication', status.status === 401, `status=${status.status}`);
      status = await api(degraded, '/api/database/status');
      check(
        'authenticated diagnostics report database and retention state without secrets',
        status.status === 200 &&
          status.body?.success === true &&
          status.body?.database?.configured === true &&
          status.body?.database?.connected === false &&
          status.body?.database?.activeBackend === 'json-fallback' &&
          status.body?.database?.retryScheduled === true &&
          status.body?.retention?.enabled === false &&
          !status.text.includes(DB_PASSWORD) &&
          !status.text.includes('postgres://'),
        status.text,
      );
      const list = await api(degraded, '/api/automations');
      check(
        'existing API response format remains intact in JSON fallback',
        list.status === 200 &&
          Array.isArray(list.body?.rules) &&
          Array.isArray(list.body?.overrides) &&
          typeof list.body?.timezone === 'string' &&
          typeof list.body?.count === 'number',
        JSON.stringify(list.body).slice(0, 300),
      );
      const system = await api(degraded, '/api/status');
      check(
        '/api/status keeps existing fields and adds separate database diagnostics',
        system.status === 200 && Boolean(system.body?.backend) && Boolean(system.body?.ha) && Boolean(system.body?.database),
        JSON.stringify(system.body).slice(0, 300),
      );
      const logs = degraded.logs();
      check(
        'startup logs show the active JSON fallback backend and hide credentials',
        logs.includes('active storage backend = JSON fallback') && !logs.includes(DB_PASSWORD) && !logs.includes('postgres://'),
        logs.slice(-500),
      );
    }
    await stopBackend(degraded);

    // No database configured: readiness is ready and storage is plain JSON.
    const plain = await startBackend({ DATABASE_URL: undefined, STORAGE_BACKEND: 'json' });
    check('backend starts in JSON-only mode', plain.healthy, plain.logs().slice(-400));
    if (plain.healthy) {
      const health = await api(plain, '/health', { token: null });
      const ready = await api(plain, '/ready', { token: null });
      check(
        'liveness and readiness succeed separately when no database is configured',
        health.status === 200 &&
          ready.status === 200 &&
          ready.body?.status === 'ready' &&
          ready.body?.ready === true &&
          Array.isArray(ready.body?.issues) &&
          ready.body.issues.length === 0 &&
          ready.body?.securityStore?.configured === true &&
          ready.body?.securityStore?.ready === true &&
          ready.body?.tailscale?.managed === false &&
          ready.body?.homeAssistant?.configured === false &&
          ready.body?.storage?.configured === false &&
          ready.body?.storage?.connected === false &&
          ready.body?.storage?.activeBackend === 'json' &&
          ready.body?.storage?.fallbackActive === false,
        ready.text,
      );
      check(
        'JSON-only startup logs name the active backend',
        plain.logs().includes('active storage backend = JSON'),
        plain.logs().slice(-400),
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
  try {
    await testRetention();
    await testRestartOutageOutbox();
    await testDuplicateAndInterruptedRecovery();
    await testOutboxOverflow();
    await testReadinessRoutes();
  } finally {
    restoreEnv();
  }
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
