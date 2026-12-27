import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActivityRecord } from './activityStore.js';
import type {
  Automation,
  AutomationAction,
  AutomationCondition,
  AutomationTrigger,
  HistoryEntry,
  ManualOverride,
  Schedule,
} from './automationStore.js';
import type { EnergySample } from './energyStore.js';
import type { LightTimer } from './timerStore.js';

// PostgreSQL persistence for NEXA data previously kept in local JSON files.
// All SQL uses server-side credentials only. Nothing in this module is sent to
// the frontend, and no database error message is allowed to expose the URL.

export class DataValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DataValidationError';
  }
}

export interface QueryResultLike {
  rows: any[];
}

export interface Queryable {
  query(text: string, params?: any[]): Promise<QueryResultLike>;
}

export interface QueryClient extends Queryable {
  release: () => void;
}

export interface ConnectableQueryable extends Queryable {
  connect?: () => Promise<QueryClient>;
  end?: () => Promise<void>;
  on?: (event: string, listener: (...args: any[]) => void) => unknown;
}

export interface StoreSnapshot {
  activities: ActivityRecord[];
  automations: Automation[];
  schedules: Schedule[];
  overrides: ManualOverride[];
  history: HistoryEntry[];
  energySamples: EnergySample[];
  timers: LightTimer[];
}

