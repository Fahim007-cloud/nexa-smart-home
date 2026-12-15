export interface HomeAssistantStatus {
  connected: boolean;
  lastUpdate: string;
  error?: string;
}

export interface LightState {
  id: string;
  name: string;
  room: string;
  state: 'on' | 'off';
  brightness?: number;
  color?: string;
}

export interface MotionSensorState {
  id: string;
  name: string;
  room: string;
  motionDetected: boolean;
  lastMotion?: string;
}

export interface Room {
  id: string;
  name: string;
  devices: string[];
}

export const homeAssistantStatus: HomeAssistantStatus = {
  connected: true,
  lastUpdate: 'Just now',
};

export const lights: LightState[] = [
  { id: 'light_1', name: 'Living Room Ceiling', room: 'Living Room', state: 'on', brightness: 80 },
  { id: 'light_2', name: 'Kitchen Pendant', room: 'Kitchen', state: 'off' },
  { id: 'light_3', name: 'Bedroom Lamp', room: 'Bedroom', state: 'on', brightness: 50 },
  { id: 'light_4', name: 'Bathroom Light', room: 'Bathroom', state: 'on', brightness: 100 },
  { id: 'light_5', name: 'Hallway Light', room: 'Hallway', state: 'off' },
  { id: 'light_6', name: 'Patio Light', room: 'Outdoor', state: 'on', brightness: 30, color: '#ffa500' },
];

export const motionSensors: MotionSensorState[] = [
  { id: 'sensor_1', name: 'Living Room Motion', room: 'Living Room', motionDetected: true, lastMotion: '2 min ago' },
  { id: 'sensor_2', name: 'Kitchen Motion', room: 'Kitchen', motionDetected: false, lastMotion: '15 min ago' },
  { id: 'sensor_3', name: 'Front Door Motion', room: 'Entrance', motionDetected: true, lastMotion: '5 min ago' },
  { id: 'sensor_4', name: 'Bedroom Motion', room: 'Bedroom', motionDetected: false, lastMotion: '30 min ago' },
  { id: 'sensor_5', name: 'Garage Motion', room: 'Garage', motionDetected: true, lastMotion: '10 min ago' },
];

export const rooms: Room[] = [
  { id: 'room_1', name: 'Living Room', devices: ['light_1', 'sensor_1'] },
  { id: 'room_2', name: 'Kitchen', devices: ['light_2', 'sensor_2'] },
  { id: 'room_3', name: 'Bedroom', devices: ['light_3', 'sensor_4'] },
  { id: 'room_4', name: 'Bathroom', devices: ['light_4'] },
  { id: 'room_5', name: 'Hallway', devices: ['light_5', 'sensor_1'] },
  { id: 'room_6', name: 'Outdoor', devices: ['light_6', 'sensor_5'] },
];