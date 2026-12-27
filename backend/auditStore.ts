import { createHash, randomUUID } from 'node:crypto';
import { withRedis } from './redis.js';
import {
  AUDIT_ACTOR_TYPES,
  AUDIT_CATEGORIES,
  AUDIT_EVENT_TYPES,
  AUDIT_RESULTS,
  AUDIT_SEVERITIES,
  SECURITY_ALERT_SEVERITIES,
  SECURITY_ALERT_TYPES,
  resolveAuditActorType,
  resolveAuditCategory,
  type AuditActorType,
  type AuditCategory,
  type AuditEvent,
  type AuditEventType,
  type AuditMetadataValue,
  type AuditResult,
  type AuditSeverity,
  type SecurityAlert,
  type SecurityAlertSeverity,
  type SecurityAlertType,
} from './auditTypes.js';

// Redis-backed audit storage. Uses the existing shared Redis connection from
// Stage 3 but writes to a separate audit namespace (`nexa:sec:audit:` by
// default, or AUDIT_KEY_PREFIX). Event/alert payloads have a bounded TTL and
// the sorted-set indexes are trimmed to a bounded maximum count.
//
// Durability/failure rule: audit writes are best-effort and never throw to
// application code. The caller (auditLog.ts) catches errors, queues a bounded
// in-memory copy and emits a safe structured fallback log line.

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  if (!rawText) return fallback;
  const raw = Number(rawText);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function auditKeyPrefix(): string {
  const explicit = (process.env.AUDIT_KEY_PREFIX || '').trim().replace(/[^A-Za-z0-9_:-]/g, '');
  if (explicit) return explicit.endsWith(':') ? explicit : `${explicit}:`;
  const base = (process.env.REDIS_KEY_PREFIX || 'nexa:sec').trim().replace(/[^A-Za-z0-9_:-]/g, '') || 'nexa:sec';
  return `${base}:audit:`;
}

