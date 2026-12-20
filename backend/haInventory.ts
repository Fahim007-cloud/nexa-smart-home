// Home Assistant inventory builder.
// Pure transformation from REST states + WebSocket registry data into safe,
// UI-ready sensor and device records. No raw HA attributes are exposed.

import {
  buildBatteryDevices,
  type BatteryDeviceInfo,
  type BatteryDeviceItem,
  type BatteryInfoType,
  type BatteryStatus,
  type BatterySummary,
  type BatteryThresholds,
  type BatteryVoltage,
  type LowBatteryIndicator,
} from './batteryMonitor.js';

export type {
  BatteryDeviceInfo,
  BatteryDeviceItem,
  BatteryInfoType,
  BatteryStatus,
  BatterySummary,
  BatteryThresholds,
  BatteryVoltage,
  LowBatteryIndicator,
};

export type SensorCategory =
  | 'door_window'
  | 'motion_occupancy'
  | 'temperature'
  | 'humidity'
  | 'battery'
  | 'energy_power'
  | 'smoke_safety'
  | 'water_leak'
  | 'other';

export const SENSOR_CATEGORY_ORDER: SensorCategory[] = [
  'door_window',
  'motion_occupancy',
  'temperature',
  'humidity',
  'battery',
  'energy_power',
  'smoke_safety',
  'water_leak',
  'other',
];

export const SENSOR_CATEGORY_LABELS: Record<SensorCategory, string> = {
  door_window: 'Door & Window',
  motion_occupancy: 'Motion & Occupancy',
  temperature: 'Temperature',
  humidity: 'Humidity',
  battery: 'Battery',
  energy_power: 'Energy & Power',
  smoke_safety: 'Smoke & Safety',
  water_leak: 'Water Leak',
  other: 'Other Sensors',
};

const DEVICE_CLASS_CATEGORY: Record<string, SensorCategory> = {
  door: 'door_window',
  window: 'door_window',
  garage_door: 'door_window',
  opening: 'door_window',
  motion: 'motion_occupancy',
  occupancy: 'motion_occupancy',
  moving: 'motion_occupancy',
  presence: 'motion_occupancy',
  temperature: 'temperature',
  humidity: 'humidity',
  battery: 'battery',
  power: 'energy_power',
  energy: 'energy_power',
  current: 'energy_power',
  voltage: 'energy_power',
  smoke: 'smoke_safety',
  gas: 'smoke_safety',
  carbon_monoxide: 'smoke_safety',
  safety: 'smoke_safety',
  moisture: 'water_leak',
};

const MOTION_DEVICE_CLASSES = new Set(['motion', 'occupancy', 'moving', 'presence']);
const DOOR_DEVICE_CLASSES = new Set(['door', 'window', 'garage_door', 'opening']);

export type InventoryAvailability = 'available' | 'unavailable' | 'unknown' | 'disabled';

export interface SensorReading {
  value: string;
  numeric: number | null;
  unit: string;
  entityId: string;
}

export interface SensorInventoryItem {
  entityId: string;
  name: string;
  domain: 'sensor' | 'binary_sensor';
  state: string | null;
  deviceClass: string | null;
  unit: string | null;
  category: SensorCategory;
  categoryLabel: string;
  availability: InventoryAvailability;
  available: boolean;
  unavailable: boolean;
  disabled: boolean;
  hidden: boolean;
  disabledBy: string | null;
  hiddenBy: string | null;
  entityCategory: string | null;
  platform: string;
  deviceId: string | null;
  deviceName: string;
  manufacturer: string;
  model: string;
  room: string;
  areaId: string | null;
  lastChanged: string | null;
  lastUpdated: string | null;
  lastDetected: string | null;
  battery: SensorReading | null;
  batteryStatus: BatteryStatus | null;
  batteryInfoType: BatteryInfoType | null;
  batteryVoltage: BatteryVoltage | null;
  lowBatteryIndicator: LowBatteryIndicator | null;
  signal: SensorReading | null;
  lqi: SensorReading | null;
}

