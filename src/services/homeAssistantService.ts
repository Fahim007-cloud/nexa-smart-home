import { getBackendUrls } from './apiConfig';
import { authFetch, getAuthToken } from './authService';

export interface LightState {
  id: string;
  name: string;
  room: string;
  state: 'on' | 'off' | 'unavailable' | 'unknown' | string;
  available?: boolean;
  brightness?: number;
  brightnessPct?: number | null;
  color?: string | number[];
  lastChanged?: string | null;
}

export interface MotionSensorState {
  id: string;
  name: string;
  room: string;
  motionDetected: boolean;
  unavailable?: boolean;
  lastDetected?: string | null;
  lastUpdate?: string | null;
}

export interface Room {
  id: string;
  name: string;
  devices: string[];
}

export interface HomeAssistantStatus {
  connected: boolean;
  lastUpdate: string;
  error?: string;
}

export interface HaEntity {
  entity_id: string;
  state: string;
  last_changed?: string;
  last_updated?: string;
  attributes: {
    friendly_name: string;
    room?: string;
    brightness?: number;
    rgb_color?: number[];
    is_motion_detected?: boolean;
    last_motion_detected?: string;
  };
}

export type ActivityType =
  | 'motion_detected'
  | 'motion_cleared'
  | 'light_on'
  | 'light_off'
  | 'device_unavailable'
  | 'device_available'
  | 'system';

export interface ActivityEvent {
  id: string;
  timestamp: string;
  type: ActivityType;
  entityId: string;
  entityName: string;
  room: string;
  state: string;
  description: string;
}

export interface LightTimer {
  id: string;
  lightId: string;
  lightName: string;
  room: string;
  delayMinutes: number;
  isEnabled: boolean;
  triggeredAt?: string;
}

export type AutomationTriggerType =
  | 'motion_detected'
  | 'motion_cleared'
  | 'light_on'
  | 'light_off'
  | 'device_available'
  | 'device_unavailable'
  | 'time'
  | 'sunrise'
  | 'sunset';

export type AutomationConditionType =
  | 'time_range'
  | 'day_of_week'
  | 'light_state'
  | 'motion_state'
  | 'availability'
  | 'sun';

export type AutomationActionType =
  | 'turn_on'
  | 'turn_off'
  | 'toggle'
  | 'set_brightness'
  | 'activate_scene';

export interface AutomationTrigger {
  type: AutomationTriggerType;
  entityId?: string;
  entityName?: string;
  time?: string;
}

export interface AutomationCondition {
  type: AutomationConditionType;
  start?: string;
  end?: string;
  days?: number[];
  entityId?: string;
  entityName?: string;
  state?: string;
}

export interface AutomationAction {
  type: AutomationActionType;
  entityId: string;
  entityName?: string;
  brightness?: number;
}

export type AutomationHistoryEvent =
  | 'started'
  | 'trigger_detected'
  | 'conditions_passed'
  | 'conditions_failed'
  | 'action_executed'
  | 'action_failed'
  | 'automation_enabled'
  | 'automation_disabled'
  | 'manual_execution'
  | 'duplicate_suppressed'
  | 'loop_blocked'
  | 'override_active';

export interface AutomationRule {
  id: string;
  name: string;
  description: string;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  enabled: boolean;
  isEnabled: boolean;
  createdAt: string;
  lastExecuted: string | null;
  lastTriggered: string | null;
  lastResult: 'success' | 'failed' | 'skipped' | null;
  cooldownSeconds: number;
  nextRun: string | null;
  entityId: string;
  entityName: string;
  actionLightId: string;
  actionLightName: string;
}

export interface ManualOverride {
  id: string;
  entityId: string;
  entityName: string;
  automationIds: string[];
  until: string;
  createdAt: string;
}

export interface Schedule {
  id: string;
  name: string;
  lightId: string;
  lightName: string;
  action: 'on' | 'off';
  time: string;
  days: number[];
  enabled: boolean;
  createdAt: string;
  lastRunKey: string | null;
  lastRunAt: string | null;
  nextRun: string | null;
}