function keyPart(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function getAuditRetentionMs(): number {
  const days = readEnvInt('AUDIT_RETENTION_DAYS', 30, 1, 3650);
  return days * 24 * 60 * 60 * 1000;
}

export function getAuditMaxEvents(): number {
  return readEnvInt('AUDIT_MAX_EVENTS', 10_000, 10, 100_000);
}

export function getAuditMaxAlerts(): number {
  return readEnvInt('AUDIT_MAX_ALERTS', 1_000, 10, 10_000);
}

// Sorted-set members encode type/severity/id so trimming can remove stale
// members from every index even if the event payload key has already expired.
function encodeEventMember(event: Pick<AuditEvent, 'eventType' | 'severity' | 'id'>): string {
  return `${event.eventType}|${event.severity}|${event.id}`;
}

function eventIdFromMember(member: string): string {
  const index = member.lastIndexOf('|');
  return index >= 0 ? member.slice(index + 1) : member;
}

const WRITE_EVENT_SCRIPT = `
local eventsKey = KEYS[1]
local eventKey = KEYS[2]
local typeKey = KEYS[3]
local sevKey = KEYS[4]
local member = ARGV[1]
local json = ARGV[2]
local score = tonumber(ARGV[3])
local retentionMs = tonumber(ARGV[4])
local maxEvents = tonumber(ARGV[5])
local eventPrefix = ARGV[6]
local typePrefix = ARGV[7]
local sevPrefix = ARGV[8]
local now = tonumber(ARGV[9])

redis.call('SET', eventKey, json, 'PX', retentionMs)
redis.call('ZADD', eventsKey, score, member)
redis.call('ZADD', typeKey, score, member)
redis.call('ZADD', sevKey, score, member)

local function removeMember(oldMember)
  local eType, eSev, eId = string.match(oldMember, '^([^|]+)|([^|]+)|([^|]+)$')
  if eType and eSev and eId then
    redis.call('ZREM', typePrefix .. eType, oldMember)
    redis.call('ZREM', sevPrefix .. eSev, oldMember)
    redis.call('DEL', eventPrefix .. eId)
  end
  redis.call('ZREM', eventsKey, oldMember)
end

local cutoff = now - retentionMs
local expired = redis.call('ZRANGEBYSCORE', eventsKey, '-inf', '(' .. cutoff)
for _, oldMember in ipairs(expired) do
  removeMember(oldMember)
end

local count = redis.call('ZCARD', eventsKey)
if count > maxEvents then
  local excess = count - maxEvents
  local oldest = redis.call('ZRANGE', eventsKey, 0, excess - 1)
  for _, oldMember in ipairs(oldest) do
    removeMember(oldMember)
  end
end
return 1
`;

export async function writeAuditEvent(event: AuditEvent): Promise<void> {
  const prefix = auditKeyPrefix();
  const now = Date.now();
  const retentionMs = getAuditRetentionMs();
  const maxEvents = getAuditMaxEvents();
  const member = encodeEventMember(event);
  const json = JSON.stringify(event);

  await withRedis((redis) =>
    redis.eval(
      WRITE_EVENT_SCRIPT,
      4,
      `${prefix}events`,
      `${prefix}event:${event.id}`,
      `${prefix}type:${event.eventType}`,
      `${prefix}severity:${event.severity}`,
      member,
      json,
      String(now),
      String(retentionMs),
      String(maxEvents),
      `${prefix}event:`,
      `${prefix}type:`,
      `${prefix}severity:`,
      String(now),
    ),
  );
}

const WRITE_ALERT_SCRIPT = `
local alertsKey = KEYS[1]
local alertKey = KEYS[2]
local member = ARGV[1]
local json = ARGV[2]
local score = tonumber(ARGV[3])
local retentionMs = tonumber(ARGV[4])
local maxAlerts = tonumber(ARGV[5])
local alertPrefix = ARGV[6]
local now = tonumber(ARGV[7])

redis.call('SET', alertKey, json, 'PX', retentionMs)
redis.call('ZADD', alertsKey, score, member)

local function removeMember(oldMember)
  local eId = string.match(oldMember, '|([^|]+)$')
  if eId then
    redis.call('DEL', alertPrefix .. eId)
  end
  redis.call('ZREM', alertsKey, oldMember)
end

local cutoff = now - retentionMs
local expired = redis.call('ZRANGEBYSCORE', alertsKey, '-inf', '(' .. cutoff)
for _, oldMember in ipairs(expired) do
  removeMember(oldMember)
end

local count = redis.call('ZCARD', alertsKey)
if count > maxAlerts then
  local excess = count - maxAlerts
  local oldest = redis.call('ZRANGE', alertsKey, 0, excess - 1)
  for _, oldMember in ipairs(oldest) do
    removeMember(oldMember)
  end
end
return 1
`;

export async function writeAlert(alert: SecurityAlert): Promise<void> {
  const prefix = auditKeyPrefix();
  const now = Date.now();
  const retentionMs = getAuditRetentionMs();
  const maxAlerts = getAuditMaxAlerts();
  const member = `${alert.alertType}|${alert.severity}|${alert.id}`;

  await withRedis((redis) =>
    redis.eval(
      WRITE_ALERT_SCRIPT,
      2,
      `${prefix}alerts`,
      `${prefix}alert:${alert.id}`,
      member,
      JSON.stringify(alert),
      String(now),
      String(retentionMs),
      String(maxAlerts),
      `${prefix}alert:`,
      String(now),
    ),
  );
}

const COUNTER_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

export async function incrementAlertCounter(
  name: string,
  scope: string,
  windowMs: number,
): Promise<{ count: number; ttlMs: number }> {
  const safeName = name.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 80) || 'alert';
  const key = `${auditKeyPrefix()}alertcount:${safeName}:${keyPart(scope)}`;
  const raw = await withRedis((redis) => redis.eval(COUNTER_SCRIPT, 1, key, String(windowMs)));
  if (!Array.isArray(raw) || raw.length < 2) throw new Error('Invalid alert counter response');
  const count = Number(raw[0]);
  const ttlMs = Number(raw[1]);
  if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) throw new Error('Invalid alert counter response');
  return { count, ttlMs };
}