export interface MigrationOptions {
  migrationsDir?: string;
  skipSupabaseRls?: boolean;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

export interface ResyncTombstones {
  automations: string[];
  schedules: string[];
  overrides: string[];
  timers: string[];
}

export const PERSIST_OPERATION_TYPES = [
  'activity.upsert',
  'activity.clear',
  'automation.upsert',
  'automation.delete',
  'schedule.upsert',
  'schedule.delete',
  'override.upsert',
  'override.delete',
  'history.insert',
  'history.clear',
  'energy.insert',
  'timer.upsert',
  'timer.delete',
  'resync',
] as const;

export type PersistOperation =
  | { type: 'activity.upsert'; record: ActivityRecord }
  | { type: 'activity.clear' }
  | { type: 'automation.upsert'; automation: Automation; sortOrder?: number }
  | { type: 'automation.delete'; id: string }
  | { type: 'schedule.upsert'; schedule: Schedule; sortOrder?: number }
  | { type: 'schedule.delete'; id: string }
  | { type: 'override.upsert'; override: ManualOverride; sortOrder?: number }
  | { type: 'override.delete'; id: string }
  | { type: 'history.insert'; entry: HistoryEntry }
  | { type: 'history.clear' }
  | { type: 'energy.insert'; samples: EnergySample[] }
  | { type: 'timer.upsert'; timer: LightTimer; sortOrder?: number }
  | { type: 'timer.delete'; id: string }
  | {
      type: 'resync';
      snapshot: StoreSnapshot;
      tombstones: ResyncTombstones;
      clearActivities?: boolean;
      clearHistory?: boolean;
    };

export type RetentionTable =
  | 'nexa_activity_events'
  | 'nexa_automation_history'
  | 'nexa_energy_samples';

export const RETENTION_TABLES: readonly RetentionTable[] = [
  'nexa_activity_events',
  'nexa_automation_history',
  'nexa_energy_samples',
];

const MIGRATION_TABLE = 'nexa_schema_migrations';
const MIGRATION_LOCK_KEY = 92415031;
const LIGHT_ID_PATTERN = /^light\.[a-z0-9_]+$/;
const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const HISTORY_RESULTS = new Set(['success', 'failed', 'skipped']);

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value: unknown, field: string, maxLength = 10000): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DataValidationError(`${field} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new DataValidationError(`${field} is too long`);
  }
  return value;
}

function optionalString(value: unknown, field: string, fallback = ''): string {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') {
    throw new DataValidationError(`${field} must be a string`);
  }
  if (value.length > 10000) throw new DataValidationError(`${field} is too long`);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new DataValidationError(`${field} must be a string or null`);
  }
  return value;
}

function requireIso(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DataValidationError(`${field} must be an ISO timestamp`);
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new DataValidationError(`${field} must be an ISO timestamp`);
  }
  return new Date(value).toISOString();
}

function optionalIso(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return requireIso(value, field);
}

function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : value;
  }
  return new Date(0).toISOString();
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

function parseJson(value: unknown, fallback: unknown): unknown {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return value === undefined || value === null ? fallback : value;
}

function requireBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new DataValidationError(`${field} must be a boolean`);
  return value;
}

// ===== Record validation (database boundary) =====

export function normalizeActivityRecord(input: unknown): ActivityRecord {
  if (!isObject(input)) throw new DataValidationError('activity record must be an object');
  return {
    id: requireString(input.id, 'activity.id', 200),
    timestamp: requireIso(input.timestamp, 'activity.timestamp'),
    type: requireString(input.type, 'activity.type', 100) as ActivityRecord['type'],
    entityId: requireString(input.entityId, 'activity.entityId', 255),
    entityName: optionalString(input.entityName, 'activity.entityName'),
    room: optionalString(input.room, 'activity.room'),
    state: optionalString(input.state, 'activity.state'),
    description: optionalString(input.description, 'activity.description'),
  };
}

export function normalizeAutomation(input: unknown): Automation {
  if (!isObject(input)) throw new DataValidationError('automation must be an object');
  const triggerRaw = input.trigger;
  if (!isObject(triggerRaw)) throw new DataValidationError('automation.trigger must be an object');
  const trigger = { ...triggerRaw, type: requireString(triggerRaw.type, 'automation.trigger.type', 100) } as AutomationTrigger;

  if (input.conditions !== undefined && !Array.isArray(input.conditions)) {
    throw new DataValidationError('automation.conditions must be an array');
  }
  const conditions = Array.isArray(input.conditions) ? input.conditions : [];
  for (const condition of conditions) {
    if (!isObject(condition) || typeof condition.type !== 'string') {
      throw new DataValidationError('automation condition is invalid');
    }
  }
  if (!Array.isArray(input.actions)) {
    throw new DataValidationError('automation.actions must be an array');
  }
  for (const action of input.actions) {
    if (!isObject(action) || typeof action.type !== 'string' || typeof action.entityId !== 'string') {
      throw new DataValidationError('automation action is invalid');
    }
  }

  const cooldownRaw = input.cooldownSeconds ?? 5;
  const cooldownSeconds = Number(cooldownRaw);
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 3600) {
    throw new DataValidationError('automation.cooldownSeconds must be an integer from 0 to 3600');
  }
  const lastResult = input.lastResult === undefined ? null : input.lastResult;
  if (lastResult !== null && !HISTORY_RESULTS.has(String(lastResult))) {
    throw new DataValidationError('automation.lastResult is invalid');
  }

  return {
    id: requireString(input.id, 'automation.id', 200),
    name: requireString(input.name, 'automation.name', 200),
    description: optionalString(input.description, 'automation.description'),
    trigger,
    conditions: conditions as AutomationCondition[],
    actions: input.actions as AutomationAction[],
    enabled: requireBoolean(input.enabled, 'automation.enabled', true),
    createdAt: requireIso(input.createdAt, 'automation.createdAt'),
    lastExecuted: optionalIso(input.lastExecuted, 'automation.lastExecuted'),
    lastResult: lastResult as Automation['lastResult'],
    cooldownSeconds,
    lastTimeKey: nullableString(input.lastTimeKey, 'automation.lastTimeKey'),
  };
}

export function normalizeSchedule(input: unknown): Schedule {
  if (!isObject(input)) throw new DataValidationError('schedule must be an object');
  const lightId = requireString(input.lightId, 'schedule.lightId', 255);
  if (!LIGHT_ID_PATTERN.test(lightId)) {
    throw new DataValidationError('schedule.lightId must be a light entity id');
  }
  const action = input.action;
  if (action !== 'on' && action !== 'off') {
    throw new DataValidationError('schedule.action must be "on" or "off"');
  }
  const time = input.time;
  if (typeof time !== 'string' || !HHMM_PATTERN.test(time)) {
    throw new DataValidationError('schedule.time must be in HH:MM format');
  }
  if (!Array.isArray(input.days)) throw new DataValidationError('schedule.days must be an array');
  const days = input.days.filter(
    (day: unknown) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6,
  ) as number[];
  if (days.length !== input.days.length) {
    throw new DataValidationError('schedule.days must contain integers from 0 to 6');
  }
  return {
    id: requireString(input.id, 'schedule.id', 200),
    name: requireString(input.name, 'schedule.name', 200),
    lightId,
    lightName: optionalString(input.lightName, 'schedule.lightName', lightId),
    action,
    time,
    days,
    enabled: requireBoolean(input.enabled, 'schedule.enabled', true),
    createdAt: requireIso(input.createdAt, 'schedule.createdAt'),
    lastRunKey: nullableString(input.lastRunKey, 'schedule.lastRunKey'),
    lastRunAt: optionalIso(input.lastRunAt, 'schedule.lastRunAt'),
  };
}

export function normalizeOverride(input: unknown): ManualOverride {
  if (!isObject(input)) throw new DataValidationError('override must be an object');
  const entityId = requireString(input.entityId, 'override.entityId', 255);
  if (!entityId.includes('.')) throw new DataValidationError('override.entityId must be an entity id');
  if (!Array.isArray(input.automationIds) || input.automationIds.some((id: unknown) => typeof id !== 'string')) {
    throw new DataValidationError('override.automationIds must be an array of strings');
  }
  return {
    id: requireString(input.id, 'override.id', 200),
    entityId,
    entityName: optionalString(input.entityName, 'override.entityName', entityId),
    automationIds: input.automationIds as string[],
    until: requireIso(input.until, 'override.until'),
    createdAt: requireIso(input.createdAt, 'override.createdAt'),
  };
}

export function normalizeHistoryEntry(input: unknown): HistoryEntry {
  if (!isObject(input)) throw new DataValidationError('history entry must be an object');
  const result = input.result;
  if (typeof result !== 'string' || !HISTORY_RESULTS.has(result)) {
    throw new DataValidationError('history.result is invalid');
  }
  return {
    id: requireString(input.id, 'history.id', 200),
    timestamp: requireIso(input.timestamp, 'history.timestamp'),
    automationId: requireString(input.automationId, 'history.automationId', 200),
    automationName: optionalString(input.automationName, 'history.automationName'),
    event: requireString(input.event, 'history.event', 100) as HistoryEntry['event'],
    result: result as HistoryEntry['result'],
    message: optionalString(input.message, 'history.message'),
  };
}

export function normalizeEnergySample(input: unknown): EnergySample {
  if (!isObject(input)) throw new DataValidationError('energy sample must be an object');
  const value = input.value;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new DataValidationError('energy.value must be a finite number');
  }
  return {
    timestamp: requireIso(input.timestamp, 'energy.timestamp'),
    entityId: requireString(input.entityId, 'energy.entityId', 255),
    value,
  };
}

export function normalizeTimer(input: unknown): LightTimer {
  if (!isObject(input)) throw new DataValidationError('timer must be an object');
  const lightId = requireString(input.lightId, 'timer.lightId', 255);
  if (!LIGHT_ID_PATTERN.test(lightId)) {
    throw new DataValidationError('timer.lightId must be a light entity id');
  }
  const delayMinutes = input.delayMinutes;
  if (
    typeof delayMinutes !== 'number' ||
    !Number.isInteger(delayMinutes) ||
    delayMinutes < 1 ||
    delayMinutes > 1440
  ) {
    throw new DataValidationError('timer.delayMinutes must be an integer from 1 to 1440');
  }
  const timer: LightTimer = {
    id: requireString(input.id, 'timer.id', 200),
    lightId,
    lightName: optionalString(input.lightName, 'timer.lightName', lightId),
    room: optionalString(input.room, 'timer.room'),
    delayMinutes,
    isEnabled: requireBoolean(input.isEnabled, 'timer.isEnabled', true),
  };
  const triggeredAt = optionalIso(input.triggeredAt, 'timer.triggeredAt');
  if (triggeredAt) timer.triggeredAt = triggeredAt;
  return timer;
}

function rowsToValid<T>(rows: any[], mapper: (row: any) => T, label: string): T[] {
  const result: T[] = [];
  for (const row of rows) {
    try {
      result.push(mapper(row));
    } catch {
      console.warn(`Persistence: skipped one invalid ${label} row from PostgreSQL`);
    }
  }
  return result;
}

// ===== Migration runner =====

export function resolveMigrationsDir(explicit?: string): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    explicit,
    process.env.MIGRATIONS_DIR,
    path.join(process.cwd(), 'migrations'),
    path.join(moduleDir, 'migrations'),
    path.join(moduleDir, '..', 'migrations'),
  ].filter((value): value is string => Boolean(value));
  for (const dir of candidates) {
    if (existsSync(path.join(dir, '001_initial_schema.sql'))) return dir;
  }
  return candidates[0] || path.join(process.cwd(), 'migrations');
}

async function acquireMigrationLock(db: ConnectableQueryable): Promise<QueryClient | null> {
  if (typeof db.connect !== 'function') return null;
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    return client;
  } catch (error) {
    client.release();
    const code = (error as { code?: string } | null)?.code || '';
    const message = String((error as { message?: unknown } | null)?.message || '');
    if (code === '42883' || /does not exist|not supported|not implemented/i.test(message)) {
      console.warn('Persistence: advisory migration lock is not supported by this database engine; continuing without it');
      return null;
    }
    throw error;
  }
}

export async function runMigrations(
  db: ConnectableQueryable,
  options: MigrationOptions = {},
): Promise<MigrationResult> {
  const lockClient = await acquireMigrationLock(db);
  try {
    return await runMigrationsLocked(db, options);
  } finally {
    if (lockClient) {
      try {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
      } catch {
        // Releasing the client connection also releases a session advisory lock.
      }
      lockClient.release();
    }
  }
}

async function runMigrationsLocked(
  db: ConnectableQueryable,
  options: MigrationOptions = {},
): Promise<MigrationResult> {
  const dir = resolveMigrationsDir(options.migrationsDir);
  const files = (await fs.readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
  try {
    await db.query(`SELECT version FROM ${MIGRATION_TABLE} LIMIT 1`);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const message = String((error as { message?: unknown } | null)?.message || '');
    const missingTable = code === '42P01' || /relation .* does not exist/i.test(message);
    if (!missingTable) throw error;
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
    );
  }
  const existing = await db.query(`SELECT version FROM ${MIGRATION_TABLE}`);
  const appliedSet = new Set(existing.rows.map((row) => String(row.version)));
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    if (options.skipSupabaseRls && file.includes('supabase_rls')) {
      skipped.push(file);
      continue;
    }
    if (appliedSet.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    if (typeof db.connect === 'function') {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(
          `INSERT INTO ${MIGRATION_TABLE} (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
          [file],
        );
        await client.query('COMMIT');
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Ignore rollback failure and return the original error.
        }
        throw error;
      } finally {
        client.release();
      }
    } else {
      await db.query(sql);
      await db.query(
        `INSERT INTO ${MIGRATION_TABLE} (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
        [file],
      );
    }
    applied.push(file);
  }
  return { applied, skipped };
}

// ===== PostgreSQL store =====

export class PostgresStore {
  private db: ConnectableQueryable;

  constructor(db: ConnectableQueryable) {
    this.db = db;
  }

  async migrate(options: MigrationOptions = {}): Promise<MigrationResult> {
    return runMigrations(this.db, options);
  }

  // ----- Loads -----

  async loadActivities(): Promise<ActivityRecord[]> {
    const result = await this.db.query(
      `SELECT id, timestamp, type, entity_id, entity_name, room, state, description
       FROM nexa_activity_events
       ORDER BY timestamp DESC, created_at DESC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeActivityRecord({
          id: row.id,
          timestamp: toIso(row.timestamp),
          type: row.type,
          entityId: row.entity_id,
          entityName: row.entity_name,
          room: row.room,
          state: row.state,
          description: row.description,
        }),
      'activity',
    );
  }

  async loadAutomations(): Promise<Automation[]> {
    const result = await this.db.query(
      `SELECT id, name, description, trigger, conditions, actions, enabled,
              created_at, last_executed, last_result, cooldown_seconds,
              last_time_key, sort_order
       FROM nexa_automations
       ORDER BY sort_order ASC, created_at ASC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeAutomation({
          id: row.id,
          name: row.name,
          description: row.description,
          trigger: parseJson(row.trigger, {}),
          conditions: parseJson(row.conditions, []),
          actions: parseJson(row.actions, []),
          enabled: row.enabled,
          createdAt: toIso(row.created_at),
          lastExecuted: toNullableIso(row.last_executed),
          lastResult: row.last_result,
          cooldownSeconds: row.cooldown_seconds,
          lastTimeKey: row.last_time_key,
        }),
      'automation',
    );
  }

  async loadSchedules(): Promise<Schedule[]> {
    const result = await this.db.query(
      `SELECT id, name, light_id, light_name, action, time, days, enabled,
              created_at, last_run_key, last_run_at, sort_order
       FROM nexa_schedules
       ORDER BY sort_order ASC, created_at ASC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeSchedule({
          id: row.id,
          name: row.name,
          lightId: row.light_id,
          lightName: row.light_name,
          action: row.action,
          time: row.time,
          days: parseJson(row.days, []),
          enabled: row.enabled,
          createdAt: toIso(row.created_at),
          lastRunKey: row.last_run_key,
          lastRunAt: toNullableIso(row.last_run_at),
        }),
      'schedule',
    );
  }

  async loadOverrides(): Promise<ManualOverride[]> {
    const result = await this.db.query(
      `SELECT id, entity_id, entity_name, automation_ids, until, created_at, sort_order
       FROM nexa_manual_overrides
       ORDER BY sort_order ASC, created_at ASC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeOverride({
          id: row.id,
          entityId: row.entity_id,
          entityName: row.entity_name,
          automationIds: parseJson(row.automation_ids, []),
          until: toIso(row.until),
          createdAt: toIso(row.created_at),
        }),
      'override',
    );
  }

  async loadHistory(): Promise<HistoryEntry[]> {
    const result = await this.db.query(
      `SELECT id, timestamp, automation_id, automation_name, event, result, message
       FROM nexa_automation_history
       ORDER BY timestamp DESC, created_at DESC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeHistoryEntry({
          id: row.id,
          timestamp: toIso(row.timestamp),
          automationId: row.automation_id,
          automationName: row.automation_name,
          event: row.event,
          result: row.result,
          message: row.message,
        }),
      'history',
    );
  }

  async loadEnergySamples(): Promise<EnergySample[]> {
    const result = await this.db.query(
      `SELECT entity_id, timestamp, value
       FROM nexa_energy_samples
       ORDER BY id ASC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeEnergySample({
          entityId: row.entity_id,
          timestamp: toIso(row.timestamp),
          value: row.value,
        }),
      'energy',
    );
  }

  async loadTimers(): Promise<LightTimer[]> {
    const result = await this.db.query(
      `SELECT id, light_id, light_name, room, delay_minutes, is_enabled,
              triggered_at, sort_order
       FROM nexa_light_timers
       ORDER BY sort_order ASC, updated_at ASC`,
    );
    return rowsToValid(
      result.rows,
      (row) =>
        normalizeTimer({
          id: row.id,
          lightId: row.light_id,
          lightName: row.light_name,
          room: row.room,
          delayMinutes: row.delay_minutes,
          isEnabled: row.is_enabled,
          triggeredAt: toNullableIso(row.triggered_at),
        }),
      'timer',
    );
  }

  async loadAutomationState(): Promise<{
    automations: Automation[];
    schedules: Schedule[];
    overrides: ManualOverride[];
    history: HistoryEntry[];
  }> {
    const [automations, schedules, overrides, history] = await Promise.all([
      this.loadAutomations(),
      this.loadSchedules(),
      this.loadOverrides(),
      this.loadHistory(),
    ]);
    return { automations, schedules, overrides, history };
  }

  async loadAll(): Promise<StoreSnapshot> {
    const [activities, automationState, energySamples, timers] = await Promise.all([
      this.loadActivities(),
      this.loadAutomationState(),
      this.loadEnergySamples(),
      this.loadTimers(),
    ]);
    return { activities, ...automationState, energySamples, timers };
  }

  async hasAnyData(): Promise<boolean> {
    const tables = [
      'nexa_activity_events',
      'nexa_automations',
      'nexa_schedules',
      'nexa_manual_overrides',
      'nexa_automation_history',
      'nexa_energy_samples',
      'nexa_light_timers',
    ];
    for (const table of tables) {
      const result = await this.db.query(`SELECT 1 FROM ${table} LIMIT 1`);
      if (result.rows.length > 0) return true;
    }
    return false;
  }

  // Delete one bounded batch of old rows. The table name is restricted to a
  // fixed allowlist, so callers cannot inject SQL. Returns the number deleted.
  async deleteOlderThan(table: RetentionTable, cutoffIso: string, batchSize: number): Promise<number> {
    if (!RETENTION_TABLES.includes(table)) {
      throw new DataValidationError('invalid retention table');
    }
    const limit = Math.max(1, Math.min(5000, Math.trunc(batchSize)));
    const found = await this.db.query(
      `SELECT id FROM ${table} WHERE timestamp < $1 ORDER BY timestamp ASC, id ASC LIMIT $2`,
      [cutoffIso, limit],
    );
    if (found.rows.length === 0) return 0;
    const ids = found.rows.map((row) => row.id);
    const placeholders = ids.map((_: unknown, index: number) => `$${index + 1}`).join(', ');
    const deleted = await this.db.query(
      `DELETE FROM ${table} WHERE id IN (${placeholders}) RETURNING id`,
      ids,
    );
    return deleted.rows.length;
  }

  // Apply one durable outbox operation. Every operation is idempotent so a
  // replay after an interrupted acknowledgement is safe.
  async applyOperation(operation: PersistOperation): Promise<void> {
    if (!operation || typeof operation !== 'object' || typeof (operation as { type?: unknown }).type !== 'string') {
      throw new DataValidationError('invalid persistence operation');
    }
    switch (operation.type) {
      case 'activity.upsert':
        await this.upsertActivity(operation.record);
        return;
      case 'activity.clear':
        await this.clearActivities();
        return;
      case 'automation.upsert':
        await this.upsertAutomation(operation.automation, operation.sortOrder ?? 0);
        return;
      case 'automation.delete':
        await this.deleteAutomation(operation.id);
        return;
      case 'schedule.upsert':
        await this.upsertSchedule(operation.schedule, operation.sortOrder ?? 0);
        return;
      case 'schedule.delete':
        await this.deleteSchedule(operation.id);
        return;
      case 'override.upsert':
        await this.upsertOverride(operation.override, operation.sortOrder ?? 0);
        return;
      case 'override.delete':
        await this.deleteOverride(operation.id);
        return;
      case 'history.insert':
        await this.insertHistory(operation.entry);
        return;
      case 'history.clear':
        await this.clearHistory();
        return;
      case 'energy.insert':
        await this.insertEnergySamples(operation.samples);
        return;
      case 'timer.upsert':
        await this.upsertTimer(operation.timer, operation.sortOrder ?? 0);
        return;
      case 'timer.delete':
        await this.deleteTimer(operation.id);
        return;
      case 'resync':
        await this.applyResync(operation);
        return;
      default:
        throw new DataValidationError('unknown persistence operation type');
    }
  }

  private async applyResync(
    operation: Extract<PersistOperation, { type: 'resync' }>,
  ): Promise<void> {
    const activities = operation.snapshot.activities.map((item) => normalizeActivityRecord(item));
    const automations = operation.snapshot.automations.map((item) => normalizeAutomation(item));
    const schedules = operation.snapshot.schedules.map((item) => normalizeSchedule(item));
    const overrides = operation.snapshot.overrides.map((item) => normalizeOverride(item));
    const history = operation.snapshot.history.map((item) => normalizeHistoryEntry(item));
    const energySamples = operation.snapshot.energySamples.map((item) => normalizeEnergySample(item));
    const timers = operation.snapshot.timers.map((item) => normalizeTimer(item));
    const tombstones = operation.tombstones;
    await this.withTransaction(async (db) => {
      if (operation.clearActivities) await db.query('DELETE FROM nexa_activity_events');
      if (operation.clearHistory) await db.query('DELETE FROM nexa_automation_history');
      for (const id of tombstones.automations) await db.query('DELETE FROM nexa_automations WHERE id = $1', [id]);
      for (const id of tombstones.schedules) await db.query('DELETE FROM nexa_schedules WHERE id = $1', [id]);
      for (const id of tombstones.overrides) await db.query('DELETE FROM nexa_manual_overrides WHERE id = $1', [id]);
      for (const id of tombstones.timers) await db.query('DELETE FROM nexa_light_timers WHERE id = $1', [id]);
      for (const record of activities) await this.upsertActivityWith(db, record);
      for (let index = 0; index < automations.length; index += 1) {
        await this.upsertAutomationWith(db, automations[index], index);
      }
      for (let index = 0; index < schedules.length; index += 1) {
        await this.upsertScheduleWith(db, schedules[index], index);
      }
      for (let index = 0; index < overrides.length; index += 1) {
        await this.upsertOverrideWith(db, overrides[index], index);
      }
      for (const entry of history) await this.insertHistoryWith(db, entry);
      for (const sample of energySamples) await this.insertEnergySampleWith(db, sample);
      for (let index = 0; index < timers.length; index += 1) {
        await this.upsertTimerWith(db, timers[index], index);
      }
    });
  }

  // ----- Upserts and deletes -----

  private async upsertActivityWith(db: Queryable, input: unknown): Promise<void> {
    const record = normalizeActivityRecord(input);
    await db.query(
      `INSERT INTO nexa_activity_events
         (id, timestamp, type, entity_id, entity_name, room, state, description)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         timestamp = EXCLUDED.timestamp,
         type = EXCLUDED.type,
         entity_id = EXCLUDED.entity_id,
         entity_name = EXCLUDED.entity_name,
         room = EXCLUDED.room,
         state = EXCLUDED.state,
         description = EXCLUDED.description`,
      [
        record.id,
        record.timestamp,
        record.type,
        record.entityId,
        record.entityName,
        record.room,
        record.state,
        record.description,
      ],
    );
  }

  async upsertActivity(record: ActivityRecord): Promise<void> {
    await this.upsertActivityWith(this.db, record);
  }

  async upsertActivities(records: ActivityRecord[]): Promise<void> {
    const normalized = records.map((record) => normalizeActivityRecord(record));
    await this.withTransaction(async (db) => {
      for (const record of normalized) await this.upsertActivityWith(db, record);
    });
  }

  async clearActivities(): Promise<void> {
    await this.db.query('DELETE FROM nexa_activity_events');
  }

  private async upsertAutomationWith(db: Queryable, input: unknown, sortOrder = 0): Promise<void> {
    const automation = normalizeAutomation(input);
    await db.query(
      `INSERT INTO nexa_automations
         (id, name, description, trigger, conditions, actions, enabled,
          created_at, last_executed, last_result, cooldown_seconds,
          last_time_key, sort_order, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, NOW())
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         trigger = EXCLUDED.trigger,
         conditions = EXCLUDED.conditions,
         actions = EXCLUDED.actions,
         enabled = EXCLUDED.enabled,
         created_at = EXCLUDED.created_at,
         last_executed = EXCLUDED.last_executed,
         last_result = EXCLUDED.last_result,
         cooldown_seconds = EXCLUDED.cooldown_seconds,
         last_time_key = EXCLUDED.last_time_key,
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()`,
      [
        automation.id,
        automation.name,
        automation.description,
        JSON.stringify(automation.trigger),
        JSON.stringify(automation.conditions),
        JSON.stringify(automation.actions),
        automation.enabled,
        automation.createdAt,
        automation.lastExecuted,
        automation.lastResult,
        automation.cooldownSeconds,
        automation.lastTimeKey,
        sortOrder,
      ],
    );
  }

  async upsertAutomation(automation: Automation, sortOrder = 0): Promise<void> {
    await this.upsertAutomationWith(this.db, automation, sortOrder);
  }

  async deleteAutomation(id: string): Promise<void> {
    await this.db.query('DELETE FROM nexa_automations WHERE id = $1', [id]);
  }

  private async upsertScheduleWith(db: Queryable, input: unknown, sortOrder = 0): Promise<void> {
    const schedule = normalizeSchedule(input);
    await db.query(
      `INSERT INTO nexa_schedules
         (id, name, light_id, light_name, action, time, days, enabled,
          created_at, last_run_key, last_run_at, sort_order, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, NOW())
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         light_id = EXCLUDED.light_id,
         light_name = EXCLUDED.light_name,
         action = EXCLUDED.action,
         time = EXCLUDED.time,
         days = EXCLUDED.days,
         enabled = EXCLUDED.enabled,
         created_at = EXCLUDED.created_at,
         last_run_key = EXCLUDED.last_run_key,
         last_run_at = EXCLUDED.last_run_at,
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()`,
      [
        schedule.id,
        schedule.name,
        schedule.lightId,
        schedule.lightName,
        schedule.action,
        schedule.time,
        JSON.stringify(schedule.days),
        schedule.enabled,
        schedule.createdAt,
        schedule.lastRunKey,
        schedule.lastRunAt,
        sortOrder,
      ],
    );
  }

  async upsertSchedule(schedule: Schedule, sortOrder = 0): Promise<void> {
    await this.upsertScheduleWith(this.db, schedule, sortOrder);
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.db.query('DELETE FROM nexa_schedules WHERE id = $1', [id]);
  }

  private async upsertOverrideWith(db: Queryable, input: unknown, sortOrder = 0): Promise<void> {
    const override = normalizeOverride(input);
    await db.query(
      `INSERT INTO nexa_manual_overrides
         (id, entity_id, entity_name, automation_ids, until, created_at, sort_order)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET
         entity_id = EXCLUDED.entity_id,
         entity_name = EXCLUDED.entity_name,
         automation_ids = EXCLUDED.automation_ids,
         until = EXCLUDED.until,
         created_at = EXCLUDED.created_at,
         sort_order = EXCLUDED.sort_order`,
      [
        override.id,
        override.entityId,
        override.entityName,
        JSON.stringify(override.automationIds),
        override.until,
        override.createdAt,
        sortOrder,
      ],
    );
  }

  async upsertOverride(override: ManualOverride, sortOrder = 0): Promise<void> {
    await this.upsertOverrideWith(this.db, override, sortOrder);
  }

  async deleteOverride(id: string): Promise<void> {
    await this.db.query('DELETE FROM nexa_manual_overrides WHERE id = $1', [id]);
  }

  private async insertHistoryWith(db: Queryable, input: unknown): Promise<void> {
    const entry = normalizeHistoryEntry(input);
    await db.query(
      `INSERT INTO nexa_automation_history
         (id, timestamp, automation_id, automation_name, event, result, message)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        entry.id,
        entry.timestamp,
        entry.automationId,
        entry.automationName,
        entry.event,
        entry.result,
        entry.message,
      ],
    );
  }

  async insertHistory(entry: HistoryEntry): Promise<void> {
    await this.insertHistoryWith(this.db, entry);
  }

  async clearHistory(): Promise<void> {
    await this.db.query('DELETE FROM nexa_automation_history');
  }

  private async insertEnergySampleWith(db: Queryable, input: unknown): Promise<void> {
    const sample = normalizeEnergySample(input);
    await db.query(
      `INSERT INTO nexa_energy_samples (entity_id, timestamp, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (entity_id, timestamp) DO NOTHING`,
      [sample.entityId, sample.timestamp, sample.value],
    );
  }

  async insertEnergySamples(samples: EnergySample[]): Promise<void> {
    const normalized = samples.map((sample) => normalizeEnergySample(sample));
    await this.withTransaction(async (db) => {
      for (const sample of normalized) await this.insertEnergySampleWith(db, sample);
    });
  }

  private async upsertTimerWith(db: Queryable, input: unknown, sortOrder = 0): Promise<void> {
    const timer = normalizeTimer(input);
    await db.query(
      `INSERT INTO nexa_light_timers
         (id, light_id, light_name, room, delay_minutes, is_enabled,
          triggered_at, sort_order, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (id) DO UPDATE SET
         light_id = EXCLUDED.light_id,
         light_name = EXCLUDED.light_name,
         room = EXCLUDED.room,
         delay_minutes = EXCLUDED.delay_minutes,
         is_enabled = EXCLUDED.is_enabled,
         triggered_at = EXCLUDED.triggered_at,
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()`,
      [
        timer.id,
        timer.lightId,
        timer.lightName,
        timer.room,
        timer.delayMinutes,
        timer.isEnabled,
        timer.triggeredAt ?? null,
        sortOrder,
      ],
    );
  }

  async upsertTimer(timer: LightTimer, sortOrder = 0): Promise<void> {
    await this.upsertTimerWith(this.db, timer, sortOrder);
  }

  async deleteTimer(id: string): Promise<void> {
    await this.db.query('DELETE FROM nexa_light_timers WHERE id = $1', [id]);
  }

  async upsertTimers(timers: LightTimer[]): Promise<void> {
    const normalized = timers.map((timer) => normalizeTimer(timer));
    await this.withTransaction(async (db) => {
      for (let index = 0; index < normalized.length; index += 1) {
        await this.upsertTimerWith(db, normalized[index], index);
      }
    });
  }

  async upsertAutomationState(state: {
    automations: Automation[];
    schedules: Schedule[];
    overrides: ManualOverride[];
    history: HistoryEntry[];
  }): Promise<void> {
    const automations = state.automations.map((item) => normalizeAutomation(item));
    const schedules = state.schedules.map((item) => normalizeSchedule(item));
    const overrides = state.overrides.map((item) => normalizeOverride(item));
    const history = state.history.map((item) => normalizeHistoryEntry(item));
    await this.withTransaction(async (db) => {
      for (let index = 0; index < automations.length; index += 1) {
        await this.upsertAutomationWith(db, automations[index], index);
      }
      for (let index = 0; index < schedules.length; index += 1) {
        await this.upsertScheduleWith(db, schedules[index], index);
      }
      for (let index = 0; index < overrides.length; index += 1) {
        await this.upsertOverrideWith(db, overrides[index], index);
      }
      for (const entry of history) await this.insertHistoryWith(db, entry);
    });
  }

  // Idempotent import used by the manual JSON -> PostgreSQL migration script.
  // It validates the whole snapshot first, then upserts in one transaction.
  async importSnapshot(snapshot: StoreSnapshot): Promise<{ imported: Record<string, number> }> {
    const activities = snapshot.activities.map((item) => normalizeActivityRecord(item));
    const automations = snapshot.automations.map((item) => normalizeAutomation(item));
    const schedules = snapshot.schedules.map((item) => normalizeSchedule(item));
    const overrides = snapshot.overrides.map((item) => normalizeOverride(item));
    const history = snapshot.history.map((item) => normalizeHistoryEntry(item));
    const energySamples = snapshot.energySamples.map((item) => normalizeEnergySample(item));
    const timers = snapshot.timers.map((item) => normalizeTimer(item));

    await this.withTransaction(async (db) => {
      for (const activity of activities) await this.upsertActivityWith(db, activity);
      for (let index = 0; index < automations.length; index += 1) {
        await this.upsertAutomationWith(db, automations[index], index);
      }
      for (let index = 0; index < schedules.length; index += 1) {
        await this.upsertScheduleWith(db, schedules[index], index);
      }
      for (let index = 0; index < overrides.length; index += 1) {
        await this.upsertOverrideWith(db, overrides[index], index);
      }
      for (const entry of history) await this.insertHistoryWith(db, entry);
      for (const sample of energySamples) await this.insertEnergySampleWith(db, sample);
      for (let index = 0; index < timers.length; index += 1) {
        await this.upsertTimerWith(db, timers[index], index);
      }
    });

    return {
      imported: {
        activities: activities.length,
        automations: automations.length,
        schedules: schedules.length,
        overrides: overrides.length,
        history: history.length,
        energySamples: energySamples.length,
        timers: timers.length,
      },
    };
  }

  private async withTransaction<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
    if (typeof this.db.connect !== 'function') return fn(this.db);
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure and return the original error.
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