export interface DeviceEntityItem {
  entityId: string;
  name: string;
  domain: string;
  state: string | null;
  deviceClass: string | null;
  unit: string | null;
  category: SensorCategory | null;
  availability: InventoryAvailability;
  available: boolean;
  disabled: boolean;
  hidden: boolean;
  lastChanged: string | null;
  lastUpdated: string | null;
}

export interface DeviceInventoryItem {
  id: string;
  name: string;
  manufacturer: string;
  model: string;
  modelId: string;
  integration: string;
  room: string;
  areaId: string | null;
  availability: InventoryAvailability;
  available: boolean;
  unavailable: boolean;
  disabled: boolean;
  isCoordinator: boolean;
  entryType: string;
  firmware: string;
  hardware: string;
  serialNumber: string;
  lastUpdated: string | null;
  entityCount: number;
  sensorCount: number;
  battery: BatteryDeviceInfo | null;
  entities: DeviceEntityItem[];
}

export interface InventoryCounts {
  haStates: number;
  haSensorStates: number;
  haBinarySensorStates: number;
  registryEntities: number;
  devices: number;
  availableDevices: number;
  unavailableDevices: number;
  coordinators: number;
  totalSensors: number;
  activeSensors: number;
  availableSensors: number;
  unavailableSensors: number;
  unknownSensors: number;
  disabledSensors: number;
  hiddenSensors: number;
  sensorEntities: number;
  binarySensorEntities: number;
  coordinatorSensorEntitiesExcluded: number;
  byCategory: Record<SensorCategory, number>;
  byCategoryAll: Record<SensorCategory, number>;
}

export interface HaInventory {
  generatedAt: string;
  sensors: SensorInventoryItem[];
  devices: DeviceInventoryItem[];
  counts: InventoryCounts;
  batteryDevices: BatteryDeviceItem[];
  batterySummary: BatterySummary;
  batteryThresholds: BatteryThresholds;
}

export interface HaRegistrySnapshot {
  devices: any[];
  entities: any[];
  areas: any[];
}

