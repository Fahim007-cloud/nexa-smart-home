import { promises as fs } from 'node:fs';
import path from 'node:path';
import { getPostgresStore, markStoresLoaded, queuePersist, registerStoreBridge } from './database.js';

export interface EnergySample {
  timestamp: string;
  entityId: string;
  value: number;
}

interface StateLike {
  entity_id: string;
  state: string;
  attributes?: Record<string, any>;
}

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'energy.json');
const MAX_SAMPLES = 5000;

let samples: EnergySample[] = [];
let saveTimer: NodeJS.Timeout | null = null;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export async function loadEnergyStore(): Promise<void> {
  const pg = getPostgresStore();
  if (pg) {
    try {
      samples = (await pg.loadEnergySamples()).slice(-MAX_SAMPLES);
      console.log(`Loaded ${samples.length} energy sample(s) from PostgreSQL`);
      markStoresLoaded();
      return;
    } catch {
      console.warn('Persistence: could not load energy from PostgreSQL; using JSON fallback');
    }
  }
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      samples = parsed
        .filter(
          (sample: any) =>
            sample &&
            typeof sample.entityId === 'string' &&
            typeof sample.timestamp === 'string' &&
            Number.isFinite(sample.value),
        )
        .slice(-MAX_SAMPLES);
    }
    console.log(`Loaded ${samples.length} energy sample(s)`);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') console.error('Could not read the energy store:', error);
  }
  markStoresLoaded();
}

export function listEnergySamples(): EnergySample[] {
  return samples;
}

export function addEnergySamples(newSamples: EnergySample[]): void {
  if (newSamples.length === 0) return;
  samples.push(...newSamples);
  if (samples.length > MAX_SAMPLES) samples = samples.slice(-MAX_SAMPLES);
  queuePersist({ type: 'energy.insert', samples: clone(newSamples) });
  scheduleSave();
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushEnergyStore();
  }, 500);
}

