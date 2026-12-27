import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import {
  onSecurityStoreFailure,
  onSecurityStoreReady,
  type SecurityStoreFailureEvent,
} from './redis.js';
import {
  claimAlertCooldown,
  incrementAlertCounter,
  newAuditId,
  writeAlert,
  writeAuditEvent,
} from './auditStore.js';
import {
  ALERT_MESSAGE_BY_TYPE,
  ALERT_SEVERITY_BY_TYPE,
  AUDIT_SEVERITY_BY_TYPE,
  resolveAuditActorType,
  resolveAuditCategory,
  type AuditActorType,
  type AuditEvent,
  type AuditEventType,
  type AuditMetadataValue,
  type AuditResult,
  type SecurityAlert,
  type SecurityAlertType,
} from './auditTypes.js';

// ===== Redaction and sanitization =====
// Log values are user-controlled in places (route params, headers, error
// strings). Strip control characters/newlines to prevent log injection and
// redact common credential patterns before anything is stored or printed.
// Raw secrets (passwords, JWTs, tickets, Redis URLs, HA tokens) are never
// passed into audit metadata by call sites; these patterns are defence in depth.

const MAX_VALUE_LENGTH = 256;
const MAX_METADATA_KEYS = 20;

const SENSITIVE_KEY_PATTERN =
  /(password|passwd|pwd|secret|token|jwt|authorization|cookie|hash|api[_-]?key|access[_-]?key|ticket|redis[_-]?url|target[_-]?token|totp|recovery[_-]?code|mfa[_-]?secret)/i;

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function redactPatterns(value: string): string {
  return value
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\brediss?:\/\/[^\s"']+/gi, '[REDACTED_REDIS_URL]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(password|passwd|pwd|token|ticket|authorization|api[_-]?key|access[_-]?token)\s*[=:]\s*[^\s&"']+/gi, (_m, key: string) => `${key}=[REDACTED]`);
}

export function sanitizeLogValue(value: unknown, maxLength = MAX_VALUE_LENGTH): string {
  let text = value === undefined || value === null ? '' : String(value);
  text = redactPatterns(text);
  // Remove all C0/C1 control characters, including CR/LF, and Unicode line
  // separators so a single event cannot forge or split log lines.
  text = Array.from(text)
    .map((char) => {
      const code = char.charCodeAt(0);
      const isControl = code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
      return isControl ? ' ' : char;
    })
    .join('');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > maxLength) return `${text.slice(0, Math.max(0, maxLength - 3))}...`;
  return text;
}

function sanitizeOptional(value: unknown, maxLength = MAX_VALUE_LENGTH): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = sanitizeLogValue(value, maxLength);
  return text || undefined;
}

function sanitizeMetadata(input: unknown): Record<string, AuditMetadataValue> {
  const result: Record<string, AuditMetadataValue> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return result;

  let count = 0;
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (count >= MAX_METADATA_KEYS) break;
    const key = rawKey.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64);
    if (!key) continue;
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      result[key] = '[REDACTED]';
      count += 1;
      continue;
    }
    if (rawValue === undefined) continue;
    if (rawValue === null) {
      result[key] = null;
    } else if (typeof rawValue === 'number') {
      if (Number.isFinite(rawValue)) result[key] = rawValue;
      else result[key] = null;
    } else if (typeof rawValue === 'boolean') {
      result[key] = rawValue;
    } else if (typeof rawValue === 'string') {
      result[key] = sanitizeLogValue(rawValue, 300);
    } else {
      // Objects/arrays are not accepted in metadata.
      result[key] = '[unsupported]';
    }
    count += 1;
  }
  return result;
}

// ===== Request context =====

export interface AuditRequestLike {
  requestId?: string | undefined;
  ip?: string | undefined;
  method?: string | undefined;
  path?: string | undefined;
  url?: string | undefined;
  headers?: Record<string, string | string[] | undefined> | undefined;
  socket?: { remoteAddress?: string | undefined } | undefined;
  auth?: { email?: string | undefined; jti?: string | undefined } | undefined;
}

export function getOrCreateRequestId(req?: AuditRequestLike): string {
  if (!req) return randomUUID();
  if (typeof req.requestId === 'string' && SAFE_REQUEST_ID_PATTERN.test(req.requestId)) {
    return req.requestId;
  }
  const rawHeader = req.headers?.['x-request-id'];
  const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const id =
    typeof header === 'string' && SAFE_REQUEST_ID_PATTERN.test(header.trim())
      ? header.trim()
      : randomUUID();
  req.requestId = id;
  return id;
}

