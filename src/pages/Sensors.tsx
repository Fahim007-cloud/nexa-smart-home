import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  Battery,
  CheckCircle2,
  ChevronDown,
  CircleDot,
  Clock,
  Cpu,
  DoorOpen,
  Droplets,
  Flame,
  Gauge,
  MapPin,
  RefreshCw,
  Search,
  Thermometer,
  Waves,
  Wifi,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_BATTERY_THRESHOLDS,
  haClient,
  getDevices,
  getSensors,
  getSystemStatus,
  type BatteryDeviceInfo,
  type BatteryStatus,
  type BatteryThresholds,
  type DeviceEntityItem,
  type DiscoveredDevice,
  type InventoryAvailability,
  type InventoryCounts,
  type SensorCategory,
  type SensorInventoryItem,
  type SensorReading,
} from '../services/homeAssistantService';
import {
  BATTERY_STATUS_META,
  batteryUnavailableLabel,
  classifyBatteryStatus,
  formatBatteryPercentage,
  updateDeviceFromBatteryState,
  updateSensorFromBatteryState,
} from '../services/batteryUtils';
import { BatteryBadge, BatteryProgressBar } from '../components/BatteryIndicator';
import { DeviceEntitiesPanel } from '../components/DeviceEntitiesPanel';
import { ActivityDetectionTab } from '../components/ActivityDetectionTab';
import { Alert, Button, PageIntro, buttonStyles, cn } from '../components/ui';

const CATEGORY_OPTIONS: { key: SensorCategory | 'all'; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'door_window', label: 'Door & Window' },
  { key: 'motion_occupancy', label: 'Motion & Occupancy' },
  { key: 'temperature', label: 'Temperature' },
  { key: 'humidity', label: 'Humidity' },
  { key: 'battery', label: 'Battery' },
  { key: 'energy_power', label: 'Energy & Power' },
  { key: 'smoke_safety', label: 'Smoke & Safety' },
  { key: 'water_leak', label: 'Water Leak' },
  { key: 'other', label: 'Other Sensors' },
];

const PAGE_SIZE = 18;
const DEVICE_PAGE_SIZE = 12;
const DETECTION_PAGE_SIZE = 12;
const DOOR_SENSOR_CLASSES = new Set(['door', 'window', 'garage_door', 'opening']);
const MOTION_SENSOR_CLASSES = new Set(['motion', 'occupancy', 'moving', 'presence']);

type SensorTab = 'main' | 'ds-ms';
type DetectionKind = 'door' | 'motion';

interface DetectionSummary {
  groups: GroupedSensorView[];
  total: number;
  active: number;
  clear: number;
  unavailable: number;
}

const SENSOR_TABS: { key: SensorTab; label: string }[] = [
  { key: 'main', label: 'Main' },
  { key: 'ds-ms', label: 'DS & MS' },
];

function hasBinarySensorClass(
  sensor: { domain: string; deviceClass?: string | null },
  classes: Set<string>,
): boolean {
  return sensor.domain === 'binary_sensor' && classes.has((sensor.deviceClass || '').toLowerCase());
}

function isDoorClassSensor(sensor: { domain: string; deviceClass?: string | null }): boolean {
  return hasBinarySensorClass(sensor, DOOR_SENSOR_CLASSES);
}

function isMotionClassSensor(sensor: { domain: string; deviceClass?: string | null }): boolean {
  return hasBinarySensorClass(sensor, MOTION_SENSOR_CLASSES);
}

function formatDateTime(value?: string | null): string {
  if (!value) return 'No data';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isMotionSensor(sensor: { domain: string; deviceClass?: string | null; entityId?: string; id?: string }) {
  if (sensor.domain !== 'binary_sensor') return false;
  if (isMotionClassSensor(sensor)) return true;
  const id = sensor.entityId || sensor.id || '';
  return id.includes('motion');
}

function formatReading(sensor: SensorInventoryItem): string {
  if (sensor.availability === 'disabled') return 'Disabled';
  if (sensor.availability === 'unavailable') return 'Unavailable';
  if (sensor.availability === 'unknown' || sensor.state === null) return 'Unknown';
  const state = sensor.state;
  if (sensor.domain === 'binary_sensor') {
    const deviceClass = (sensor.deviceClass || '').toLowerCase();
    if (['door', 'window', 'garage_door', 'opening', 'lock'].includes(deviceClass)) {
      if (state === 'on') return 'Open';
      if (state === 'off') return 'Closed';
    }
    if (isMotionSensor(sensor)) {
      if (state === 'on') return 'Motion detected';
      if (state === 'off') return 'Clear';
    }
    if (state === 'on') return 'On';
    if (state === 'off') return 'Off';
    return state;
  }
  if (state === '') return '—';
  const numeric = Number(state);
  if (Number.isFinite(numeric) && sensor.unit) {
    if (sensor.unit === '%' && sensor.category === 'battery') {
      return `${Math.round(numeric)}%`;
    }
    return `${state} ${sensor.unit}`;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(state)) {
    return formatDateTime(state);
  }
  return state;
}

function readingText(reading: SensorReading | null, percent = false): string | null {
  if (!reading) return null;
  const value = reading.value?.trim();
  if (!value || value === 'unavailable' || value === 'unknown') return null;
  if (reading.numeric !== null) {
    if (percent || reading.unit === '%') return `${Math.round(reading.numeric)}%`;
    return `${reading.value}${reading.unit ? ` ${reading.unit}` : ''}`;
  }
  return reading.unit ? `${reading.value} ${reading.unit}` : reading.value;
}

function availabilityBadge(availability: InventoryAvailability): { label: string; className: string } {
  switch (availability) {
    case 'available':
      return {
        label: 'Available',
        className: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
      };
    case 'unavailable':
      return {
        label: 'Unavailable',
        className: 'border-white/10 bg-white/[0.04] text-white/45',
      };
    case 'unknown':
      return {
        label: 'Unknown',
        className: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
      };
    default:
      return {
        label: 'Disabled',
        className: 'border-white/10 bg-white/[0.04] text-white/40',
      };
  }
}

function sensorToDeviceEntity(sensor: SensorInventoryItem): DeviceEntityItem {
  return {
    entityId: sensor.entityId,
    name: sensor.name,
    domain: sensor.domain,
    state: sensor.state,
    deviceClass: sensor.deviceClass,
    unit: sensor.unit,
    category: sensor.category,
    availability: sensor.availability,
    available: sensor.available,
    disabled: sensor.disabled,
    hidden: sensor.hidden,
    lastChanged: sensor.lastChanged,
    lastUpdated: sensor.lastUpdated,
  };
}

function availabilityText(availability: InventoryAvailability): string {
  switch (availability) {
    case 'available':
      return 'Online';
    case 'unavailable':
      return 'Offline';
    case 'unknown':
      return 'Unknown';
    default:
      return 'Disabled';
  }
}

interface GroupedSensorView {
  key: string;
  device: DiscoveredDevice | null;
  deviceId: string | null;
  name: string;
  room: string;
  integration: string;
  availability: InventoryAvailability;
  battery: BatteryDeviceInfo | null;
  signal: SensorReading | null;
  lqi: SensorReading | null;
  sensors: SensorInventoryItem[];
  allSensors: SensorInventoryItem[];
  allEntities: DeviceEntityItem[];
}

function categoryIcon(category: SensorCategory): ReactNode {
  switch (category) {
    case 'door_window':
      return <DoorOpen className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'motion_occupancy':
      return <Activity className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'temperature':
      return <Thermometer className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'humidity':
      return <Droplets className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'battery':
      return <Battery className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'energy_power':
      return <Zap className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'smoke_safety':
      return <Flame className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    case 'water_leak':
      return <Waves className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
    default:
      return <Gauge className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />;
  }
}

function readingTone(sensor: SensorInventoryItem): string {
  if (sensor.availability !== 'available' || sensor.state === null) return 'text-white/45';
  if (sensor.domain === 'binary_sensor') {
    const deviceClass = (sensor.deviceClass || '').toLowerCase();
    const isDoor = ['door', 'window', 'garage_door', 'opening', 'lock'].includes(deviceClass);
    if ((isDoor || isMotionSensor(sensor)) && sensor.state === 'on') return 'text-amber-300';
    if ((isDoor || isMotionSensor(sensor)) && sensor.state === 'off') return 'text-emerald-300';
    return sensor.state === 'on' ? 'text-gold-light' : 'text-white/75';
  }
  if (sensor.category === 'battery' && sensor.batteryStatus) {
    return BATTERY_STATUS_META[sensor.batteryStatus].text;
  }
  return 'text-white';
}

function computeDeviceAvailability(entities: DeviceEntityItem[], disabled: boolean): InventoryAvailability {
  if (disabled) return 'disabled';
  const withState = entities.filter((entity) => entity.state !== null);
  if (withState.length === 0) return 'unknown';
  if (withState.some((entity) => entity.availability === 'available')) return 'available';
  if (withState.some((entity) => entity.availability === 'unavailable')) return 'unavailable';
  return 'unknown';
}

function computeSensorAvailability(sensors: SensorInventoryItem[]): InventoryAvailability {
  if (sensors.some((sensor) => sensor.availability === 'available')) return 'available';
  if (sensors.some((sensor) => sensor.availability === 'unavailable')) return 'unavailable';
  if (sensors.some((sensor) => sensor.availability === 'unknown')) return 'unknown';
  return 'disabled';
}

function buildSensorGroups(
  filtered: SensorInventoryItem[],
  allSensors: SensorInventoryItem[],
  devicesById: Map<string, DiscoveredDevice>,
  sensorsByDeviceId: Map<string, SensorInventoryItem[]>,
): GroupedSensorView[] {
  const groups = new Map<string, GroupedSensorView>();
  for (const sensor of filtered) {
    const device = sensor.deviceId ? devicesById.get(sensor.deviceId) || null : null;
    const key = sensor.deviceId ? `device:${sensor.deviceId}` : `entity:${sensor.entityId}`;
    let group = groups.get(key);
    if (!group) {
      const relatedSensors = sensor.deviceId
        ? sensorsByDeviceId.get(sensor.deviceId) || [sensor]
        : [sensor];
      const fallbackEntities = relatedSensors.map(sensorToDeviceEntity);
      const deviceEntities =
        device && device.entities.length > 0 ? device.entities : fallbackEntities;
      const availability = device
        ? device.availability
        : computeDeviceAvailability(fallbackEntities, false);
      group = {
        key,
        device,
        deviceId: sensor.deviceId,
        name: device?.name || sensor.deviceName || sensor.name,
        room: (device?.room || sensor.room || '').trim(),
        integration: device?.integration || sensor.platform || '',
        availability,
        battery: device?.battery || null,
        signal: relatedSensors.find((item) => item.signal)?.signal || sensor.signal || null,
        lqi: relatedSensors.find((item) => item.lqi)?.lqi || sensor.lqi || null,
        sensors: [],
        allSensors: relatedSensors.length > 0 ? relatedSensors : allSensors.filter(
          (item) => item.entityId === sensor.entityId,
        ),
        allEntities: deviceEntities,
      };
      groups.set(key, group);
    }
    group.sensors.push(sensor);
  }
  return [...groups.values()];
}

function latestTimestamp(values: Array<string | null | undefined>): string | null {
  let latest: string | null = null;
  let latestTime = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const time = new Date(value).getTime();
    if (!Number.isFinite(time)) {
      if (latest === null) latest = value;
      continue;
    }
    if (time > latestTime) {
      latest = value;
      latestTime = time;
    }
  }
  return latest;
}