export async function flushEnergyStore(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = `${FILE}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(samples), 'utf8');
    await fs.rename(tempFile, FILE);
  } catch (error) {
    console.error('Could not save the energy store:', error);
  }
}

function unit(state: StateLike): string {
  return String(state.attributes?.unit_of_measurement || '').toLowerCase();
}

function deviceClass(state: StateLike): string {
  return String(state.attributes?.device_class || '').toLowerCase();
}

export function isPowerSensor(state: StateLike): boolean {
  return (
    deviceClass(state) === 'power' ||
    unit(state) === 'w' ||
    unit(state) === 'kw'
  );
}

export function isEnergySensor(state: StateLike): boolean {
  return (
    deviceClass(state) === 'energy' ||
    unit(state) === 'wh' ||
    unit(state) === 'kwh'
  );
}

export function powerWatts(state: StateLike): number | null {
  const value = Number(state.state);
  if (!Number.isFinite(value)) return null;
  const u = unit(state);
  if (u === 'kw') return value * 1000;
  return value;
}

registerStoreBridge({
  snapshot: () => ({ energySamples: clone(samples) }),
  reload: async () => {
    await loadEnergyStore();
    await flushEnergyStore();
  },
});

export function energyKwh(state: StateLike): number | null {
  const value = Number(state.state);
  if (!Number.isFinite(value)) return null;
  const u = unit(state);
  if (u === 'wh') return value / 1000;
  return value;
}

export interface EnergySummary {
  available: boolean;
  message: string;
  measuredSince: string | null;
  currentPowerW: number | null;
  todayKwh: number | null;
  monthKwh: number | null;
  powerSensors: { entityId: string; name: string; watts: number; room: string }[];
  energySensors: { entityId: string; name: string; totalKwh: number; unit: string }[];
  dailySeries: { date: string; kwh: number }[];
  note: string;
}

/** Build a summary from current states and the samples NEXA recorded itself. */
export function buildEnergySummary(states: StateLike[], now = new Date()): EnergySummary {
  const powerStates = states.filter(isPowerSensor);
  const energyStates = states.filter(isEnergySensor);

  if (powerStates.length === 0 && energyStates.length === 0) {
    return {
      available: false,
      message:
        'Energy monitoring is unavailable. Home Assistant has no power or energy sensors (device_class power/energy or units W, kW, Wh, kWh). Add compatible sensors and they will appear here automatically.',
      measuredSince: samples[0]?.timestamp ?? null,
      currentPowerW: null,
      todayKwh: null,
      monthKwh: null,
      powerSensors: [],
      energySensors: [],
      dailySeries: [],
      note: '',
    };
  }

  const powerSensors = powerStates
    .map((state) => ({
      entityId: state.entity_id,
      name: state.attributes?.friendly_name || state.entity_id,
      watts: powerWatts(state) ?? 0,
      room: state.attributes?.room || '',
    }))
    .sort((a, b) => b.watts - a.watts);

  const currentPowerW = powerSensors.length
    ? Math.round(powerSensors.reduce((sum, sensor) => sum + sensor.watts, 0) * 10) / 10
    : null;

  const energySensors = energyStates.map((state) => ({
    entityId: state.entity_id,
    name: state.attributes?.friendly_name || state.entity_id,
    totalKwh: energyKwh(state) ?? 0,
    unit: String(state.attributes?.unit_of_measurement || 'kWh'),
  }));

  // Daily and monthly values come only from NEXA's own samples of total-energy sensors.
  const todayKey = now.toDateString();
  const monthKey = `${now.getFullYear()}-${now.getMonth()}`;
  const todayByEntity = new Map<string, number[]>();
  const monthByEntity = new Map<string, number[]>();
  const dayTotals = new Map<string, number>();

  for (const sample of samples) {
    const date = new Date(sample.timestamp);
    if (Number.isNaN(date.getTime())) continue;
    if (!energyStates.some((state) => state.entity_id === sample.entityId)) continue;
    if (date.toDateString() === todayKey) {
      const list = todayByEntity.get(sample.entityId) || [];
      list.push(sample.value);
      todayByEntity.set(sample.entityId, list);
    }
    if (`${date.getFullYear()}-${date.getMonth()}` === monthKey) {
      const list = monthByEntity.get(sample.entityId) || [];
      list.push(sample.value);
      monthByEntity.set(sample.entityId, list);
    }
    // Daily series: last value minus first value per day and entity
    const dayKey = sample.timestamp.slice(0, 10);
    const bucket = dayTotals.get(`${dayKey}|${sample.entityId}`);
    if (bucket === undefined) {
      dayTotals.set(`${dayKey}|${sample.entityId}`, sample.value);
    } else {
      // keep min and max by storing ranges
      const range = dayTotals.get(`${dayKey}|${sample.entityId}::range`) || bucket;
      dayTotals.set(`${dayKey}|${sample.entityId}::range`, Math.max(range, sample.value));
    }
  }

  const sumDeltas = (perEntity: Map<string, number[]>): number | null => {
    let total = 0;
    let found = false;
    for (const values of perEntity.values()) {
      if (values.length < 2) continue;
      found = true;
      total += Math.max(...values) - Math.min(...values);
    }
    return found ? Math.round(total * 100) / 100 : null;
  };

  const dailyMap = new Map<string, number>();
  for (const [key, value] of dayTotals) {
    if (key.includes('::range')) continue;
    const [day = '', entityId = ''] = key.split('|');
    const max = dayTotals.get(`${key}::range`) ?? value;
    const delta = Math.max(0, max - value);
    if (delta <= 0) continue;
    const current = dailyMap.get(day) || 0;
    dailyMap.set(day, current + delta);
  }

  const dailySeries = [...dailyMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-14)
    .map(([date, kwh]) => ({ date, kwh: Math.round(kwh * 100) / 100 }));

  const measuredSince = samples[0]?.timestamp ?? null;
  const note = measuredSince
    ? `Daily and monthly values are measured from NEXA samples since ${new Date(measuredSince).toLocaleString()}. Home Assistant statistics are not used.`
    : 'No samples recorded yet. NEXA samples power and energy sensors every 5 minutes; daily and monthly values appear after at least two samples.';

  return {
    available: true,
    message: '',
    measuredSince,
    currentPowerW,
    todayKwh: sumDeltas(todayByEntity),
    monthKwh: sumDeltas(monthByEntity),
    powerSensors,
    energySensors,
    dailySeries,
    note,
  };
}
