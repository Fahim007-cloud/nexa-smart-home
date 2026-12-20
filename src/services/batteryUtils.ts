import {
  DEFAULT_BATTERY_THRESHOLDS,
  type BatteryAvailability,
  type BatteryDevice,
  type BatteryDeviceInfo,
  type BatteryInfoType,
  type BatteryStatus,
  type BatteryThresholds,
  type DiscoveredDevice,
  type LowBatteryIndicator,
  type SensorInventoryItem,
} from './homeAssistantService';

export interface LiveBatteryState {
  entityId: string;
  newState: string;
  attributes?: Record<string, any> | null;
  timestamp: string;
}

export interface BatteryStatusMeta {
  label: string;
  badge: string;
  text: string;
  bar: string;
  dot: string;
}

export const BATTERY_STATUS_META: Record<BatteryStatus, BatteryStatusMeta> = {
  good: {
    label: 'Good',
    badge: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
    text: 'text-emerald-300',
    bar: 'bg-emerald-400',
    dot: 'bg-emerald-400',
  },
  medium: {
    label: 'Medium',
    badge: 'border-amber-300/25 bg-amber-300/[0.08] text-amber-100/85',
    text: 'text-amber-100/85',
    bar: 'bg-amber-200/70',
    dot: 'bg-amber-200/80',
  },
  low: {
    label: 'Low',
    badge: 'border-amber-400/40 bg-amber-400/10 text-amber-300',
    text: 'text-amber-300',
    bar: 'bg-amber-400',
    dot: 'bg-amber-400',
  },
  critical: {
    label: 'Critical',
    badge: 'border-red-400/40 bg-red-400/10 text-red-300',
    text: 'text-red-300',
    bar: 'bg-red-400',
    dot: 'bg-red-400',
  },
  unavailable: {
    label: 'Unavailable',
    badge: 'border-white/10 bg-white/[0.04] text-white/45',
    text: 'text-white/45',
    bar: 'bg-white/20',
    dot: 'bg-white/25',
  },
};

export function classifyBatteryStatus(
  percentage: number,
  thresholds: BatteryThresholds = DEFAULT_BATTERY_THRESHOLDS,
): BatteryStatus {
  if (!Number.isFinite(percentage)) return 'unavailable';
  if (percentage >= thresholds.goodMin) return 'good';
  if (percentage >= thresholds.mediumMin) return 'medium';
  if (percentage >= thresholds.lowMin) return 'low';
  return 'critical';
}

export function formatBatteryPercentage(percentage: number | null): string {
  if (percentage === null || !Number.isFinite(percentage)) return '';
  return `${Number.isInteger(percentage) ? percentage : Math.round(percentage)}%`;
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : null;
}

function toPercentage(value: unknown): number | null {
  const numeric = toNumber(value);
  if (numeric === null || numeric < 0 || numeric > 100) return null;
  return numeric;
}

function availabilityOf(newState: string): BatteryAvailability {
  if (newState === 'unavailable') return 'unavailable';
  if (newState === 'unknown') return 'unknown';
  return 'available';
}

function attributeVoltage(attributes: Record<string, any> | null | undefined): number | null {
  return toNumber(attributes?.battery_voltage);
}

function attributeLowBattery(attributes: Record<string, any> | null | undefined): boolean | null {
  if (typeof attributes?.low_battery === 'boolean') return attributes.low_battery;
  if (typeof attributes?.battery_low === 'boolean') return attributes.battery_low;
  return null;
}

function withRecalculatedStatus(
  info: BatteryDeviceInfo,
  thresholds: BatteryThresholds,
): BatteryDeviceInfo {
  const lowActive = info.lowBatteryIndicator?.active === true;
  const status: BatteryStatus =
    info.percentage !== null
      ? classifyBatteryStatus(info.percentage, thresholds)
      : lowActive
        ? 'low'
        : 'unavailable';
  let infoType: BatteryInfoType;
  if (info.percentage !== null) infoType = 'percentage';
  else if (lowActive) infoType = 'low_battery_indicator';
  else if (info.voltage !== null) infoType = 'voltage_only';
  else infoType = 'unavailable';
  return { ...info, status, infoType };
}

