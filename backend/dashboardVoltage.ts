// Resolve the Live Home Voltage card from the real Home Assistant registry.
// The voltage entity is discovered from the device inventory (device name and
// device class/unit), not hardcoded to a value. Missing, unavailable, unknown
// and invalid states are returned as unavailable with no invented reading.

import type { DeviceEntityItem, HaInventory } from './haInventory.js';

export type DashboardVoltageStatus = 'online' | 'unavailable';

export interface DashboardVoltageInfo {
  online: boolean;
  available: boolean;
  status: DashboardVoltageStatus;
  value: number | null;
  displayValue: string | null;
  unit: string;
  entityId: string | null;
  deviceId: string | null;
  deviceName: string;
  integration: string;
  lastUpdated: string | null;
  lastChanged: string | null;
  message?: string;
}

export const DASHBOARD_VOLTAGE_DEVICE_NAME = 'Maadi Tube Device';

function unavailable(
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

function isVoltageEntity(entity: DeviceEntityItem): boolean {
  if (entity.domain !== 'sensor') return false;
  const deviceClass = String(entity.deviceClass || '').trim().toLowerCase();
  const unit = String(entity.unit || '').trim().toLowerCase();
  return deviceClass === 'voltage' || unit === 'v' || unit === 'volt';
}

export function buildDashboardVoltage(
  inventory: HaInventory | null | undefined,
): DashboardVoltageInfo {
  if (!inventory || !Array.isArray(inventory.devices)) {
    return unavailable({ message: 'Voltage device is unavailable' });
  }

  const target = DASHBOARD_VOLTAGE_DEVICE_NAME.trim().toLowerCase();
  const device = inventory.devices.find(
    (item) => String(item.name || '').trim().toLowerCase() === target,
  );
  if (!device) {
    return unavailable({ message: 'Voltage device not found' });
  }

  const candidates = device.entities.filter(
    (entity) => !entity.disabled && isVoltageEntity(entity),
  );
  const entity =
    candidates.find(
      (item) => String(item.unit || '').trim().toLowerCase() === 'v',
    ) || candidates[0];

  const base: Partial<DashboardVoltageInfo> = {
    deviceId: device.id || null,
    deviceName: device.name || DASHBOARD_VOLTAGE_DEVICE_NAME,
    integration: device.integration || '',
  };

  if (!entity) {
    return unavailable({ ...base, message: 'Voltage sensor not found' });
  }

  const unit = String(entity.unit || '').trim() || 'V';
  const lastUpdated = entity.lastUpdated || entity.lastChanged || null;
  const lastChanged = entity.lastChanged || null;
  const withEntity: Partial<DashboardVoltageInfo> = {
    ...base,
    entityId: entity.entityId,
    unit,
    lastUpdated,
    lastChanged,
  };

  const rawState = String(entity.state ?? '').trim();
  const normalized = rawState.toLowerCase();
  if (
    entity.availability !== 'available' ||
    rawState === '' ||
    normalized === 'unavailable' ||
    normalized === 'unknown'
  ) {
    return unavailable({
      ...withEntity,
      message: 'Voltage reading is unavailable',
    });
  }

  const numeric = Number(rawState);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return unavailable({
      ...withEntity,
      message: 'Voltage reading is invalid',
    });
  }

  return {
    online: true,
    available: true,
    status: 'online',
    value: numeric,
    displayValue: rawState,
    unit,
    entityId: entity.entityId,
    deviceId: base.deviceId || null,
    deviceName: base.deviceName || DASHBOARD_VOLTAGE_DEVICE_NAME,
    integration: base.integration || '',
    lastUpdated,
    lastChanged,
  };
}