export interface AutomationHistoryEntry {
  id: string;
  timestamp: string;
  automationId: string;
  automationName: string;
  event: AutomationHistoryEvent;
  result: 'success' | 'failed' | 'skipped';
  message: string;
}

export interface AiConfig {
  provider: string;
  model: string;
  configured: boolean;
}

export interface AiProposalAction {
  entityId: string;
  entityName: string;
  action: 'on' | 'off' | 'toggle' | 'set_brightness';
  brightness?: number;
}

export interface AiChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AiChatResponse {
  success: boolean;
  configured: boolean;
  reply: string;
  proposals: AiProposalAction[];
  token: string | null;
  expiresInSeconds: number;
}

export interface AiActionResult {
  entityId: string;
  name: string;
  ok: boolean;
  message: string;
}

export interface AiAutomationResult {
  success: boolean;
  preview?: AutomationRule;
  automation?: any;
  duplicate?: boolean;
  warning?: string;
  error?: string;
  configured?: boolean;
}

export interface AiInsights {
  periodDays: number;
  generatedAt: string;
  activitiesAnalyzed: number;
  topLights: { entityId: string; entityName: string; count: number }[];
  topMotionSensors: { entityId: string; entityName: string; count: number }[];
  unavailableDevices: { entityId: string; entityName: string; count: number }[];
  frequentlyTriggeredAutomations: {
    automationId: string;
    automationName: string;
    executed: number;
    failed: number;
    lastRun: string | null;
  }[];
  dailySummary: {
    date: string;
    motionEvents: number;
    lightChanges: number;
    unavailableEvents: number;
    automationActions: number;
  };
  unusualActivity: {
    message: string;
    hour: number;
    events: number;
    averagePerHour: number;
  }[];
}

export interface AiSuggestion {
  id: string;
  title: string;
  explanation: string;
  supportingData: string;
  suggestedAction: string;
  source: 'measured';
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

export type HaConnectionState = 'connected' | 'disconnected' | 'connecting' | 'error';

export interface HaStatus {
  configured: boolean;
  rest: 'connected' | 'disconnected' | 'error';
  restError: string;
  ws: HaConnectionState;
  wsError: string;
  lastSync: string | null;
}

export interface SystemStatus {
  backend: {
    status: 'connected';
    timestamp: string;
    uptimeSeconds: number;
  };
  ha: HaStatus;
}

export interface HaSummary {
  lights: { total: number; on: number; off: number; unavailable: number };
  motion: { total: number; active: number; clear: number; unavailable: number };
  devices: { total: number; available: number; unavailable: number };
  lastSync: string | null;
  generatedAt: string;
}

export interface HaAutomation {
  id: string;
  name: string;
  state: 'on' | 'off' | 'unavailable' | string;
  enabled: boolean;
  lastTriggered: string | null;
  lastChanged: string | null;
}

type StateChangeListener = (data: {
  entity_id: string;
  entity_name: string;
  room: string;
  old_state: string;
  new_state: string;
  timestamp: string;
  last_changed?: string;
  attributes: any;
}) => void;

type ActivityEventListener = (event: ActivityEvent) => void;

type AutomationListener = (data: {
  automationId: string;
  automationName: string;
  entityId: string;
  entityName: string;
  actionLightId: string;
  actionLightName: string;
  timestamp: string;
}) => void;

type TimerListener = (data: {
  timerId: string;
  lightId: string;
  lightName: string;
  timestamp: string;
}) => void;

type ConnectionListener = (connected: boolean) => void;

export class HaApiClient {
  private baseUrl: string;
  private wsUrl: string;

  private ws: WebSocket | null = null;
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private isConnecting = false;
  private wsConnectGeneration = 0;