export function batteryUnavailableLabel(info: BatteryDeviceInfo): string {
  if (info.percentage !== null) return '';
  if (info.lowBatteryIndicator?.active) return 'Low battery reported';
  if (info.lowBatteryIndicator) return 'Low-battery indicator off';
  if (info.voltage) return 'Battery percentage unavailable';
  return 'Battery information unavailable';
}

// Applies one live Home Assistant state change to battery info. Only fields
// owned by the changed entity are updated; unrelated state changes return the
// same object. No percentage is ever calculated from voltage.
export function updateBatteryInfoFromState(
  info: BatteryDeviceInfo,
  event: LiveBatteryState,
  thresholds: BatteryThresholds = DEFAULT_BATTERY_THRESHOLDS,
): BatteryDeviceInfo {
  const { entityId, newState, timestamp } = event;
  const attributes = event.attributes || {};
  const availability = availabilityOf(newState);
  let next: BatteryDeviceInfo = info;
  let touched = false;

  if (info.batteryEntityId === entityId) {
    touched = true;
    const percentage = availability === 'available' ? toPercentage(newState) : null;
    let voltage = info.voltage;
    let voltageEntityId = info.voltageEntityId;
    if (voltage?.source === 'attribute' && voltageEntityId === entityId) {
      const fromAttribute = attributeVoltage(attributes);
      voltage =
        fromAttribute !== null
          ? { ...voltage, value: fromAttribute, lastUpdated: timestamp }
          : null;
    }
    let lowBatteryIndicator: LowBatteryIndicator | null = info.lowBatteryIndicator;
    if (
      lowBatteryIndicator?.source === 'attribute' &&
      lowBatteryIndicator.entityId === entityId
    ) {
      const fromAttribute = attributeLowBattery(attributes);
      lowBatteryIndicator =
        fromAttribute !== null
          ? {
              ...lowBatteryIndicator,
              state: fromAttribute ? 'on' : 'off',
              active: fromAttribute && availability === 'available',
              availability,
              lastUpdated: timestamp,
            }
          : null;
    }
    next = {
      ...info,
      percentage,
      rawPercentage: typeof newState === 'string' ? newState : null,
      batteryEntityAvailability: availability,
      batteryEntityDisabled: false,
      voltageEntityId,
      voltage,
      lowBatteryIndicator,
      lastUpdated: timestamp,
    };
  }

  // Dedicated battery voltage sensor (not the primary percentage entity).
  if (info.voltageEntityId === entityId && info.batteryEntityId !== entityId) {
    touched = true;
    const numeric = availability === 'available' ? toNumber(newState) : null;
    const unit =
      typeof attributes.unit_of_measurement === 'string' && attributes.unit_of_measurement
        ? attributes.unit_of_measurement
        : 'V';
    next = {
      ...next,
      voltage:
        numeric !== null
          ? {
              value: numeric,
              unit,
              entityId,
              source: 'entity',
              attributeName: null,
              lastUpdated: timestamp,
            }
          : null,
      voltageEntityId: entityId,
      lastUpdated: timestamp,
    };
  }

  if (
    info.lowBatteryIndicator?.source === 'entity' &&
    info.lowBatteryIndicator.entityId === entityId
  ) {
    touched = true;
    const indicatorAvailability = availabilityOf(newState);
    next = {
      ...next,
      lowBatteryIndicator: {
        ...info.lowBatteryIndicator,
        state: newState,
        active: indicatorAvailability === 'available' && newState === 'on',
        availability: indicatorAvailability,
        lastUpdated: timestamp,
      },
      lastUpdated: timestamp,
    };
  }

  return touched ? withRecalculatedStatus(next, thresholds) : info;
}

export function updateBatteryDeviceFromState(
  device: BatteryDevice,
  event: LiveBatteryState,
  thresholds: BatteryThresholds = DEFAULT_BATTERY_THRESHOLDS,
): BatteryDevice {
  const nextInfo = updateBatteryInfoFromState(device, event, thresholds);
  if (nextInfo === device) return device;
  return { ...device, ...nextInfo };
}

