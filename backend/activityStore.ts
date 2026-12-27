import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getPostgresStore, markStoresLoaded, queuePersist, registerStoreBridge } from './database.js';

export type ActivityType =
  | 'motion_detected'
  | 'motion_cleared'
  | 'door_window_opened'
  | 'door_window_closed'
  | 'light_on'
  | 'light_off'
  | 'device_unavailable'
  | 'device_available'
  | 'battery_low'
  | 'battery_critical'
  | 'battery_recovered'
  | 'system';

export interface ActivityRecord {
  id: string;
  timestamp: string;
  type: ActivityType;
  entityId: string;
  entityName: string;
  room: string;
  state: string;
  description: string;
}

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'activity.json');
const MAX_RECORDS = 2000;
const DEDUPE_WINDOW_MS = 2000;

let records: ActivityRecord[] = [];
const recentKeys = new Map<string, number>();
let saveTimer: NodeJS.Timeout | null = null;
let saving = false;
let saveAgain = false;

function isValidRecord(value: unknown): value is ActivityRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as ActivityRecord;
  return (
    typeof record.id === 'string' &&
    typeof record.timestamp === 'string' &&
    typeof record.type === 'string' &&
    typeof record.entityId === 'string' &&
    typeof record.description === 'string'
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export async function loadActivityStore(): Promise<void> {
  const pg = getPostgresStore();
  if (pg) {
    try {
      records = (await pg.loadActivities()).slice(0, MAX_RECORDS);
      console.log(`Loaded ${records.length} activity record(s) from PostgreSQL`);
      markStoresLoaded();
      return;
    } catch {
      console.warn('Persistence: could not load activity from PostgreSQL; using JSON fallback');
    }
  }
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      records = parsed.filter(isValidRecord).slice(0, MAX_RECORDS);
    }
    console.log(`Loaded ${records.length} activity record(s) from ${FILE}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error('Could not read the activity store:', error);
    }
  }
  markStoresLoaded();
}

export function listActivities(): ActivityRecord[] {
  return records;
}

export function addActivity(input: Omit<ActivityRecord, 'id' | 'timestamp'>): ActivityRecord | null {
  const now = Date.now();
  const dedupeKey = `${input.entityId}|${input.type}`;
  const lastTime = recentKeys.get(dedupeKey);

  // Ignore repeated WebSocket events for the same device and action
  if (lastTime !== undefined && now - lastTime < DEDUPE_WINDOW_MS) {
    return null;
  }
  recentKeys.set(dedupeKey, now);

  if (recentKeys.size > 500) {
    for (const [key, time] of recentKeys) {
      if (now - time > 60_000) recentKeys.delete(key);
    }
  }

  const record: ActivityRecord = {
    id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date(now).toISOString(),
    ...input,
  };

  records.unshift(record);
  if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;

  queuePersist({ type: 'activity.upsert', record: clone(record) });
  scheduleSave();
  return record;
}

export async function clearActivities(): Promise<void> {
  records = [];
  recentKeys.clear();
  queuePersist({ type: 'activity.clear' });
  await flushNow();
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushNow();
  }, 500);
}

export async function flushNow(): Promise<void> {
  if (saving) {
    saveAgain = true;
    return;
  }
  saving = true;
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = `${FILE}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(records, null, 2), 'utf8');
    await fs.rename(tempFile, FILE);
  } catch (error) {
    console.error('Could not save the activity store:', error);
  } finally {
    saving = false;
    if (saveAgain) {
      saveAgain = false;
      void flushNow();
    }
  }
}

registerStoreBridge({
  snapshot: () => ({ activities: clone(records) }),
  reload: async () => {
    await loadActivityStore();
    await flushNow();
  },
});