export async function claimAlertCooldown(
  alertType: SecurityAlertType,
  scope: string,
  cooldownMs: number,
): Promise<boolean> {
  const key = `${auditKeyPrefix()}alertcooldown:${alertType}:${keyPart(scope)}`;
  const result = await withRedis((redis) => redis.set(key, '1', 'PX', Math.max(1000, cooldownMs), 'NX'));
  return result === 'OK';
}

export interface AuditQueryOptions {
  eventType?: AuditEventType | undefined;
  severity?: AuditSeverity | undefined;
  category?: AuditCategory | undefined;
  actorType?: AuditActorType | undefined;
  result?: AuditResult | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  page: number;
  pageSize: number;
}

export interface AuditQueryResult {
  events: AuditEvent[];
  total: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOptionalString(record: Record<string, unknown>, key: string): boolean {
  return record[key] === undefined || typeof record[key] === 'string';
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isValidMetadata(value: unknown): value is Record<string, AuditMetadataValue> {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!key) return false;
    const item = value[key];
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    return false;
  }
  return true;
}

function parseStoredAuditEvent(raw: string | null): AuditEvent | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (!isNonEmptyString(parsed.id)) return null;
  if (!isValidTimestamp(parsed.timestamp)) return null;
  if (typeof parsed.eventType !== 'string' || !(AUDIT_EVENT_TYPES as readonly string[]).includes(parsed.eventType)) return null;
  if (typeof parsed.severity !== 'string' || !(AUDIT_SEVERITIES as readonly string[]).includes(parsed.severity)) return null;
  if (!isNonEmptyString(parsed.requestId)) return null;
  if (!isNonEmptyString(parsed.action)) return null;
  if (typeof parsed.result !== 'string' || !(AUDIT_RESULTS as readonly string[]).includes(parsed.result)) return null;
  if (!isValidMetadata(parsed.metadata)) return null;

  // category, actorType and reasonCode are optional for backward compatibility
  // with legitimate older records. When present they must have the right type.
  if (parsed.category !== undefined) {
    if (typeof parsed.category !== 'string' || !(AUDIT_CATEGORIES as readonly string[]).includes(parsed.category)) return null;
  }
  if (parsed.actorType !== undefined) {
    if (typeof parsed.actorType !== 'string' || !(AUDIT_ACTOR_TYPES as readonly string[]).includes(parsed.actorType)) return null;
  }
  for (const key of ['actor', 'sessionId', 'clientIp', 'resourceId', 'reasonCode'] as const) {
    if (!isOptionalString(parsed, key)) return null;
  }

  return parsed as unknown as AuditEvent;
}

function parseStoredAlert(raw: string | null): SecurityAlert | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (!isNonEmptyString(parsed.id)) return null;
  if (!isValidTimestamp(parsed.timestamp)) return null;
  if (typeof parsed.alertType !== 'string' || !(SECURITY_ALERT_TYPES as readonly string[]).includes(parsed.alertType)) return null;
  if (typeof parsed.severity !== 'string' || !(SECURITY_ALERT_SEVERITIES as readonly string[]).includes(parsed.severity)) return null;
  if (typeof parsed.message !== 'string') return null;
  if (!isNonEmptyString(parsed.requestId)) return null;
  if (typeof parsed.count !== 'number' || !Number.isFinite(parsed.count)) return null;
  if (typeof parsed.threshold !== 'number' || !Number.isFinite(parsed.threshold)) return null;
  if (typeof parsed.windowSeconds !== 'number' || !Number.isFinite(parsed.windowSeconds)) return null;
  if (parsed.metadata !== undefined && !isValidMetadata(parsed.metadata)) return null;
  return parsed as unknown as SecurityAlert;
}

function compareAuditItemsDesc<T extends { timestamp: string; id: string }>(a: T, b: T): number {
  const left = Date.parse(a.timestamp);
  const right = Date.parse(b.timestamp);
  if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return right - left;
  return String(b.id).localeCompare(String(a.id));
}

