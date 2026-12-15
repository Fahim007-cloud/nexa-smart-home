import { promises as fs } from 'node:fs';
import path from 'node:path';

export type TriggerType =
  | 'motion_detected'
  | 'motion_cleared'
  | 'light_on'
  | 'light_off'
  | 'device_available'
  | 'device_unavailable'
  | 'time'
  | 'sunrise'
  | 'sunset';

export type ConditionType =
  | 'time_range'
  | 'day_of_week'
  | 'light_state'
  | 'motion_state'
  | 'availability'
  | 'sun';

export type ActionType =
  | 'turn_on'
  | 'turn_off'
  | 'toggle'
  | 'set_brightness'
  | 'activate_scene';

export interface AutomationTrigger {
  type: TriggerType;
  entityId?: string;
  entityName?: string;
  time?: string;
}

export interface AutomationCondition {
  type: ConditionType;
  start?: string;
  end?: string;
  days?: number[];
  entityId?: string;
  entityName?: string;
  state?: string;
}

export interface AutomationAction {
  type: ActionType;
  entityId: string;
  entityName?: string;
  brightness?: number;
}

export interface Automation {
  id: string;
  name: string;
  description: string;
  trigger: AutomationTrigger;
  conditions: AutomationCondition[];
  actions: AutomationAction[];
  enabled: boolean;
  createdAt: string;
  lastExecuted: string | null;
  lastResult: 'success' | 'failed' | 'skipped' | null;
  cooldownSeconds: number;
  lastTimeKey: string | null;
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
}

export interface ManualOverride {
  id: string;
  entityId: string;
  entityName: string;
  automationIds: string[];
  until: string;
  createdAt: string;
}

export type HistoryEvent =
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

export interface HistoryEntry {
  id: string;
  timestamp: string;
  automationId: string;
  automationName: string;
  event: HistoryEvent;
  result: 'success' | 'failed' | 'skipped';
  message: string;
}

interface StoreShape {
  automations: Automation[];
  schedules: Schedule[];
  overrides: ManualOverride[];
  history: HistoryEntry[];
}

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const FILE = path.join(DATA_DIR, 'automations.json');
const MAX_HISTORY = 2000;

let store: StoreShape = { automations: [], schedules: [], overrides: [], history: [] };
let saveTimer: NodeJS.Timeout | null = null;
let saving = false;
let saveAgain = false;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function isValidAutomation(value: any): value is Automation {
  return (
    value &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    value.trigger &&
    typeof value.trigger.type === 'string' &&
    Array.isArray(value.actions)
  );
}