function emptyCategoryCounts(): Record<SensorCategory, number> {
  return {
    door_window: 0,
    motion_occupancy: 0,
    temperature: 0,
    humidity: 0,
    battery: 0,
    energy_power: 0,
    smoke_safety: 0,
    water_leak: 0,
    other: 0,
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function lower(value: unknown): string {
  return asString(value).trim().toLowerCase();
}

function toNumeric(value: string): number | null {
  if (value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function stateAvailability(state: string | null, disabled: boolean): InventoryAvailability {
  if (disabled) return 'disabled';
  if (state === null) return 'unavailable';
  if (state === 'unavailable') return 'unavailable';
  if (state === 'unknown') return 'unknown';
  return 'available';
}

function isDisabledEntity(reg: any): boolean {
  return Boolean(reg?.disabled_by);
}

function registryDeviceClass(reg: any): string {
  return (
    lower(reg?.device_class) ||
    lower(reg?.original_device_class) ||
    lower(reg?.capabilities?.device_class)
  );
}

function latestString(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

export function isMotionEntity(entityId: string, attributes?: Record<string, any> | null): boolean {
  if (!entityId.startsWith('binary_sensor.')) return false;
  const deviceClass = lower(attributes?.device_class);
  if (MOTION_DEVICE_CLASSES.has(deviceClass)) return true;
  // Legacy compatibility: existing NEXA motion entries use entity IDs with "motion".
  return entityId.includes('motion');
}

export function isDoorEntity(entityId: string, attributes?: Record<string, any> | null): boolean {
  if (!entityId.startsWith('binary_sensor.')) return false;
  return DOOR_DEVICE_CLASSES.has(lower(attributes?.device_class));
}

export function classifySensor(entityId: string, deviceClass: unknown): SensorCategory {
  const deviceClassKey = lower(deviceClass);
  if (deviceClassKey && DEVICE_CLASS_CATEGORY[deviceClassKey]) {
    return DEVICE_CLASS_CATEGORY[deviceClassKey] as SensorCategory;
  }
  if (entityId.startsWith('binary_sensor.') && entityId.includes('motion')) {
    return 'motion_occupancy';
  }
  return 'other';
}

function areaNameMap(areas: any[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const area of areas || []) {
    const id = asString(area?.area_id) || asString(area?.id);
    const name = asString(area?.name);
    if (id && name) map.set(id, name);
  }
  return map;
}

function identifiersContain(identifiers: any, domain: string): boolean {
  if (!Array.isArray(identifiers)) return false;
  return identifiers.some((entry: any) => Array.isArray(entry) && entry[0] === domain);
}

function pickIntegration(deviceEntities: any[], rawDevice: any): string {
  const counts = new Map<string, number>();
  for (const entity of deviceEntities) {
    const platform = asString(entity?.platform);
    if (!platform) continue;
    counts.set(platform, (counts.get(platform) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [platform, count] of counts) {
    if (count > bestCount) {
      best = platform;
      bestCount = count;
    }
  }
  if (best) return best;
  if (Array.isArray(rawDevice?.identifiers)) {
    for (const entry of rawDevice.identifiers) {
      if (Array.isArray(entry) && typeof entry[0] === 'string') return entry[0];
    }
  }
  return '';
}

function displayDeviceName(rawDevice: any): string {
  const name = asString(rawDevice?.name_by_user) || asString(rawDevice?.name) || asString(rawDevice?.model);
  return (name || asString(rawDevice?.id)).trim();
}

export function buildHaInventory(
  statesInput: any[],
  registry: HaRegistrySnapshot,
): HaInventory {
  const states = Array.isArray(statesInput) ? statesInput : [];
  const registryDevices = Array.isArray(registry?.devices) ? registry.devices : [];
  const registryEntities = Array.isArray(registry?.entities) ? registry.entities : [];
  const areas = Array.isArray(registry?.areas) ? registry.areas : [];

  const areaById = areaNameMap(areas);
  const stateById = new Map<string, any>();
  for (const state of states) {
    if (state && typeof state.entity_id === 'string') stateById.set(state.entity_id, state);
  }

  // Battery discovery runs from the same states and registry snapshot so every
  // battery entry maps to the same physical device as the rest of inventory.
  const batteryResult = buildBatteryDevices(states, registry);

  const entitiesByDevice = new Map<string, any[]>();
  for (const entity of registryEntities) {
    const deviceId = asString(entity?.device_id);
    if (!deviceId) continue;
    const list = entitiesByDevice.get(deviceId);
    if (list) list.push(entity);
    else entitiesByDevice.set(deviceId, [entity]);
  }

  const deviceById = new Map<string, any>();
  for (const device of registryDevices) {
    const id = asString(device?.id);
    if (id) deviceById.set(id, device);
  }

  // A Zigbee coordinator is the parent device that other ZHA devices point to.
  // It may also be identified by its coordinator model/name.
  const parentDeviceIds = new Set<string>();
  for (const device of registryDevices) {
    const via = asString(device?.via_device_id);
    if (via) parentDeviceIds.add(via);
  }
  const coordinatorIds = new Set<string>();
  for (const device of registryDevices) {
    const id = asString(device?.id);
    if (!id) continue;
    const linkedEntities = entitiesByDevice.get(id) || [];
    const isZha =
      linkedEntities.some((entity) => asString(entity?.platform) === 'zha') ||
      identifiersContain(device?.identifiers, 'zha');
    if (!isZha) continue;
    const label = `${asString(device?.name)} ${asString(device?.model)}`.toLowerCase();
    if (parentDeviceIds.has(id) || label.includes('coordinator')) coordinatorIds.add(id);
  }

  const registryByEntity = new Map<string, any>();
  for (const entity of registryEntities) {
    const entityId = asString(entity?.entity_id);
    if (entityId) registryByEntity.set(entityId, entity);
  }

  // Device-level battery, signal and LQI readings come from associated sensor entities.
  const readingsByDevice = new Map<
    string,
    { battery: SensorReading | null; signal: SensorReading | null; lqi: SensorReading | null }
  >();
  for (const state of states) {
    const entityId = asString(state?.entity_id);
    if (!entityId.startsWith('sensor.')) continue;
    const reg = registryByEntity.get(entityId);
    const deviceId = asString(reg?.device_id);
    if (!deviceId || coordinatorIds.has(deviceId)) continue;
    const attributes = state.attributes || {};
    const deviceClass = lower(attributes.device_class) || registryDeviceClass(reg);
    const unit = asString(attributes.unit_of_measurement);
    const value = asString(state.state);
    const reading: SensorReading = {
      value,
      numeric: toNumeric(value),
      unit,
      entityId,
    };
    const current =
      readingsByDevice.get(deviceId) || { battery: null, signal: null, lqi: null };
    if (deviceClass === 'battery' && !current.battery) {
      current.battery = reading;
    } else if (
      !current.lqi &&
      (unit.toLowerCase() === 'lqi' || /_lqi(?:_\d+)?$/.test(entityId))
    ) {
      current.lqi = reading;
    } else if (
      !current.signal &&
      (deviceClass === 'signal_strength' ||
        unit.toLowerCase() === 'dbm' ||
        /_rssi(?:_\d+)?$/.test(entityId))
    ) {
      current.signal = reading;
    }
    readingsByDevice.set(deviceId, current);
  }

  function resolveRoom(reg: any, device: any, state: any): { room: string; areaId: string | null } {
    const entityAreaId = asString(reg?.area_id);
    const deviceAreaId = asString(device?.area_id);
    const areaId = entityAreaId || deviceAreaId;
    const mapped = areaId ? areaById.get(areaId) : undefined;
    const attributeRoom = asString(state?.attributes?.room);
    return {
      room: mapped || attributeRoom || '',
      areaId: areaId || null,
    };
  }

  function buildDeviceEntity(
    entityId: string,
    state: any,
    reg: any,
    device: any,
    roomInfo: { room: string; areaId: string | null },
  ): DeviceEntityItem {
    const domain = entityId.split('.')[0] || '';
    const attributes = state?.attributes || {};
    const deviceClassRaw = lower(attributes.device_class) || registryDeviceClass(reg);
    const deviceClass = deviceClassRaw || null;
    const unit = asString(attributes.unit_of_measurement) || null;
    const stateValue = state && typeof state.state === 'string' ? state.state : null;
    const disabled = isDisabledEntity(reg);
    const availability = stateAvailability(stateValue, disabled);
    const isSensorDomain = domain === 'sensor' || domain === 'binary_sensor';
    const friendly = asString(attributes.friendly_name);
    const registryName = asString(reg?.name) || asString(reg?.original_name);
    const name = friendly || registryName || entityId;
    void roomInfo;
    return {
      entityId,
      name,
      domain,
      state: stateValue,
      deviceClass,
      unit,
      category:
        isSensorDomain && (deviceClass || domain === 'binary_sensor')
          ? classifySensor(entityId, deviceClass)
          : null,
      availability,
      available: availability === 'available',
      disabled,
      hidden: Boolean(reg?.hidden_by),
      lastChanged: asString(state?.last_changed) || null,
      lastUpdated: asString(state?.last_updated) || null,
    };
  }

  const devices: DeviceInventoryItem[] = [];
  for (const rawDevice of registryDevices) {
    const id = asString(rawDevice?.id);
    if (!id) continue;
    const linkedEntities = entitiesByDevice.get(id) || [];
    const deviceName = displayDeviceName(rawDevice);

    const entityItems: DeviceEntityItem[] = [];
    for (const reg of linkedEntities) {
      const entityId = asString(reg?.entity_id);
      if (!entityId) continue;
      const state = stateById.get(entityId);
      const roomInfo = resolveRoom(reg, rawDevice, state);
      entityItems.push(buildDeviceEntity(entityId, state, reg, rawDevice, roomInfo));
    }
    entityItems.sort((a, b) => a.name.localeCompare(b.name));

    const disabled = Boolean(rawDevice?.disabled_by);
    let availability: InventoryAvailability;
    if (disabled) {
      availability = 'disabled';
    } else {
      const withState = entityItems.filter((entity) => entity.state !== null);
      if (withState.length === 0) {
        availability = 'unknown';
      } else {
        const availableCount = withState.filter((entity) => entity.availability === 'available').length;
        const unavailableCount = withState.filter((entity) => entity.availability === 'unavailable').length;
        if (availableCount > 0) availability = 'available';
        else if (unavailableCount > 0) availability = 'unavailable';
        else availability = 'unknown';
      }
    }

    let lastUpdated: string | null = null;
    let firstEntityAreaId: string | null = null;
    for (const reg of linkedEntities) {
      const entityId = asString(reg?.entity_id);
      if (!entityId) continue;
      const state = stateById.get(entityId);
      lastUpdated = latestString(
        lastUpdated,
        asString(state?.last_updated) || asString(state?.last_changed) || null,
      );
      if (!firstEntityAreaId) firstEntityAreaId = asString(reg?.area_id) || null;
    }

    const deviceAreaId = asString(rawDevice?.area_id) || firstEntityAreaId;
    const room = deviceAreaId ? areaById.get(deviceAreaId) || '' : '';

    devices.push({
      id,
      name: deviceName,
      manufacturer: asString(rawDevice?.manufacturer),
      model: asString(rawDevice?.model),
      modelId: asString(rawDevice?.model_id),
      integration: pickIntegration(linkedEntities, rawDevice),
      room,
      areaId: deviceAreaId || null,
      availability,
      available: availability === 'available',
      unavailable: availability === 'unavailable',
      disabled,
      isCoordinator: coordinatorIds.has(id),
      entryType: asString(rawDevice?.entry_type),
      firmware: asString(rawDevice?.sw_version),
      hardware: asString(rawDevice?.hw_version),
      serialNumber: asString(rawDevice?.serial_number),
      lastUpdated,
      entityCount: entityItems.length,
      sensorCount: entityItems.filter(
        (entity) => entity.domain === 'sensor' || entity.domain === 'binary_sensor',
      ).length,
      battery: batteryResult.byDeviceId.get(id) || null,
      entities: entityItems,
    });
  }
  devices.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const sensors: SensorInventoryItem[] = [];
  let coordinatorSensorEntitiesExcluded = 0;

  function buildSensorRecord(entityId: string, state: any, reg: any): SensorInventoryItem | null {
    const domain = entityId.split('.')[0];
    if (domain !== 'sensor' && domain !== 'binary_sensor') return null;
    const deviceId = asString(reg?.device_id) || null;
    const rawDevice = deviceId ? deviceById.get(deviceId) : null;
    if (deviceId && coordinatorIds.has(deviceId)) {
      coordinatorSensorEntitiesExcluded += 1;
      return null;
    }

    const attributes = state?.attributes || {};
    const disabled = isDisabledEntity(reg);
    const stateValue = state && typeof state.state === 'string' ? state.state : null;
    const availability = stateAvailability(stateValue, disabled);
    const deviceClassRaw = lower(attributes.device_class) || registryDeviceClass(reg);
    const deviceClass = deviceClassRaw || null;
    const unit = asString(attributes.unit_of_measurement) || null;
    const category = classifySensor(entityId, deviceClass);
    const roomInfo = resolveRoom(reg, rawDevice, state);
    const deviceName = rawDevice ? displayDeviceName(rawDevice) : '';
    const friendly = asString(attributes.friendly_name);
    const registryName = asString(reg?.name);
    const originalName = asString(reg?.original_name);
    const name =
      friendly ||
      registryName ||
      (originalName && deviceName ? `${deviceName} ${originalName}` : originalName || entityId);
    const lastChanged = asString(state?.last_changed) || null;
    const lastUpdated = asString(state?.last_updated) || null;
    const lastDetected =
      asString(attributes.last_motion_detected) ||
      (isMotionEntity(entityId, attributes) && stateValue === 'on' ? lastChanged : null);
    const readings = deviceId ? readingsByDevice.get(deviceId) : undefined;
    const batteryInfo = deviceId ? batteryResult.byDeviceId.get(deviceId) || null : null;
    const primaryBatteryReading: SensorReading | null =
      batteryInfo?.batteryEntityId
        ? {
            value: batteryInfo.rawPercentage ?? '',
            numeric: batteryInfo.percentage,
            unit: '%',
            entityId: batteryInfo.batteryEntityId,
          }
        : null;

    return {
      entityId,
      name,
      domain,
      state: stateValue,
      deviceClass,
      unit,
      category,
      categoryLabel: SENSOR_CATEGORY_LABELS[category],
      availability,
      available: availability === 'available',
      unavailable: availability === 'unavailable',
      disabled,
      hidden: Boolean(reg?.hidden_by),
      disabledBy: asString(reg?.disabled_by) || null,
      hiddenBy: asString(reg?.hidden_by) || null,
      entityCategory: asString(reg?.entity_category) || null,
      platform: asString(reg?.platform),
      deviceId,
      deviceName,
      manufacturer: asString(rawDevice?.manufacturer),
      model: asString(rawDevice?.model),
      room: roomInfo.room,
      areaId: roomInfo.areaId,
      lastChanged,
      lastUpdated,
      lastDetected,
      battery: primaryBatteryReading || readings?.battery || null,
      batteryStatus: batteryInfo?.status ?? null,
      batteryInfoType: batteryInfo?.infoType ?? null,
      batteryVoltage: batteryInfo?.voltage ?? null,
      lowBatteryIndicator: batteryInfo?.lowBatteryIndicator ?? null,
      signal: readings?.signal || null,
      lqi: readings?.lqi || null,
    };
  }

  const seenSensorIds = new Set<string>();
  // Active states first (the normal sensor view).
  for (const state of states) {
    const entityId = asString(state?.entity_id);
    if (!entityId) continue;
    const domain = entityId.split('.')[0];
    if (domain !== 'sensor' && domain !== 'binary_sensor') continue;
    seenSensorIds.add(entityId);
    const record = buildSensorRecord(entityId, state, registryByEntity.get(entityId));
    if (record) sensors.push(record);
  }
  // Registry entries that have no state (normally disabled entities).
  for (const reg of registryEntities) {
    const entityId = asString(reg?.entity_id);
    if (!entityId || seenSensorIds.has(entityId)) continue;
    const domain = entityId.split('.')[0];
    if (domain !== 'sensor' && domain !== 'binary_sensor') continue;
    seenSensorIds.add(entityId);
    const record = buildSensorRecord(entityId, null, reg);
    if (record) sensors.push(record);
  }

  sensors.sort((a, b) => {
    if (a.disabled !== b.disabled) return a.disabled ? 1 : -1;
    const categoryDelta =
      SENSOR_CATEGORY_ORDER.indexOf(a.category) - SENSOR_CATEGORY_ORDER.indexOf(b.category);
    if (categoryDelta !== 0) return categoryDelta;
    const roomDelta = (a.room || '~').localeCompare(b.room || '~', undefined, { sensitivity: 'base' });
    if (roomDelta !== 0) return roomDelta;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  const byCategory = emptyCategoryCounts();
  const byCategoryAll = emptyCategoryCounts();
  let activeSensors = 0;
  let availableSensors = 0;
  let unavailableSensors = 0;
  let unknownSensors = 0;
  let disabledSensors = 0;
  let hiddenSensors = 0;
  let sensorEntities = 0;
  let binarySensorEntities = 0;

  for (const sensor of sensors) {
    byCategoryAll[sensor.category] += 1;
    if (sensor.disabled) {
      disabledSensors += 1;
      continue;
    }
    activeSensors += 1;
    byCategory[sensor.category] += 1;
    if (sensor.availability === 'unavailable') unavailableSensors += 1;
    else if (sensor.availability === 'unknown') unknownSensors += 1;
    else if (sensor.availability === 'available') availableSensors += 1;
    if (sensor.hidden) hiddenSensors += 1;
    if (sensor.domain === 'sensor') sensorEntities += 1;
    else binarySensorEntities += 1;
  }

  const counts: InventoryCounts = {
    haStates: states.length,
    haSensorStates: states.filter((state) => asString(state?.entity_id).startsWith('sensor.')).length,
    haBinarySensorStates: states.filter((state) => asString(state?.entity_id).startsWith('binary_sensor.')).length,
    registryEntities: registryEntities.length,
    devices: devices.length,
    availableDevices: devices.filter((device) => device.availability === 'available').length,
    unavailableDevices: devices.filter((device) => device.availability === 'unavailable').length,
    coordinators: coordinatorIds.size,
    totalSensors: sensors.length,
    activeSensors,
    availableSensors,
    unavailableSensors,
    unknownSensors,
    disabledSensors,
    hiddenSensors,
    sensorEntities,
    binarySensorEntities,
    coordinatorSensorEntitiesExcluded,
    byCategory,
    byCategoryAll,
  };

  return {
    generatedAt: new Date().toISOString(),
    sensors,
    devices,
    counts,
    batteryDevices: batteryResult.devices,
    batterySummary: batteryResult.summary,
    batteryThresholds: batteryResult.summary.thresholds,
  };
}

export interface LegacyMotionSensor {
  id: string;
  name: string;
  room: string;
  motionDetected: boolean;
  unavailable: boolean;
  lastDetected: string | null;
  lastUpdate: string | null;
  availability: InventoryAvailability;
  hidden: boolean;
  deviceClass: string | null;
  deviceId: string | null;
  deviceName: string;
  battery: SensorReading | null;
  signal: SensorReading | null;
  lqi: SensorReading | null;
  lastChanged: string | null;
  lastUpdated: string | null;
}

export function motionSensorsFromInventory(inventory: HaInventory): LegacyMotionSensor[] {
  return inventory.sensors
    .filter(
      (sensor) =>
        sensor.domain === 'binary_sensor' &&
        sensor.category === 'motion_occupancy' &&
        !sensor.disabled,
    )
    .map((sensor) => ({
      id: sensor.entityId,
      name: sensor.name,
      room: sensor.room,
      motionDetected: sensor.state === 'on',
      unavailable: sensor.availability !== 'available',
      lastDetected: sensor.lastDetected,
      lastUpdate: sensor.lastChanged || sensor.lastUpdated,
      availability: sensor.availability,
      hidden: sensor.hidden,
      deviceClass: sensor.deviceClass,
      deviceId: sensor.deviceId,
      deviceName: sensor.deviceName,
      battery: sensor.battery,
      signal: sensor.signal,
      lqi: sensor.lqi,
      lastChanged: sensor.lastChanged,
      lastUpdated: sensor.lastUpdated,
    }));
}

export function emptyRegistrySnapshot(): HaRegistrySnapshot {
  return { devices: [], entities: [], areas: [] };
}