  // Listeners
  private stateChangeListeners: Set<StateChangeListener> = new Set();
  private activityListeners: Set<ActivityEventListener> = new Set();
  private automationListeners: Set<AutomationListener> = new Set();
  private timerListeners: Set<TimerListener> = new Set();
  private connectionListeners: Set<ConnectionListener> = new Set();
  private automationHistoryListeners: Set<(entry: AutomationHistoryEntry) => void> = new Set();
  private automationUpdateListeners: Set<() => void> = new Set();
  private overrideListeners: Set<(overrides: ManualOverride[]) => void> = new Set();
  private scheduleUpdateListeners: Set<(schedules: Schedule[]) => void> = new Set();

  // Last known real data (never replaced with demo data)
  private lightsCache: LightState[] = [];
  private sensorsCache: MotionSensorState[] = [];
  private roomsCache: Room[] = [];

  constructor(baseUrl?: string, wsUrl?: string) {
    const defaults = getBackendUrls();
    this.baseUrl = (baseUrl || defaults.baseUrl).replace(/\/+$/, '');
    this.wsUrl = wsUrl || defaults.wsUrl;
  }

  // Connection management for the browser <-> backend WebSocket
  public connectWebSocket() {
    if (this.isConnecting || (this.ws && this.ws.readyState === WebSocket.OPEN)) return;

    // An authenticated session is required before requesting a WS ticket.
    if (!getAuthToken()) return;

    this.isConnecting = true;
    const generation = ++this.wsConnectGeneration;
    void this.openWebSocketWithTicket(generation);
  }

  private async openWebSocketWithTicket(generation: number) {
    try {
      // The JWT stays in the Authorization header of this REST request. Only
      // the single-use ticket below is placed in the WebSocket URL.
      const response = await authFetch(`${this.baseUrl}/api/auth/ws-ticket`, { method: 'POST' });
      if (generation !== this.wsConnectGeneration) return;

      const data = await response.json().catch(() => ({}));
      if (generation !== this.wsConnectGeneration) return;

      const ticket = response.ok && typeof data?.ticket === 'string' ? data.ticket : '';
      if (!ticket) {
        // A 401 already cleared the session in authFetch, so scheduleReconnect
        // stops; other failures retry and request a fresh ticket.
        this.isConnecting = false;
        this.connectionListeners.forEach((cb) => cb(false));
        this.scheduleReconnect(generation);
        return;
      }

      // Stop if the session ended while the ticket request was in flight.
      if (!getAuthToken()) {
        this.isConnecting = false;
        this.connectionListeners.forEach((cb) => cb(false));
        return;
      }

      const separator = this.wsUrl.includes('?') ? '&' : '?';
      const ws = new WebSocket(`${this.wsUrl}${separator}ticket=${encodeURIComponent(ticket)}`);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.isConnecting = false;
        this.reconnectAttempts = 0;
        this.connectionListeners.forEach((cb) => cb(true));
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data.toString());

          switch (data.type) {
            case 'state_changed':
              this.stateChangeListeners.forEach((cb) => cb(data));
              break;
            case 'activity_event':
              if (data.event) {
                this.activityListeners.forEach((cb) => cb(data.event));
              }
              break;
            case 'automation_triggered':
              this.automationListeners.forEach((cb) => cb(data));
              break;
            case 'timer_triggered':
              this.timerListeners.forEach((cb) => cb(data));
              break;
            case 'automation_history':
              if (data.entry) this.automationHistoryListeners.forEach((cb) => cb(data.entry));
              break;
            case 'automation_updated':
            case 'automation_history_cleared':
              this.automationUpdateListeners.forEach((cb) => cb());
              break;
            case 'automation_overrides':
              this.overrideListeners.forEach((cb) => cb(data.overrides || []));
              break;
            case 'schedules_updated':
              this.scheduleUpdateListeners.forEach((cb) => cb(data.schedules || []));
              break;
            case 'initial_activity':
            case 'connection_status':
            case 'activity_cleared':
              // Initial activity is loaded from the REST API
              break;
          }
        } catch (error) {
          console.error('Error parsing WebSocket message:', error);
        }
      };