interface DetectionStateMeta {
  label: string;
  textClass: string;
  dotClass: string;
  active: boolean;
}

function detectionStateMeta(sensor: SensorInventoryItem, kind: DetectionKind): DetectionStateMeta {
  if (sensor.availability === 'unavailable') {
    return { label: 'Unavailable', textClass: 'text-white/55', dotClass: 'bg-white/25', active: false };
  }
  if (sensor.availability === 'unknown') {
    return { label: 'Unknown', textClass: 'text-amber-200/85', dotClass: 'bg-amber-300', active: false };
  }
  if (sensor.availability === 'disabled') {
    return { label: 'Disabled', textClass: 'text-white/45', dotClass: 'bg-white/20', active: false };
  }
  const state = (sensor.state || '').trim().toLowerCase();
  if (!state) {
    return { label: 'Unknown', textClass: 'text-amber-200/85', dotClass: 'bg-amber-300', active: false };
  }
  if (kind === 'door') {
    if (['on', 'open', 'opening'].includes(state)) {
      return { label: 'Open', textClass: 'text-amber-300', dotClass: 'bg-amber-400', active: true };
    }
    if (['off', 'closed', 'closing'].includes(state)) {
      return { label: 'Closed', textClass: 'text-emerald-300', dotClass: 'bg-emerald-400', active: false };
    }
  } else {
    if (['on', 'detected', 'motion', 'moving'].includes(state)) {
      return { label: 'Detected', textClass: 'text-amber-300', dotClass: 'bg-amber-400', active: true };
    }
    if (['off', 'clear', 'idle'].includes(state)) {
      return { label: 'Clear', textClass: 'text-emerald-300', dotClass: 'bg-emerald-400', active: false };
    }
  }
  return {
    label: state.replace(/_/g, ' '),
    textClass: 'text-white/75',
    dotClass: 'bg-white/40',
    active: false,
  };
}

interface DetectionDeviceCardProps {
  kind: DetectionKind;
  group: GroupedSensorView;
  batteryThresholds: BatteryThresholds;
}

