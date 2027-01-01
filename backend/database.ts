import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { randomUUID, X509Certificate } from 'node:crypto';
import pg from 'pg';
import {
  PERSIST_OPERATION_TYPES,
  PostgresStore,
  runMigrations,
  type ConnectableQueryable,
  type MigrationResult,
  type PersistOperation,
  type ResyncTombstones,
  type StoreSnapshot,
} from './postgresStore.js';
import type { ActivityRecord } from './activityStore.js';
import type {
  Automation,
  HistoryEntry,
  ManualOverride,
  Schedule,
} from './automationStore.js';
import type { EnergySample } from './energyStore.js';
import type { LightTimer } from './timerStore.js';
import { assertDatabaseHostAllowed } from './testIsolation.js';
import {
  PostgresConnectionStringError,
  getPostgresConnectionHost,
  isLoopbackPostgresHost,
} from './postgresConnectionString.js';

// Server-side PostgreSQL storage manager with a durable JSON outbox.
// - Every mutation is written to DATA_DIR/db-outbox.json before it is treated as
//   safely queued. The outbox survives backend restarts and database outages.
// - When PostgreSQL is connected, outbox entries are applied in order and then
//   removed from the outbox. Every operation is idempotent, so a crash after the
//   database commit and before outbox removal is safe to replay.
// - JSON data files stay active as a fallback and cold copy.
// - DATABASE_URL and credentials are read only from the backend environment.
//   They are never logged, returned by an API, or sent to the frontend.

export type StorageMode = 'json' | 'postgres';

type ReloadHandler = () => Promise<void>;

export interface InitDatabaseOptions {
  migrationsDir?: string;
  poolFactory?: () => ConnectableQueryable;
  skipSupabaseRls?: boolean;
}

export interface InitDatabaseResult {
  mode: StorageMode;
  connected: boolean;
  migrations?: MigrationResult;
}

export interface StoreBridge {
  snapshot: () => Partial<StoreSnapshot>;
  reload: ReloadHandler;
}

export interface DatabaseDiagnostics {
  configured: boolean;
  connected: boolean;
  strictMode: boolean;
  writesAvailable: boolean;
  mode: StorageMode;
  activeBackend: 'json' | 'json-fallback' | 'postgres';
  fallbackActive: boolean;
  outboxPending: number;
  outboxOverflowCount: number;
  outboxLastSyncAt: string | null;
  outboxCorrupt: boolean;
  outboxWriteHealthy: boolean;
  lastError: string | null;
  retryScheduled: boolean;
  retryIntervalMs: number;
}

export class DatabaseTlsConfigError extends Error {
  readonly code = 'DATABASE_TLS_CONFIG_ERROR';

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseTlsConfigError';
  }
}

export class DatabasePersistenceError extends Error {
  readonly code = 'DATABASE_PERSISTENCE_UNAVAILABLE';

  constructor() {
    super('Persistent storage is unavailable; the operation was not saved.');
    this.name = 'DatabasePersistenceError';
  }
}

export function isDatabasePersistenceError(error: unknown): error is DatabasePersistenceError {
  return (
    error instanceof DatabasePersistenceError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'DATABASE_PERSISTENCE_UNAVAILABLE')
  );
}

export type DatabaseSslConfig =
  | false
  | {
      rejectUnauthorized: true;
      ca?: string;
      servername?: string;
    };

export interface DatabaseConnectionVerification {
  configured: boolean;
  connected: boolean;
  hostnameVerification: boolean;
  rejectUnauthorized: boolean;
  customCaLoaded: boolean;
  ssl: boolean | null;
  tlsVersion: string | null;
  tlsCipher: string | null;
  tlsBits: number | null;
  serverVersion: string | null;
  migrationLedgerPresent: boolean | null;
  migrationsRun: false;
  error: string | null;
}

interface OutboxEntry {
  opId: string;
  seq: number;
  createdAt: string;
  operation: PersistOperation;
}

interface OutboxFileShape {
  version: 1;
  nextSeq: number;
  entries: OutboxEntry[];
}

const OUTBOX_FILE_NAME = 'db-outbox.json';

let pool: ConnectableQueryable | null = null;
let store: PostgresStore | null = null;
let connected = false;
let connecting: Promise<InitDatabaseResult> | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let persistChain: Promise<void> = Promise.resolve();
let draining = false;
let drainAgain = false;
let storesLoaded = false;

let outboxEntries: OutboxEntry[] = [];
let outboxNextSeq = 1;
let outboxLoadedPath: string | null = null;
let outboxCorrupt = false;
let outboxOverflowCount = 0;
let outboxLastSyncAt: string | null = null;
let outboxWriteHealthy = true;
let lastSyncError: string | null = null;

