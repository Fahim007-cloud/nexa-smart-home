// Real Home Assistant activity tracking for the Most Used & Detected tab.
// Counts only meaningful state transitions from Home Assistant Recorder
// history: inactive/closed -> active/detected. Repeated updates for an
// unchanged state, unavailable/unknown states and duplicate physical-device
// events are not counted. No synthetic counts or timestamps are generated.

import type {
  ActivityDeviceStat,
  ActivityRange,
  ActivityReport,
  ActivitySensorStat,
  ActivitySummary,
} from './activityTypes.js';
import type {
  HaInventory,
  InventoryAvailability,
  SensorCategory,
  SensorInventoryItem,
} from './haInventory.js';
import type {
  BatteryDeviceInfo,
  BatteryDeviceItem,
  BatteryInfoType,
  BatteryStatus,
} from './batteryMonitor.js';

export type { ActivityDeviceStat, ActivityRange, ActivityReport, ActivitySensorStat, ActivitySummary };

export const ACTIVITY_RANGES: ActivityRange[] = ['today', '7d', '30d'];
const DEVICE_DUPLICATE_EVENT_WINDOW_MS = 2000;

export function isActivityRange(value: unknown): value is ActivityRange {
  return typeof value === 'string' && (ACTIVITY_RANGES as string[]).includes(value);
}

export interface ActivityHistoryPoint {
  timestamp: string;
  state: string;
}

interface DetectionSensorInput {
  sensor: SensorInventoryItem;
  kind: 'motion' | 'door_window';
}

interface SensorTimedDetection {
  timestamp: string;
  timeMs: number;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseTimestamp(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw < 1e12 ? raw * 1000 : raw).toISOString();
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

function toStateString(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

export function isDetectionSensor(sensor: SensorInventoryItem): boolean {
  return (
    !sensor.disabled &&
    (sensor.category === 'door_window' || sensor.category === 'motion_occupancy')
  );
}

function detectionKind(sensor: SensorInventoryItem): 'motion' | 'door_window' | null {
  if (sensor.category === 'door_window') return 'door_window';
  if (sensor.category === 'motion_occupancy') return 'motion';
  return null;
}

function meaningfulBinaryState(kind: 'motion' | 'door_window', rawState: string): 'active' | 'inactive' | null {
  const state = rawState.trim().toLowerCase();
  if (kind === 'motion') {
    if (['on', 'detected', 'motion', 'true', '1'].includes(state)) return 'active';
    if (['off', 'clear', 'inactive', 'false', '0'].includes(state)) return 'inactive';
    return null;
  }
  if (['on', 'open', 'opening', 'true', '1'].includes(state)) return 'active';
  if (['off', 'closed', 'closing', 'inactive', 'false', '0'].includes(state)) return 'inactive';
  return null;
}

// Parses Home Assistant /api/history/period responses for a combined
// filter_entity_id request. Handles full first entries and minimal_response
// entries (where entity_id/attributes are omitted after the first point).
export function parseActivityHistory(payload: unknown): Map<string, ActivityHistoryPoint[]> {
  const result = new Map<string, ActivityHistoryPoint[]>();
  if (!Array.isArray(payload)) return result;

  for (const series of payload) {
    if (!Array.isArray(series) || series.length === 0) continue;
    let entityId = '';
    const points: ActivityHistoryPoint[] = [];

    for (const raw of series) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as any;
      const entryEntityId = asString(entry.entity_id);
      if (entryEntityId) entityId = entryEntityId;
      if (!entityId) continue;

      const rawTimestamp =
        entry.last_changed ?? entry.last_updated ?? entry.lc ?? entry.lu ?? entry.t;
      const timestamp = parseTimestamp(rawTimestamp);
      if (!timestamp) continue;
      const state = toStateString(entry.state ?? entry.s);
      if (state === '') continue;
      points.push({ timestamp, state });
    }

    if (!entityId || points.length === 0) continue;
    const existing = result.get(entityId) || [];
    existing.push(...points);
    result.set(entityId, existing);
  }

  for (const [entityId, points] of result) {
    points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const deduped: ActivityHistoryPoint[] = [];
    let previousState: string | null = null;
    let previousTimestamp: string | null = null;
    for (const point of points) {
      if (point.timestamp === previousTimestamp && point.state === previousState) continue;
      // Keep a point when the state changed or when it is the first point.
      if (point.state === previousState && deduped.length > 0) continue;
      deduped.push(point);
      previousState = point.state;
      previousTimestamp = point.timestamp;
    }
    result.set(entityId, deduped);
  }
  return result;
}

export interface ActivityBounds {
  start: Date;
  end: Date;
}

function zonedParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const map: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== 'literal') map[part.type] = part.value;
    }
    return {
      year: Number(map.year),
      month: Number(map.month),
      day: Number(map.day),
      hour: Number(map.hour === '24' ? '0' : map.hour),
      minute: Number(map.minute),
      second: Number(map.second),
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
    };
  }
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone);
  const wallMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return wallMs - Math.floor(date.getTime() / 1000) * 1000;
}