export function hashSessionId(jti: string): string {
  return createHash('sha256').update(jti).digest('hex');
}

export function protectClientIp(rawIp: string): string {
  let value = sanitizeLogValue(rawIp, 80);
  if (!value) return 'unknown';
  if (/^\d{1,3}(\.\d{1,3}){2}\.x$/.test(value) || value.endsWith('::x')) return value;
  if (value.toLowerCase().startsWith('::ffff:')) value = value.slice(7);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) {
    const parts = value.split('.');
    return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
  }
  if (value.includes(':')) {
    const groups = value.split(':').filter(Boolean);
    if (groups.length >= 3) return `${groups.slice(0, 3).join(':')}::x`;
  }
  return 'unknown';
}

function getRequestIp(req?: AuditRequestLike): string {
  if (!req) return '';
  if (typeof req.ip === 'string' && req.ip) return req.ip;
  const xff = req.headers?.['x-forwarded-for'];
  if (typeof xff === 'string') {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  if (Array.isArray(xff)) {
    const first = xff[0]?.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress || '';
}

// ===== Event building and logging =====

export interface AuditEventInput {
  eventType: AuditEventType;
  action: string;
  result: AuditResult;
  req?: Request | AuditRequestLike | undefined;
  requestId?: string | undefined;
  actor?: string | undefined;
  actorType?: AuditActorType | undefined;
  reasonCode?: string | undefined;
  sessionJti?: string | undefined;
  sessionId?: string | undefined;
  clientIp?: string | undefined;
  resourceId?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  skipAlerts?: boolean | undefined;
}

function buildAuditEvent(input: AuditEventInput): AuditEvent {
  const req = input.req as AuditRequestLike | undefined;
  const requestId = input.requestId || getOrCreateRequestId(req);
  const rawActor = input.actor ?? req?.auth?.email;
  const actor = sanitizeOptional(rawActor, 254)?.toLowerCase();
  const sessionJti = input.sessionJti ?? req?.auth?.jti;
  const sessionId = input.sessionId ?? (sessionJti ? hashSessionId(sessionJti) : undefined);
  const rawIp = input.clientIp ?? getRequestIp(req);
  const clientIp = rawIp ? protectClientIp(rawIp) : undefined;
  const resourceId = sanitizeOptional(input.resourceId, 128);
  const metadata = sanitizeMetadata(input.metadata);
  const actorType =
    input.actorType ??
    resolveAuditActorType({ actorType: req?.auth?.email || rawActor ? 'admin' : undefined, actor });
  const rawReason =
    input.reasonCode ?? (typeof metadata.reason === 'string' ? metadata.reason : undefined);
  const reasonCode = sanitizeOptional(rawReason, 64);

  const event: AuditEvent = {
    id: newAuditId(),
    timestamp: new Date().toISOString(),
    eventType: input.eventType,
    category: resolveAuditCategory({ eventType: input.eventType }),
    severity: AUDIT_SEVERITY_BY_TYPE[input.eventType],
    requestId,
    actorType,
    action: sanitizeOptional(input.action, 80) || 'unknown',
    result: input.result,
    metadata,
  };
  if (actor) event.actor = actor;
  if (sessionId) event.sessionId = sessionId;
  if (clientIp) event.clientIp = clientIp;
  if (resourceId) event.resourceId = resourceId;
  if (reasonCode) event.reasonCode = reasonCode;
  return event;
}

function logAuditLine(event: AuditEvent): void {
  console.log(JSON.stringify({ ...event, logKind: 'audit' }));
}

function logAuditFallbackLine(event: AuditEvent, fallbackReason: string): void {
  console.error(JSON.stringify({ ...event, logKind: 'audit_fallback', fallbackReason }));
}

function logAlertLine(alert: SecurityAlert, fallback = false): void {
  const line = { ...serializeAlert(alert), logKind: fallback ? 'alert_fallback' : 'alert' };
  if (fallback) console.error(JSON.stringify(line));
  else console.log(JSON.stringify(line));
}

function logInternalAlertError(error: unknown): void {
  console.error(
    JSON.stringify({
      logKind: 'audit_internal_error',
      component: 'alert_rules',
      errorName: error instanceof Error ? error.name : 'Error',
      timestamp: new Date().toISOString(),
    }),
  );
}

// Safe serializers for API responses: explicit allow-list of fields, no raw
// Redis keys or internal identifiers, and a second sanitization pass.
export function serializeAuditEvent(event: AuditEvent): Record<string, unknown> {
  const metadata = sanitizeMetadata(event.metadata);
  const out: Record<string, unknown> = {
    id: sanitizeOptional(event.id, 64) || '',
    timestamp: event.timestamp,
    eventType: event.eventType,
    category: resolveAuditCategory(event),
    severity: event.severity,
    requestId: sanitizeOptional(event.requestId, 128) || '',
    actorType: resolveAuditActorType(event),
    action: sanitizeOptional(event.action, 80) || 'unknown',
    result: event.result,
    metadata,
  };
  const actor = sanitizeOptional(event.actor, 254);
  if (actor) out.actor = actor;
  if (event.sessionId && /^[a-f0-9]{64}$/.test(event.sessionId)) out.sessionId = event.sessionId;
  if (event.clientIp) out.clientIp = protectClientIp(event.clientIp);
  const resourceId = sanitizeOptional(event.resourceId, 128);
  if (resourceId) out.resourceId = resourceId;
  const reasonCode = sanitizeOptional(
    event.reasonCode ?? (typeof metadata.reason === 'string' ? metadata.reason : undefined),
    64,
  );
  if (reasonCode) out.reasonCode = reasonCode;
  return out;
}

export function serializeAlert(alert: SecurityAlert): Record<string, unknown> {
  return {
    id: sanitizeOptional(alert.id, 64) || '',
    timestamp: alert.timestamp,
    alertType: alert.alertType,
    severity: alert.severity,
    message: sanitizeOptional(alert.message, 300) || '',
    requestId: sanitizeOptional(alert.requestId, 128) || '',
    count: alert.count,
    threshold: alert.threshold,
    windowSeconds: alert.windowSeconds,
    metadata: sanitizeMetadata(alert.metadata),
  };
}

// ===== Failure fallback and bounded pending queue =====

const MAX_PENDING_EVENTS = 200;
const FLUSH_BATCH_SIZE = 20;
const MAX_RETRY_ATTEMPTS = readEnvInt('AUDIT_RETRY_MAX_ATTEMPTS', 8, 1, 100);
const RETRY_BASE_DELAY_MS = readEnvInt('AUDIT_RETRY_BASE_DELAY_MS', 500, 10, 60_000);
const RETRY_MAX_DELAY_MS = readEnvInt('AUDIT_RETRY_MAX_DELAY_MS', 30_000, 10, 300_000);
const MAX_PENDING_AGE_MS = readEnvInt('AUDIT_PENDING_MAX_AGE_MS', 15 * 60_000, 100, 86_400_000);
const RETRY_PERIODIC_DELAY_MS = Math.max(RETRY_BASE_DELAY_MS, RETRY_MAX_DELAY_MS);

interface PendingAuditEvent {
  event: AuditEvent;
  queuedAt: number;
}

const pendingEvents: PendingAuditEvent[] = [];
let flushingPending = false;
let retryTimer: NodeJS.Timeout | null = null;
let retryAttempts = 0;
let retryExhaustedLogged = false;

function logExpiredPendingEvents(): void {
  const now = Date.now();
  if (pendingEvents.length === 0) return;
  const remaining: PendingAuditEvent[] = [];
  for (const entry of pendingEvents) {
    if (now - entry.queuedAt > MAX_PENDING_AGE_MS) {
      logAuditFallbackLine(entry.event, 'pending_retry_age_exceeded');
    } else {
      remaining.push(entry);
    }
  }
  pendingEvents.splice(0, pendingEvents.length, ...remaining);
}

function trimPendingQueue(): void {
  const excess = pendingEvents.length - MAX_PENDING_EVENTS;
  if (excess > 0) {
    // Keep the newest events within the existing memory bound, but never drop
    // events without writing a safe fallback line first.
    const dropped = pendingEvents.splice(0, excess);
    for (const entry of dropped) {
      logAuditFallbackLine(entry.event, 'pending_queue_overflow');
    }
  }
}

function queuePendingEvent(event: AuditEvent): void {
  pendingEvents.push({ event, queuedAt: Date.now() });
  trimPendingQueue();
}

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetryFlush(): void {
  logExpiredPendingEvents();
  if (pendingEvents.length === 0) {
    retryAttempts = 0;
    retryExhaustedLogged = false;
    clearRetryTimer();
    return;
  }
  if (retryTimer) return;
  let delay: number;
  if (retryAttempts >= MAX_RETRY_ATTEMPTS) {
    if (!retryExhaustedLogged) {
      retryExhaustedLogged = true;
      console.error(
        JSON.stringify({
          logKind: 'audit_pending_retry_exhausted',
          pendingCount: pendingEvents.length,
          timestamp: new Date().toISOString(),
        }),
      );
    }
    // Keep retrying at a safe slower interval after the exponential budget is
    // spent so a non-connection store failure can still recover.
    delay = RETRY_PERIODIC_DELAY_MS;
  } else {
    delay = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** retryAttempts);
    retryAttempts += 1;
  }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flushPendingEvents();
  }, delay);
  retryTimer.unref();
}