const snapshotProviders = new Set<() => Partial<StoreSnapshot>>();
const reloadHandlers = new Set<ReloadHandler>();
let retryOptions: InitDatabaseOptions = {};

function readIntEnv(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function dataDirPath(): string {
  return process.env.DATA_DIR || path.join(process.cwd(), 'data');
}

function outboxFilePath(): string {
  return path.join(dataDirPath(), OUTBOX_FILE_NAME);
}

function isLocalDatabaseHost(host: string | null): boolean {
  return isLoopbackPostgresHost(host);
}

function normalizeCaBundle(raw: string, source: string): string {
  const normalized = raw.replace(/\\n/g, '\n');
  const blocks = normalized.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) || [];
  if (blocks.length === 0) {
    throw new DatabaseTlsConfigError(`${source} does not contain a valid PEM CA certificate.`);
  }
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new DatabaseTlsConfigError(`${source} contains an invalid X.509 CA certificate.`);
    }
  }
  return `${blocks.join('\n')}\n`;
}

function loadTrustedCaCertificate(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const caPathSetting = (env.DATABASE_SSL_CA_PATH || '').trim();
  const caCertSetting = (env.DATABASE_SSL_CA_CERT || '').trim();
  if (caPathSetting && caCertSetting) {
    throw new DatabaseTlsConfigError('Set only one of DATABASE_SSL_CA_PATH or DATABASE_SSL_CA_CERT.');
  }
  if (caPathSetting) {
    let raw: string;
    try {
      raw = fs.readFileSync(path.resolve(caPathSetting), 'utf8');
    } catch {
      throw new DatabaseTlsConfigError('PostgreSQL TLS CA file is missing or unreadable; check DATABASE_SSL_CA_PATH.');
    }
    return normalizeCaBundle(raw, 'DATABASE_SSL_CA_PATH');
  }
  if (caCertSetting) return normalizeCaBundle(caCertSetting, 'DATABASE_SSL_CA_CERT');
  return undefined;
}