export function startOfDayInTimeZone(now: Date, timeZone: string): Date {
  const parts = zonedParts(now, timeZone);
  const midnightWallMs = Date.UTC(parts.year, parts.month - 1, parts.day);
  // Resolve the UTC offset at local midnight rather than at "now" so days
  // containing a DST transition still start at the correct local time.
  const initialGuess = new Date(midnightWallMs - timeZoneOffsetMs(now, timeZone));
  return new Date(midnightWallMs - timeZoneOffsetMs(initialGuess, timeZone));
}

export function resolveActivityBounds(
  range: ActivityRange,
  now: Date = new Date(),
  timeZone = 'UTC',
): ActivityBounds {
  if (range === 'today') {
    return { start: startOfDayInTimeZone(now, timeZone), end: now };
  }
  const days = range === '7d' ? 7 : 30;
  return {
    start: new Date(now.getTime() - days * 24 * 60 * 60 * 1000),
    end: now,
  };
}

interface SensorActivityResult {
  stat: ActivitySensorStat;
  detections: SensorTimedDetection[];
}

function buildSensorStat(
  sensor: SensorInventoryItem,
  kind: 'motion' | 'door_window',
  points: ActivityHistoryPoint[],
  bounds: ActivityBounds,
  batteryInfo: BatteryDeviceInfo | null,
): SensorActivityResult {
  const startMs = bounds.start.getTime();
  const endMs = bounds.end.getTime();
  let previousMeaningful: 'active' | 'inactive' | null = null;
  let detectionCount = 0;
  let lastDetectedAt: string | null = null;
  const detections: SensorTimedDetection[] = [];

  for (const point of points) {
    const state = meaningfulBinaryState(kind, point.state);
    if (state === null) continue;
    const timeMs = new Date(point.timestamp).getTime();
    if (!Number.isFinite(timeMs)) continue;
    if (
      previousMeaningful === 'inactive' &&
      state === 'active' &&
      timeMs >= startMs &&
      timeMs <= endMs
    ) {
      detectionCount += 1;
      lastDetectedAt = point.timestamp;
      detections.push({ timestamp: point.timestamp, timeMs });
    }
    previousMeaningful = state;
  }

  const batteryPercentage =
    batteryInfo?.percentage ??
    (sensor.category === 'battery' && typeof sensor.battery?.numeric === 'number'
      ? sensor.battery.numeric
      : null);
  const batteryStatus: BatteryStatus | null = batteryInfo?.status ?? sensor.batteryStatus ?? null;
  const batteryInfoType: BatteryInfoType | null =
    batteryInfo?.infoType ?? sensor.batteryInfoType ?? null;

  const stat: ActivitySensorStat = {
    entityId: sensor.entityId,
    name: sensor.name,
    deviceId: sensor.deviceId,
    deviceName: sensor.deviceName,
    room: sensor.room || '',
    areaId: sensor.areaId || null,
    category: sensor.category as SensorCategory,
    deviceClass: sensor.deviceClass,
    kind,
    unit: sensor.unit,
    platform: sensor.platform,
    availability: sensor.availability,
    available: sensor.available,
    currentState: sensor.state,
    lastChanged: sensor.lastDetected || sensor.lastChanged || sensor.lastUpdated || null,
    detectionCount,
    lastDetectedAt,
    batteryPercentage,
    batteryStatus,
    batteryInfoType,
    batteryEntityId: batteryInfo?.batteryEntityId ?? null,
    batteryVoltage: batteryInfo?.voltage ?? sensor.batteryVoltage ?? null,
    lowBatteryIndicator: batteryInfo?.lowBatteryIndicator ?? sensor.lowBatteryIndicator ?? null,
  };

  return { stat, detections };
}