async function flushPendingEvents(): Promise<void> {
  if (flushingPending) return;
  logExpiredPendingEvents();
  if (pendingEvents.length === 0) {
    retryAttempts = 0;
    retryExhaustedLogged = false;
    clearRetryTimer();
    return;
  }
  flushingPending = true;
  let failed = false;
  try {
    outer: while (pendingEvents.length > 0) {
      logExpiredPendingEvents();
      if (pendingEvents.length === 0) break;
      const batch = pendingEvents.splice(0, FLUSH_BATCH_SIZE);
      for (let index = 0; index < batch.length; index += 1) {
        const entry = batch[index];
        if (!entry) continue;
        try {
          await writeAuditEvent(entry.event);
        } catch {
          pendingEvents.unshift(...batch.slice(index));
          trimPendingQueue();
          failed = true;
          break outer;
        }
        try {
          await processAlertRules(entry.event);
        } catch (error) {
          logInternalAlertError(error);
        }
      }
    }
  } finally {
    flushingPending = false;
  }
  if (failed) {
    scheduleRetryFlush();
    return;
  }
  if (pendingEvents.length === 0) {
    retryAttempts = 0;
    retryExhaustedLogged = false;
    clearRetryTimer();
  } else {
    scheduleRetryFlush();
  }
}