      ws.onerror = () => {
        // The close handler schedules the reconnect
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.isConnecting = false;
        this.ws = null;
        this.connectionListeners.forEach((cb) => cb(false));
        this.scheduleReconnect();
      };
    } catch (error) {
      if (generation !== this.wsConnectGeneration) return;
      console.error('Failed to open WebSocket:', error);
      this.isConnecting = false;
      this.connectionListeners.forEach((cb) => cb(false));
      this.scheduleReconnect(generation);
    }
  }

  private scheduleReconnect(generation = this.wsConnectGeneration) {
    if (this.reconnectTimeout) return;
    // Do not reconnect after logout or an expired session.
    if (!getAuthToken()) return;
    if (generation !== this.wsConnectGeneration) return;
    const delay = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;

    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null;
      this.connectWebSocket();
    }, delay);
  }

  disconnectWebSocket() {
    this.wsConnectGeneration += 1;
    this.isConnecting = false;
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.close();
    }
    this.connectionListeners.forEach((cb) => cb(false));
  }

  onStateChange(listener: StateChangeListener) {
    this.stateChangeListeners.add(listener);
    return () => this.stateChangeListeners.delete(listener);
  }

  onActivityEvent(listener: ActivityEventListener) {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  onAutomationTriggered(listener: AutomationListener) {
    this.automationListeners.add(listener);
    return () => this.automationListeners.delete(listener);
  }

  onTimerTriggered(listener: TimerListener) {
    this.timerListeners.add(listener);
    return () => this.timerListeners.delete(listener);
  }

  onConnectionChange(listener: ConnectionListener) {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  onAutomationHistory(listener: (entry: AutomationHistoryEntry) => void) {
    this.automationHistoryListeners.add(listener);
    return () => this.automationHistoryListeners.delete(listener);
  }

  onAutomationUpdate(listener: () => void) {
    this.automationUpdateListeners.add(listener);
    return () => this.automationUpdateListeners.delete(listener);
  }

  onOverridesChange(listener: (overrides: ManualOverride[]) => void) {
    this.overrideListeners.add(listener);
    return () => this.overrideListeners.delete(listener);
  }

  onSchedulesChange(listener: (schedules: Schedule[]) => void) {
    this.scheduleUpdateListeners.add(listener);
    return () => this.scheduleUpdateListeners.delete(listener);
  }

  // API methods
  async getStatus(): Promise<{ connected: boolean; lastUpdate: string; error?: string }> {
    try {
      const response = await authFetch(`${this.baseUrl}/health`);
      if (!response.ok) throw new Error('Backend unavailable');
      const data = await response.json();
      return { connected: true, lastUpdate: data.timestamp || 'Just now', error: undefined };
    } catch (error: any) {
      return { connected: false, lastUpdate: 'Never', error: error.message || 'Backend connection failed' };
    }
  }

  async getSystemStatus(): Promise<SystemStatus | null> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/status`);
      if (!response.ok) throw new Error('Status request failed');
      const data = await response.json();
      if (!data?.backend || !data?.ha) throw new Error('Invalid status response');
      return data as SystemStatus;
    } catch (error) {
      console.error('Error fetching system status:', error);
      return null;
    }
  }

  async reconnectHa(): Promise<SystemStatus['ha'] | null> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/reconnect`, { method: 'POST' });
      if (!response.ok) throw new Error('Reconnect request failed');
      const data = await response.json();
      return (data.ha as SystemStatus['ha']) ?? null;
    } catch (error) {
      console.error('Error reconnecting to Home Assistant:', error);
      return null;
    }
  }

  async getSummary(): Promise<HaSummary | null> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/summary`);
      if (!response.ok) throw new Error('Failed to fetch summary');
      const data = await response.json();
      return (data.summary as HaSummary) ?? null;
    } catch (error) {
      console.error('Error fetching summary:', error);
      return null;
    }
  }

  async getLights(): Promise<LightState[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/lights`);
      if (!response.ok) throw new Error('Failed to fetch lights');
      const data = await response.json();
      this.lightsCache = data.lights || [];
      return this.lightsCache;
    } catch (error: any) {
      console.error('Error fetching lights:', error);
      return this.lightsCache;
    }
  }

  async getMotionSensors(): Promise<MotionSensorState[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/motion-sensors`);
      if (!response.ok) throw new Error('Failed to fetch motion sensors');
      const data = await response.json();
      this.sensorsCache = data.sensors || [];
      return this.sensorsCache;
    } catch (error: any) {
      console.error('Error fetching motion sensors:', error);
      return this.sensorsCache;
    }
  }

  async getRooms(): Promise<Room[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/entities`);
      if (!response.ok) throw new Error('Failed to fetch rooms');
      const data = await response.json();
      const entities: HaEntity[] = Array.isArray(data) ? data : data.entities || [];

      const roomsMap = new Map<string, { id: string; name: string; devices: string[] }>();

      entities.forEach((entity: HaEntity) => {
        const roomName = entity.attributes?.room;
        if (!roomName) return;

        const room = roomsMap.get(roomName);
        if (room) {
          if (!room.devices.includes(entity.entity_id)) {
            room.devices.push(entity.entity_id);
          }
        } else {
          roomsMap.set(roomName, {
            id: roomName.toLowerCase().replace(/\s+/g, '_'),
            name: roomName,
            devices: [entity.entity_id],
          });
        }
      });

      this.roomsCache = Array.from(roomsMap.values());
      return this.roomsCache;
    } catch (error: any) {
      console.error('Error fetching rooms:', error);
      return this.roomsCache;
    }
  }

  async toggleLight(entityId: string): Promise<{ success: boolean; light: LightState }> {
    const response = await authFetch(`${this.baseUrl}/api/ha/lights/${entityId}/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok) {
      throw new Error('Failed to toggle light');
    }

    const data = await response.json();
    const light: LightState = {
      id: entityId,
      name: entityId,
      room: '',
      state: data.newState as 'on' | 'off',
    };

    return { success: true, light };
  }

  async getActivityEvents(): Promise<ActivityEvent[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/activity`);
      if (!response.ok) throw new Error('Failed to fetch activity');
      const data = await response.json();
      return data.events || [];
    } catch (error: any) {
      console.error('Error fetching activity events:', error);
      return [];
    }
  }

  async clearActivityEvents(): Promise<boolean> {
    const response = await authFetch(`${this.baseUrl}/api/activity`, { method: 'DELETE' });
    return response.ok;
  }

  async getHaAutomations(): Promise<HaAutomation[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/automations`);
      if (!response.ok) throw new Error('Failed to fetch automations');
      const data = await response.json();
      return data.automations || [];
    } catch (error) {
      console.error('Error fetching Home Assistant automations:', error);
      return [];
    }
  }

  // Timers
  async getTimers(): Promise<LightTimer[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/timers`);
      if (!response.ok) throw new Error('Failed to fetch timers');
      const data = await response.json();
      return data.timers || [];
    } catch (error: any) {
      console.error('Error fetching timers:', error);
      return [];
    }
  }

  async saveTimer(timer: Partial<LightTimer> & { lightId: string; lightName: string; delayMinutes: number }): Promise<LightTimer> {
    const response = await authFetch(`${this.baseUrl}/api/timers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(timer),
    });
    if (!response.ok) throw new Error('Failed to save timer');
    const data = await response.json();
    return data.timer;
  }

  async deleteTimer(id: string): Promise<void> {
    await authFetch(`${this.baseUrl}/api/timers/${id}`, { method: 'DELETE' });
  }

  // Automation rules (custom rules created in this app)
  async getAutomations(): Promise<AutomationRule[]> {
    const data = await this.getAutomationData();
    return data.rules;
  }

  async getAutomationData(): Promise<{
    rules: AutomationRule[];
    overrides: ManualOverride[];
    timezone: string;
  }> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/automations`);
      if (!response.ok) throw new Error('Failed to fetch automations');
      const data = await response.json();
      return {
        rules: data.rules || [],
        overrides: data.overrides || [],
        timezone: data.timezone || '',
      };
    } catch (error: any) {
      console.error('Error fetching automations:', error);
      return { rules: [], overrides: [], timezone: '' };
    }
  }

  async saveAutomation(rule: any): Promise<AutomationRule> {
    const response = await authFetch(`${this.baseUrl}/api/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Failed to save automation');
    return data.rule;
  }

  async deleteAutomation(id: string): Promise<void> {
    const response = await authFetch(`${this.baseUrl}/api/automations/${id}`, { method: 'DELETE' });
    if (!response.ok) throw new Error('Failed to delete automation');
  }

  async setAutomationEnabled(id: string, enabled: boolean): Promise<AutomationRule> {
    const response = await authFetch(`${this.baseUrl}/api/automations/${id}/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    if (!response.ok) throw new Error('Failed to update automation');
    const data = await response.json();
    return data.automation;
  }

  async runAutomation(id: string): Promise<{ result: string }> {
    const response = await authFetch(`${this.baseUrl}/api/automations/${id}/run`, { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Failed to run automation');
    return { result: data.result || 'skipped' };
  }

  async getAutomationHistory(filters: {
    automationId?: string;
    event?: string;
    result?: string;
    search?: string;
    limit?: number;
  } = {}): Promise<AutomationHistoryEntry[]> {
    const params = new URLSearchParams();
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== '') params.set(key, String(value));
    });
    const response = await authFetch(`${this.baseUrl}/api/automations/history?${params.toString()}`);
    if (!response.ok) throw new Error('Failed to fetch automation history');
    const data = await response.json();
    return data.entries || [];
  }

  async clearAutomationHistory(): Promise<void> {
    await authFetch(`${this.baseUrl}/api/automations/history`, { method: 'DELETE' });
  }

  async createOverride(entityId: string, entityName: string, minutes = 15): Promise<void> {
    const response = await authFetch(`${this.baseUrl}/api/automations/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entityId, entityName, minutes }),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data?.error || 'Failed to create override');
    }
  }

  async deleteOverride(id: string): Promise<void> {
    await authFetch(`${this.baseUrl}/api/automations/overrides/${id}`, { method: 'DELETE' });
  }

  async getSchedules(): Promise<Schedule[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/schedules`);
      if (!response.ok) throw new Error('Failed to fetch schedules');
      const data = await response.json();
      return data.schedules || [];
    } catch (error: any) {
      console.error('Error fetching schedules:', error);
      return [];
    }
  }

  async saveSchedule(schedule: any): Promise<Schedule> {
    const response = await authFetch(`${this.baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(schedule),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Failed to save schedule');
    return data.schedule;
  }

  async setScheduleEnabled(id: string, enabled: boolean): Promise<void> {
    await authFetch(`${this.baseUrl}/api/schedules/${id}/enable`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
  }

  async deleteSchedule(id: string): Promise<void> {
    await authFetch(`${this.baseUrl}/api/schedules/${id}`, { method: 'DELETE' });
  }

  async getEntities(): Promise<HaEntity[]> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ha/entities`);
      if (!response.ok) throw new Error('Failed to fetch entities');
      const data = await response.json();
      return data.entities || [];
    } catch (error: any) {
      console.error('Error fetching entities:', error);
      return [];
    }
  }

  // ===== Phase 5: AI assistant =====

  async getAiConfig(): Promise<AiConfig> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ai/config`);
      if (!response.ok) throw new Error('Failed to fetch AI config');
      return await response.json();
    } catch (error: any) {
      console.error('Error fetching AI config:', error);
      return { provider: '', model: '', configured: false };
    }
  }

  async aiChat(messages: AiChatMessage[]): Promise<AiChatResponse> {
    const response = await authFetch(`${this.baseUrl}/api/ai/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || `AI request failed (HTTP ${response.status})`);
    }
    return data as AiChatResponse;
  }

  async executeAiActions(token: string): Promise<AiActionResult[]> {
    const response = await authFetch(`${this.baseUrl}/api/ai/actions/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Could not execute the action');
    return data.results || [];
  }

  async generateAiAutomation(description: string): Promise<AiAutomationResult> {
    const response = await authFetch(`${this.baseUrl}/api/ai/automation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data?.error || 'Could not generate the automation');
    }
    return data as AiAutomationResult;
  }

  async getAiInsights(): Promise<{ insights: AiInsights; suggestions: AiSuggestion[]; haAvailable: boolean } | null> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ai/insights`);
      if (!response.ok) throw new Error('Failed to fetch insights');
      return await response.json();
    } catch (error: any) {
      console.error('Error fetching insights:', error);
      return null;
    }
  }

  async getAiObservations(): Promise<string[]> {
    const response = await authFetch(`${this.baseUrl}/api/ai/insights/observation`, { method: 'POST' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Could not generate observations');
    return data.observations || [];
  }

  async getAiEnergy(): Promise<EnergySummary | null> {
    try {
      const response = await authFetch(`${this.baseUrl}/api/ai/energy`);
      if (!response.ok) throw new Error('Failed to fetch energy data');
      const data = await response.json();
      return data.energy || null;
    } catch (error: any) {
      console.error('Error fetching energy data:', error);
      return null;
    }
  }
}

// Export a singleton instance
export const haClient = new HaApiClient();

// Connect on page load only when a saved session exists.
haClient.connectWebSocket();

// Backward compatibility exports
export const checkConnection = async (): Promise<{ connected: boolean; lastSeen: string }> => {
  const status = await haClient.getStatus();
  return { connected: status.connected, lastSeen: status.lastUpdate };
};

export const getLights = async (): Promise<LightState[]> => {
  return haClient.getLights();
};

export const getMotionSensors = async (): Promise<MotionSensorState[]> => {
  return haClient.getMotionSensors();
};

export const getRooms = async (): Promise<Room[]> => {
  return haClient.getRooms();
};

export const toggleLight = async (entityId: string): Promise<{ success: boolean; light: LightState }> => {
  return haClient.toggleLight(entityId);
};

export const getActivityEvents = async (): Promise<ActivityEvent[]> => {
  return haClient.getActivityEvents();
};

export const clearActivityEvents = async (): Promise<boolean> => {
  return haClient.clearActivityEvents();
};

export const getSystemStatus = async (): Promise<SystemStatus | null> => {
  return haClient.getSystemStatus();
};

export const getSummary = async (): Promise<HaSummary | null> => {
  return haClient.getSummary();
};

export const getHaAutomations = async (): Promise<HaAutomation[]> => {
  return haClient.getHaAutomations();
};

export const getTimers = async (): Promise<LightTimer[]> => {
  return haClient.getTimers();
};

export const saveTimer = async (timer: any): Promise<LightTimer> => {
  return haClient.saveTimer(timer);
};

export const deleteTimer = async (id: string): Promise<void> => {
  return haClient.deleteTimer(id);
};

export const getAutomations = async (): Promise<AutomationRule[]> => {
  return haClient.getAutomations();
};

export const saveAutomation = async (rule: any): Promise<AutomationRule> => {
  return haClient.saveAutomation(rule);
};

export const deleteAutomation = async (id: string): Promise<void> => {
  return haClient.deleteAutomation(id);
};

// Export types for advanced usage
export type { StateChangeListener, ActivityEventListener, AutomationListener, TimerListener, ConnectionListener };