function deviceAvailabilityFromSensors(sensors: ActivitySensorStat[]): InventoryAvailability {
  if (sensors.some((sensor) => sensor.availability === 'available')) return 'available';
  if (sensors.some((sensor) => sensor.availability === 'unavailable')) return 'unavailable';
  if (sensors.some((sensor) => sensor.availability === 'unknown')) return 'unknown';
  return 'disabled';
}

function deviceCurrentStateFromSensors(sensors: ActivitySensorStat[]): ActivityDeviceStat['currentState'] {
  const unavailableOrUnknown = sensors.every(
    (sensor) => sensor.availability !== 'available' || sensor.currentState === null,
  );
  if (unavailableOrUnknown) {
    return sensors.some((sensor) => sensor.availability === 'unknown') ? 'unknown' : 'unavailable';
  }
  const active = sensors.some((sensor) => {
    if (sensor.availability !== 'available' || sensor.currentState === null) return false;
    const kind = sensor.kind;
    return meaningfulBinaryState(kind, sensor.currentState) === 'active';
  });
  return active ? 'active' : 'inactive';
}

// Multiple entities on one physical device can report the same physical
// detection (for example two camera motion entities toggling together). Device
// counts dedupe different entities on the same device that activate within 2s.
function countUniqueDeviceDetections(events: { timestamp: string; timeMs: number; entityId: string }[]): {
  count: number;
  lastDetectedAt: string | null;
} {
  if (events.length === 0) return { count: 0, lastDetectedAt: null };
  const sorted = [...events].sort((a, b) => a.timeMs - b.timeMs);
  const clusters: { timeMs: number; entities: Set<string> }[] = [];
  for (const event of sorted) {
    const duplicateCluster = clusters.find(
      (cluster) =>
        Math.abs(event.timeMs - cluster.timeMs) <= DEVICE_DUPLICATE_EVENT_WINDOW_MS &&
        !cluster.entities.has(event.entityId),
    );
    if (duplicateCluster) {
      duplicateCluster.entities.add(event.entityId);
    } else {
      clusters.push({ timeMs: event.timeMs, entities: new Set([event.entityId]) });
    }
  }
  const latest = sorted[sorted.length - 1];
  return { count: clusters.length, lastDetectedAt: latest ? latest.timestamp : null };
}

function emptySummary(): ActivitySummary {
  return {
    motionDetections: 0,
    doorWindowOpenings: 0,
    activeDevices: 0,
    devicesTracked: 0,
    motionSensorsTracked: 0,
    doorWindowSensorsTracked: 0,
  };
}