function fallbackStoreFailure(event: SecurityStoreFailureEvent): void {
  const auditEvent = buildAuditEvent({
    eventType: 'security.store.failure',
    action: 'security_store.operation',
    result: 'FAILURE',
    metadata: {
      operation: sanitizeLogValue(event.operation, 64),
      reason: sanitizeLogValue(event.reason, 64),
    },
  });
  queuePendingEvent(auditEvent);
  logAuditFallbackLine(auditEvent, 'security_store_unavailable');
  scheduleRetryFlush();

  // Redis is not reachable, so this alert cannot be stored. Emit it as a safe
  // structured fallback line and optionally hand it to the disabled-by-default
  // external notifier. When Redis recovers the queued event is flushed and the
  // alert is stored normally by processAlertRules.
  const alert = buildAlert('alert.security_store_failure', auditEvent.requestId, 1, 1, 0);
  logAlertLine(alert, true);
  void notifyExternalAlert(alert);
}

let hooksInstalled = false;

function installAuditHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  onSecurityStoreFailure(fallbackStoreFailure);
  onSecurityStoreReady(() => {
    retryAttempts = 0;
    retryExhaustedLogged = false;
    clearRetryTimer();
    void flushPendingEvents();
  });
}

// ===== Alert rules =====

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  if (!rawText) return fallback;
  const raw = Number(rawText);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

function readThreshold(name: string, fallback: number): number {
  return readEnvInt(name, fallback, 1, 100_000);
}

function readWindowMinutes(name: string, fallback: number): number {
  return readEnvInt(name, fallback, 1, 1440);
}

function alertCooldownMs(): number {
  return readWindowMinutes('AUDIT_ALERT_COOLDOWN_MINUTES', 5) * 60_000;
}

function buildAlert(
  alertType: SecurityAlertType,
  requestId: string,
  count: number,
  threshold: number,
  windowSeconds: number,
  metadata?: Record<string, unknown>,
): SecurityAlert {
  const alert: SecurityAlert = {
    id: newAuditId(),
    timestamp: new Date().toISOString(),
    alertType,
    severity: ALERT_SEVERITY_BY_TYPE[alertType],
    message: ALERT_MESSAGE_BY_TYPE[alertType],
    requestId: sanitizeOptional(requestId, 128) || randomUUID(),
    count,
    threshold,
    windowSeconds,
  };
  const safeMeta = sanitizeMetadata(metadata);
  if (Object.keys(safeMeta).length > 0) alert.metadata = safeMeta;
  return alert;
}

