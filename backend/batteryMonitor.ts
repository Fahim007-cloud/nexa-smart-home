// Battery discovery, classification and alert reconciliation.
// Only real Home Assistant values are used. Percentages are never estimated
// from voltage, and mains voltage sensors are not treated as battery data.

export type BatteryAvailability = 'available' | 'unavailable' | 'unknown' | 'disabled';
export type BatteryStatus = 'good' | 'medium' | 'low' | 'critical' | 'unavailable';
export type BatteryInfoType = 'percentage' | 'voltage_only' | 'low_battery_indicator' | 'unavailable';
export type BatteryAlertLevel = 'low' | 'critical';
export type BatteryAlertEventType = 'battery_low' | 'battery_critical' | 'battery_recovered';

export interface BatteryThresholds {
  goodMin: number;
  mediumMin: number;
  lowMin: number;
}

export const DEFAULT_BATTERY_THRESHOLDS: BatteryThresholds = {
  goodMin: 70,
  mediumMin: 30,
  lowMin: 10,
};

function readThresholdEnv(name: string, fallback: number): number {
  const raw = (process.env[name] || '').trim();
  if (!raw) return fallback;
  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) return fallback;
  return numeric;
}

// Defaults: 70-100 Good, 30-69 Medium, 10-29 Low, 0-9 Critical.
// Override with BATTERY_GOOD_MIN, BATTERY_MEDIUM_MIN and BATTERY_LOW_MIN.
export function getBatteryThresholds(): BatteryThresholds {
  const goodMin = readThresholdEnv('BATTERY_GOOD_MIN', DEFAULT_BATTERY_THRESHOLDS.goodMin);
  const mediumMin = readThresholdEnv('BATTERY_MEDIUM_MIN', DEFAULT_BATTERY_THRESHOLDS.mediumMin);
  const lowMin = readThresholdEnv('BATTERY_LOW_MIN', DEFAULT_BATTERY_THRESHOLDS.lowMin);
  if (!(goodMin > mediumMin && mediumMin > lowMin)) {
    return { ...DEFAULT_BATTERY_THRESHOLDS };
  }
  return { goodMin, mediumMin, lowMin };
}

export function classifyBatteryPercentage(
  percentage: number,
  thresholds: BatteryThresholds = getBatteryThresholds(),
): BatteryStatus {
  if (!Number.isFinite(percentage)) return 'unavailable';
  if (percentage >= thresholds.goodMin) return 'good';
  if (percentage >= thresholds.mediumMin) return 'medium';
  if (percentage >= thresholds.lowMin) return 'low';
  return 'critical';
}

export interface BatteryVoltage {
  value: number;
  unit: string;
  entityId: string | null;
  source: 'entity' | 'attribute';
  attributeName: string | null;
  lastUpdated: string | null;
}

export interface LowBatteryIndicator {
  entityId: string;
  state: string;
  active: boolean;
  availability: BatteryAvailability;
  source: 'entity' | 'attribute';
  lastUpdated: string | null;
}

export interface BatteryDeviceInfo {
  status: BatteryStatus;
  infoType: BatteryInfoType;
  percentage: number | null;
  rawPercentage: string | null;
  hasBatteryPercentage: boolean;
  batteryEntityId: string | null;
  batteryEntityName: string | null;
  batteryEntityAvailability: BatteryAvailability | null;
  batteryEntityDisabled: boolean;
  voltageEntityId: string | null;
  voltage: BatteryVoltage | null;
  lowBatteryIndicator: LowBatteryIndicator | null;
  lastUpdated: string | null;
}

export interface BatteryDeviceItem extends BatteryDeviceInfo {
  deviceId: string;
  deviceName: string;
  room: string;
  areaId: string | null;
  manufacturer: string;
  model: string;
  integration: string;
  firmware: string;
  deviceAvailability: BatteryAvailability;
  isCoordinator: boolean;
}