export async function queryAuditEvents(options: AuditQueryOptions): Promise<AuditQueryResult> {
  const prefix = auditKeyPrefix();
  const indexKey = options.eventType
    ? `${prefix}type:${options.eventType}`
    : options.severity
      ? `${prefix}severity:${options.severity}`
      : `${prefix}events`;
  const max = options.toMs !== undefined ? String(options.toMs) : '+inf';
  const min = options.fromMs !== undefined ? String(options.fromMs) : '-inf';

  const events = await withRedis(async (redis) => {
    const members = await redis.zrevrangebyscore(indexKey, max, min);
    const result: AuditEvent[] = [];
    for (let offset = 0; offset < members.length; offset += 100) {
      const batch = members.slice(offset, offset + 100);
      const keys = batch.map((member) => `${prefix}event:${eventIdFromMember(member)}`);
      const raws = await redis.mget(...keys);
      for (const raw of raws) {
        const event = parseStoredAuditEvent(raw);
        if (!event) continue;
        if (options.eventType && event.eventType !== options.eventType) continue;
        if (options.severity && event.severity !== options.severity) continue;
        if (options.category && resolveAuditCategory(event) !== options.category) continue;
        if (options.actorType && resolveAuditActorType(event) !== options.actorType) continue;
        if (options.result && event.result !== options.result) continue;
        result.push(event);
      }
    }
    return result;
  });

  events.sort(compareAuditItemsDesc);

  const start = (options.page - 1) * options.pageSize;
  return { events: events.slice(start, start + options.pageSize), total: events.length };
}

export interface AlertQueryOptions {
  alertType?: SecurityAlertType | undefined;
  severity?: SecurityAlertSeverity | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
  page: number;
  pageSize: number;
}

export interface AlertQueryResult {
  alerts: SecurityAlert[];
  total: number;
}

async function loadAlertsInRange(fromMs?: number, toMs?: number): Promise<SecurityAlert[]> {
  const prefix = auditKeyPrefix();
  const max = toMs !== undefined ? String(toMs) : '+inf';
  const min = fromMs !== undefined ? String(fromMs) : '-inf';

  const alerts = await withRedis(async (redis) => {
    const members = await redis.zrevrangebyscore(`${prefix}alerts`, max, min);
    const result: SecurityAlert[] = [];
    for (let offset = 0; offset < members.length; offset += 100) {
      const batch = members.slice(offset, offset + 100);
      const keys = batch.map((member) => `${prefix}alert:${eventIdFromMember(member)}`);
      const raws = await redis.mget(...keys);
      for (const raw of raws) {
        const alert = parseStoredAlert(raw);
        if (alert) result.push(alert);
      }
    }
    return result;
  });

  alerts.sort(compareAuditItemsDesc);
  return alerts;
}

export async function queryAlerts(options: AlertQueryOptions): Promise<AlertQueryResult> {
  let alerts = await loadAlertsInRange(options.fromMs, options.toMs);
  if (options.alertType) alerts = alerts.filter((alert) => alert.alertType === options.alertType);
  if (options.severity) alerts = alerts.filter((alert) => alert.severity === options.severity);
  const total = alerts.length;
  const start = (options.page - 1) * options.pageSize;
  return { alerts: alerts.slice(start, start + options.pageSize), total };
}

export interface AlertSummaryResult {
  totalAlerts: number;
  byType: Record<string, number>;
  bySeverity: Record<string, number>;
  from: string | null;
  to: string | null;
  generatedAt: string;
}

export async function summarizeAlerts(fromMs?: number, toMs?: number): Promise<AlertSummaryResult> {
  const alerts = await loadAlertsInRange(fromMs, toMs);
  const byType: Record<string, number> = {};
  const bySeverity: Record<string, number> = {};
  for (const alert of alerts) {
    byType[alert.alertType] = (byType[alert.alertType] || 0) + 1;
    bySeverity[alert.severity] = (bySeverity[alert.severity] || 0) + 1;
  }
  return {
    totalAlerts: alerts.length,
    byType,
    bySeverity,
    from: fromMs !== undefined ? new Date(fromMs).toISOString() : null,
    to: toMs !== undefined ? new Date(toMs).toISOString() : null,
    generatedAt: new Date().toISOString(),
  };
}

export function newAuditId(): string {
  return randomUUID();
}
