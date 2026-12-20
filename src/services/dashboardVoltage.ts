import type {
  DashboardVoltageInfo,
  SensorInventoryItem,
} from './homeAssistantService';

export const DASHBOARD_VOLTAGE_DEVICE_NAME = 'Maadi Tube Device';

function unavailableVoltage(
  overrides: Partial<DashboardVoltageInfo> = {},
): DashboardVoltageInfo {
  return {
    online: false,
    available: false,
    status: 'unavailable',
    value: null,
    displayValue: null,
    unit: 'V',
    entityId: null,
    deviceId: null,
    deviceName: DASHBOARD_VOLTAGE_DEVICE_NAME,
    integration: '',
    lastUpdated: null,
    lastChanged: null,
    ...overrides,
  };
}

function parseVoltageState(rawState: string): number | null {
  const raw = rawState.trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase();
  if (normalized === 'unavailable' || normalized === 'unknown') return null;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return numeric;
}

function buildVoltageInfo(
  base: Partial<DashboardVoltageInfo>,
  rawState: string,
): DashboardVoltageInfo {
  const unit = String(base.unit || '').trim() || 'V';
  const normalized = rawState.trim().toLowerCase();
  const numeric = parseVoltageState(rawState);
  const fallback = unavailableVoltage({ ...base, unit });
  if (
    rawState.trim() === '' ||
    normalized === 'unavailable' ||
    normalized === 'unknown' ||
    numeric === null
  ) {
    return {
      ...fallback,
      online: false,
      available: false,
      status: 'unavailable',
      value: null,
      displayValue: null,
      message: 'Voltage reading is unavailable',
    };
  }
  return {
    ...fallback,
    online: true,
    available: true,
    status: 'online',
    value: numeric,
    displayValue: rawState.trim(),
    unit,
    message: undefined,
  };
}

export function unavailableDashboardVoltage(
  message = 'Voltage reading is unavailable',
): DashboardVoltageInfo {
  return unavailableVoltage({ message });
}

// Fallback discovery from the existing authenticated sensor inventory. This
// keeps the Live Home Voltage card working with an older backend too and never
// hardcodes the entity ID or reading.
export function voltageFromSensorInventory(
  sensors: SensorInventoryItem[] | null | undefined,
): DashboardVoltageInfo {
  if (!Array.isArray(sensors)) {
    return unavailableVoltage({ message: 'Voltage sensor inventory unavailable' });
  }
  const target = DASHBOARD_VOLTAGE_DEVICE_NAME.trim().toLowerCase();
  const candidates = sensors.filter((sensor) => {
    if (sensor.disabled) return false;
    if (sensor.domain !== 'sensor') return false;
    if (String(sensor.deviceName || '').trim().toLowerCase() !== target) return false;
    const deviceClass = String(sensor.deviceClass || '').trim().toLowerCase();
    const unit = String(sensor.unit || '').trim().toLowerCase();
    return deviceClass === 'voltage' || unit === 'v' || unit === 'volt';
  });
  const sensor =
    candidates.find((item) => String(item.unit || '').trim().toLowerCase() === 'v') ||
    candidates[0];
  if (!sensor) {
    return unavailableVoltage({ message: 'Voltage sensor not found' });
  }
  const base: Partial<DashboardVoltageInfo> = {
    entityId: sensor.entityId,
    deviceId: sensor.deviceId,
    deviceName: sensor.deviceName || DASHBOARD_VOLTAGE_DEVICE_NAME,
    integration: sensor.platform || '',
    unit: sensor.unit || 'V',
    lastUpdated: sensor.lastUpdated || sensor.lastChanged || null,
    lastChanged: sensor.lastChanged || null,
  };
  if (sensor.availability !== 'available') {
    return unavailableVoltage({
      ...base,
      message: 'Voltage reading is unavailable',
    });
  }
  return buildVoltageInfo(base, sensor.state ?? '');
}

export function normalizeSummaryVoltage(
  voltage: DashboardVoltageInfo | null | undefined,
): DashboardVoltageInfo | null {
  if (!voltage) return null;
  return {
    ...unavailableVoltage(),
    ...voltage,
    online: Boolean(voltage.online && voltage.value !== null),
    available: Boolean(voltage.available && voltage.online),
    status: voltage.online && voltage.value !== null ? 'online' : 'unavailable',
    unit: String(voltage.unit || '').trim() || 'V',
    displayValue: voltage.online ? voltage.displayValue ?? null : null,
    value: voltage.online && typeof voltage.value === 'number' ? voltage.value : null,
  };
}

// Apply a Home Assistant WebSocket state_changed update for the voltage entity
// without a page refresh. Unavailable, unknown and invalid readings clear the
// value and switch the card to UNAVAILABLE.
export function applyVoltageStateChange(
  previous: DashboardVoltageInfo | null | undefined,
  change: {
    entity_id?: string;
    new_state?: string;
    timestamp?: string;
    last_changed?: string;
    attributes?: Record<string, any> | null;
  },
): DashboardVoltageInfo | null {
  if (!previous) return previous ?? null;
  if (!previous.entityId || change.entity_id !== previous.entityId) return previous;

  const attributes = change.attributes || {};
  const unit =
    typeof attributes.unit_of_measurement === 'string' &&
    attributes.unit_of_measurement.trim()
      ? attributes.unit_of_measurement.trim()
      : previous.unit || 'V';
  const lastUpdated =
    change.last_changed || change.timestamp || previous.lastUpdated || null;
  const rawState = String(change.new_state ?? '');
  return buildVoltageInfo(
    {
      ...previous,
      unit,
      lastUpdated,
      lastChanged: change.last_changed || previous.lastChanged || null,
    },
    rawState,
  );
}