export interface BatterySummary {
  totalBatteryPowered: number;
  withPercentageEntity: number;
  withPercentageValue: number;
  voltageOnly: number;
  withLowBatteryIndicator: number;
  unavailableBatteryInfo: number;
  withoutBatteryInfo: number;
  good: number;
  medium: number;
  low: number;
  critical: number;
  unavailable: number;
  thresholds: BatteryThresholds;
}

export interface BatteryAlertState {
  level: BatteryAlertLevel;
  percentage: number | null;
  since: string;
  lastUpdated: string | null;
  deviceName: string;
  room: string;
  entityId: string;
}

export interface BatteryAlertChange {
  type: BatteryAlertEventType;
  previousLevel: BatteryAlertLevel | null;
  device: BatteryDeviceItem;
}

interface RawBatteryPercentageCandidate {
  entityId: string;
  name: string;
  state: any;
  reg: any;
  availability: BatteryAvailability;
  percentage: number | null;
  rawState: string | null;
  lastUpdated: string | null;
}

interface BatteryBuildResult {
  devices: BatteryDeviceItem[];
  byDeviceId: Map<string, BatteryDeviceInfo>;
  summary: BatterySummary;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function lower(value: unknown): string {
  return asString(value).trim().toLowerCase();
}

function toNumeric(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? numeric : null;
}

function stateAvailability(state: any, disabled: boolean): BatteryAvailability {
  if (disabled) return 'disabled';
  if (!state || typeof state.state !== 'string') return 'unavailable';
  if (state.state === 'unavailable') return 'unavailable';
  if (state.state === 'unknown') return 'unknown';
  return 'available';
}

function latestTimestamp(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

function stateTimestamp(state: any): string | null {
  if (!state) return null;
  return asString(state.last_updated) || asString(state.last_changed) || null;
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

function displayDeviceName(rawDevice: any): string {
  const name =
    asString(rawDevice?.name_by_user) ||
    asString(rawDevice?.name) ||
    asString(rawDevice?.model) ||
    asString(rawDevice?.id);
  return name.trim();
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

function looksLikeBatteryHaystack(entityId: string, attributes: any): string {
  return `${entityId} ${asString(attributes?.friendly_name)}`.toLowerCase();
}

function isBatteryPercentageState(entityId: string, state: any): boolean {
  if (!entityId.startsWith('sensor.') || !state) return false;
  const attributes = state.attributes || {};
  const deviceClass = lower(attributes.device_class);
  const unitRaw = asString(attributes.unit_of_measurement).trim();
  const unit = unitRaw.toLowerCase();
  const haystack = looksLikeBatteryHaystack(entityId, attributes);
  if (deviceClass === 'battery') {
    // A voltage unit is not a percentage. Keep it for the voltage detector.
    if (unit === 'v' || unit === 'mv' || unit === 'volt' || unit === 'millivolt') return false;
    if (unit === '' || unit === '%' || unit === 'percent') return true;
    return false;
  }
  if (unit === '%' && /battery|batt|charge/.test(haystack)) {
    // Generic percentage entities without the battery device class are only
    // accepted when their own ID or friendly name clearly says battery.
    return true;
  }
  return false;
}

function isDisabledBatteryPercentageRegistryEntity(reg: any): boolean {
  if (!reg || !asString(reg.entity_id).startsWith('sensor.')) return false;
  if (!reg.disabled_by && !reg.hidden_by) return false;
  const entityId = asString(reg.entity_id).toLowerCase();
  if (
    /(car_battery|battery_health|battery_temperature|battery_power|battery_cycle|battery_state)/.test(
      entityId,
    )
  ) {
    return false;
  }
  return /_battery(?:_level)?$/.test(entityId);
}

function isBatteryVoltageState(entityId: string, state: any): boolean {
  if (!entityId.startsWith('sensor.') || !state) return false;
  const attributes = state.attributes || {};
  const deviceClass = lower(attributes.device_class);
  const unitRaw = asString(attributes.unit_of_measurement).trim();
  const unit = unitRaw.toLowerCase();
  const haystack = looksLikeBatteryHaystack(entityId, attributes);
  const isVoltage = deviceClass === 'voltage' || unit === 'v' || unit === 'mv' || unit === 'volt';
  if (!isVoltage) return false;
  const hasBatteryContext = /battery|batt/.test(haystack);
  return hasBatteryContext;
}

function isLowBatteryBinaryState(entityId: string, state: any): boolean {
  if (!entityId.startsWith('binary_sensor.') || !state) return false;
  const attributes = state.attributes || {};
  const deviceClass = lower(attributes.device_class);
  const haystack = looksLikeBatteryHaystack(entityId, attributes);
  if (deviceClass === 'battery' || deviceClass === 'low_battery') return true;
  return /low[_ ]?battery|battery[_ ]?low/.test(haystack);
}

function attributeVoltage(state: any): { value: number; lastUpdated: string | null } | null {
  const attributes = state?.attributes || {};
  const raw = attributes.battery_voltage;
  const numeric = toNumeric(raw);
  if (numeric === null) return null;
  return { value: numeric, lastUpdated: stateTimestamp(state) };
}

function attributeLowBattery(state: any): boolean | null {
  const attributes = state?.attributes || {};
  if (typeof attributes.low_battery === 'boolean') return attributes.low_battery;
  if (typeof attributes.battery_low === 'boolean') return attributes.battery_low;
  return null;
}

function choosePrimaryPercentage(
  candidates: RawBatteryPercentageCandidate[],
): RawBatteryPercentageCandidate | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => a.entityId.localeCompare(b.entityId));
  const withValue = sorted.find(
    (candidate) => candidate.availability === 'available' && candidate.percentage !== null,
  );
  if (withValue) return withValue;
  const notDisabled = sorted.find((candidate) => !candidate.reg?.disabled_by);
  return notDisabled || sorted[0] || null;
}

function deviceAvailabilityFor(
  rawDevice: any,
  deviceEntities: any[],
  stateById: Map<string, any>,
): BatteryAvailability {
  if (rawDevice?.disabled_by) return 'disabled';
  const states = deviceEntities
    .map((entity) => stateById.get(asString(entity?.entity_id)))
    .filter((state) => state && typeof state.state === 'string');
  if (states.length === 0) return 'unknown';
  if (states.some((state) => state.state !== 'unavailable' && state.state !== 'unknown')) {
    return 'available';
  }
  if (states.some((state) => state.state === 'unavailable')) return 'unavailable';
  return 'unknown';
}

export function buildBatteryDevices(statesInput: any[], registry: any): BatteryBuildResult {
  const states = Array.isArray(statesInput) ? statesInput : [];
  const registryDevices = Array.isArray(registry?.devices) ? registry.devices : [];
  const registryEntities = Array.isArray(registry?.entities) ? registry.entities : [];
  const areas = Array.isArray(registry?.areas) ? registry.areas : [];
  const thresholds = getBatteryThresholds();

  const areaById = areaNameMap(areas);
  const stateById = new Map<string, any>();
  for (const state of states) {
    const entityId = asString(state?.entity_id);
    if (entityId) stateById.set(entityId, state);
  }
  const registryByEntity = new Map<string, any>();
  for (const entity of registryEntities) {
    const entityId = asString(entity?.entity_id);
    if (entityId) registryByEntity.set(entityId, entity);
  }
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

  function resolveRoom(reg: any, device: any, state: any): { room: string; areaId: string | null } {
    const areaId = asString(reg?.area_id) || asString(device?.area_id);
    const mapped = areaId ? areaById.get(areaId) : undefined;
    const attributeRoom = asString(state?.attributes?.room);
    return { room: mapped || attributeRoom || '', areaId: areaId || null };
  }

  function buildForDevice(
    deviceId: string,
    rawDevice: any,
    linkedEntities: any[],
  ): BatteryDeviceItem | null {
    const percentageCandidates: RawBatteryPercentageCandidate[] = [];
    const seenPercentageIds = new Set<string>();

    for (const reg of linkedEntities) {
      const entityId = asString(reg?.entity_id);
      if (!entityId) continue;
      const state = stateById.get(entityId);
      if (state && isBatteryPercentageState(entityId, state)) {
        const disabled = Boolean(reg?.disabled_by);
        const availability = stateAvailability(state, disabled);
        const numeric = toNumeric(state.state);
        const percentage =
          availability === 'available' && numeric !== null && numeric >= 0 && numeric <= 100
            ? numeric
            : null;
        const attributes = state.attributes || {};
        const name =
          asString(attributes.friendly_name) ||
          asString(reg?.name) ||
          asString(reg?.original_name) ||
          entityId;
        percentageCandidates.push({
          entityId,
          name,
          state,
          reg,
          availability,
          percentage,
          rawState: typeof state.state === 'string' ? state.state : null,
          lastUpdated: stateTimestamp(state),
        });
        seenPercentageIds.add(entityId);
      } else if (!state && isDisabledBatteryPercentageRegistryEntity(reg)) {
        if (!seenPercentageIds.has(entityId)) {
          percentageCandidates.push({
            entityId,
            name: asString(reg?.name) || asString(reg?.original_name) || entityId,
            state: null,
            reg,
            availability: 'disabled',
            percentage: null,
            rawState: null,
            lastUpdated: null,
          });
          seenPercentageIds.add(entityId);
        }
      }
    }

    const primaryCandidate = choosePrimaryPercentage(percentageCandidates);
    const primaryState = primaryCandidate?.state || null;
    const primaryLastUpdated = primaryCandidate?.lastUpdated || null;
    const batteryEntityId = primaryCandidate?.entityId || null;
    const batteryEntityName = primaryCandidate?.name || null;
    const batteryEntityAvailability = primaryCandidate?.availability || null;
    const batteryEntityDisabled = Boolean(primaryCandidate?.reg?.disabled_by);

    // Dedicated battery voltage sensors. Mains voltage sensors (for example a
    // 210 V TS0001 switch) have no battery context and are ignored.
    let voltage: BatteryVoltage | null = null;
    let voltageLastUpdated: string | null = null;
    let voltageEntityId: string | null = null;
    for (const reg of linkedEntities) {
      const entityId = asString(reg?.entity_id);
      if (!entityId) continue;
      const state = stateById.get(entityId);
      if (!state || reg?.disabled_by) continue;
      if (!isBatteryVoltageState(entityId, state)) continue;
      if (!voltageEntityId) voltageEntityId = entityId;
      if (state.state === 'unavailable' || state.state === 'unknown') continue;
      const numeric = toNumeric(state.state);
      if (numeric === null) continue;
      const attributes = state.attributes || {};
      const unit = asString(attributes.unit_of_measurement) || 'V';
      voltage = {
        value: numeric,
        unit,
        entityId,
        source: 'entity',
        attributeName: null,
        lastUpdated: stateTimestamp(state),
      };
      voltageLastUpdated = stateTimestamp(state);
      break;
    }

    // Battery voltage can also be exposed as an attribute on the battery
    // percentage entity itself (ZHA does this for several eWeLink devices).
    const fromAttribute = attributeVoltage(primaryState);
    if (!voltage && fromAttribute) {
      voltage = {
        value: fromAttribute.value,
        unit: 'V',
        entityId: batteryEntityId,
        source: 'attribute',
        attributeName: 'battery_voltage',
        lastUpdated: fromAttribute.lastUpdated,
      };
      voltageLastUpdated = fromAttribute.lastUpdated;
      voltageEntityId = batteryEntityId;
    }

    let lowBatteryIndicator: LowBatteryIndicator | null = null;
    for (const reg of linkedEntities) {
      const entityId = asString(reg?.entity_id);
      if (!entityId) continue;
      const state = stateById.get(entityId);
      if (!state) continue;
      if (!isLowBatteryBinaryState(entityId, state)) continue;
      const disabled = Boolean(reg?.disabled_by);
      const availability = stateAvailability(state, disabled);
      lowBatteryIndicator = {
        entityId,
        state: asString(state.state) || 'unknown',
        active: availability === 'available' && state.state === 'on',
        availability,
        source: 'entity',
        lastUpdated: stateTimestamp(state),
      };
      break;
    }
    if (!lowBatteryIndicator) {
      const attrLow = attributeLowBattery(primaryState);
      if (attrLow !== null) {
        lowBatteryIndicator = {
          entityId: batteryEntityId || deviceId,
          state: attrLow ? 'on' : 'off',
          active: attrLow && primaryCandidate?.availability === 'available',
          availability: primaryCandidate?.availability || 'unavailable',
          source: 'attribute',
          lastUpdated: primaryLastUpdated,
        };
      }
    }

    const hasBatteryPercentage = percentageCandidates.length > 0;
    const percentage =
      primaryCandidate &&
      primaryCandidate.availability === 'available' &&
      primaryCandidate.percentage !== null
        ? primaryCandidate.percentage
        : null;

    const hasBatterySignal = hasBatteryPercentage || voltage !== null || lowBatteryIndicator !== null;
    if (!hasBatterySignal) return null;
    if (deviceId && coordinatorIds.has(deviceId)) return null;

    let status: BatteryStatus;
    if (percentage !== null) {
      status = classifyBatteryPercentage(percentage, thresholds);
    } else if (lowBatteryIndicator?.active) {
      status = 'low';
    } else {
      status = 'unavailable';
    }

    let infoType: BatteryInfoType;
    if (percentage !== null) infoType = 'percentage';
    else if (lowBatteryIndicator?.active) infoType = 'low_battery_indicator';
    else if (voltage !== null) infoType = 'voltage_only';
    else infoType = 'unavailable';

    let lastUpdated = latestTimestamp(primaryLastUpdated, voltageLastUpdated);
    lastUpdated = latestTimestamp(lastUpdated, lowBatteryIndicator?.lastUpdated || null);

    const roomInfo = resolveRoom(primaryCandidate?.reg || null, rawDevice, primaryState);
    const name = displayDeviceName(rawDevice);
    const integration = pickIntegration(linkedEntities, rawDevice);

    return {
      deviceId: deviceId || `entity:${batteryEntityId || ''}`,
      deviceName: name,
      room: roomInfo.room,
      areaId: roomInfo.areaId,
      manufacturer: asString(rawDevice?.manufacturer),
      model: asString(rawDevice?.model),
      integration,
      firmware: asString(rawDevice?.sw_version),
      deviceAvailability: deviceAvailabilityFor(rawDevice, linkedEntities, stateById),
      isCoordinator: Boolean(deviceId && coordinatorIds.has(deviceId)),
      status,
      infoType,
      percentage,
      rawPercentage: primaryCandidate?.rawState ?? null,
      hasBatteryPercentage,
      batteryEntityId,
      batteryEntityName,
      batteryEntityAvailability,
      batteryEntityDisabled,
      voltageEntityId: voltage?.entityId || voltageEntityId || null,
      voltage,
      lowBatteryIndicator,
      lastUpdated,
    };
  }

  const devices: BatteryDeviceItem[] = [];
  const seenDevices = new Set<string>();
  for (const rawDevice of registryDevices) {
    const deviceId = asString(rawDevice?.id);
    if (!deviceId || seenDevices.has(deviceId)) continue;
    const linkedEntities = entitiesByDevice.get(deviceId) || [];
    const item = buildForDevice(deviceId, rawDevice, linkedEntities);
    if (!item) continue;
    seenDevices.add(deviceId);
    devices.push(item);
  }

  // Defensive fallback for battery states without a device registry link.
  // They become separate entries keyed by entity, never duplicates of a device.
  const statesWithBatteryPercentage = states.filter((state) => {
    const entityId = asString(state?.entity_id);
    return entityId && isBatteryPercentageState(entityId, state);
  });
  for (const state of statesWithBatteryPercentage) {
    const entityId = asString(state?.entity_id);
    const reg = registryByEntity.get(entityId);
    const deviceId = asString(reg?.device_id);
    if (deviceId && seenDevices.has(deviceId)) continue;
    if (deviceId && deviceById.has(deviceId)) continue;
    if (seenDevices.has(`entity:${entityId}`)) continue;
    const item = buildForDevice('', null, [{ ...(reg || {}), entity_id: entityId }]);
    if (!item) continue;
    const friendly = asString(state?.attributes?.friendly_name) || entityId;
    seenDevices.add(`entity:${entityId}`);
    devices.push({
      ...item,
      deviceId: `entity:${entityId}`,
      deviceName: friendly,
      room: asString(state?.attributes?.room) || '',
      areaId: null,
      manufacturer: '',
      model: '',
      integration: asString(reg?.platform) || '',
      firmware: '',
      deviceAvailability: stateAvailability(state, Boolean(reg?.disabled_by)),
    });
  }

  const severity: Record<BatteryStatus, number> = {
    critical: 0,
    low: 1,
    medium: 2,
    good: 3,
    unavailable: 4,
  };
  devices.sort((a, b) => {
    const severityDelta = severity[a.status] - severity[b.status];
    if (severityDelta !== 0) return severityDelta;
    if (a.percentage !== null && b.percentage !== null && a.percentage !== b.percentage) {
      return a.percentage - b.percentage;
    }
    if ((a.percentage === null) !== (b.percentage === null)) return a.percentage === null ? 1 : -1;
    const roomDelta = (a.room || '~').localeCompare(b.room || '~', undefined, { sensitivity: 'base' });
    if (roomDelta !== 0) return roomDelta;
    return a.deviceName.localeCompare(b.deviceName, undefined, { sensitivity: 'base' });
  });

  const byDeviceId = new Map<string, BatteryDeviceInfo>();
  for (const device of devices) {
    if (device.deviceId.startsWith('entity:')) continue;
    byDeviceId.set(device.deviceId, {
      status: device.status,
      infoType: device.infoType,
      percentage: device.percentage,
      rawPercentage: device.rawPercentage,
      hasBatteryPercentage: device.hasBatteryPercentage,
      batteryEntityId: device.batteryEntityId,
      batteryEntityName: device.batteryEntityName,
      batteryEntityAvailability: device.batteryEntityAvailability,
      batteryEntityDisabled: device.batteryEntityDisabled,
      voltageEntityId: device.voltageEntityId,
      voltage: device.voltage,
      lowBatteryIndicator: device.lowBatteryIndicator,
      lastUpdated: device.lastUpdated,
    });
  }

  const summary: BatterySummary = {
    totalBatteryPowered: devices.length,
    withPercentageEntity: devices.filter((device) => device.hasBatteryPercentage).length,
    withPercentageValue: devices.filter((device) => device.percentage !== null).length,
    voltageOnly: devices.filter(
      (device) => device.percentage === null && device.voltage !== null && !device.lowBatteryIndicator?.active,
    ).length,
    withLowBatteryIndicator: devices.filter((device) => device.lowBatteryIndicator !== null).length,
    unavailableBatteryInfo: devices.filter((device) => device.status === 'unavailable').length,
    withoutBatteryInfo: Math.max(0, registryDevices.length - devices.length),
    good: devices.filter((device) => device.status === 'good').length,
    medium: devices.filter((device) => device.status === 'medium').length,
    low: devices.filter((device) => device.status === 'low').length,
    critical: devices.filter((device) => device.status === 'critical').length,
    unavailable: devices.filter((device) => device.status === 'unavailable').length,
    thresholds,
  };

  return { devices, byDeviceId, summary };
}

// Reconciles active low/critical alerts against the latest battery inventory.
// Alert notifications are only emitted on a new alert, on escalation from low
// to critical, and on recovery to Medium/Good. An unchanged status band never
// emits a repeated alert. Silent mode seeds the baseline at startup/first load.
export function reconcileBatteryAlerts(
  alertStates: Map<string, BatteryAlertState>,
  devices: BatteryDeviceItem[],
  options: { silent?: boolean } = {},
): BatteryAlertChange[] {
  const silent = options.silent === true;
  const changes: BatteryAlertChange[] = [];
  const now = new Date().toISOString();

  // Drop stale state for devices that are no longer present in the inventory.
  const presentDeviceIds = new Set(devices.map((device) => device.deviceId));
  for (const deviceId of alertStates.keys()) {
    if (!presentDeviceIds.has(deviceId)) alertStates.delete(deviceId);
  }

  for (const device of devices) {
    const existing = alertStates.get(device.deviceId);
    const current = device.status;
    if (current === 'low' || current === 'critical') {
      if (!existing) {
        alertStates.set(device.deviceId, {
          level: current,
          percentage: device.percentage,
          since: now,
          lastUpdated: device.lastUpdated,
          deviceName: device.deviceName,
          room: device.room,
          entityId: device.batteryEntityId || device.lowBatteryIndicator?.entityId || device.deviceId,
        });
        if (!silent) {
          changes.push({
            type: current === 'critical' ? 'battery_critical' : 'battery_low',
            previousLevel: null,
            device,
          });
        }
      } else if (existing.level === 'low' && current === 'critical') {
        existing.level = 'critical';
        existing.percentage = device.percentage;
        existing.lastUpdated = device.lastUpdated;
        existing.deviceName = device.deviceName;
        existing.room = device.room;
        if (!silent) {
          changes.push({ type: 'battery_critical', previousLevel: 'low', device });
        }
      } else {
        // Same alert band, or critical easing into low without full recovery:
        // remember the latest values but do not send another notification.
        existing.percentage = device.percentage;
        existing.lastUpdated = device.lastUpdated;
        existing.deviceName = device.deviceName;
        existing.room = device.room;
      }
    } else if (existing) {
      if (current === 'good' || current === 'medium') {
        alertStates.delete(device.deviceId);
        if (!silent) {
          changes.push({ type: 'battery_recovered', previousLevel: existing.level, device });
        }
      }
      // unavailable/unknown: keep the active alert until a real recovery.
    }
  }

  return changes;
}

export interface BatteryHistoryPoint {
  timestamp: string;
  state: string;
  percentage: number | null;
}

// Parses Home Assistant /api/history/period responses (including
// minimal_response). Only points actually returned by Home Assistant are kept.
// Empty history returns an empty array; no synthetic points are generated.
export function parseBatteryHistoryPoints(payload: unknown): BatteryHistoryPoint[] {
  if (!Array.isArray(payload)) return [];
  const points: BatteryHistoryPoint[] = [];
  for (const series of payload) {
    if (!Array.isArray(series)) continue;
    for (const raw of series) {
      if (!raw || typeof raw !== 'object') continue;
      const point = raw as any;
      const rawTimestamp = point.last_changed ?? point.last_updated ?? point.lc ?? point.lu ?? point.t;
      let timestamp = '';
      if (typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)) {
        timestamp = new Date(rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp).toISOString();
      } else if (typeof rawTimestamp === 'string' && rawTimestamp.trim() !== '') {
        const parsed = new Date(rawTimestamp);
        timestamp = Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
      }
      if (!timestamp) continue;
      const rawState = point.state ?? point.s;
      const state =
        typeof rawState === 'string'
          ? rawState
          : typeof rawState === 'number' && Number.isFinite(rawState)
            ? String(rawState)
            : '';
      if (state === '') continue;
      const numeric = Number(state);
      const percentage =
        Number.isFinite(numeric) && numeric >= 0 && numeric <= 100 ? numeric : null;
      points.push({ timestamp, state, percentage });
    }
  }
  points.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  // Keep the most recent points if a device reports very frequently.
  return points.length > 1000 ? points.slice(points.length - 1000) : points;
}