export async function loadAutomationStore(): Promise<void> {
  try {
    const raw = await fs.readFile(FILE, 'utf8');
    const parsed: any = JSON.parse(raw);
    store = {
      automations: Array.isArray(parsed?.automations)
        ? parsed.automations.filter(isValidAutomation)
        : [],
      schedules: Array.isArray(parsed?.schedules)
        ? parsed.schedules.filter(
            (s: any) => s && typeof s.id === 'string' && typeof s.time === 'string',
          )
        : [],
      overrides: Array.isArray(parsed?.overrides)
        ? parsed.overrides.filter((o: any) => o && typeof o.entityId === 'string')
        : [],
      history: Array.isArray(parsed?.history)
        ? parsed.history.filter((h: any) => h && typeof h.id === 'string').slice(0, MAX_HISTORY)
        : [],
    };
    console.log(
      `Loaded ${store.automations.length} automation(s), ${store.schedules.length} schedule(s), ${store.overrides.length} override(s), ${store.history.length} history record(s)`,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') console.error('Could not read the automation store:', error);
  }
}

export function getAutomations(): Automation[] {
  return store.automations;
}

export function findAutomation(id: string): Automation | undefined {
  return store.automations.find((a) => a.id === id);
}

export function upsertAutomation(input: Automation): Automation {
  const index = store.automations.findIndex((a) => a.id === input.id);
  if (index >= 0) {
    store.automations[index] = input;
  } else {
    store.automations.push(input);
  }
  scheduleSave();
  return input;
}

export function removeAutomation(id: string): boolean {
  const index = store.automations.findIndex((a) => a.id === id);
  if (index < 0) return false;
  store.automations.splice(index, 1);
  store.overrides = store.overrides.map((o) => ({
    ...o,
    automationIds: o.automationIds.filter((a) => a !== id),
  }));
  scheduleSave();
  return true;
}

export function getSchedules(): Schedule[] {
  return store.schedules;
}

export function findSchedule(id: string): Schedule | undefined {
  return store.schedules.find((s) => s.id === id);
}

export function upsertSchedule(input: Schedule): Schedule {
  const index = store.schedules.findIndex((s) => s.id === input.id);
  if (index >= 0) {
    store.schedules[index] = input;
  } else {
    store.schedules.push(input);
  }
  scheduleSave();
  return input;
}

export function removeSchedule(id: string): boolean {
  const index = store.schedules.findIndex((s) => s.id === id);
  if (index < 0) return false;
  store.schedules.splice(index, 1);
  scheduleSave();
  return true;
}

export function getOverrides(): ManualOverride[] {
  return store.overrides;
}

export function addOverride(input: {
  entityId: string;
  entityName: string;
  automationIds: string[];
  minutes: number;
}): ManualOverride {
  const existing = store.overrides.find((o) => o.entityId === input.entityId);
  if (existing) {
    existing.until = new Date(Date.now() + input.minutes * 60_000).toISOString();
    existing.automationIds = Array.from(
      new Set([...existing.automationIds, ...input.automationIds]),
    );
    scheduleSave();
    return existing;
  }
  const override: ManualOverride = {
    id: makeId('override'),
    entityId: input.entityId,
    entityName: input.entityName,
    automationIds: input.automationIds,
    until: new Date(Date.now() + input.minutes * 60_000).toISOString(),
    createdAt: new Date().toISOString(),
  };
  store.overrides.push(override);
  scheduleSave();
  return override;
}

export function removeOverride(id: string): boolean {
  const index = store.overrides.findIndex((o) => o.id === id);
  if (index < 0) return false;
  store.overrides.splice(index, 1);
  scheduleSave();
  return true;
}

export function pruneOverrides(): ManualOverride[] {
  const now = Date.now();
  const before = store.overrides.length;
  store.overrides = store.overrides.filter((o) => new Date(o.until).getTime() > now);
  if (store.overrides.length !== before) scheduleSave();
  return store.overrides;
}

export function getHistory(): HistoryEntry[] {
  return store.history;
}

export function addHistory(input: {
  automationId: string;
  automationName: string;
  event: HistoryEvent;
  result: 'success' | 'failed' | 'skipped';
  message: string;
}): HistoryEntry {
  const entry: HistoryEntry = {
    id: makeId('hist'),
    timestamp: new Date().toISOString(),
    ...input,
  };
  store.history.unshift(entry);
  if (store.history.length > MAX_HISTORY) store.history.length = MAX_HISTORY;
  scheduleSave();
  return entry;
}

export function clearHistory(): void {
  store.history = [];
  scheduleSave();
}

export function newAutomationId(): string {
  return makeId('auto');
}

export function newScheduleId(): string {
  return makeId('sched');
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushStore();
  }, 300);
}

export async function flushStore(): Promise<void> {
  if (saving) {
    saveAgain = true;
    return;
  }
  saving = true;
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tempFile = `${FILE}.tmp`;
    await fs.writeFile(tempFile, JSON.stringify(store, null, 2), 'utf8');
    await fs.rename(tempFile, FILE);
  } catch (error) {
    console.error('Could not save the automation store:', error);
  } finally {
    saving = false;
    if (saveAgain) {
      saveAgain = false;
      void flushStore();
    }
  }
}