export function buildActivityReport(
  inventory: HaInventory,
  historyPayload: unknown,
  options: {
    range: ActivityRange;
    bounds: ActivityBounds;
    historyAvailable?: boolean;
  },
): ActivityReport {
  const historyAvailable = options.historyAvailable !== false;
  const reportBase = { range: options.range };

  if (!historyAvailable || !Array.isArray(historyPayload)) {
    return {
      ...reportBase,
      available: false,
      message: 'Activity history unavailable',
      summary: null,
      motionSensors: [],
      doorWindowSensors: [],
      devices: [],
    };
  }

  const historyByEntity = parseActivityHistory(historyPayload);
  const detectionSensors: DetectionSensorInput[] = [];
  for (const sensor of inventory.sensors) {
    if (!isDetectionSensor(sensor)) continue;
    const kind = detectionKind(sensor);
    if (kind) detectionSensors.push({ sensor, kind });
  }

  // If Home Assistant returned no usable detection states for the requested
  // detection entities (including when every recorded state is unavailable or
  // unknown), historical activity is unavailable. Do not show zero counts as
  // if they were real history.
  let usablePoints = 0;
  for (const { sensor, kind } of detectionSensors) {
    const points = historyByEntity.get(sensor.entityId) || [];
    usablePoints += points.filter((point) => meaningfulBinaryState(kind, point.state) !== null).length;
  }
  if (detectionSensors.length === 0 || usablePoints === 0) {
    return {
      ...reportBase,
      available: false,
      message: 'Activity history unavailable',
      summary: null,
      motionSensors: [],
      doorWindowSensors: [],
      devices: [],
    };
  }

  const batteryByDevice = new Map<string, BatteryDeviceItem>();
  for (const device of inventory.batteryDevices) {
    if (!device.deviceId.startsWith('entity:')) batteryByDevice.set(device.deviceId, device);
  }
  const deviceById = new Map(inventory.devices.map((device) => [device.id, device]));

  const sensorResults: SensorActivityResult[] = [];
  for (const { sensor, kind } of detectionSensors) {
    const points = historyByEntity.get(sensor.entityId) || [];
    const batteryInfo = sensor.deviceId
      ? batteryByDevice.get(sensor.deviceId) || null
      : null;
    sensorResults.push(
      buildSensorStat(sensor, kind, points, options.bounds, batteryInfo),
    );
  }

  const motionSensors = sensorResults
    .filter((result) => result.stat.kind === 'motion')
    .map((result) => result.stat)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const doorWindowSensors = sensorResults
    .filter((result) => result.stat.kind === 'door_window')
    .map((result) => result.stat)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  interface DeviceAccumulator {
    deviceId: string;
    deviceName: string;
    room: string;
    areaId: string | null;
    integration: string;
    sensors: ActivitySensorStat[];
    timedDetections: { timestamp: string; timeMs: number; entityId: string }[];
  }
  const deviceGroups = new Map<string, DeviceAccumulator>();
  for (const result of sensorResults) {
    const { stat } = result;
    const key = stat.deviceId || `entity:${stat.entityId}`;
    let group = deviceGroups.get(key);
    if (!group) {
      const registeredDevice = stat.deviceId ? deviceById.get(stat.deviceId) : undefined;
      group = {
        deviceId: key,
        deviceName: stat.deviceName || registeredDevice?.name || stat.name,
        room: registeredDevice?.room || stat.room || '',
        areaId: registeredDevice?.areaId ?? stat.areaId ?? null,
        integration: registeredDevice?.integration || stat.platform || '',
        sensors: [],
        timedDetections: [],
      };
      deviceGroups.set(key, group);
    }
    group.sensors.push(stat);
    for (const detection of result.detections) {
      group.timedDetections.push({
        ...detection,
        entityId: stat.entityId,
      });
    }
  }

  const devices: ActivityDeviceStat[] = [];
  for (const group of deviceGroups.values()) {
    const unique = countUniqueDeviceDetections(group.timedDetections);
    const battery = group.deviceId ? batteryByDevice.get(group.deviceId) : undefined;
    const sortedSensors = [...group.sensors].sort(
      (a, b) =>
        b.detectionCount - a.detectionCount ||
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
    devices.push({
      deviceId: group.deviceId,
      deviceName: group.deviceName,
      room: group.room || '',
      areaId: group.areaId,
      integration: group.integration,
      availability: deviceAvailabilityFromSensors(group.sensors),
      currentState: deviceCurrentStateFromSensors(group.sensors),
      detectionCount: unique.count,
      lastDetectedAt: unique.lastDetectedAt,
      sensors: sortedSensors,
      batteryPercentage: battery?.percentage ?? null,
      batteryStatus: battery?.status ?? null,
      batteryInfoType: battery?.infoType ?? null,
      batteryEntityId: battery?.batteryEntityId ?? null,
      batteryVoltage: battery?.voltage ?? null,
      lowBatteryIndicator: battery?.lowBatteryIndicator ?? null,
      batteryLastUpdated: battery?.lastUpdated ?? null,
    });
  }
  devices.sort(
    (a, b) =>
      b.detectionCount - a.detectionCount ||
      a.deviceName.localeCompare(b.deviceName, undefined, { sensitivity: 'base' }),
  );

  const summary: ActivitySummary = {
    motionDetections: motionSensors.reduce((total, sensor) => total + sensor.detectionCount, 0),
    doorWindowOpenings: doorWindowSensors.reduce((total, sensor) => total + sensor.detectionCount, 0),
    activeDevices: devices.filter((device) => device.detectionCount > 0).length,
    devicesTracked: devices.length,
    motionSensorsTracked: motionSensors.length,
    doorWindowSensorsTracked: doorWindowSensors.length,
  };

  return {
    ...reportBase,
    available: true,
    summary,
    motionSensors,
    doorWindowSensors,
    devices,
  };
}

export function activityRangeStart(range: ActivityRange, now = new Date(), timeZone = 'UTC'): Date {
  return resolveActivityBounds(range, now, timeZone).start;
}

export { emptySummary };
