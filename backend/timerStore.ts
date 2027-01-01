import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getPostgresStore, markStoresLoaded, queuePersist, registerStoreBridge } from './database.js';

export interface LightTimer {
  id: string;
  lightId: string;
  lightName: string;
  room: string;
  delayMinutes: number;
  isEnabled: boolean;
  triggeredAt?: string;
}

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'timers.json');
const MAX_TIMERS = 500;

let timers: LightTimer[] = [];
let saveTimer: NodeJS.Timeout | null = null;

function isValidTimer(value: unknown): value is LightTimer {
  if (!value || typeof value !== 'object') return false;
  const timer = value as LightTimer;
  return (
    typeof timer.id === 'string' &&
    typeof timer.lightId === 'string' &&
    typeof timer.lightName === 'string' &&
    typeof timer.delayMinutes === 'number' &&
    Number.isFinite(timer.delayMinutes) &&
    typeof timer.isEnabled === 'boolean'
  );
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export async function loadTimerStore(): Promise<void> {
  const pg = getPostgresStore();
  if (pg) {
    try {
      timers = (await pg.loadTimers()).slice(0, MAX_TIMERS);
      console.log(`Loaded ${timers.length} light timer(s) from PostgreSQL`);
      markStoresLoaded();
      return;
    } catch (error) {
      console.warn('Persistence: could not load timers from PostgreSQL; using JSON fallback');
    }
  }
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      timers = parsed.filter(isValidTimer).slice(0, MAX_TIMERS).map((timer) => ({
        ...timer,
        room: typeof timer.room === 'string' ? timer.room : '',
      }));
    }
    console.log(`Loaded ${timers.length} light timer(s) from ${FILE}`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.error('Could not read the timer store:', error);
    }
  }
  markStoresLoaded();
}

export function listTimers(): LightTimer[] {
  return timers;
}

export function findTimer(id: string): LightTimer | undefined {
  return timers.find((timer) => timer.id === id);
}

export function upsertTimer(input: LightTimer): LightTimer {
  const index = timers.findIndex((timer) => timer.id === input.id);
  const nextTimers = index >= 0
    ? timers.map((timer, i) => (i === index ? input : timer))
    : [...timers, input];
  const boundedTimers = nextTimers.length > MAX_TIMERS ? nextTimers.slice(-MAX_TIMERS) : nextTimers;
  const sortOrder = boundedTimers.findIndex((timer) => timer.id === input.id);
  queuePersist({
    type: 'timer.upsert',
    timer: clone(input),
    sortOrder: sortOrder < 0 ? boundedTimers.length : sortOrder,
  });
  timers = boundedTimers;
  scheduleSave();
  return input;
}

export function removeTimer(id: string): LightTimer | null {
  const index = timers.findIndex((timer) => timer.id === id);
  if (index < 0) return null;
  const removed = timers[index] ?? null;
  queuePersist({ type: 'timer.delete', id });
  timers = timers.filter((_, i) => i !== index);
  scheduleSave();
  return removed;
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushTimerStore();
  }, 300);
}

export async function flushTimerStore(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = `${FILE}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(timers, null, 2), 'utf8');
    await fs.rename(tempFile, FILE);
  } catch (error) {
    console.error('Could not save the timer store:', error);
  }
}

registerStoreBridge({
  snapshot: () => ({ timers: clone(timers) }),
  reload: async () => {
    await loadTimerStore();
    await flushTimerStore();
  },
});
