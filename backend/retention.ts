import { getPostgresStore, sanitizeDbError } from './database.js';
import type { PostgresStore, RetentionTable } from './postgresStore.js';

// Configurable database retention cleanup for high-volume tables.
// Cleanup is disabled by default. Nothing is deleted unless
// DB_RETENTION_ENABLED=true is set explicitly. Cleanup runs in bounded batches
// in the background and yields between batches so API requests are not blocked.

export interface RetentionConfig {
  enabled: boolean;
  activityDays: number;
  historyDays: number;
  energyDays: number;
  intervalMinutes: number;
  batchSize: number;
  maxBatchesPerRun: number;
}

export interface RetentionResult {
  enabled: boolean;
  ranAt: string;
  deleted: {
    activities: number;
    history: number;
    energySamples: number;
  };
}

function readBoolean(name: string, fallback: boolean): boolean {
  const raw = (process.env[name] || '').trim().toLowerCase();
  if (!raw) return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function readInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.round(parsed)));
}

export function getRetentionConfig(): RetentionConfig {
  return {
    enabled: readBoolean('DB_RETENTION_ENABLED', false),
    activityDays: readInt('DB_RETENTION_ACTIVITY_DAYS', 30, 1, 3650),
    historyDays: readInt('DB_RETENTION_HISTORY_DAYS', 90, 1, 3650),
    energyDays: readInt('DB_RETENTION_ENERGY_DAYS', 365, 1, 3650),
    intervalMinutes: readInt('DB_RETENTION_RUN_INTERVAL_MINUTES', 60, 1, 1440),
    batchSize: readInt('DB_RETENTION_BATCH_SIZE', 500, 1, 5000),
    maxBatchesPerRun: readInt('DB_RETENTION_MAX_BATCHES_PER_RUN', 20, 1, 1000),
  };
}

interface RetentionPlanItem {
  key: keyof RetentionResult['deleted'];
  table: RetentionTable;
  days: number;
}

export async function runRetentionOnce(
  store: PostgresStore,
  config: RetentionConfig = getRetentionConfig(),
  now: Date = new Date(),
): Promise<RetentionResult> {
  const result: RetentionResult = {
    enabled: config.enabled,
    ranAt: now.toISOString(),
    deleted: { activities: 0, history: 0, energySamples: 0 },
  };
  if (!config.enabled) return result;

  const plan: RetentionPlanItem[] = [
    { key: 'activities', table: 'nexa_activity_events', days: config.activityDays },
    { key: 'history', table: 'nexa_automation_history', days: config.historyDays },
    { key: 'energySamples', table: 'nexa_energy_samples', days: config.energyDays },
  ];

  for (const item of plan) {
    const cutoff = new Date(now.getTime() - item.days * 86_400_000).toISOString();
    let batches = 0;
    while (batches < config.maxBatchesPerRun) {
      const deleted = await store.deleteOlderThan(item.table, cutoff, config.batchSize);
      result.deleted[item.key] += deleted;
      batches += 1;
      if (deleted < config.batchSize) break;
      // Give the event loop a chance to serve API requests between batches.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return result;
}

let intervalTimer: NodeJS.Timeout | null = null;
let initialTimer: NodeJS.Timeout | null = null;
let cleanupRunning = false;

export async function runScheduledRetention(): Promise<RetentionResult | null> {
  if (cleanupRunning) return null;
  const config = getRetentionConfig();
  if (!config.enabled) return null;
  const store = getPostgresStore();
  if (!store) return null;
  cleanupRunning = true;
  try {
    const result = await runRetentionOnce(store, config);
    const total = result.deleted.activities + result.deleted.history + result.deleted.energySamples;
    if (total > 0) {
      console.log(
        `Retention: deleted old database rows (activity=${result.deleted.activities}, history=${result.deleted.history}, energy=${result.deleted.energySamples})`,
      );
    }
    return result;
  } catch (error) {
    console.warn('Retention: cleanup failed', sanitizeDbError(error));
    return null;
  } finally {
    cleanupRunning = false;
  }
}

export function startRetentionScheduler(): void {
  if (intervalTimer) return;
  const config = getRetentionConfig();
  if (!config.enabled) {
    console.log('Retention: disabled (set DB_RETENTION_ENABLED=true to enable explicit cleanup)');
    return;
  }
  console.log(
    `Retention: enabled (activity=${config.activityDays}d, history=${config.historyDays}d, energy=${config.energyDays}d, interval=${config.intervalMinutes}m, batch=${config.batchSize})`,
  );
  const intervalMs = config.intervalMinutes * 60_000;
  intervalTimer = setInterval(() => {
    void runScheduledRetention();
  }, intervalMs);
  intervalTimer.unref?.();
  // Run one cleanup shortly after startup when enabled, without blocking boot.
  initialTimer = setTimeout(() => {
    initialTimer = null;
    void runScheduledRetention();
  }, 5_000);
  initialTimer.unref?.();
}

export function stopRetentionScheduler(): void {
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
}