// Optional external notification integration. Disabled by default and never
// required: nothing is sent unless AUDIT_ALERT_WEBHOOK_ENABLED=true and
// AUDIT_ALERT_WEBHOOK_URL are both set. The payload contains no credentials,
// raw IPs, emails or tokens; delivery failures are swallowed and logged without
// the URL (URLs can embed secrets).
async function notifyExternalAlert(alert: SecurityAlert): Promise<void> {
  const url = (process.env.AUDIT_ALERT_WEBHOOK_URL || '').trim();
  const enabled = (process.env.AUDIT_ALERT_WEBHOOK_ENABLED || '').trim().toLowerCase() === 'true';
  if (!enabled || !url) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  timer.unref();
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'nexa_security_alert', alert: serializeAlert(alert) }),
      signal: controller.signal,
    });
  } catch {
    console.error(
      JSON.stringify({
        logKind: 'audit_alert_delivery_failed',
        alertType: alert.alertType,
        severity: alert.severity,
        requestId: alert.requestId,
        timestamp: new Date().toISOString(),
      }),
    );
  } finally {
    clearTimeout(timer);
  }
}

interface ThresholdAlertOptions {
  alertType: SecurityAlertType;
  counterName: string;
  scope: string;
  threshold: number;
  windowMinutes: number;
  event: AuditEvent;
  metadata?: Record<string, unknown>;
}

async function evaluateThresholdAlert(
  options: ThresholdAlertOptions,
): Promise<{ emitted: boolean; count: number; threshold: number; windowSeconds: number }> {
  const windowMs = options.windowMinutes * 60_000;
  const windowSeconds = Math.round(windowMs / 1000);
  const { count } = await incrementAlertCounter(options.counterName, options.scope, windowMs);
  if (count < options.threshold) {
    return { emitted: false, count, threshold: options.threshold, windowSeconds };
  }

  const claimed = await claimAlertCooldown(options.alertType, options.scope, alertCooldownMs());
  if (!claimed) {
    return { emitted: false, count, threshold: options.threshold, windowSeconds };
  }

  const alert = buildAlert(
    options.alertType,
    options.event.requestId,
    count,
    options.threshold,
    windowSeconds,
    options.metadata,
  );
  logAlertLine(alert);
  try {
    await writeAlert(alert);
  } catch {
    logAlertLine(alert, true);
  }
  void notifyExternalAlert(alert);
  return { emitted: true, count, threshold: options.threshold, windowSeconds };
}

async function recordDerivedEvent(
  source: AuditEvent,
  eventType: AuditEventType,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await recordAuditEvent({
    eventType,
    action,
    result: 'FAILURE',
    requestId: source.requestId,
    actor: source.actor,
    sessionId: source.sessionId,
    clientIp: source.clientIp,
    resourceId: source.resourceId,
    metadata,
    skipAlerts: true,
  });
}