function DetectionDeviceCard({ kind, group, batteryThresholds }: DetectionDeviceCardProps) {
  const isMotion = kind === 'motion';
  const sensors = group.sensors;
  const primary = sensors[0];
  const allSensors = group.allSensors;
  const room = group.room.trim();
  const availability = computeSensorAvailability(sensors);
  const badge = availabilityBadge(availability);
  const states = sensors.map((sensor) => ({
    sensor,
    meta: detectionStateMeta(sensor, kind),
  }));
  const statusRows = sensors.length === 1 ? states[0] : null;
  const anyActive = states.some((item) => item.meta.active);
  const summaryMeta =
    states.find((item) => item.meta.active)?.meta ?? (states[0]?.meta || null);
  const summaryLabel = summaryMeta?.label ?? badge.label;
  const summaryActive = Boolean(summaryMeta?.active);
  const summaryClear = summaryLabel === 'Clear' || summaryLabel === 'Closed';
  const statusLabel = isMotion ? 'Motion status' : 'Door status';
  const entityLabel = isMotion ? 'motion' : 'door';
  const StatusIcon = isMotion ? Activity : DoorOpen;

  const batteryInfo = group.battery;
  const batteryReading = allSensors.reduce<number | null>((found, sensor) => {
    if (found !== null) return found;
    if (sensor.battery && sensor.battery.numeric !== null) return sensor.battery.numeric;
    if (sensor.category === 'battery' && sensor.availability === 'available' && sensor.state !== null) {
      const numeric = Number(sensor.state);
      if (Number.isFinite(numeric)) return numeric;
    }
    return null;
  }, null);
  const batteryPercentage = batteryInfo?.percentage ?? batteryReading;
  const explicitStatus =
    batteryInfo?.status ??
    allSensors.find((sensor) => sensor.batteryStatus)?.batteryStatus ??
    null;
  const batteryStatus: BatteryStatus | null =
    explicitStatus ??
    (batteryPercentage !== null
      ? classifyBatteryStatus(batteryPercentage, batteryThresholds)
      : null);
  const hasBatteryInfo =
    Boolean(batteryInfo) ||
    batteryStatus !== null ||
    batteryPercentage !== null ||
    allSensors.some((sensor) => sensor.battery || sensor.category === 'battery');
  const batteryPercentText =
    batteryPercentage !== null
      ? formatBatteryPercentage(batteryPercentage)
      : hasBatteryInfo
        ? 'Unavailable'
        : 'Not reported';
  const batteryHealthText = batteryStatus
    ? BATTERY_STATUS_META[batteryStatus].label
    : hasBatteryInfo
      ? 'Unavailable'
      : 'Not reported';
  const batteryHealthClass = batteryStatus
    ? BATTERY_STATUS_META[batteryStatus].text
    : hasBatteryInfo
      ? 'text-white/55'
      : 'text-white/75';

  const signalText =
    readingText(group.signal || allSensors.find((sensor) => sensor.signal)?.signal || null) ||
    'Not reported';
  const lqiText =
    readingText(group.lqi || allSensors.find((sensor) => sensor.lqi)?.lqi || null) ||
    'Not reported';
  const lastActivity = latestTimestamp(
    sensors.flatMap((sensor) => [sensor.lastChanged, sensor.lastUpdated]),
  );
  const lastDetected = latestTimestamp(sensors.map((sensor) => sensor.lastDetected));
  const entitiesForPanel =
    group.allEntities.length > 0 ? group.allEntities : sensors.map(sensorToDeviceEntity);

  return (
    <article
      data-device-id={group.deviceId || undefined}
      data-detection-card={kind}
      className={cn(
        'card-hover relative flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#161616] p-3 sm:p-4',
        anyActive
          ? 'border-amber-400/40'
          : availability === 'available'
            ? 'border-white/[0.08] hover:border-nexa-gold/40'
            : 'border-white/[0.07]',
      )}
    >
      {anyActive && (
        <span
          className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-amber-400 via-nexa-gold to-transparent"
          aria-hidden="true"
        />
      )}

      <div className="flex items-center justify-between gap-2">
        <span
          className={cn(
            'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border bg-[#1d1d1d] sm:h-8 sm:w-8 sm:rounded-xl',
            availability !== 'available'
              ? 'border-white/[0.06] text-white/35'
              : summaryActive
                ? 'border-amber-400/30 text-amber-300'
                : 'border-nexa-gold/25 text-gold-light',
          )}
          aria-hidden="true"
        >
          <StatusIcon className="h-3.5 w-3.5 sm:h-4 sm:w-4" strokeWidth={1.8} />
        </span>
        <span
          data-detection-status={summaryLabel}
          className={cn(
            'inline-flex min-w-0 items-center gap-1 rounded-full border px-2 py-1 text-[9px] font-semibold leading-none sm:text-[10px]',
            summaryActive
              ? 'border-amber-400/35 bg-amber-400/10 text-amber-200'
              : availability === 'available' && summaryClear
                ? 'border-emerald-400/25 bg-emerald-400/[0.07] text-emerald-300'
                : 'border-white/10 bg-white/[0.04] text-white/60',
          )}
        >
          <span
            className={cn(
              'h-1.5 w-1.5 shrink-0 rounded-full',
              summaryActive
                ? 'bg-amber-400'
                : availability === 'available' && summaryClear
                  ? 'bg-emerald-400'
                  : availability === 'unknown'
                    ? 'bg-amber-400'
                    : 'bg-white/25',
            )}
            aria-hidden="true"
          />
          <span className="truncate">{summaryLabel}</span>
        </span>
      </div>

      <h4
        className="mt-2 line-clamp-2 break-words font-display text-[13px] font-semibold leading-snug text-white sm:mt-2.5 sm:text-[15px]"
        title={group.name}
      >
        {group.name}
      </h4>
      <p
        className="mt-1 flex min-w-0 items-center gap-1 text-[10px] leading-snug text-white/45 sm:text-[11px]"
        title={`${room || 'No room'} · ${group.integration || 'Unknown integration'}`}
      >
        {room && (
          <>
            <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate">{room}</span>
            <span className="shrink-0 text-white/25" aria-hidden="true">
              ·
            </span>
          </>
        )}
        <span className="min-w-0 truncate">{group.integration || 'Unknown integration'}</span>
      </p>

      <div className="mt-2 flex min-w-0 flex-col gap-0.5 text-[10px] leading-snug text-white/45 sm:mt-2.5 sm:gap-1 sm:text-[11px]">
        {hasBatteryInfo && (
          <p className="flex min-w-0 items-center gap-1">
            <Battery className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate">
              Battery{' '}
              <span className={cn('font-medium', batteryHealthClass)}>{batteryPercentText}</span>
            </span>
          </p>
        )}
        <p className="flex min-w-0 items-center gap-1" title={`Signal strength: ${signalText}`}>
          <Wifi className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">
            Signal <span className="font-medium text-white/70">{signalText}</span>
          </span>
        </p>
      </div>

      <details className="group mt-2.5 sm:mt-3">
        <summary className="flex min-h-9 cursor-pointer list-none items-center justify-between gap-2 rounded-xl border border-white/[0.07] bg-white/[0.035] px-2.5 py-2 text-[11px] font-medium text-white/70 transition-colors hover:border-nexa-gold/35 hover:text-white [&::-webkit-details-marker]:hidden">
          <span>View Details</span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>

        <div className="mt-2 space-y-2">
          <div
            className={cn(
              'rounded-xl border px-2.5 py-2.5',
              anyActive
                ? 'border-amber-400/25 bg-amber-400/[0.05]'
                : 'border-white/[0.06] bg-[#1d1d1d]',
            )}
          >
            <p className="text-[9px] font-semibold uppercase tracking-[0.1em] text-white/40">
              {statusLabel}
            </p>
            {statusRows ? (
              <div className="mt-1.5">
                <p
                  className={cn(
                    'break-words font-display text-base font-semibold leading-tight tracking-[-0.02em]',
                    statusRows.meta.textClass,
                  )}
                >
                  {statusRows.meta.label}
                </p>
                <p className="mt-1 break-words text-[10px] leading-snug text-white/45">
                  {primary.name}
                  {primary.deviceClass ? ` · ${primary.deviceClass.replace(/_/g, ' ')}` : ''}
                </p>
                {isMotion && lastDetected && (
                  <p className="mt-1 text-[10px] leading-snug text-white/50">
                    Last detected:{' '}
                    <span className="text-white/75">{formatDateTime(lastDetected)}</span>
                  </p>
                )}
                {primary.availability === 'unavailable' && (
                  <p className="mt-1.5 text-[10px] leading-snug text-white/45">
                    Home Assistant reports this entity as unavailable.
                  </p>
                )}
                {primary.availability === 'unknown' && (
                  <p className="mt-1.5 text-[10px] leading-snug text-amber-300/80">
                    No valid state reported by Home Assistant.
                  </p>
                )}
              </div>
            ) : (
              <ul className="mt-2 space-y-2">
                {states.map(({ sensor, meta }) => (
                  <li
                    key={sensor.entityId}
                    className="min-w-0 border-b border-white/[0.05] pb-2 last:border-b-0 last:pb-0"
                  >
                    <div className="flex min-w-0 items-start justify-between gap-2">
                      <p className="min-w-0 break-words text-[10px] leading-snug text-white/55">
                        {sensor.name}
                        {sensor.deviceClass ? ` · ${sensor.deviceClass.replace(/_/g, ' ')}` : ''}
                      </p>
                      <span
                        className={cn(
                          'shrink-0 font-display text-xs font-semibold leading-tight',
                          meta.textClass,
                        )}
                      >
                        {meta.label}
                      </span>
                    </div>
                    {isMotion && sensor.lastDetected && (
                      <p className="mt-1 text-[10px] leading-snug text-white/45">
                        Last detected:{' '}
                        <span className="text-white/70">{formatDateTime(sensor.lastDetected)}</span>
                      </p>
                    )}
                    {sensor.availability === 'unavailable' && (
                      <p className="mt-1 text-[10px] leading-snug text-white/45">
                        Home Assistant reports this entity as unavailable.
                      </p>
                    )}
                    {sensor.availability === 'unknown' && (
                      <p className="mt-1 text-[10px] leading-snug text-amber-300/80">
                        No valid state reported by Home Assistant.
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-xl border border-white/[0.06] bg-[#1d1d1d] p-2.5 text-[10px] leading-snug">
            {room && (
              <div className="min-w-0">
                <dt className="text-white/40">Room</dt>
                <dd className="mt-0.5 break-words text-white/80">{room}</dd>
              </div>
            )}
            <div className="min-w-0">
              <dt className="text-white/40">Availability</dt>
              <dd className="mt-0.5 break-words text-white/80">
                {availabilityText(availability)}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="flex min-w-0 items-center gap-1 text-white/40">
                <Battery className="h-3 w-3 shrink-0" aria-hidden="true" />
                Battery
              </dt>
              <dd className="mt-0.5 break-words text-white/80">{batteryPercentText}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-white/40">Battery health</dt>
              <dd
                className={cn(
                  'mt-0.5 inline-flex flex-wrap items-center gap-1 break-words font-medium',
                  batteryHealthClass,
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    batteryStatus
                      ? BATTERY_STATUS_META[batteryStatus].dot
                      : 'bg-white/25',
                  )}
                  aria-hidden="true"
                />
                {batteryHealthText}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="flex min-w-0 items-center gap-1 text-white/40">
                <Wifi className="h-3 w-3 shrink-0" aria-hidden="true" />
                Signal strength
              </dt>
              <dd className="mt-0.5 break-words text-white/80">{signalText}</dd>
            </div>
            <div className="min-w-0">
              <dt className="flex min-w-0 items-center gap-1 text-white/40">
                <Gauge className="h-3 w-3 shrink-0" aria-hidden="true" />
                LQI
              </dt>
              <dd className="mt-0.5 break-words text-white/80">{lqiText}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-white/40">Integration</dt>
              <dd className="mt-0.5 break-words text-white/80">
                {group.integration || 'Not reported'}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-white/40">Sensors</dt>
              <dd className="mt-0.5 break-words text-white/80">
                {sensors.length} {entityLabel} sensor{sensors.length === 1 ? '' : 's'}
              </dd>
            </div>
            <div className="col-span-2 min-w-0">
              <dt className="text-white/40">Device ID</dt>
              <dd className="mt-0.5 break-all font-mono text-[9px] text-white/75">
                {group.deviceId || 'Not reported'}
              </dd>
            </div>
            <div className="col-span-2 min-w-0">
              <dt className="flex items-center gap-1 text-white/40">
                <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
                Last activity
              </dt>
              <dd className="mt-0.5 break-words text-white/80">
                {lastActivity ? formatDateTime(lastActivity) : 'Not reported'}
              </dd>
            </div>
            {isMotion && (
              <div className="col-span-2 min-w-0">
                <dt className="text-white/40">Last detected</dt>
                <dd className="mt-0.5 break-words text-white/80">
                  {lastDetected ? formatDateTime(lastDetected) : 'Not reported'}
                </dd>
              </div>
            )}
          </dl>

          <DeviceEntitiesPanel entities={entitiesForPanel} label="All device entities" />
        </div>
      </details>
    </article>
  );
}

interface InventoryData {
  sensors: SensorInventoryItem[];
  devices: DiscoveredDevice[];
  counts: InventoryCounts;
  batteryThresholds: BatteryThresholds;
  generatedAt: string;
  registryAvailable: boolean;
}

async function fetchInventoryData(forceRefresh = false): Promise<InventoryData> {
  const status = await getSystemStatus();
  if (!status?.ha.configured) {
    throw new Error('Home Assistant is not configured. Add the connection details to backend/.env.');
  }
  const [sensorResponse, deviceResponse] = await Promise.all([
    getSensors(forceRefresh),
    getDevices(forceRefresh),
  ]);
  return {
    sensors: sensorResponse.sensors || [],
    devices: deviceResponse.devices || [],
    counts: sensorResponse.counts,
    batteryThresholds:
      sensorResponse.batteryThresholds ??
      deviceResponse.batteryThresholds ??
      DEFAULT_BATTERY_THRESHOLDS,
    generatedAt: sensorResponse.generatedAt,
    registryAvailable: sensorResponse.registryAvailable && deviceResponse.registryAvailable,
  };
}

export const Sensors = () => {
  const [sensors, setSensors] = useState<SensorInventoryItem[]>([]);
  const [devices, setDevices] = useState<DiscoveredDevice[]>([]);
  const [counts, setCounts] = useState<InventoryCounts | null>(null);
  const batteryThresholdsRef = useRef<BatteryThresholds>(DEFAULT_BATTERY_THRESHOLDS);
  const [batteryThresholds, setBatteryThresholds] = useState<BatteryThresholds>(
    DEFAULT_BATTERY_THRESHOLDS,
  );
  const [registryAvailable, setRegistryAvailable] = useState(true);
  const [generatedAt, setGeneratedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<SensorTab>('ds-ms');
  const [view, setView] = useState<'sensors' | 'devices' | 'activity'>('sensors');
  const [category, setCategory] = useState<SensorCategory | 'all'>('door_window');
  const [showDisabled, setShowDisabled] = useState(false);
  const [sensorLimit, setSensorLimit] = useState(PAGE_SIZE);
  const [deviceLimit, setDeviceLimit] = useState(DEVICE_PAGE_SIZE);
  const [doorLimit, setDoorLimit] = useState(DETECTION_PAGE_SIZE);
  const [motionLimit, setMotionLimit] = useState(DETECTION_PAGE_SIZE);
  const [sensorSearch, setSensorSearch] = useState('');
  const [deviceSearch, setDeviceSearch] = useState('');
  const [detectionSearch, setDetectionSearch] = useState('');

  useEffect(() => {
    let active = true;

    const load = async () => {
      try {
        const data = await fetchInventoryData();
        if (!active) return;
        setSensors(data.sensors);
        setDevices(data.devices);
        setCounts(data.counts);
        batteryThresholdsRef.current = data.batteryThresholds;
        setBatteryThresholds(data.batteryThresholds);
        setGeneratedAt(data.generatedAt);
        setRegistryAvailable(data.registryAvailable);
      } catch (err: any) {
        if (active) setError(err?.message || 'Failed to load sensors and devices');
      } finally {
        if (active) setLoading(false);
      }
    };

    void load();

    // Live updates arrive through the existing authenticated HA WebSocket stream.
    // No extra polling or duplicate subscriptions are created.
    const unsubscribeInventory = haClient.onInventoryUpdate(() => {
      void fetchInventoryData()
        .then((data) => {
          if (!active) return;
          setSensors(data.sensors);
          setDevices(data.devices);
          setCounts(data.counts);
          batteryThresholdsRef.current = data.batteryThresholds;
          setBatteryThresholds(data.batteryThresholds);
          setGeneratedAt(data.generatedAt);
          setRegistryAvailable(data.registryAvailable);
        })
        .catch((err: any) => {
          if (active) setError(err?.message || 'Failed to refresh sensor inventory');
        });
    });

    const unsubscribeState = haClient.onStateChange((data) => {
      const { entity_id, new_state, timestamp, last_changed } = data;
      const batteryEvent = {
        entityId: entity_id,
        newState: new_state,
        attributes: data.attributes,
        timestamp,
      };
      const availability: InventoryAvailability =
        new_state === 'unavailable'
          ? 'unavailable'
          : new_state === 'unknown'
            ? 'unknown'
            : 'available';

      setSensors((prev) =>
        prev.map((sensor) => {
          let next = sensor;
          if (sensor.entityId === entity_id) {
            const motion = isMotionSensor(sensor);
            next = {
              ...sensor,
              state: new_state,
              availability,
              available: availability === 'available',
              unavailable: availability === 'unavailable',
              disabled: false,
              lastChanged: last_changed ?? timestamp,
              lastUpdated: timestamp,
              lastDetected: motion && new_state === 'on' ? timestamp : sensor.lastDetected,
            };
          }
          return updateSensorFromBatteryState(
            next,
            batteryEvent,
            batteryThresholdsRef.current,
          );
        }),
      );

      setDevices((prev) =>
        prev.map((device) => {
          let nextDevice = device;
          const index = device.entities.findIndex((entity) => entity.entityId === entity_id);
          if (index !== -1) {
            const nextEntities = device.entities.map((entity, entityIndex) =>
              entityIndex === index
                ? {
                    ...entity,
                    state: new_state,
                    availability,
                    available: availability === 'available',
                    disabled: false,
                    lastChanged: last_changed ?? timestamp,
                    lastUpdated: timestamp,
                  }
                : entity,
            );
            const deviceAvailability = computeDeviceAvailability(nextEntities, device.disabled);
            nextDevice = {
              ...device,
              entities: nextEntities,
              availability: deviceAvailability,
              available: deviceAvailability === 'available',
              unavailable: deviceAvailability === 'unavailable',
              lastUpdated: timestamp,
            };
          }
          return updateDeviceFromBatteryState(
            nextDevice,
            batteryEvent,
            batteryThresholdsRef.current,
          );
        }),
      );
    });

    return () => {
      active = false;
      unsubscribeInventory();
      unsubscribeState();
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    setError(null);
    try {
      const data = await fetchInventoryData(true);
      setSensors(data.sensors);
      setDevices(data.devices);
      setCounts(data.counts);
      batteryThresholdsRef.current = data.batteryThresholds;
      setBatteryThresholds(data.batteryThresholds);
      setGeneratedAt(data.generatedAt);
      setRegistryAvailable(data.registryAvailable);
    } catch (err: any) {
      setError(err?.message || 'Failed to refresh sensors and devices');
    } finally {
      setRefreshing(false);
    }
  };

  const activeSensors = useMemo(() => sensors.filter((sensor) => !sensor.disabled), [sensors]);
  const unavailableSensors = useMemo(
    () =>
      activeSensors.filter(
        (sensor) => sensor.availability === 'unavailable' || sensor.availability === 'unknown',
      ),
    [activeSensors],
  );
  const motionDetected = useMemo(
    () =>
      activeSensors.filter(
        (sensor) =>
          isMotionSensor(sensor) &&
          sensor.availability === 'available' &&
          sensor.state === 'on',
      ).length,
    [activeSensors],
  );

  const categoryCounts = showDisabled
    ? counts?.byCategoryAll
    : counts?.byCategory;
  const allCount = showDisabled
    ? (counts?.activeSensors || 0) + (counts?.disabledSensors || 0)
    : counts?.activeSensors || 0;

  const devicesById = useMemo(() => new Map(devices.map((device) => [device.id, device])), [devices]);
  const sensorsByDeviceId = useMemo(() => {
    const map = new Map<string, SensorInventoryItem[]>();
    for (const sensor of sensors) {
      if (!sensor.deviceId) continue;
      const list = map.get(sensor.deviceId);
      if (list) list.push(sensor);
      else map.set(sensor.deviceId, [sensor]);
    }
    return map;
  }, [sensors]);

  const doorSensors = useMemo(() => sensors.filter(isDoorClassSensor), [sensors]);
  const motionClassSensors = useMemo(() => sensors.filter(isMotionClassSensor), [sensors]);

  const detectionData = useMemo(() => {
    const summarize = (list: SensorInventoryItem[], kind: DetectionKind) => {
      const groups = buildSensorGroups(list, sensors, devicesById, sensorsByDeviceId);
      let active = 0;
      let clear = 0;
      let unavailable = 0;
      for (const sensor of list) {
        const meta = detectionStateMeta(sensor, kind);
        if (meta.active) active += 1;
        else if (meta.label === (kind === 'door' ? 'Closed' : 'Clear')) clear += 1;
        if (sensor.availability === 'unavailable') unavailable += 1;
      }
      return { groups, total: list.length, active, clear, unavailable };
    };
    return {
      door: summarize(doorSensors, 'door'),
      motion: summarize(motionClassSensors, 'motion'),
    };
  }, [doorSensors, motionClassSensors, sensors, devicesById, sensorsByDeviceId]);

  const filteredDetectionGroups = useMemo(() => {
    const query = detectionSearch.trim().toLowerCase();
    const filterGroups = (groups: GroupedSensorView[]) => {
      if (!query) return groups;
      return groups.filter((group) => {
        const haystack = [
          group.name,
          group.room,
          group.integration,
          group.device?.manufacturer || '',
          group.device?.model || '',
          ...group.sensors.flatMap((sensor) => [
            sensor.name,
            sensor.entityId,
            sensor.deviceClass || '',
            sensor.deviceName || '',
          ]),
          ...group.allEntities.flatMap((entity) => [
            entity.name,
            entity.entityId,
            entity.deviceClass || '',
          ]),
        ]
          .join(' ')
          .toLowerCase();
        return haystack.includes(query);
      });
    };
    return {
      door: filterGroups(detectionData.door.groups),
      motion: filterGroups(detectionData.motion.groups),
    };
  }, [detectionData, detectionSearch]);

  const filteredGroups = useMemo<GroupedSensorView[]>(() => {
    const query = sensorSearch.trim().toLowerCase();
    const filtered = sensors.filter((sensor) => {
      if (!showDisabled && sensor.disabled) return false;
      if (category !== 'all' && sensor.category !== category) return false;
      if (!query) return true;
      const device = sensor.deviceId ? devicesById.get(sensor.deviceId) : undefined;
      const haystack = [
        sensor.name,
        sensor.entityId,
        sensor.deviceName,
        sensor.room,
        sensor.deviceClass || '',
        sensor.unit || '',
        sensor.platform,
        sensor.manufacturer,
        sensor.model,
        device?.name || '',
        device?.manufacturer || '',
        device?.model || '',
        device?.integration || '',
        ...(device?.entities || []).flatMap((entity) => [entity.name, entity.entityId]),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
    if (showDisabled) {
      // When the disabled toggle is on, show disabled registry entities first
      // so they are clearly visible instead of buried after 129 active sensors.
      filtered.sort((a, b) => Number(b.disabled) - Number(a.disabled));
    }

    const groups = new Map<string, GroupedSensorView>();
    for (const sensor of filtered) {
      const device = sensor.deviceId ? devicesById.get(sensor.deviceId) || null : null;
      const key = sensor.deviceId ? `device:${sensor.deviceId}` : `entity:${sensor.entityId}`;
      let group = groups.get(key);
      if (!group) {
        const relatedSensors = sensor.deviceId
          ? sensorsByDeviceId.get(sensor.deviceId) || [sensor]
          : [sensor];
        const deviceEntities = device
          ? device.entities
          : relatedSensors.map(sensorToDeviceEntity);
        const availability: InventoryAvailability = device
          ? device.availability
          : computeDeviceAvailability(deviceEntities, false);
        group = {
          key,
          device,
          deviceId: sensor.deviceId,
          name: device?.name || sensor.deviceName || sensor.name,
          room: (device?.room || sensor.room || '').trim(),
          integration: device?.integration || sensor.platform || '',
          availability,
          battery: device?.battery || null,
          signal: relatedSensors.find((item) => item.signal)?.signal || sensor.signal || null,
          lqi: relatedSensors.find((item) => item.lqi)?.lqi || sensor.lqi || null,
          sensors: [],
          allSensors: relatedSensors,
          allEntities: deviceEntities,
        };
        groups.set(key, group);
      }
      group.sensors.push(sensor);
    }
    return [...groups.values()];
  }, [sensors, showDisabled, category, sensorSearch, devicesById, sensorsByDeviceId]);
  const visibleGroups = filteredGroups.slice(0, sensorLimit);

  const filteredDevices = useMemo(() => {
    const query = deviceSearch.trim().toLowerCase();
    if (!query) return devices;
    return devices.filter((device) => {
      const haystack = [
        device.name,
        device.manufacturer,
        device.model,
        device.modelId,
        device.integration,
        device.room,
        device.firmware,
        ...device.entities.flatMap((entity) => [entity.name, entity.entityId]),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [devices, deviceSearch]);
  const visibleDevices = filteredDevices.slice(0, deviceLimit);

  const countsForStats = counts;
  const headerStatus = motionDetected > 0 ? 'Motion detected' : 'Live updates';

  const renderSensorCard = (sensor: SensorInventoryItem) => {
    const badge = availabilityBadge(sensor.availability);
    const isMotion = isMotionSensor(sensor);
    const batteryStatus = sensor.batteryStatus;
    const batteryValueText =
      sensor.category === 'battery' ? null : readingText(sensor.battery, true);
    const voltageText = sensor.batteryVoltage
      ? `${sensor.batteryVoltage.value} ${sensor.batteryVoltage.unit}`
      : null;
    const lowIndicator = sensor.lowBatteryIndicator;
    const batteryMeta = batteryStatus ? BATTERY_STATUS_META[batteryStatus] : null;
    const signal = readingText(sensor.signal);
    const lqi = readingText(sensor.lqi);
    const reading = formatReading(sensor);
    const lastActivity = formatDateTime(sensor.lastChanged || sensor.lastUpdated);
    const unavailableOrUnknown =
      sensor.availability === 'unavailable' || sensor.availability === 'unknown';
    const mutedIcon = sensor.availability !== 'available';

    return (
      <article
        key={sensor.entityId}
        className={cn(
          'card-hover relative flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#161616] p-4 sm:p-5',
          sensor.disabled
            ? 'border-white/[0.05] opacity-80'
            : unavailableOrUnknown
              ? 'border-white/[0.07]'
              : isMotion && sensor.state === 'on'
                ? 'border-amber-400/40'
                : 'border-white/[0.08] hover:border-nexa-gold/40',
        )}
      >
        {isMotion && sensor.state === 'on' && !unavailableOrUnknown && (
          <span
            className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-amber-400 via-nexa-gold to-transparent"
            aria-hidden="true"
          />
        )}
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={cn(
                'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-[#1d1d1d]',
                mutedIcon
                  ? 'border-white/[0.06] text-white/35'
                  : sensor.category === 'motion_occupancy' && sensor.state === 'on'
                    ? 'border-amber-400/30 text-amber-300'
                    : 'border-nexa-gold/25 text-gold-light',
              )}
              aria-hidden="true"
            >
              {categoryIcon(sensor.category)}
            </span>
            <div className="min-w-0">
              <h4
                className="break-words font-display text-sm font-semibold leading-snug text-white sm:text-[15px]"
                title={sensor.entityId}
              >
                {sensor.name}
              </h4>
              <p className="mt-1 break-words text-[11px] leading-snug text-white/45">
                {sensor.categoryLabel}
                {sensor.deviceClass ? ` · ${sensor.deviceClass.replace(/_/g, ' ')}` : ''}
              </p>
              {sensor.room?.trim() && (
                <p className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px] text-white/55">
                  <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="break-words">{sensor.room}</span>
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase leading-none tracking-[0.06em]',
                badge.className,
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  sensor.availability === 'available'
                    ? 'bg-emerald-400'
                    : sensor.availability === 'unknown'
                      ? 'bg-amber-400'
                      : 'bg-white/25',
                )}
                aria-hidden="true"
              />
              {badge.label}
            </span>
            {sensor.hidden && (
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-white/45">
                Hidden
              </span>
            )}
          </div>
        </div>

        <div className="mt-4 flex flex-1 items-end justify-between gap-3 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] px-4 py-3">
          <div className="min-w-0">
            <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
              Current reading
            </p>
            <p
              className={cn(
                'mt-1 break-words font-display text-xl font-semibold leading-tight tracking-[-0.03em]',
                readingTone(sensor),
              )}
            >
              {reading}
            </p>
            {isMotion && (
              <p className="mt-1.5 text-[11px] text-white/50">
                Last detected:{' '}
                <span className="text-white/75">{formatDateTime(sensor.lastDetected)}</span>
              </p>
            )}
            {sensor.disabled && (
              <p className="mt-1.5 text-[11px] leading-snug text-white/45">
                Disabled in Home Assistant
                {sensor.disabledBy ? ` (${sensor.disabledBy})` : ''}
              </p>
            )}
            {sensor.hidden && (
              <p className="mt-1 text-[11px] leading-snug text-white/45">Hidden in Home Assistant</p>
            )}
            {!sensor.disabled && sensor.availability === 'unavailable' && (
              <p className="mt-1.5 text-[11px] leading-snug text-white/45">
                Home Assistant reports this entity as unavailable
              </p>
            )}
            {!sensor.disabled && sensor.availability === 'unknown' && (
              <p className="mt-1.5 text-[11px] leading-snug text-amber-300/80">
                No valid state reported by Home Assistant
              </p>
            )}
          </div>
          <span
            className={cn(
              'flex shrink-0 items-center gap-1.5 text-[11px] font-medium',
              sensor.availability === 'available' ? 'text-white/60' : 'text-white/40',
            )}
          >
            {sensor.availability === 'available' ? (
              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            ) : (
              <span className="h-1.5 w-1.5 rounded-full bg-white/25" aria-hidden="true" />
            )}
            {sensor.platform || sensor.domain}
          </span>
        </div>

        {(batteryStatus || voltageText || lowIndicator || signal || lqi) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-white/55">
            {batteryStatus && batteryMeta && (
              sensor.category === 'battery' ? (
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Battery className={cn('h-3 w-3', batteryMeta.text)} aria-hidden="true" />
                  <BatteryBadge status={batteryStatus} />
                  {batteryStatus === 'unavailable' && !voltageText && !lowIndicator && (
                    <span className="text-white/45">Battery information unavailable</span>
                  )}
                </span>
              ) : batteryValueText ? (
                <span className="inline-flex items-center gap-1.5">
                  <Battery className={cn('h-3 w-3', batteryMeta.text)} aria-hidden="true" />
                  Battery <span className="text-white/80">{batteryValueText}</span>
                  <span className={cn('font-semibold', batteryMeta.text)}>
                    · {batteryMeta.label}
                  </span>
                </span>
              ) : !voltageText && !lowIndicator ? (
                <span className="inline-flex items-center gap-1.5 text-white/45">
                  <Battery className="h-3 w-3" aria-hidden="true" />
                  Battery information unavailable
                </span>
              ) : null
            )}
            {voltageText && (
              <span className="inline-flex items-center gap-1.5">
                <Battery className="h-3 w-3 text-white/40" aria-hidden="true" />
                Battery voltage <span className="text-white/80">{voltageText}</span>
              </span>
            )}
            {lowIndicator && (
              <span className="inline-flex items-center gap-1.5">
                <Battery
                  className={cn('h-3 w-3', lowIndicator.active ? 'text-amber-300' : 'text-white/40')}
                  aria-hidden="true"
                />
                Low-battery indicator{' '}
                <span className={lowIndicator.active ? 'text-amber-300' : 'text-white/80'}>
                  {lowIndicator.active ? 'On' : 'Off'}
                </span>
              </span>
            )}
            {signal && (
              <span className="inline-flex items-center gap-1.5">
                <Wifi className="h-3 w-3 text-white/40" aria-hidden="true" />
                Signal <span className="text-white/80">{signal}</span>
              </span>
            )}
            {lqi && (
              <span className="inline-flex items-center gap-1.5">
                <Gauge className="h-3 w-3 text-white/40" aria-hidden="true" />
                LQI <span className="text-white/80">{lqi}</span>
              </span>
            )}
          </div>
        )}

        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-white/[0.06] pt-3 text-[11px]">
          <div className="min-w-0">
            <dt className="text-white/40">Device</dt>
            <dd className="mt-0.5 break-words text-white/75">
              {sensor.deviceName || 'Not linked to a device'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="flex items-center gap-1 text-white/40">
              <Clock className="h-3 w-3" aria-hidden="true" />
              Last activity
            </dt>
            <dd className="mt-0.5 break-words text-white/75">{lastActivity}</dd>
          </div>
          <div className="col-span-2 min-w-0">
            <dt className="text-white/40">Entity</dt>
            <dd className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-white/45">
              {sensor.entityId}
            </dd>
          </div>
        </dl>
        <DeviceEntitiesPanel
          entities={[sensorToDeviceEntity(sensor)]}
          label="Entity details"
        />
      </article>
    );
  };

  const renderGroupedDeviceCard = (group: GroupedSensorView) => {
    const badge = availabilityBadge(group.availability);
    const primarySensor = group.sensors[0];
    const battery = group.battery;
    const batteryMeta = battery ? BATTERY_STATUS_META[battery.status] : null;
    const batteryLabel = battery ? batteryUnavailableLabel(battery) : '';
    const batteryVoltageText = battery?.voltage
      ? `${battery.voltage.value} ${battery.voltage.unit}`
      : null;
    const lowIndicator = battery?.lowBatteryIndicator || null;
    const signal = readingText(group.signal);
    const lqi = readingText(group.lqi);
    const anyMotionActive = group.sensors.some(
      (sensor) =>
        isMotionSensor(sensor) && sensor.availability === 'available' && sensor.state === 'on',
    );
    const unavailableOrUnknown =
      group.availability === 'unavailable' || group.availability === 'unknown';
    const mutedIcon = group.availability !== 'available';
    const shownSensors = group.sensors.slice(0, 4);
    const extraSensors = group.sensors.length - shownSensors.length;
    const latestActivity = group.sensors.reduce<string | null>((latest, sensor) => {
      const value = sensor.lastChanged || sensor.lastUpdated;
      if (!value) return latest;
      return !latest || value > latest ? value : latest;
    }, group.device?.lastUpdated || null);

    return (
      <article
        key={group.key}
        data-device-id={group.deviceId || undefined}
        data-group-key={group.key}
        className={cn(
          'card-hover relative flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#161616] p-4 sm:p-5',
          unavailableOrUnknown
            ? 'border-white/[0.07]'
            : anyMotionActive
              ? 'border-amber-400/40'
              : 'border-white/[0.08] hover:border-nexa-gold/40',
        )}
      >
        {anyMotionActive && (
          <span
            className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-gradient-to-r from-amber-400 via-nexa-gold to-transparent"
            aria-hidden="true"
          />
        )}

        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={cn(
                'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-[#1d1d1d]',
                mutedIcon
                  ? 'border-white/[0.06] text-white/35'
                  : anyMotionActive
                    ? 'border-amber-400/30 text-amber-300'
                    : 'border-nexa-gold/25 text-gold-light',
              )}
              aria-hidden="true"
            >
              {categoryIcon(primarySensor.category)}
            </span>
            <div className="min-w-0">
              <h4
                className="break-words font-display text-sm font-semibold leading-snug text-white sm:text-[15px]"
                title={group.name}
              >
                {group.name}
              </h4>
              <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/50">
                {group.room && (
                  <>
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="break-words">{group.room}</span>
                    </span>
                    <span className="text-white/25" aria-hidden="true">
                      ·
                    </span>
                  </>
                )}
                <span className="break-words">{group.integration || 'Unknown integration'}</span>
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase leading-none tracking-[0.06em]',
                badge.className,
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  group.availability === 'available'
                    ? 'bg-emerald-400'
                    : group.availability === 'unknown'
                      ? 'bg-amber-400'
                      : 'bg-white/25',
                )}
                aria-hidden="true"
              />
              {badge.label}
            </span>
            <span className="rounded-full border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-white/45">
              {group.sensors.length} sensor{group.sensors.length === 1 ? '' : 's'}
            </span>
          </div>
        </div>

        <div className="mt-4 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] px-4 py-3.5">
          <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
            {shownSensors.length === 1 ? 'Current reading' : 'Current readings'}
          </p>
          <ul className="mt-2.5 space-y-2.5">
            {shownSensors.map((sensor) => {
              return (
                <li
                  key={sensor.entityId}
                  className="flex min-w-0 items-start justify-between gap-3 border-b border-white/[0.05] pb-2.5 last:border-b-0 last:pb-0"
                >
                  <div className="min-w-0">
                    <p className="break-words text-[11px] leading-snug text-white/55">
                      {sensor.name}
                    </p>
                    <p
                      className={cn(
                        'mt-0.5 break-words font-display text-lg font-semibold leading-tight tracking-[-0.03em]',
                        readingTone(sensor),
                      )}
                    >
                      {formatReading(sensor)}
                    </p>
                    {isMotionSensor(sensor) && (
                      <p className="mt-1 text-[11px] text-white/45">
                        Last detected:{' '}
                        <span className="text-white/70">{formatDateTime(sensor.lastDetected)}</span>
                      </p>
                    )}
                    {!sensor.disabled && sensor.availability === 'unavailable' && (
                      <p className="mt-1 text-[11px] leading-snug text-white/45">
                        Home Assistant reports this entity as unavailable.
                      </p>
                    )}
                    {!sensor.disabled && sensor.availability === 'unknown' && (
                      <p className="mt-1 text-[11px] leading-snug text-amber-300/80">
                        No valid state reported by Home Assistant.
                      </p>
                    )}
                    {sensor.disabled && (
                      <p className="mt-1 text-[11px] leading-snug text-white/45">
                        Disabled in Home Assistant{sensor.disabledBy ? ` (${sensor.disabledBy})` : ''}
                      </p>
                    )}
                  </div>
                  <span
                    className={cn(
                      'shrink-0 rounded-full border px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.05em]',
                      availabilityBadge(sensor.availability).className,
                    )}
                  >
                    {availabilityBadge(sensor.availability).label}
                  </span>
                </li>
              );
            })}
          </ul>
          {extraSensors > 0 && (
            <p className="mt-2 text-[11px] text-white/45">
              +{extraSensors} more sensor{extraSensors === 1 ? '' : 's'} in all entities below.
            </p>
          )}
        </div>

        {(battery || signal || lqi) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-white/55">
            {battery && batteryMeta && (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                <Battery className={cn('h-3 w-3', batteryMeta.text)} aria-hidden="true" />
                {battery.percentage !== null ? (
                  <>
                    Battery{' '}
                    <span className="text-white/80">
                      {formatBatteryPercentage(battery.percentage)}
                    </span>
                    <BatteryBadge status={battery.status} />
                  </>
                ) : (
                  <>
                    <span className="text-white/60">
                      {batteryLabel || 'Battery information unavailable'}
                    </span>
                    <BatteryBadge status={battery.status} />
                  </>
                )}
              </span>
            )}
            {batteryVoltageText && (
              <span className="inline-flex items-center gap-1.5">
                <Battery className="h-3 w-3 text-white/40" aria-hidden="true" />
                Battery voltage <span className="text-white/80">{batteryVoltageText}</span>
              </span>
            )}
            {lowIndicator && (
              <span className="inline-flex items-center gap-1.5">
                <Battery
                  className={cn(
                    'h-3 w-3',
                    lowIndicator.active ? 'text-amber-300' : 'text-white/40',
                  )}
                  aria-hidden="true"
                />
                Low-battery indicator{' '}
                <span className={lowIndicator.active ? 'text-amber-300' : 'text-white/80'}>
                  {lowIndicator.active ? 'On' : 'Off'}
                </span>
              </span>
            )}
            {signal && (
              <span className="inline-flex items-center gap-1.5">
                <Wifi className="h-3 w-3 text-white/40" aria-hidden="true" />
                Signal strength <span className="text-white/80">{signal}</span>
              </span>
            )}
            {lqi && (
              <span className="inline-flex items-center gap-1.5">
                <Gauge className="h-3 w-3 text-white/40" aria-hidden="true" />
                LQI <span className="text-white/80">{lqi}</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  group.availability === 'available' ? 'bg-emerald-400' : 'bg-white/25',
                )}
                aria-hidden="true"
              />
              Availability{' '}
              <span className="text-white/80">{availabilityText(group.availability)}</span>
            </span>
          </div>
        )}

        {!(battery || signal || lqi) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[11px] text-white/55">
            <span className="inline-flex items-center gap-1.5">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  group.availability === 'available' ? 'bg-emerald-400' : 'bg-white/25',
                )}
                aria-hidden="true"
              />
              Availability{' '}
              <span className="text-white/80">{availabilityText(group.availability)}</span>
            </span>
          </div>
        )}

        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-white/[0.06] pt-3 text-[11px]">
          <div className="min-w-0">
            <dt className="text-white/40">Device</dt>
            <dd className="mt-0.5 break-words text-white/75">{group.name}</dd>
          </div>
          <div className="min-w-0">
            <dt className="flex items-center gap-1 text-white/40">
              <Clock className="h-3 w-3" aria-hidden="true" />
              Last activity
            </dt>
            <dd className="mt-0.5 break-words text-white/75">
              {formatDateTime(latestActivity)}
            </dd>
          </div>
          {group.deviceId && (
            <div className="col-span-2 min-w-0">
              <dt className="text-white/40">Device ID</dt>
              <dd className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-white/45">
                {group.deviceId}
              </dd>
            </div>
          )}
        </dl>

        <DeviceEntitiesPanel
          entities={group.allEntities}
          label={group.device ? 'All entities' : 'Entity details'}
        />
      </article>
    );
  };

  const renderDeviceCard = (device: DiscoveredDevice) => {
    const badge = availabilityBadge(device.availability);
    const isMuted = device.availability !== 'available';
    const battery = device.battery;
    const batteryMeta = battery ? BATTERY_STATUS_META[battery.status] : null;
    const batteryLabel = battery ? batteryUnavailableLabel(battery) : '';
    const batteryVoltageText = battery?.voltage
      ? `${battery.voltage.value} ${battery.voltage.unit}`
      : null;
    const relatedSensors = sensorsByDeviceId.get(device.id) || [];
    const detectionSensors = relatedSensors.filter(
      (sensor) =>
        !sensor.disabled &&
        (sensor.category === 'door_window' || sensor.category === 'motion_occupancy'),
    );
    const signal = readingText(
      relatedSensors.find((sensor) => sensor.signal)?.signal || null,
    );
    const lqi = readingText(relatedSensors.find((sensor) => sensor.lqi)?.lqi || null);
    return (
      <article
        key={device.id}
        className={cn(
          'card-hover flex min-w-0 flex-col overflow-hidden rounded-2xl border bg-[#161616] p-4 sm:p-5',
          device.isCoordinator
            ? 'border-nexa-gold/20'
            : isMuted
              ? 'border-white/[0.07]'
              : 'border-white/[0.08] hover:border-nexa-gold/40',
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className={cn(
                'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border bg-[#1d1d1d]',
                isMuted ? 'border-white/[0.06] text-white/35' : 'border-nexa-gold/25 text-gold-light',
              )}
              aria-hidden="true"
            >
              <Cpu className="h-[1.15rem] w-[1.15rem]" strokeWidth={1.8} />
            </span>
            <div className="min-w-0">
              <h4 className="break-words font-display text-sm font-semibold leading-snug text-white sm:text-[15px]">
                {device.name}
              </h4>
              <p className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-white/55">
                {device.room?.trim() && (
                  <>
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <MapPin className="h-3 w-3 shrink-0" aria-hidden="true" />
                      <span className="break-words">{device.room}</span>
                    </span>
                    <span className="text-white/30" aria-hidden="true">
                      ·
                    </span>
                  </>
                )}
                <span className="break-words">{device.integration || 'Unknown integration'}</span>
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <span
              className={cn(
                'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase leading-none tracking-[0.06em]',
                badge.className,
              )}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  device.availability === 'available'
                    ? 'bg-emerald-400'
                    : device.availability === 'unknown'
                      ? 'bg-amber-400'
                      : 'bg-white/25',
                )}
                aria-hidden="true"
              />
              {badge.label}
            </span>
            {device.isCoordinator && (
              <span className="rounded-full border border-nexa-gold/35 bg-nexa-gold/10 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-gold-light">
                Coordinator
              </span>
            )}
            {device.disabled && (
              <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[9px] font-semibold uppercase tracking-[0.06em] text-white/45">
                Disabled
              </span>
            )}
          </div>
        </div>

        {device.isCoordinator && (
          <p className="mt-3 rounded-xl border border-nexa-gold/15 bg-nexa-gold/[0.05] px-3 py-2 text-[11px] leading-relaxed text-white/55">
            Zigbee coordinator. Its diagnostic entities are excluded from the normal sensor list.
          </p>
        )}

        {(detectionSensors.length > 0 || signal || lqi) && (
          <div className="mt-4 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] p-3.5">
            <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
              <Activity className="h-3.5 w-3.5 text-gold-light" aria-hidden="true" />
              Device status
            </p>
            {detectionSensors.length > 0 && (
              <ul className="mt-2 space-y-1.5">
                {detectionSensors.slice(0, 3).map((sensor) => (
                  <li
                    key={sensor.entityId}
                    className="flex min-w-0 items-start justify-between gap-3 text-[11px]"
                  >
                    <span className="min-w-0 break-words text-white/55">{sensor.name}</span>
                    <span className={cn('shrink-0 font-medium', readingTone(sensor))}>
                      {formatReading(sensor)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {(signal || lqi || device.availability) && (
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-white/50">
                {signal && (
                  <span className="inline-flex items-center gap-1.5">
                    <Wifi className="h-3 w-3 text-white/40" aria-hidden="true" />
                    Signal strength <span className="text-white/80">{signal}</span>
                  </span>
                )}
                {lqi && (
                  <span className="inline-flex items-center gap-1.5">
                    <Gauge className="h-3 w-3 text-white/40" aria-hidden="true" />
                    LQI <span className="text-white/80">{lqi}</span>
                  </span>
                )}
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 rounded-full',
                      device.availability === 'available' ? 'bg-emerald-400' : 'bg-white/25',
                    )}
                    aria-hidden="true"
                  />
                  Availability{' '}
                  <span className="text-white/80">{availabilityText(device.availability)}</span>
                </span>
              </div>
            )}
            {detectionSensors.length > 3 && (
              <p className="mt-2 text-[11px] text-white/40">
                +{detectionSensors.length - 3} more detection sensor
                {detectionSensors.length - 3 === 1 ? '' : 's'} in associated entities.
              </p>
            )}
          </div>
        )}

        {battery && batteryMeta && (
          <div className="mt-4 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] p-3.5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-white/40">
                  <Battery className={cn('h-3.5 w-3.5', batteryMeta.text)} aria-hidden="true" />
                  Battery
                </p>
                {battery.percentage !== null ? (
                  <p
                    className={cn(
                      'mt-1 font-display text-xl font-semibold leading-tight tracking-[-0.03em]',
                      batteryMeta.text,
                    )}
                  >
                    {formatBatteryPercentage(battery.percentage)}
                  </p>
                ) : (
                  <p className="mt-1 text-sm font-medium leading-snug text-white/65">
                    {batteryLabel || 'Battery information unavailable'}
                  </p>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-white/50">
                  {batteryVoltageText && (
                    <span>
                      Battery voltage <span className="text-white/80">{batteryVoltageText}</span>
                    </span>
                  )}
                  {battery.lowBatteryIndicator && (
                    <span>
                      Low-battery indicator{' '}
                      <span
                        className={
                          battery.lowBatteryIndicator.active ? 'text-amber-300' : 'text-white/75'
                        }
                      >
                        {battery.lowBatteryIndicator.active ? 'On' : 'Off'}
                      </span>
                    </span>
                  )}
                  {battery.batteryEntityDisabled && (
                    <span>Battery entity disabled in Home Assistant</span>
                  )}
                  {!battery.batteryEntityDisabled &&
                    battery.batteryEntityAvailability === 'unavailable' &&
                    battery.percentage === null && <span>Battery entity unavailable</span>}
                </div>
                {battery.batteryEntityId && (
                  <p className="mt-2 break-all font-mono text-[10px] leading-relaxed text-white/35">
                    {battery.batteryEntityId}
                  </p>
                )}
              </div>
              <BatteryBadge status={battery.status} />
            </div>
            {battery.percentage !== null && (
              <BatteryProgressBar
                percentage={battery.percentage}
                status={battery.status}
                className="mt-3"
              />
            )}
          </div>
        )}

        <dl className="mt-4 grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-2xl border border-white/[0.06] bg-[#1d1d1d] p-3.5 text-[11px]">
          <div className="min-w-0">
            <dt className="text-white/40">Manufacturer</dt>
            <dd className="mt-0.5 break-words text-white/80">{device.manufacturer || 'Not reported'}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-white/40">Model</dt>
            <dd className="mt-0.5 break-words text-white/80">
              {device.model || device.modelId || 'Not reported'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-white/40">Integration</dt>
            <dd className="mt-0.5 break-words text-white/80">{device.integration || 'Not reported'}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-white/40">Firmware</dt>
            <dd className="mt-0.5 break-words text-white/80">{device.firmware || 'Not reported'}</dd>
          </div>
          {device.hardware && (
            <div className="min-w-0">
              <dt className="text-white/40">Hardware</dt>
              <dd className="mt-0.5 break-words text-white/80">{device.hardware}</dd>
            </div>
          )}
          <div className="min-w-0">
            <dt className="text-white/40">Last updated</dt>
            <dd className="mt-0.5 break-words text-white/80">
              {formatDateTime(device.lastUpdated)}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-white/40">Availability</dt>
            <dd className="mt-0.5 break-words text-white/80">
              {availabilityText(device.availability)}
            </dd>
          </div>
          <div className="col-span-2 min-w-0">
            <dt className="text-white/40">Device ID</dt>
            <dd className="mt-0.5 break-all font-mono text-[10px] leading-relaxed text-white/45">
              {device.id}
            </dd>
          </div>
        </dl>

        <DeviceEntitiesPanel entities={device.entities} label="Associated entities" />
      </article>
    );
  };

  const detectionStats = [
    {
      label: 'Door sensors',
      value: detectionData.door.total,
      hint: `${detectionData.door.groups.length} device${detectionData.door.groups.length === 1 ? '' : 's'} · ${detectionData.door.active} open · ${detectionData.door.clear} closed`,
      icon: <DoorOpen className="h-4 w-4" />,
    },
    {
      label: 'Motion sensors',
      value: detectionData.motion.total,
      hint: `${detectionData.motion.groups.length} device${detectionData.motion.groups.length === 1 ? '' : 's'} · ${detectionData.motion.active} detected · ${detectionData.motion.clear} clear`,
      icon: <Activity className="h-4 w-4" />,
    },
    {
      label: 'Active now',
      value: detectionData.door.active + detectionData.motion.active,
      hint: `${detectionData.door.active} open · ${detectionData.motion.active} motion detected`,
      icon: <Zap className="h-4 w-4" />,
    },
    {
      label: 'Unavailable',
      value: detectionData.door.unavailable + detectionData.motion.unavailable,
      hint: 'Reported unavailable by Home Assistant',
      icon: <CircleDot className="h-4 w-4" />,
    },
  ];

  const renderDetectionSection = (
    kind: DetectionKind,
    summary: DetectionSummary,
    groups: GroupedSensorView[],
    limit: number,
    onShowMore: () => void,
  ) => {
    const isDoor = kind === 'door';
    const visibleGroups = groups.slice(0, limit);
    const Icon = isDoor ? DoorOpen : Activity;
    const title = isDoor ? 'DS – Door Sensors' : 'MS – Motion Sensors';
    const headingId = `sensors-${kind}-section-heading`;
    const kindLabel = isDoor ? 'door' : 'motion';

    return (
      <section
        aria-labelledby={headingId}
        data-detection-section={kind}
        className="min-w-0 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-4 sm:p-5"
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
              aria-hidden="true"
            >
              <Icon className="h-[1.1rem] w-[1.1rem]" />
            </span>
            <div className="min-w-0">
              <h3
                id={headingId}
                className="font-display text-base font-semibold text-white sm:text-lg"
              >
                {title}
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-white/50">
                {summary.total} {kindLabel} sensor{summary.total === 1 ? '' : 's'} across{' '}
                {summary.groups.length} physical device
                {summary.groups.length === 1 ? '' : 's'} · {isDoor ? 'Open / Closed' : 'Detected / Clear'}
                {' '}· grouped by device · updates live
              </p>
            </div>
          </div>
          {detectionSearch && (
            <p className="shrink-0 text-[11px] text-white/40">
              {groups.length} of {summary.groups.length} device
              {summary.groups.length === 1 ? '' : 's'} match
            </p>
          )}
        </div>

        <div className="mt-5">
          {loading ? (
            <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 xl:grid-cols-3">
              {[0, 1, 2, 3].map((item) => (
                <div
                  key={item}
                  className="h-[11.5rem] animate-pulse rounded-2xl border border-white/[0.05] bg-[#1a1a1a]"
                />
              ))}
            </div>
          ) : groups.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-10 text-center">
              <Icon className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
              <p className="mt-3 font-display text-sm font-semibold text-white">
                {summary.groups.length === 0
                  ? `No ${kindLabel} sensors found`
                  : `No ${kindLabel} sensors match this search`}
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs leading-relaxed text-white/45">
                {summary.groups.length === 0
                  ? isDoor
                    ? 'No binary_sensor entities with the door, window, garage_door, or opening device class were found in Home Assistant.'
                    : 'No binary_sensor entities with the motion, occupancy, moving, or presence device class were found in Home Assistant.'
                  : 'Try a different device, room, entity, or device class.'}
              </p>
              {summary.groups.length === 0 ? (
                <button
                  type="button"
                  onClick={() => void handleRefresh()}
                  disabled={refreshing}
                  className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10 disabled:opacity-60"
                >
                  <RefreshCw
                    className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')}
                    aria-hidden="true"
                  />
                  Refresh inventory
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setDetectionSearch('');
                    setDoorLimit(DETECTION_PAGE_SIZE);
                    setMotionLimit(DETECTION_PAGE_SIZE);
                  }}
                  className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
                >
                  Clear search
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-2.5 min-[360px]:grid-cols-2 sm:gap-3 xl:grid-cols-3">
                {visibleGroups.map((group) => (
                  <DetectionDeviceCard
                    key={group.key}
                    kind={kind}
                    group={group}
                    batteryThresholds={batteryThresholds}
                  />
                ))}
              </div>
              {visibleGroups.length < groups.length && (
                <div className="mt-5 flex flex-col items-center gap-2">
                  <button
                    type="button"
                    onClick={onShowMore}
                    className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-5 text-xs font-semibold text-white transition-colors hover:border-nexa-gold/50 hover:bg-nexa-gold/10"
                  >
                    Show more devices ({groups.length - visibleGroups.length} remaining)
                  </button>
                  <p className="text-[11px] text-white/35">
                    Showing {visibleGroups.length} of {groups.length} device
                    {groups.length === 1 ? '' : 's'}
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      </section>
    );
  };

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="Live awareness"
        title="Sensors"
        description="Real sensors grouped by physical Home Assistant device, with live battery and activity data discovered from its registries."
        actions={
          <>
            <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/65">
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  motionDetected > 0
                    ? 'animate-pulse bg-amber-400'
                    : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.55)]',
                )}
                aria-hidden="true"
              />
              {headerStatus}
            </span>
            <Link to="/batteries" className={buttonStyles('darkOutline', 'sm')}>
              <Battery className="h-3.5 w-3.5" aria-hidden="true" />
              Battery monitor
            </Link>
            <Button
              variant="darkOutline"
              size="sm"
              onClick={() => void handleRefresh()}
              loading={refreshing}
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Refresh
            </Button>
          </>
        }
      />

      <div className="min-w-0 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-1.5 sm:p-2">
        <div
          className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 sm:gap-2"
          role="tablist"
          aria-label="Sensor collections"
        >
          {SENSOR_TABS.map((tab) => {
            const selected = activeTab === tab.key;
            const count =
              tab.key === 'main'
                ? counts?.activeSensors ?? sensors.filter((sensor) => !sensor.disabled).length
                : detectionData.door.total + detectionData.motion.total;
            const icon =
              tab.key === 'main' ? (
                <CircleDot className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Activity className="h-3.5 w-3.5" aria-hidden="true" />
              );
            return (
              <button
                key={tab.key}
                type="button"
                role="tab"
                id={`sensors-tab-${tab.key}`}
                aria-selected={selected}
                aria-controls="sensors-tabpanel"
                onClick={() => {
                  setActiveTab(tab.key);
                  setDetectionSearch('');
                  setDoorLimit(DETECTION_PAGE_SIZE);
                  setMotionLimit(DETECTION_PAGE_SIZE);
                }}
                className={cn(
                  'inline-flex min-h-12 min-w-0 items-center justify-between gap-2.5 rounded-2xl border px-3.5 py-2.5 text-left text-sm font-semibold transition-all duration-200 sm:justify-center',
                  selected
                    ? 'border-nexa-gold/60 bg-nexa-gold text-nexa-black shadow-[0_8px_24px_rgba(212,175,55,0.18)]'
                    : 'border-white/[0.07] bg-[#101010] text-white/65 hover:border-nexa-gold/40 hover:text-white',
                )}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <span
                    className={cn(
                      'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border',
                      selected
                        ? 'border-nexa-black/20 bg-nexa-black/10 text-nexa-black'
                        : 'border-nexa-gold/25 bg-nexa-gold/10 text-gold-light',
                    )}
                    aria-hidden="true"
                  >
                    {icon}
                  </span>
                  <span className="truncate">{tab.label}</span>
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    'shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums',
                    selected
                      ? 'bg-nexa-black/10 text-nexa-black/75'
                      : 'bg-white/[0.05] text-white/40',
                  )}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div
        id="sensors-tabpanel"
        role="tabpanel"
        aria-labelledby={`sensors-tab-${activeTab}`}
        className="space-y-6 sm:space-y-7"
      >
      {activeTab === 'main' ? (
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {[
          {
            label: 'Devices',
            value: countsForStats?.devices,
            hint: countsForStats
              ? `${countsForStats.availableDevices} available · ${countsForStats.coordinators} coordinator`
              : 'Loading registry',
            icon: <Cpu className="h-4 w-4" />,
          },
          {
            label: 'Active sensors',
            value: countsForStats?.activeSensors,
            hint: countsForStats
              ? `${countsForStats.sensorEntities} sensor · ${countsForStats.binarySensorEntities} binary`
              : 'Loading sensors',
            icon: <Activity className="h-4 w-4" />,
          },
          {
            label: 'Unavailable',
            value: countsForStats?.unavailableSensors,
            hint: countsForStats
              ? `${countsForStats.unknownSensors} unknown state${countsForStats.unknownSensors === 1 ? '' : 's'}`
              : 'Loading state',
            icon: <CircleDot className="h-4 w-4" />,
          },
          {
            label: 'Disabled',
            value: countsForStats?.disabledSensors,
            hint: countsForStats
              ? `${countsForStats.hiddenSensors} hidden · ${countsForStats.coordinatorSensorEntitiesExcluded} coordinator entities excluded`
              : 'Loading registry',
            icon: <Gauge className="h-4 w-4" />,
          },
        ].map((stat) => (
          <div
            key={stat.label}
            className="card-hover relative min-w-0 overflow-hidden rounded-[1.35rem] border border-white/[0.08] bg-[#161616] p-4 shadow-premium sm:p-5"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/50">
                {stat.label}
              </p>
              <span
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                aria-hidden="true"
              >
                {stat.icon}
              </span>
            </div>
            <p className="mt-2.5 font-display text-[1.7rem] font-semibold leading-none tracking-[-0.04em] text-white sm:text-[1.9rem]">
              {stat.value ?? '—'}
            </p>
            <p className="mt-2 text-[11px] leading-snug text-white/45">{stat.hint}</p>
          </div>
        ))}
      </div>
      ) : (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {detectionStats.map((stat) => (
            <div
              key={stat.label}
              className="card-hover relative min-w-0 overflow-hidden rounded-[1.35rem] border border-white/[0.08] bg-[#161616] p-4 shadow-premium sm:p-5"
            >
              <div className="flex items-start justify-between gap-2">
                <p className="min-w-0 text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/50">
                  {stat.label}
                </p>
                <span
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/25 bg-nexa-gold/10 text-gold-light"
                  aria-hidden="true"
                >
                  {stat.icon}
                </span>
              </div>
              <p className="mt-2.5 font-display text-[1.7rem] font-semibold leading-none tracking-[-0.04em] text-white sm:text-[1.9rem]">
                {loading ? '—' : stat.value}
              </p>
              <p className="mt-2 text-[11px] leading-snug text-white/45">{stat.hint}</p>
            </div>
          ))}
        </div>
      )}

      {error && (
        <Alert role="alert" tone="dark">
          {error}
        </Alert>
      )}

      {!loading && !registryAvailable && (
        <Alert tone="dark">
          Home Assistant registry data is not available right now. Sensor states are still shown, but
          rooms and device metadata may be incomplete.
        </Alert>
      )}

      {activeTab === 'main' ? (
      <>
      <div className="flex min-w-0 flex-col gap-3 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:p-4">
        <div
          className="flex w-full min-w-0 shrink-0 items-center gap-1 overflow-x-auto rounded-full border border-white/[0.08] bg-[#101010] p-1 no-scrollbar sm:w-auto"
          role="tablist"
          aria-label="Sensor discovery views"
        >
          <button
            type="button"
            role="tab"
            aria-selected={view === 'sensors'}
            onClick={() => setView('sensors')}
            className={cn(
              'inline-flex min-h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full px-3.5 text-xs font-semibold transition-all duration-200 sm:flex-none',
              view === 'sensors'
                ? 'bg-nexa-gold text-nexa-black'
                : 'text-white/55 hover:text-white',
            )}
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            Sensors
            <span className={view === 'sensors' ? 'text-nexa-black/65' : 'text-white/35'}>
              {counts?.activeSensors ?? sensors.filter((sensor) => !sensor.disabled).length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'devices'}
            onClick={() => setView('devices')}
            className={cn(
              'inline-flex min-h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full px-3.5 text-xs font-semibold transition-all duration-200 sm:flex-none',
              view === 'devices'
                ? 'bg-nexa-gold text-nexa-black'
                : 'text-white/55 hover:text-white',
            )}
          >
            <Cpu className="h-3.5 w-3.5" aria-hidden="true" />
            Devices
            <span className={view === 'devices' ? 'text-nexa-black/65' : 'text-white/35'}>
              {counts?.devices ?? devices.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'activity'}
            onClick={() => setView('activity')}
            className={cn(
              'inline-flex min-h-10 flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full px-3.5 text-xs font-semibold transition-all duration-200 sm:flex-none',
              view === 'activity'
                ? 'bg-nexa-gold text-nexa-black'
                : 'text-white/55 hover:text-white',
            )}
          >
            <Activity className="h-3.5 w-3.5" aria-hidden="true" />
            Most Used &amp; Detected
          </button>
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-2 sm:flex-row sm:items-center sm:justify-end">
          {view === 'sensors' && (
            <label className="relative min-w-0 w-full sm:max-w-xs">
              <span className="sr-only">Search sensors and devices</span>
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35"
                aria-hidden="true"
              />
              <input
                type="search"
                value={sensorSearch}
                onChange={(event) => {
                  setSensorSearch(event.target.value);
                  setSensorLimit(PAGE_SIZE);
                }}
                placeholder="Search device, room, entity…"
                className="input-dark !min-h-10 !rounded-full !pl-9 text-xs"
              />
            </label>
          )}
          {view === 'devices' && (
            <label className="relative min-w-0 w-full sm:max-w-xs">
              <span className="sr-only">Search devices</span>
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35"
                aria-hidden="true"
              />
              <input
                type="search"
                value={deviceSearch}
                onChange={(event) => {
                  setDeviceSearch(event.target.value);
                  setDeviceLimit(DEVICE_PAGE_SIZE);
                }}
                placeholder="Search device, model, room…"
                className="input-dark !min-h-10 !rounded-full !pl-9 text-xs"
              />
            </label>
          )}
          <p className="min-w-0 text-[11px] text-white/40 sm:text-right">
            {generatedAt ? `Synced ${formatDateTime(generatedAt)}` : 'Live via Home Assistant'}
          </p>
        </div>
      </div>

      {view === 'activity' ? (
        <ActivityDetectionTab />
      ) : view === 'sensors' ? (
        <div className="min-w-0 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-4 sm:p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h3 className="font-display text-base font-semibold text-white sm:text-lg">
                Sensor discovery
              </h3>
              <p className="mt-0.5 text-xs text-white/50">
                {unavailableSensors.length > 0
                  ? `${unavailableSensors.length} sensor${unavailableSensors.length === 1 ? '' : 's'} unavailable or unknown · grouped by device · updates live`
                  : `${activeSensors.length} sensors available · grouped by device · updates live`}
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={showDisabled}
              onClick={() => {
                setShowDisabled((value) => !value);
                setSensorLimit(PAGE_SIZE);
              }}
              className="inline-flex min-h-10 w-fit shrink-0 items-center gap-2.5 rounded-full border border-white/10 bg-[#101010] px-3.5 text-xs font-medium text-white/65 transition-colors hover:border-nexa-gold/40 hover:text-white"
            >
              <span
                className={cn(
                  'relative inline-flex h-5 w-9 items-center rounded-full transition-colors duration-200',
                  showDisabled ? 'bg-nexa-gold' : 'bg-white/15',
                )}
                aria-hidden="true"
              >
                <span
                  className={cn(
                    'block h-3.5 w-3.5 rounded-full bg-[#101010] shadow-sm transition-transform duration-200',
                    showDisabled ? 'translate-x-[1.15rem]' : 'translate-x-[0.15rem]',
                  )}
                />
              </span>
              Show disabled
              <span className="text-white/35">{counts?.disabledSensors ?? 0}</span>
            </button>
          </div>

          <div className="mt-4 flex gap-2 overflow-x-auto pb-1 no-scrollbar sm:flex-wrap sm:overflow-visible sm:pb-0">
            {CATEGORY_OPTIONS.map((option) => {
              const selected = category === option.key;
              const count =
                option.key === 'all'
                  ? allCount
                  : categoryCounts?.[option.key] ??
                    sensors.filter(
                      (sensor) =>
                        sensor.category === option.key && (showDisabled || !sensor.disabled),
                    ).length;
              return (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => {
                    setCategory(option.key);
                    setSensorLimit(PAGE_SIZE);
                  }}
                  aria-pressed={selected}
                  className={cn(
                    'inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-all duration-200',
                    selected
                      ? 'border-nexa-gold/60 bg-nexa-gold/15 text-gold-light'
                      : 'border-white/10 bg-white/[0.03] text-white/60 hover:border-white/20 hover:text-white',
                  )}
                >
                  {option.label}
                  <span
                    className={cn(
                      'tabular-nums',
                      selected ? 'text-gold-light/70' : 'text-white/35',
                    )}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-5">
            {loading ? (
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                {[0, 1, 2, 3, 4, 5].map((item) => (
                  <div
                    key={item}
                    className="h-[18.5rem] animate-pulse rounded-2xl border border-white/[0.05] bg-[#1a1a1a]"
                  />
                ))}
              </div>
            ) : filteredGroups.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-10 text-center">
                <CircleDot className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
                <p className="mt-3 font-display text-sm font-semibold text-white">
                  No sensors match this filter
                </p>
                <p className="mt-1 text-xs text-white/45">
                  {showDisabled
                    ? 'Change the category or refresh to check Home Assistant.'
                    : 'Change the category or enable “Show disabled” to view registry entities without a state.'}
                </p>
                {(category !== 'all' || showDisabled) && (
                  <button
                    type="button"
                    onClick={() => {
                      setCategory('all');
                      setShowDisabled(false);
                      setSensorLimit(PAGE_SIZE);
                    }}
                    className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
                  >
                    Show active sensors
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {visibleGroups.map((group) =>
                    group.device
                      ? renderGroupedDeviceCard(group)
                      : renderSensorCard(group.sensors[0]),
                  )}
                </div>
                {visibleGroups.length < filteredGroups.length && (
                  <div className="mt-5 flex flex-col items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setSensorLimit((limit) => limit + PAGE_SIZE)}
                      className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-5 text-xs font-semibold text-white transition-colors hover:border-nexa-gold/50 hover:bg-nexa-gold/10"
                    >
                      Show more devices &amp; sensors ({filteredGroups.length - visibleGroups.length} remaining)
                    </button>
                    <p className="text-[11px] text-white/35">
                      Showing {visibleGroups.length} of {filteredGroups.length} device cards
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="min-w-0 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-4 sm:p-5">
          <div className="min-w-0">
            <h3 className="font-display text-base font-semibold text-white sm:text-lg">
              Registered devices
            </h3>
            <p className="mt-0.5 text-xs text-white/50">
              {filteredDevices.length} of {devices.length} device
              {devices.length === 1 ? '' : 's'} from the Home Assistant device registry
            </p>
          </div>

          <div className="mt-5">
            {loading ? (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {[0, 1, 2, 3].map((item) => (
                  <div
                    key={item}
                    className="h-[19rem] animate-pulse rounded-2xl border border-white/[0.05] bg-[#1a1a1a]"
                  />
                ))}
              </div>
            ) : filteredDevices.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-white/10 bg-[#101010] px-5 py-10 text-center">
                <Cpu className="mx-auto h-5 w-5 text-white/35" aria-hidden="true" />
                <p className="mt-3 font-display text-sm font-semibold text-white">
                  No devices match this search
                </p>
                <p className="mt-1 text-xs text-white/45">
                  Try a different device name, model, integration or room.
                </p>
                {deviceSearch && (
                  <button
                    type="button"
                    onClick={() => setDeviceSearch('')}
                    className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.05] px-5 text-sm font-semibold text-white transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10"
                  >
                    Clear search
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                  {visibleDevices.map(renderDeviceCard)}
                </div>
                {visibleDevices.length < filteredDevices.length && (
                  <div className="mt-5 flex flex-col items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setDeviceLimit((limit) => limit + DEVICE_PAGE_SIZE)}
                      className="inline-flex min-h-11 items-center justify-center rounded-full border border-white/15 bg-white/[0.04] px-5 text-xs font-semibold text-white transition-colors hover:border-nexa-gold/50 hover:bg-nexa-gold/10"
                    >
                      Show more devices ({filteredDevices.length - visibleDevices.length} remaining)
                    </button>
                    <p className="text-[11px] text-white/35">
                      Showing {visibleDevices.length} of {filteredDevices.length}
                    </p>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
      </>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-3 rounded-[1.55rem] border border-white/[0.08] bg-[#151515] p-3.5 sm:flex-row sm:items-center sm:justify-between sm:p-4">
            <div className="min-w-0">
              <p className="font-display text-sm font-semibold text-white sm:text-base">
                DS &amp; MS
              </p>
              <p className="mt-0.5 text-[11px] leading-snug text-white/45">
                Door, window, motion and occupancy sensors grouped by physical device.
              </p>
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2 sm:max-w-md sm:items-end">
              <label className="relative min-w-0 w-full">
                <span className="sr-only">Search door and motion sensors</span>
                <Search
                  className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-white/35"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={detectionSearch}
                  onChange={(event) => {
                    setDetectionSearch(event.target.value);
                    setDoorLimit(DETECTION_PAGE_SIZE);
                    setMotionLimit(DETECTION_PAGE_SIZE);
                  }}
                  placeholder="Search door and motion sensor, room, entity…"
                  className="input-dark !min-h-10 !rounded-full !pl-9 text-xs"
                />
              </label>
              <p className="min-w-0 text-[11px] text-white/40 sm:text-right">
                {generatedAt ? `Synced ${formatDateTime(generatedAt)}` : 'Live via Home Assistant'}
              </p>
            </div>
          </div>

          {renderDetectionSection(
            'door',
            detectionData.door,
            filteredDetectionGroups.door,
            doorLimit,
            () => setDoorLimit((limit) => limit + DETECTION_PAGE_SIZE),
          )}
          {renderDetectionSection(
            'motion',
            detectionData.motion,
            filteredDetectionGroups.motion,
            motionLimit,
            () => setMotionLimit((limit) => limit + DETECTION_PAGE_SIZE),
          )}
        </>
      )}
      </div>
    </div>
  );
};