export function getDatabaseSslConfig(
  connectionString = (process.env.DATABASE_URL || '').trim(),
  env: NodeJS.ProcessEnv = process.env,
): DatabaseSslConfig {
  let host: string | null;
  try {
    host = getPostgresConnectionHost(connectionString);
  } catch (error) {
    if (error instanceof PostgresConnectionStringError) {
      throw new DatabaseTlsConfigError(error.message);
    }
    throw error;
  }
  if (isLocalDatabaseHost(host)) return false;

  const sslSetting = (env.DATABASE_SSL || '').trim().toLowerCase();
  if (['false', '0', 'disable', 'disabled', 'off', 'no'].includes(sslSetting)) {
    throw new DatabaseTlsConfigError('PostgreSQL TLS cannot be disabled for non-local hosts; remove DATABASE_SSL=false.');
  }

  const rejectSetting = (env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase();
  if (rejectSetting && rejectSetting !== 'true') {
    throw new DatabaseTlsConfigError(
      'PostgreSQL TLS certificate verification cannot be disabled; remove DATABASE_SSL_REJECT_UNAUTHORIZED or set it to true.',
    );
  }

  const ca = loadTrustedCaCertificate(env);
  const servername = host && isIP(host) === 0 ? host : undefined;
  return {
    rejectUnauthorized: true,
    ...(ca ? { ca } : {}),
    ...(servername ? { servername } : {}),
  };
}

export function sanitizeDbError(error: unknown): string {
  const record = error as { code?: unknown; message?: unknown } | null;
  const code = typeof record?.code === 'string' ? record.code : '';
  let message = typeof record?.message === 'string' ? record.message : String(error ?? '');
  message = message
    .replace(/postgres(ql)?:\/\/[^\s"']+/gi, '[redacted-connection-string]')
    .replace(/password\s*=\s*[^\s"']+/gi, 'password=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return `${code ? `code=${code} ` : ''}${message || 'unknown error'}`;
}

export function isPostgresConfigured(): boolean {
  if ((process.env.STORAGE_BACKEND || '').trim().toLowerCase() === 'json') return false;
  return Boolean((process.env.DATABASE_URL || '').trim());
}

export function isDatabaseConnected(): boolean {
  return connected && store !== null;
}

export function isProductionPersistenceStrict(): boolean {
  return process.env.NODE_ENV === 'production' && isPostgresConfigured();
}

export function isDatabaseWriteAvailable(): boolean {
  return !isPostgresConfigured() || isDatabaseConnected() || !isProductionPersistenceStrict();
}

export function getStorageMode(): StorageMode {
  return isDatabaseConnected() ? 'postgres' : 'json';
}

export function getPostgresStore(): PostgresStore | null {
  return isDatabaseConnected() ? store : null;
}

function activeBackendName(): DatabaseDiagnostics['activeBackend'] {
  if (!isPostgresConfigured()) return 'json';
  return isDatabaseConnected() ? 'postgres' : 'json-fallback';
}

function logActiveStorage(): void {
  if (!isPostgresConfigured()) {
    console.log('Persistence: active storage backend = JSON (PostgreSQL not configured)');
    return;
  }
  if (isDatabaseConnected()) {
    console.log(`Persistence: active storage backend = PostgreSQL (durable outbox pending: ${outboxEntries.length})`);
  } else if (isProductionPersistenceStrict()) {
    console.log(
      `Persistence: PostgreSQL disconnected (production writes disabled; durable outbox pending: ${outboxEntries.length})`,
    );
  } else {
    console.log(
      `Persistence: active storage backend = JSON fallback (PostgreSQL disconnected; durable outbox pending: ${outboxEntries.length})`,
    );
  }
}

export function getDatabaseDiagnostics(): DatabaseDiagnostics {
  if (isPostgresConfigured()) ensureOutboxLoaded();
  const configured = isPostgresConfigured();
  const isConnected = isDatabaseConnected();
  return {
    configured,
    connected: isConnected,
    strictMode: isProductionPersistenceStrict(),
    writesAvailable: isDatabaseWriteAvailable(),
    mode: isConnected ? 'postgres' : 'json',
    activeBackend: activeBackendName(),
    fallbackActive: configured && !isConnected,
    outboxPending: configured ? outboxEntries.length : 0,
    outboxOverflowCount,
    outboxLastSyncAt,
    outboxCorrupt,
    outboxWriteHealthy,
    lastError: lastSyncError,
    retryScheduled: retryTimer !== null,
    retryIntervalMs: readIntEnv('DB_RETRY_INTERVAL_MS', 15000, 500, 600000),
  };
}

export function registerStoreBridge(bridge: StoreBridge): void {
  snapshotProviders.add(bridge.snapshot);
  reloadHandlers.add(bridge.reload);
}

export function markStoresLoaded(): void {
  storesLoaded = true;
}

function emptySnapshot(): StoreSnapshot {
  return {
    activities: [],
    automations: [],
    schedules: [],
    overrides: [],
    history: [],
    energySamples: [],
    timers: [],
  };
}

function upsertById<T extends { id: string }>(list: T[], item: T): void {
  const index = list.findIndex((existing) => existing.id === item.id);
  if (index >= 0) list[index] = item;
  else list.push(item);
}

function removeById<T extends { id: string }>(list: T[], id: string): void {
  const index = list.findIndex((existing) => existing.id === id);
  if (index >= 0) list.splice(index, 1);
}

function hasId<T extends { id: string }>(list: T[], id: string): boolean {
  return list.some((item) => item.id === id);
}

function addTombstone(list: string[], id: string): void {
  if (!list.includes(id)) list.push(id);
}

function removeTombstone(list: string[], id: string): void {
  const index = list.indexOf(id);
  if (index >= 0) list.splice(index, 1);
}

function mergeEnergy(target: EnergySample[], incoming: EnergySample[]): void {
  const seen = new Set(target.map((sample) => `${sample.entityId}|${sample.timestamp}`));
  for (const sample of incoming) {
    const key = `${sample.entityId}|${sample.timestamp}`;
    if (!seen.has(key)) {
      seen.add(key);
      target.push(clone(sample));
    }
  }
}

function mergeSnapshot(target: StoreSnapshot, incoming: Partial<StoreSnapshot>): void {
  for (const item of incoming.activities || []) upsertById(target.activities, clone(item));
  for (const item of incoming.automations || []) upsertById(target.automations, clone(item));
  for (const item of incoming.schedules || []) upsertById(target.schedules, clone(item));
  for (const item of incoming.overrides || []) upsertById(target.overrides, clone(item));
  for (const item of incoming.history || []) upsertById(target.history, clone(item));
  for (const item of incoming.timers || []) upsertById(target.timers, clone(item));
  if (incoming.energySamples) mergeEnergy(target.energySamples, incoming.energySamples);
}

function collectProviderSnapshot(): StoreSnapshot {
  const snapshot = emptySnapshot();
  for (const provider of snapshotProviders) {
    try {
      mergeSnapshot(snapshot, provider());
    } catch {
      console.warn('Persistence: one snapshot provider failed during outbox compaction');
    }
  }
  return snapshot;
}

function providersHaveData(): boolean {
  for (const provider of snapshotProviders) {
    try {
      const part = provider();
      if (
        (part.activities && part.activities.length > 0) ||
        (part.automations && part.automations.length > 0) ||
        (part.schedules && part.schedules.length > 0) ||
        (part.overrides && part.overrides.length > 0) ||
        (part.history && part.history.length > 0) ||
        (part.energySamples && part.energySamples.length > 0) ||
        (part.timers && part.timers.length > 0)
      ) {
        return true;
      }
    } catch {
      // Ignore a broken provider here; it is reported during compaction.
    }
  }
  return false;
}

function normalizeTombstones(tombstones: ResyncTombstones, snapshot: StoreSnapshot): ResyncTombstones {
  return {
    automations: tombstones.automations.filter((id) => !hasId(snapshot.automations, id)),
    schedules: tombstones.schedules.filter((id) => !hasId(snapshot.schedules, id)),
    overrides: tombstones.overrides.filter((id) => !hasId(snapshot.overrides, id)),
    timers: tombstones.timers.filter((id) => !hasId(snapshot.timers, id)),
  };
}

function compactPendingOperations(operations: PersistOperation[]): PersistOperation {
  const snapshot = collectProviderSnapshot();
  const tombstones: ResyncTombstones = { automations: [], schedules: [], overrides: [], timers: [] };
  let clearActivities = false;
  let clearHistory = false;

  for (const operation of operations) {
    switch (operation.type) {
      case 'resync': {
        mergeSnapshot(snapshot, operation.snapshot);
        for (const id of operation.tombstones.automations) addTombstone(tombstones.automations, id);
        for (const id of operation.tombstones.schedules) addTombstone(tombstones.schedules, id);
        for (const id of operation.tombstones.overrides) addTombstone(tombstones.overrides, id);
        for (const id of operation.tombstones.timers) addTombstone(tombstones.timers, id);
        if (operation.clearActivities) clearActivities = true;
        if (operation.clearHistory) clearHistory = true;
        break;
      }
      case 'activity.clear':
        snapshot.activities = [];
        clearActivities = true;
        break;
      case 'activity.upsert':
        upsertById(snapshot.activities, clone(operation.record));
        break;
      case 'history.clear':
        snapshot.history = [];
        clearHistory = true;
        break;
      case 'history.insert':
        upsertById(snapshot.history, clone(operation.entry));
        break;
      case 'energy.insert':
        mergeEnergy(snapshot.energySamples, operation.samples);
        break;
      case 'automation.upsert':
        upsertById(snapshot.automations, clone(operation.automation));
        removeTombstone(tombstones.automations, operation.automation.id);
        break;
      case 'automation.delete':
        removeById(snapshot.automations, operation.id);
        addTombstone(tombstones.automations, operation.id);
        break;
      case 'schedule.upsert':
        upsertById(snapshot.schedules, clone(operation.schedule));
        removeTombstone(tombstones.schedules, operation.schedule.id);
        break;
      case 'schedule.delete':
        removeById(snapshot.schedules, operation.id);
        addTombstone(tombstones.schedules, operation.id);
        break;
      case 'override.upsert':
        upsertById(snapshot.overrides, clone(operation.override));
        removeTombstone(tombstones.overrides, operation.override.id);
        break;
      case 'override.delete':
        removeById(snapshot.overrides, operation.id);
        addTombstone(tombstones.overrides, operation.id);
        break;
      case 'timer.upsert':
        upsertById(snapshot.timers, clone(operation.timer));
        removeTombstone(tombstones.timers, operation.timer.id);
        break;
      case 'timer.delete':
        removeById(snapshot.timers, operation.id);
        addTombstone(tombstones.timers, operation.id);
        break;
    }
  }

  const finalTombstones = normalizeTombstones(tombstones, snapshot);
  const result: PersistOperation = {
    type: 'resync',
    snapshot,
    tombstones: finalTombstones,
  };
  if (clearActivities) result.clearActivities = true;
  if (clearHistory) result.clearHistory = true;
  return result;
}

function isValidOutboxEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, any>;
  if (typeof entry.opId !== 'string' || entry.opId.length === 0) return false;
  if (typeof entry.seq !== 'number' || !Number.isFinite(entry.seq)) return false;
  if (typeof entry.createdAt !== 'string') return false;
  const operation = entry.operation;
  if (!operation || typeof operation !== 'object' || typeof operation.type !== 'string') return false;
  if (!(PERSIST_OPERATION_TYPES as readonly string[]).includes(operation.type)) return false;
  switch (operation.type) {
    case 'activity.upsert':
      return Boolean(operation.record) && typeof operation.record === 'object';
    case 'activity.clear':
    case 'history.clear':
      return true;
    case 'automation.upsert':
      return Boolean(operation.automation?.id);
    case 'automation.delete':
      return typeof operation.id === 'string';
    case 'schedule.upsert':
      return Boolean(operation.schedule?.id);
    case 'schedule.delete':
      return typeof operation.id === 'string';
    case 'override.upsert':
      return Boolean(operation.override?.id);
    case 'override.delete':
      return typeof operation.id === 'string';
    case 'history.insert':
      return Boolean(operation.entry?.id);
    case 'energy.insert':
      return Array.isArray(operation.samples);
    case 'timer.upsert':
      return Boolean(operation.timer?.id);
    case 'timer.delete':
      return typeof operation.id === 'string';
    case 'resync':
      return Boolean(operation.snapshot) && typeof operation.snapshot === 'object' && Boolean(operation.tombstones);
    default:
      return false;
  }
}

function ensureOutboxLoaded(): void {
  const file = outboxFilePath();
  if (outboxLoadedPath === file) return;
  outboxEntries = [];
  outboxNextSeq = 1;
  outboxCorrupt = false;
  outboxOverflowCount = 0;
  outboxLastSyncAt = null;
  outboxWriteHealthy = true;
  outboxLoadedPath = file;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<OutboxFileShape>;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new Error('invalid outbox file format');
    }
    const seen = new Set<string>();
    const entries: OutboxEntry[] = [];
    let maxSeq = 0;
    for (const entry of parsed.entries) {
      if (!isValidOutboxEntry(entry)) throw new Error('invalid outbox entry');
      if (seen.has(entry.opId)) continue;
      seen.add(entry.opId);
      entries.push(entry);
      if (entry.seq > maxSeq) maxSeq = entry.seq;
    }
    outboxEntries = entries;
    outboxNextSeq = Math.max(Number(parsed.nextSeq) || 1, maxSeq + 1);
    if (entries.length > 0) {
      console.log(`Persistence: loaded ${entries.length} durable outbox operation(s) from disk`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    outboxCorrupt = true;
    lastSyncError = sanitizeDbError(error);
    try {
      const backup = `${file}.corrupt-${Date.now()}`;
      fs.copyFileSync(file, backup);
      console.error(`Persistence: outbox file is unreadable; preserved a copy and started with an empty queue`);
    } catch {
      console.error('Persistence: outbox file is unreadable and a backup copy could not be created');
    }
  }
}

function persistOutboxSync(
  entries: OutboxEntry[] = outboxEntries,
  nextSeq: number = outboxNextSeq,
): boolean {
  try {
    const file = outboxFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tempFile = `${file}.tmp`;
    const payload: OutboxFileShape = { version: 1, nextSeq, entries };
    fs.writeFileSync(tempFile, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tempFile, file);
    outboxWriteHealthy = true;
    return true;
  } catch (error) {
    outboxWriteHealthy = false;
    lastSyncError = sanitizeDbError(error);
    console.error('Persistence: could not write the durable outbox file', lastSyncError);
    return false;
  }
}

function operationKey(operation: PersistOperation): string | null {
  switch (operation.type) {
    case 'automation.upsert':
      return `automation:${operation.automation.id}`;
    case 'automation.delete':
      return `automation:${operation.id}`;
    case 'schedule.upsert':
      return `schedule:${operation.schedule.id}`;
    case 'schedule.delete':
      return `schedule:${operation.id}`;
    case 'override.upsert':
      return `override:${operation.override.id}`;
    case 'override.delete':
      return `override:${operation.id}`;
    case 'timer.upsert':
      return `timer:${operation.timer.id}`;
    case 'timer.delete':
      return `timer:${operation.id}`;
    default:
      return null;
  }
}

interface PendingOutboxState {
  entries: OutboxEntry[];
  nextSeq: number;
  overflowCount: number;
  compactions: number;
}

function addOperationToOutboxState(state: PendingOutboxState, operation: PersistOperation): PendingOutboxState {
  let entries = state.entries;
  let nextSeq = state.nextSeq;
  let overflowCount = state.overflowCount;
  let compactions = state.compactions;
  let op = operation;

  if (op.type === 'energy.insert') {
    const merged: EnergySample[] = [];
    const seen = new Set<string>();
    const add = (sample: EnergySample): void => {
      const key = `${sample.entityId}|${sample.timestamp}`;
      if (seen.has(key)) return;
      seen.add(key);
      merged.push(clone(sample));
    };
    for (const entry of entries) {
      if (entry.operation.type === 'energy.insert') entry.operation.samples.forEach(add);
    }
    op.samples.forEach(add);
    entries = entries.filter((entry) => entry.operation.type !== 'energy.insert');
    op = { type: 'energy.insert', samples: merged };
  } else if (op.type === 'activity.clear') {
    entries = entries.filter(
      (entry) => entry.operation.type !== 'activity.upsert' && entry.operation.type !== 'activity.clear',
    );
  } else if (op.type === 'history.clear') {
    entries = entries.filter(
      (entry) => entry.operation.type !== 'history.insert' && entry.operation.type !== 'history.clear',
    );
  } else {
    const key = operationKey(op);
    if (key) entries = entries.filter((entry) => operationKey(entry.operation) !== key);
  }

  const maxOperations = readIntEnv('DB_OUTBOX_MAX_OPERATIONS', 1000, 1, 100000);
  if (entries.length >= maxOperations) {
    const compacted = compactPendingOperations([...entries.map((entry) => entry.operation), op]);
    entries = [
      {
        opId: randomUUID(),
        seq: nextSeq++,
        createdAt: new Date().toISOString(),
        operation: compacted,
      },
    ];
    overflowCount += 1;
    compactions += 1;
  } else {
    entries = [
      ...entries,
      {
        opId: randomUUID(),
        seq: nextSeq++,
        createdAt: new Date().toISOString(),
        operation: op,
      },
    ];
  }

  return { entries, nextSeq, overflowCount, compactions };
}

function prepareOutboxOperations(operations: PersistOperation[]): PendingOutboxState {
  ensureOutboxLoaded();
  let state: PendingOutboxState = {
    entries: outboxEntries,
    nextSeq: outboxNextSeq,
    overflowCount: outboxOverflowCount,
    compactions: 0,
  };
  for (const operation of operations) {
    state = addOperationToOutboxState(state, operation);
  }
  return state;
}

function appendPersistedOperations(operations: PersistOperation[]): void {
  if (operations.length === 0) return;
  const prepared = prepareOutboxOperations(operations);
  const persisted = persistOutboxSync(prepared.entries, prepared.nextSeq);
  if (!persisted && isProductionPersistenceStrict()) throw new DatabasePersistenceError();

  // In non-production fallback mode, keep the in-memory queue available for a
  // later database drain even if the outbox file itself could not be written.
  outboxEntries = prepared.entries;
  outboxNextSeq = prepared.nextSeq;
  outboxOverflowCount = prepared.overflowCount;
  if (prepared.compactions > 0) {
    const maxOperations = readIntEnv('DB_OUTBOX_MAX_OPERATIONS', 1000, 1, 100000);
    console.warn(
      `Persistence: durable outbox reached its limit (${maxOperations}); compacted pending changes into one idempotent snapshot resync operation`,
    );
  }
}

export function getDatabasePoolConfig(): {
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
} {
  return {
    max: readIntEnv('DATABASE_POOL_MAX', 5, 2, 20),
    idleTimeoutMillis: readIntEnv('DATABASE_IDLE_TIMEOUT_MS', 30000, 1000, 600000),
    connectionTimeoutMillis: readIntEnv('DATABASE_CONNECT_TIMEOUT_MS', 10000, 1000, 60000),
  };
}

function createPool(): ConnectableQueryable {
  const connectionString = (process.env.DATABASE_URL || '').trim();
  const ssl = getDatabaseSslConfig(connectionString);
  // Test-only fail-closed policy. Runs after TLS config validation and before
  // any real PostgreSQL pool or network connection is created.
  assertDatabaseHostAllowed(connectionString);
  const { max, idleTimeoutMillis, connectionTimeoutMillis } = getDatabasePoolConfig();

  const created = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    ssl,
    allowExitOnIdle: true,
  });
  created.on('error', (error) => {
    console.warn('Persistence: PostgreSQL pool error', sanitizeDbError(error));
  });
  return created as unknown as ConnectableQueryable;
}

function clearRetryTimer(): void {
  if (!retryTimer) return;
  clearTimeout(retryTimer);
  retryTimer = null;
}

function scheduleRetry(options: InitDatabaseOptions): void {
  if (retryTimer) return;
  const interval = readIntEnv('DB_RETRY_INTERVAL_MS', 15000, 500, 600000);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void retryDatabaseConnection(options);
  }, interval);
  retryTimer.unref?.();
}

