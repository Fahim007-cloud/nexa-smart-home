import type {
  BatteryInfoType,
  BatteryStatus,
  BatteryVoltage,
  LowBatteryIndicator,
} from './batteryMonitor.js';
import type { InventoryAvailability, SensorCategory } from './haInventory.js';

export type ActivityRange = 'today' | '7d' | '30d';
export type ActivityKind = 'motion' | 'door_window';
export type ActivityDeviceCurrentState = 'active' | 'inactive' | 'unavailable' | 'unknown';

export interface ActivitySensorStat {
  entityId: string;
  name: string;
  deviceId: string | null;
  deviceName: string;
  room: string;
  areaId: string | null;
  category: SensorCategory;
  deviceClass: string | null;
  kind: ActivityKind;
  unit: string | null;
  platform: string;
  availability: InventoryAvailability;
  available: boolean;
  currentState: string | null;
  lastChanged: string | null;
  detectionCount: number;
  lastDetectedAt: string | null;
  batteryPercentage: number | null;
  batteryStatus: BatteryStatus | null;
  batteryInfoType: BatteryInfoType | null;
  batteryEntityId: string | null;
  batteryVoltage: BatteryVoltage | null;
  lowBatteryIndicator: LowBatteryIndicator | null;
}

export interface ActivityDeviceStat {
  deviceId: string;
  deviceName: string;
  room: string;
  areaId: string | null;
  integration: string;
  availability: InventoryAvailability;
  currentState: ActivityDeviceCurrentState;
  detectionCount: number;
  lastDetectedAt: string | null;
  sensors: ActivitySensorStat[];
  batteryPercentage: number | null;
  batteryStatus: BatteryStatus | null;
  batteryInfoType: BatteryInfoType | null;
  batteryEntityId: string | null;
  batteryVoltage: BatteryVoltage | null;
  lowBatteryIndicator: LowBatteryIndicator | null;
  batteryLastUpdated: string | null;
}

export interface ActivitySummary {
  motionDetections: number;
  doorWindowOpenings: number;
  activeDevices: number;
  devicesTracked: number;
  motionSensorsTracked: number;
  doorWindowSensorsTracked: number;
}

export interface ActivityReport {
  range: ActivityRange;
  available: boolean;
  message?: string;
  summary: ActivitySummary | null;
  motionSensors: ActivitySensorStat[];
  doorWindowSensors: ActivitySensorStat[];
  devices: ActivityDeviceStat[];
}