export function updateDeviceFromBatteryState(
  device: DiscoveredDevice,
  event: LiveBatteryState,
  thresholds: BatteryThresholds = DEFAULT_BATTERY_THRESHOLDS,
): DiscoveredDevice {
  if (!device.battery) return device;
  const nextInfo = updateBatteryInfoFromState(device.battery, event, thresholds);
  if (nextInfo === device.battery) return device;
  return { ...device, battery: nextInfo };
}

function recalculateSensorBattery(
  sensor: SensorInventoryItem,
  thresholds: BatteryThresholds,
): SensorInventoryItem {
  if (sensor.batteryStatus === null) return sensor;
  const numeric = sensor.battery?.numeric ?? null;
  const percentage =
    numeric !== null &&
    sensor.battery?.value !== 'unavailable' &&
    sensor.battery?.value !== 'unknown' &&
    numeric >= 0 &&
    numeric <= 100
      ? numeric
      : null;
  const lowActive = sensor.lowBatteryIndicator?.active === true;
  const status: BatteryStatus =
    percentage !== null
      ? classifyBatteryStatus(percentage, thresholds)
      : lowActive
        ? 'low'
        : 'unavailable';
  let infoType: BatteryInfoType;
  if (percentage !== null) infoType = 'percentage';
  else if (lowActive) infoType = 'low_battery_indicator';
  else if (sensor.batteryVoltage !== null) infoType = 'voltage_only';
  else infoType = 'unavailable';
  return { ...sensor, batteryStatus: status, batteryInfoType: infoType };
}

export function updateSensorFromBatteryState(
  sensor: SensorInventoryItem,
  event: LiveBatteryState,
  thresholds: BatteryThresholds = DEFAULT_BATTERY_THRESHOLDS,
): SensorInventoryItem {
  if (sensor.batteryStatus === null) return sensor;
  const { entityId, newState, timestamp } = event;
  const attributes = event.attributes || {};
  const availability = availabilityOf(newState);
  let next = sensor;
  let touched = false;

  if (sensor.battery?.entityId === entityId) {
    touched = true;
    const numeric = availability === 'available' ? toPercentage(newState) : null;
    next = {
      ...next,
      battery: {
        ...sensor.battery,
        value: newState,
        numeric,
        unit: '%',
      },
    };
    if (
      next.batteryVoltage?.source === 'attribute' &&
      next.batteryVoltage.entityId === entityId
    ) {
      const fromAttribute = attributeVoltage(attributes);
      next = {
        ...next,
        batteryVoltage:
          fromAttribute !== null
            ? { ...next.batteryVoltage, value: fromAttribute, lastUpdated: timestamp }
            : null,
      };
    }
    if (
      next.lowBatteryIndicator?.source === 'attribute' &&
      next.lowBatteryIndicator.entityId === entityId
    ) {
      const fromAttribute = attributeLowBattery(attributes);
      next = {
        ...next,
        lowBatteryIndicator:
          fromAttribute !== null
            ? {
                ...next.lowBatteryIndicator,
                state: fromAttribute ? 'on' : 'off',
                active: fromAttribute && availability === 'available',
                availability,
                lastUpdated: timestamp,
              }
            : null,
      };
    }
  }

  if (
    next.batteryVoltage?.entityId === entityId &&
    next.batteryVoltage.source === 'entity'
  ) {
    touched = true;
    const numeric = availability === 'available' ? toNumber(newState) : null;
    const unit =
      typeof attributes.unit_of_measurement === 'string' && attributes.unit_of_measurement
        ? attributes.unit_of_measurement
        : next.batteryVoltage.unit;
    next = {
      ...next,
      batteryVoltage:
        numeric !== null
          ? {
              ...next.batteryVoltage,
              value: numeric,
              unit,
              lastUpdated: timestamp,
            }
          : null,
    };
  }

  if (
    next.lowBatteryIndicator?.source === 'entity' &&
    next.lowBatteryIndicator.entityId === entityId
  ) {
    touched = true;
    const indicatorAvailability = availabilityOf(newState);
    next = {
      ...next,
      lowBatteryIndicator: {
        ...next.lowBatteryIndicator,
        state: newState,
        active: indicatorAvailability === 'available' && newState === 'on',
        availability: indicatorAvailability,
        lastUpdated: timestamp,
      },
    };
  }

  return touched ? recalculateSensorBattery(next, thresholds) : sensor;
}
