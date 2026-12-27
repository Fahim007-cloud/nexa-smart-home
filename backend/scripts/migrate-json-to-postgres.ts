// Manual, idempotent JSON -> PostgreSQL importer for NEXA data.
// It never runs automatically and never modifies or deletes the JSON files.
// Usage:
//   npm run db:import-json                      (dry run, shows counts only)
//   npm run db:import-json -- --apply           (writes to DATABASE_URL)
//   npm run db:import-json -- --apply --data-dir=C:\path\to\data
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { initDatabase, getPostgresStore, shutdownDatabase } from '../database.js';
import {
  normalizeActivityRecord,
  normalizeAutomation,
  normalizeHistoryEntry,
  normalizeOverride,
  normalizeSchedule,
  normalizeEnergySample,
  normalizeTimer,
  type StoreSnapshot,
} from '../postgresStore.js';

interface Counts {
  activities: number;
  automations: number;
  schedules: number;
  overrides: number;
  history: number;
  energySamples: number;
  timers: number;
}

const ZERO_COUNTS: Counts = {
  activities: 0,
  automations: 0,
  schedules: 0,
  overrides: 0,
  history: 0,
  energySamples: 0,
  timers: 0,
};

function parseArgs(argv: string[]): { apply: boolean; dataDir: string } {
  let apply = false;
  let dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg.startsWith('--data-dir=')) dataDir = arg.slice('--data-dir='.length);
  }
  return { apply, dataDir };
}

async function readJsonFile(file: string): Promise<{ exists: boolean; value: unknown }> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return { exists: true, value: JSON.parse(raw) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, value: null };
    throw new Error(`Could not read ${path.basename(file)}: invalid JSON or unreadable file`);
  }
}

function normalizeItems<T>(
  label: string,
  items: unknown[],
  normalize: (item: unknown) => T,
  snapshot: StoreSnapshot,
  key: keyof StoreSnapshot,
  skipped: string[],
): void {
  for (let index = 0; index < items.length; index += 1) {
    try {
      (snapshot[key] as T[]).push(normalize(items[index]));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid record';
      skipped.push(`${label}[${index}]: ${message}`);
    }
  }
}

async function buildSnapshot(dataDir: string): Promise<{ snapshot: StoreSnapshot; skipped: string[]; received: Counts }> {
  const snapshot: StoreSnapshot = {
    activities: [],
    automations: [],
    schedules: [],
    overrides: [],
    history: [],
    energySamples: [],
    timers: [],
  };
  const skipped: string[] = [];
  const received: Counts = { ...ZERO_COUNTS };

  const activityFile = await readJsonFile(path.join(dataDir, 'activity.json'));
  if (activityFile.exists && Array.isArray(activityFile.value)) {
    received.activities = activityFile.value.length;
    normalizeItems('activity', activityFile.value, normalizeActivityRecord, snapshot, 'activities', skipped);
  } else if (activityFile.exists) {
    skipped.push('activity.json: expected an array');
  }

  const energyFile = await readJsonFile(path.join(dataDir, 'energy.json'));
  if (energyFile.exists && Array.isArray(energyFile.value)) {
    received.energySamples = energyFile.value.length;
    normalizeItems('energy', energyFile.value, normalizeEnergySample, snapshot, 'energySamples', skipped);
  } else if (energyFile.exists) {
    skipped.push('energy.json: expected an array');
  }

  const timerFile = await readJsonFile(path.join(dataDir, 'timers.json'));
  if (timerFile.exists && Array.isArray(timerFile.value)) {
    received.timers = timerFile.value.length;
    normalizeItems('timers', timerFile.value, normalizeTimer, snapshot, 'timers', skipped);
  } else if (timerFile.exists) {
    skipped.push('timers.json: expected an array');
  }

  const automationFile = await readJsonFile(path.join(dataDir, 'automations.json'));
  if (automationFile.exists && automationFile.value && typeof automationFile.value === 'object') {
    const parsed = automationFile.value as Record<string, unknown>;
    const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
    const automations = list(parsed.automations);
    const schedules = list(parsed.schedules);
    const overrides = list(parsed.overrides);
    const history = list(parsed.history);
    received.automations = automations.length;
    received.schedules = schedules.length;
    received.overrides = overrides.length;
    received.history = history.length;
    normalizeItems('automations', automations, normalizeAutomation, snapshot, 'automations', skipped);
    normalizeItems('schedules', schedules, normalizeSchedule, snapshot, 'schedules', skipped);
    normalizeItems('overrides', overrides, normalizeOverride, snapshot, 'overrides', skipped);
    normalizeItems('history', history, normalizeHistoryEntry, snapshot, 'history', skipped);
  } else if (automationFile.exists) {
    skipped.push('automations.json: expected an object');
  }

  return { snapshot, skipped, received };
}

function countSnapshot(snapshot: StoreSnapshot): Counts {
  return {
    activities: snapshot.activities.length,
    automations: snapshot.automations.length,
    schedules: snapshot.schedules.length,
    overrides: snapshot.overrides.length,
    history: snapshot.history.length,
    energySamples: snapshot.energySamples.length,
    timers: snapshot.timers.length,
  };
}

async function main(): Promise<void> {
  const { apply, dataDir } = parseArgs(process.argv.slice(2));
  const { snapshot, skipped, received } = await buildSnapshot(dataDir);
  const valid = countSnapshot(snapshot);

  console.log(`Source folder: ${dataDir}`);
  console.log('Records read from JSON:', JSON.stringify(received));
  console.log('Valid records ready to import:', JSON.stringify(valid));
  if (skipped.length > 0) {
    console.log(`Invalid records skipped: ${skipped.length}`);
    for (const line of skipped.slice(0, 20)) console.log(`  - ${line}`);
  }

  if (!apply) {
    console.log('Dry run only. No rows were written. Re-run with --apply to import into PostgreSQL.');
    return;
  }

  if (!(process.env.DATABASE_URL || '').trim()) {
    console.error('DATABASE_URL is not set. No rows were written.');
    process.exitCode = 1;
    return;
  }

  const init = await initDatabase();
  if (!init.connected) {
    console.error('PostgreSQL is not reachable. No rows were written. Check DATABASE_URL and network access.');
    process.exitCode = 1;
    await shutdownDatabase();
    return;
  }
  const store = getPostgresStore();
  if (!store) {
    console.error('PostgreSQL store is unavailable. No rows were written.');
    process.exitCode = 1;
    await shutdownDatabase();
    return;
  }

  const result = await store.importSnapshot(snapshot);
  const stored = countSnapshot(await store.loadAll());
  console.log('Import finished (idempotent: repeated runs update by id and do not create duplicates).');
  console.log('Processed:', JSON.stringify(result.imported));
  console.log('Records now in PostgreSQL:', JSON.stringify(stored));
  await shutdownDatabase();
}

main().catch(async (error) => {
  console.error(
    'Import failed:',
    error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'unknown error',
  );
  process.exitCode = 1;
  await shutdownDatabase();
});