async function processAlertRules(event: AuditEvent): Promise<void> {
  switch (event.eventType) {
    case 'auth.login.failed': {
      const result = await evaluateThresholdAlert({
        alertType: 'alert.repeated_failed_login',
        counterName: 'failed_login',
        scope: event.clientIp || event.actor || 'unknown',
        threshold: readThreshold('AUDIT_ALERT_FAILED_LOGIN_THRESHOLD', 5),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_FAILED_LOGIN_WINDOW_MINUTES', 15),
        event,
      });
      if (result.emitted) {
        await recordDerivedEvent(event, 'security.auth_failures.repeated', 'alert.repeated_failed_login', {
          scope: 'login',
          count: result.count,
          threshold: result.threshold,
          windowSeconds: result.windowSeconds,
        });
      }
      return;
    }

    case 'auth.account.locked': {
      await evaluateThresholdAlert({
        alertType: 'alert.account_locked',
        counterName: 'account_locked',
        scope: event.actor || event.clientIp || 'unknown',
        threshold: 1,
        windowMinutes: readWindowMinutes('AUDIT_ALERT_ACCOUNT_LOCKED_WINDOW_MINUTES', 15),
        event,
      });
      return;
    }

    case 'session.ws_ticket.reuse_suspected': {
      await evaluateThresholdAlert({
        alertType: 'alert.ws_ticket_reuse',
        counterName: 'ws_ticket_reuse',
        scope: event.clientIp || 'unknown',
        threshold: readThreshold('AUDIT_ALERT_TICKET_REUSE_THRESHOLD', 1),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_TICKET_REUSE_WINDOW_MINUTES', 5),
        event,
      });
      return;
    }

    case 'device.light.unauthorized':
    case 'session.ws_connection.rejected': {
      const result = await evaluateThresholdAlert({
        alertType: 'alert.repeated_unauthorized',
        counterName: 'unauthorized_requests',
        scope: event.clientIp || 'unknown',
        threshold: readThreshold('AUDIT_ALERT_UNAUTHORIZED_THRESHOLD', 5),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_UNAUTHORIZED_WINDOW_MINUTES', 5),
        event,
      });
      if (result.emitted) {
        await recordDerivedEvent(event, 'security.request.suspicious', 'alert.repeated_unauthorized', {
          scope: 'unauthorized',
          count: result.count,
          threshold: result.threshold,
          windowSeconds: result.windowSeconds,
        });
      }
      return;
    }

    case 'auth.token.invalid':
    case 'auth.token.revoked': {
      const result = await evaluateThresholdAlert({
        alertType: 'alert.unexpected_auth_failures',
        counterName: 'auth_failures',
        scope: event.clientIp || 'unknown',
        threshold: readThreshold('AUDIT_ALERT_AUTH_FAILURE_THRESHOLD', 10),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_AUTH_FAILURE_WINDOW_MINUTES', 5),
        event,
      });
      if (result.emitted) {
        await recordDerivedEvent(event, 'security.auth_failures.repeated', 'alert.unexpected_auth_failures', {
          scope: 'token',
          count: result.count,
          threshold: result.threshold,
          windowSeconds: result.windowSeconds,
        });
      }
      return;
    }

    case 'security.rate_limit.exceeded': {
      const limiter = typeof event.metadata.limiter === 'string' ? event.metadata.limiter : 'unknown';
      await evaluateThresholdAlert({
        alertType: 'alert.excessive_rate_limit',
        counterName: 'rate_limit',
        scope: `${event.clientIp || 'unknown'}|${limiter}`,
        threshold: readThreshold('AUDIT_ALERT_RATE_LIMIT_THRESHOLD', 10),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_RATE_LIMIT_WINDOW_MINUTES', 5),
        event,
        metadata: { limiter },
      });
      return;
    }

    case 'auth.refresh.reuse_detected': {
      await evaluateThresholdAlert({
        alertType: 'alert.refresh_token_reuse',
        counterName: 'refresh_reuse',
        scope: event.clientIp || 'unknown',
        threshold: readThreshold('AUDIT_ALERT_REFRESH_REUSE_THRESHOLD', 1),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_REFRESH_REUSE_WINDOW_MINUTES', 5),
        event,
      });
      return;
    }

    case 'security.store.failure': {
      await evaluateThresholdAlert({
        alertType: 'alert.security_store_failure',
        counterName: 'store_failure',
        scope: 'security_store',
        threshold: readThreshold('AUDIT_ALERT_STORE_FAILURE_THRESHOLD', 1),
        windowMinutes: readWindowMinutes('AUDIT_ALERT_STORE_FAILURE_WINDOW_MINUTES', 5),
        event,
        metadata: {
          operation: typeof event.metadata.operation === 'string' ? event.metadata.operation : 'unknown',
        },
      });
      return;
    }

    default:
      return;
  }
}

// ===== Public audit entry point =====

export async function recordAuditEvent(input: AuditEventInput): Promise<void> {
  const event = buildAuditEvent(input);
  logAuditLine(event);
  try {
    await writeAuditEvent(event);
  } catch {
    // Storage failure must never break the caller. Keep a bounded in-memory
    // copy for replay after Redis recovers and emit a safe fallback line.
    queuePendingEvent(event);
    logAuditFallbackLine(event, 'storage_unavailable');
    scheduleRetryFlush();
    return;
  }

  // A successful write is also a recovery signal: try to drain older pending
  // events now instead of waiting for the retry timer.
  if (pendingEvents.length > 0 && !flushingPending) {
    void flushPendingEvents();
  }

  if (!input.skipAlerts) {
    try {
      await processAlertRules(event);
    } catch (error) {
      logInternalAlertError(error);
    }
  }
}

installAuditHooks();