function handleDrainFailure(error: unknown): void {
  lastSyncError = sanitizeDbError(error);
  connected = false;
  store = null;
  console.warn(
    isProductionPersistenceStrict()
      ? 'Persistence: PostgreSQL write failed; production writes are disabled until reconnect and the failed outbox operation is kept'
      : 'Persistence: PostgreSQL write failed; active storage switched to JSON fallback and the failed outbox operation is kept',
    lastSyncError,
  );
  scheduleRetry(retryOptions);
  logActiveStorage();
}

async function drainOutbox(activeStore: PostgresStore): Promise<boolean> {
  while (outboxEntries.length > 0) {
    const entry = outboxEntries[0];
    if (!entry) break;
    try {
      await activeStore.applyOperation(entry.operation);
    } catch (error) {
      handleDrainFailure(error);
      return false;
    }
    outboxEntries.shift();
    persistOutboxSync(outboxEntries, outboxNextSeq);
    outboxLastSyncAt = new Date().toISOString();
    lastSyncError = null;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return true;
}

function scheduleDrain(): void {
  if (!isPostgresConfigured()) return;
  if (draining) {
    drainAgain = true;
    return;
  }
  draining = true;
  persistChain = (async () => {
    try {
      do {
        drainAgain = false;
        const active = isDatabaseConnected() ? store : null;
        if (!active || outboxEntries.length === 0) break;
        const ok = await drainOutbox(active);
        if (!ok) break;
      } while (drainAgain && isDatabaseConnected() && outboxEntries.length > 0);
    } catch (error) {
      handleDrainFailure(error);
    } finally {
      draining = false;
    }
  })();
}

async function reconcileAfterRecovery(activeStore: PostgresStore): Promise<void> {
  if (!storesLoaded) return;
  try {
    const hasDbData = await activeStore.hasAnyData();
    const hasLocalData = providersHaveData();
    if (!hasDbData && hasLocalData) {
      console.warn(
        'Persistence: PostgreSQL is empty while local JSON data exists. Keeping local data in memory; run db:import-json to migrate it manually.',
      );
      return;
    }
    if (hasLocalData) {
      // Merge local fallback state into PostgreSQL before reload so fallback
      // records written or cached during the outage are not replaced by an
      // incomplete database state. Upserts are idempotent and never delete
      // database-only rows; the reload below brings those rows into memory.
      const localSnapshot = compactPendingOperations([]);
      await activeStore.applyOperation(localSnapshot);
    }
    for (const handler of reloadHandlers) {
      try {
        await handler();
      } catch (error) {
        console.warn('Persistence: store reload after recovery failed', sanitizeDbError(error));
      }
    }
    console.log('Persistence: stores reconciled from PostgreSQL after recovery');
  } catch (error) {
    console.warn('Persistence: could not reconcile stores from PostgreSQL', sanitizeDbError(error));
  }
}

async function attemptConnection(options: InitDatabaseOptions): Promise<InitDatabaseResult> {
  if (!isPostgresConfigured()) {
    logActiveStorage();
    return { mode: 'json', connected: false };
  }
  ensureOutboxLoaded();
  try {
    if (!pool) pool = options.poolFactory ? options.poolFactory() : createPool();
    const activePool = pool;
    await activePool.query('SELECT 1');
    const migrations = await runMigrations(activePool, {
      ...(options.migrationsDir ? { migrationsDir: options.migrationsDir } : {}),
      skipSupabaseRls:
        options.skipSupabaseRls ?? (process.env.DATABASE_SKIP_RLS_MIGRATION || '').toLowerCase() === 'true',
    });
    const activeStore = new PostgresStore(activePool);
    store = activeStore;
    connected = true;
    clearRetryTimer();
    console.log(
      `Persistence: PostgreSQL connected (migrations applied: ${migrations.applied.length}, already present: ${migrations.skipped.length})`,
    );
    await drainOutbox(activeStore);
    if (!isDatabaseConnected()) {
      return { mode: 'json', connected: false, migrations };
    }
    await reconcileAfterRecovery(activeStore);
    if (!isDatabaseConnected()) {
      return { mode: 'json', connected: false, migrations };
    }
    logActiveStorage();
    if (outboxEntries.length > 0) scheduleRetry(retryOptions);
    return { mode: 'postgres', connected: true, migrations };
  } catch (error) {
    connected = false;
    store = null;
    lastSyncError = sanitizeDbError(error);
    console.warn(
      isProductionPersistenceStrict()
        ? 'Persistence: PostgreSQL unavailable; production writes are disabled until reconnect (JSON fallback is read-only)'
        : 'Persistence: PostgreSQL unavailable; using JSON fallback',
      lastSyncError,
    );
    logActiveStorage();
    scheduleRetry(options);
    return { mode: 'json', connected: false };
  }
}

export async function verifyDatabaseConnection(): Promise<DatabaseConnectionVerification> {
  if (!isPostgresConfigured()) {
    return {
      configured: false,
      connected: false,
      hostnameVerification: false,
      rejectUnauthorized: false,
      customCaLoaded: false,
      ssl: null,
      tlsVersion: null,
      tlsCipher: null,
      tlsBits: null,
      serverVersion: null,
      migrationLedgerPresent: null,
      migrationsRun: false,
      error: null,
    };
  }

  let ssl: DatabaseSslConfig | false | null = null;
  let probePool: ConnectableQueryable | null = null;
  try {
    ssl = getDatabaseSslConfig();
    const tls = ssl === false ? null : ssl;
    probePool = createPool();
    const result = await probePool.query(
      `SELECT current_setting('server_version') AS server_version,
              s.ssl AS ssl,
              s.version AS tls_version,
              s.cipher AS tls_cipher,
              s.bits AS tls_bits,
              to_regclass('public.nexa_schema_migrations') IS NOT NULL AS migration_ledger_present
         FROM pg_stat_ssl s
         WHERE s.pid = pg_backend_pid()`,
    );
    const row = result.rows[0] ?? {};
    return {
      configured: true,
      connected: true,
      hostnameVerification: Boolean(tls?.servername),
      rejectUnauthorized: tls?.rejectUnauthorized === true,
      customCaLoaded: Boolean(tls?.ca),
      ssl: row.ssl === true,
      tlsVersion: typeof row.tls_version === 'string' ? row.tls_version : null,
      tlsCipher: typeof row.tls_cipher === 'string' ? row.tls_cipher : null,
      tlsBits: typeof row.tls_bits === 'number' ? row.tls_bits : null,
      serverVersion: typeof row.server_version === 'string' ? row.server_version : null,
      migrationLedgerPresent:
        typeof row.migration_ledger_present === 'boolean' ? row.migration_ledger_present : null,
      migrationsRun: false,
      error: null,
    };
  } catch (error) {
    const tls = ssl === null || ssl === false ? null : ssl;
    return {
      configured: true,
      connected: false,
      hostnameVerification: Boolean(tls?.servername),
      rejectUnauthorized: tls?.rejectUnauthorized === true,
      customCaLoaded: Boolean(tls?.ca),
      ssl: null,
      tlsVersion: null,
      tlsCipher: null,
      tlsBits: null,
      serverVersion: null,
      migrationLedgerPresent: null,
      migrationsRun: false,
      error: sanitizeDbError(error),
    };
  } finally {
    if (probePool?.end) {
      try {
        await probePool.end();
      } catch {}
    }
  }
}

export async function initDatabase(options: InitDatabaseOptions = {}): Promise<InitDatabaseResult> {
  retryOptions = { ...options };
  if (isPostgresConfigured()) ensureOutboxLoaded();
  if (!isPostgresConfigured()) {
    lastSyncError = null;
    logActiveStorage();
    return { mode: 'json', connected: false };
  }
  if (connecting) return connecting;
  connecting = attemptConnection(options).finally(() => {
    connecting = null;
  });
  return connecting;
}

export async function retryDatabaseConnection(
  options: InitDatabaseOptions = retryOptions,
): Promise<InitDatabaseResult> {
  if (!isPostgresConfigured()) return { mode: 'json', connected: false };
  ensureOutboxLoaded();
  if (isDatabaseConnected() && outboxEntries.length === 0 && !lastSyncError) {
    return { mode: 'postgres', connected: true };
  }
  clearRetryTimer();
  return attemptConnection({ ...retryOptions, ...options });
}

// Persist one mutation. The operation is written to the durable outbox before
// this function returns. Callers must only update their in-memory state after
// this function succeeds. Production rejects writes while PostgreSQL is
// disconnected; non-production keeps the JSON fallback behavior.
export function queuePersist(operation: PersistOperation): void {
  queuePersistBatch([operation]);
}

export function queuePersistBatch(operations: PersistOperation[]): void {
  if (!isPostgresConfigured() || operations.length === 0) return;
  if (isProductionPersistenceStrict() && !isDatabaseConnected()) {
    throw new DatabasePersistenceError();
  }
  appendPersistedOperations(operations);
  scheduleDrain();
}

export async function flushPendingDatabaseWrites(): Promise<void> {
  ensureOutboxLoaded();
  if (isDatabaseConnected() && outboxEntries.length > 0 && !draining) scheduleDrain();
  await persistChain;
  while (draining) {
    await persistChain;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function shutdownDatabase(): Promise<void> {
  clearRetryTimer();
  connected = false;
  store = null;
  lastSyncError = null;
  draining = false;
  drainAgain = false;
  persistChain = Promise.resolve();
  retryOptions = {};
  // Keep the durable outbox file on disk. Clear only the in-memory cache.
  outboxEntries = [];
  outboxNextSeq = 1;
  outboxLoadedPath = null;
  outboxCorrupt = false;
  outboxOverflowCount = 0;
  outboxLastSyncAt = null;
  outboxWriteHealthy = true;
  storesLoaded = false;
  const activePool = pool;
  pool = null;
  if (activePool && typeof activePool.end === 'function') {
    try {
      await activePool.end();
    } catch {
      // Ignore shutdown errors.
    }
  }
}
