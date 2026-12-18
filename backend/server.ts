import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import { WebSocket, WebSocketServer } from 'ws';
import fetchHA, { type RequestInit as NodeFetchRequestInit } from 'node-fetch';
import { SocksProxyAgent } from 'socks-proxy-agent';
import {
  addActivity,
  clearActivities,
  listActivities,
  loadActivityStore,
  type ActivityRecord,
} from './activityStore.js';
import {
  AiError,
  chatCompletion,
  checkRateLimit,
  getAiSettings,
  getPublicAiSettings,
  type ChatMessage,
} from './aiService.js';
import { computeInsights, computeSuggestions } from './insights.js';
import {
  clearLoginFailures,
  getClientIp,
  getLoginBlock,
  isAuthConfigured,
  issueAccessToken,
  recordLoginFailure,
  requireAuth,
  revokeToken,
  verifyAccessToken,
  verifyCredentials,
  type AuthRequest,
} from './auth.js';
import {
  addEnergySamples,
  buildEnergySummary,
  energyKwh,
  isEnergySensor,
  isPowerSensor,
  loadEnergyStore,
  powerWatts,
} from './energyStore.js';
import {
  addHistory,
  addOverride,
  clearHistory,
  findAutomation,
  findSchedule,
  getAutomations,
  getHistory,
  getOverrides,
  getSchedules,
  loadAutomationStore,
  newAutomationId,
  newScheduleId,
  pruneOverrides,
  removeAutomation,
  removeOverride,
  removeSchedule,
  upsertAutomation,
  upsertSchedule,
  type Automation,
  type AutomationAction,
  type AutomationCondition,
  type ConditionType,
  type HistoryEntry,
  type HistoryEvent,
  type Schedule,
  type TriggerType,
} from './automationStore.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;

// Render runs behind a reverse proxy. Trust one proxy hop so req.ip is the real
// client IP (used by the login rate limiter).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Browser origins allowed to call this API. Set CORS_ORIGINS as a comma-separated
// list (for example https://my-app.web.app,https://my-app.firebaseapp.com).
// When it is not set, local Vite development origins and the Firebase preview
// origin below are allowed.
const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const FIREBASE_PREVIEW_ORIGINS = [
  'https://nexasmarthomeio--nexa-security-check-vbqyrlvw.web.app',
];
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
  .filter(Boolean);
const configuredOrigins = CORS_ORIGINS.length > 0 ? CORS_ORIGINS : DEFAULT_DEV_ORIGINS;
const allowedOrigins = new Set([...configuredOrigins, ...FIREBASE_PREVIEW_ORIGINS]);

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return false;
  const normalized = origin.trim().replace(/\/+$/, '').toLowerCase();
  return allowedOrigins.has(normalized);
}

// Basic security headers for API responses.
app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Reject browser requests from origins that are not on the allowlist.
// Requests without an Origin header (curl, server-to-server, health checks) pass
// through; they still need a valid JWT for every protected API route.
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin)) {
    return res.status(403).json({ success: false, error: 'Origin not allowed' });
  }
  next();
});

app.use(cors({
  origin: (origin, callback) => {
    // No Origin header: not a cross-origin browser request.
    if (!origin || isOriginAllowed(origin)) {
      callback(null, true);
      return;
    }
    callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  credentials: true,
  optionsSuccessStatus: 204,
  preflightContinue: false,
}));

app.use(express.json({ limit: '100kb' }));

// ===== Authentication =====
// Login is the only public /api route. All other /api routes need a valid JWT.
app.post('/api/auth/login', async (req: Request, res: Response) => {
  if (!isAuthConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Admin login is not configured on the server',
    });
  }

  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  // Ignore accidental leading/trailing spaces from copy-paste or autofill.
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  if (!email || !password || email.length > 254 || password.length > 200) {
    return res.status(400).json({ success: false, error: 'Email and password are required' });
  }

  const ip = getClientIp(req);
  const block = getLoginBlock(ip, email);
  if (block.blocked) {
    res.setHeader('Retry-After', String(block.retryAfterSeconds));
    return res.status(429).json({
      success: false,
      error: `Too many failed attempts. Try again in ${block.retryAfterSeconds} seconds.`,
      retryAfterSeconds: block.retryAfterSeconds,
    });
  }

  try {
    const ok = await verifyCredentials(email, password);
    if (!ok) {
      recordLoginFailure(ip, email);
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    clearLoginFailures(ip, email);
    const { token, expiresInSeconds, expiresAt } = issueAccessToken(email);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      token,
      expiresInSeconds,
      expiresAt,
      user: { email },
    });
  } catch (error) {
    console.error('Login failed:', error);
    return res.status(500).json({ success: false, error: 'Login failed' });
  }
});

// Current user (used by the frontend to check a saved session)
app.get('/api/auth/me', requireAuth, (req: Request, res: Response) => {
  const auth = (req as AuthRequest).auth;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, user: { email: auth?.email || '' } });
});

// Logout: revoke this token and close WebSocket clients that use it
app.post('/api/auth/logout', requireAuth, (req: Request, res: Response) => {
  const auth = (req as AuthRequest).auth;
  if (auth) revokeToken(auth.jti, auth.exp);
  closeWebSocketClientsForToken(auth?.jti);
  res.json({ success: true });
});

// Protect every other /api route (Home Assistant, AI, automations, activity, timers)
app.use('/api', requireAuth);

// Home Assistant configuration
const HA_BASE_URL = process.env.HA_BASE_URL || 'http://localhost:8123';
const HA_ACCESS_TOKEN = process.env.HA_ACCESS_TOKEN || '';
const WS_BASE_URL = process.env.WS_BASE_URL || HA_BASE_URL.replace('http://', 'ws://').replace('https://', 'wss://');

// Optional SOCKS5 proxy for Home Assistant traffic only (Tailscale userspace proxy).
// When SOCKS_PROXY_URL is empty, Home Assistant is reached directly (local development).
const SOCKS_PROXY_URL = (process.env.SOCKS_PROXY_URL || '').trim();
const haProxyAgent = SOCKS_PROXY_URL ? new SocksProxyAgent(SOCKS_PROXY_URL) : undefined;
console.log(
  haProxyAgent
    ? 'Home Assistant traffic will use the configured SOCKS5 proxy'
    : 'Home Assistant traffic will use a direct connection',
);

// Helper: fetch from Home Assistant with timeout
async function fetchFromHA(path: string, options: NodeFetchRequestInit = {}): Promise<any> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetchHA(`${HA_BASE_URL}${path}`, {
      ...options,
      headers: {
        'Authorization': `Bearer ${HA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
        ...(options.headers as Record<string, string> | undefined),
      },
      ...(haProxyAgent ? { agent: haProxyAgent } : {}),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HA API error: ${response.status} - ${errorText}`);
    }

    return await response.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

// Helper: call a Home Assistant service
async function callHaService(
  domain: string,
  service: string,
  entityId: string,
  data: Record<string, unknown> = {},
): Promise<void> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetchHA(`${HA_BASE_URL}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ entity_id: entityId, ...data }),
      ...(haProxyAgent ? { agent: haProxyAgent } : {}),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`HA service error: ${response.status} - ${errorText}`);
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

// Middleware to validate HA is configured
const requireHaConfig = (req: Request, res: Response, next: NextFunction) => {
  if (!HA_ACCESS_TOKEN) {
    return res.status(503).json({ error: 'Home Assistant not configured - missing access token' });
  }
  next();
};

// Activity events are persisted to data/activity.json (see activityStore.ts)

// Timer configuration storage
interface LightTimer {
  id: string;
  lightId: string;
  lightName: string;
  room: string;
  delayMinutes: number;
  isEnabled: boolean;
  triggeredAt?: string;
}

const lightTimers: LightTimer[] = [];

// Connected frontend WebSocket clients
const frontendClients: Set<WebSocket> = new Set();
// Token id (jti) for each authenticated frontend WebSocket client
const wsTokenJtis = new Map<WebSocket, string>();

function closeWebSocketClientsForToken(jti?: string): void {
  if (!jti) return;
  for (const [socket, socketJti] of wsTokenJtis) {
    if (socketJti !== jti) continue;
    wsTokenJtis.delete(socket);
    frontendClients.delete(socket);
    try {
      socket.close(4401, 'Session ended');
    } catch {
      // The socket may already be closed
    }
  }
}

// Home Assistant connection state
type HaWsStatus = 'disconnected' | 'connecting' | 'connected' | 'error';
type HaRestStatus = 'connected' | 'disconnected' | 'error';

let haWs: WebSocket | null = null;
let haWsStatus: HaWsStatus = 'disconnected';
let haWsError = '';
let reconnectTimeout: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let haMessageId = 1;
let pingInterval: NodeJS.Timeout | null = null;
let lastSync: string | null = null;

let restStatus: HaRestStatus = 'disconnected';
let restError = '';
let restCheckedAt = 0;
let restCheckPromise: Promise<void> | null = null;

function broadcast(payload: unknown): void {
  const msg = JSON.stringify(payload);
  frontendClients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) client.send(msg);
  });
}

function haStatusPayload() {
  return {
    configured: Boolean(HA_ACCESS_TOKEN),
    rest: restStatus,
    restError,
    ws: haWsStatus,
    wsError: haWsError,
    lastSync,
  };
}

async function checkHaRest(force = false): Promise<void> {
  if (!HA_ACCESS_TOKEN) {
    restStatus = 'disconnected';
    restError = 'Home Assistant access token is not configured';
    return;
  }
  if (!force && Date.now() - restCheckedAt < 5000) return;
  if (restCheckPromise) return restCheckPromise;

  restCheckPromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetchHA(`${HA_BASE_URL}/api/`, {
        headers: { Authorization: `Bearer ${HA_ACCESS_TOKEN}` },
        ...(haProxyAgent ? { agent: haProxyAgent } : {}),
        signal: controller.signal,
      });
      if (response.ok) {
        restStatus = 'connected';
        restError = '';
      } else if (response.status === 401 || response.status === 403) {
        restStatus = 'error';
        restError = 'Authentication failed - check HA_ACCESS_TOKEN';
      } else {
        restStatus = 'error';
        restError = `Home Assistant returned HTTP ${response.status}`;
      }
    } catch {
      restStatus = 'error';
      restError = 'Home Assistant REST API is unreachable';
    } finally {
      clearTimeout(timeout);
      restCheckedAt = Date.now();
      restCheckPromise = null;
    }
  })();

  return restCheckPromise;
}

function setHaWsStatus(status: HaWsStatus, error = ''): void {
  haWsStatus = status;
  haWsError = error;
  broadcast({ type: 'connection_status', haWs: status, haWsError: error });
}

function buildHaWsUrl(): string {
  const base = (process.env.WS_BASE_URL || WS_BASE_URL).replace(/\/+$/, '');
  if (base.endsWith('/api/websocket')) return base;
  return `${base}/api/websocket`;
}

function scheduleHaReconnect(): void {
  if (reconnectTimeout) return;
  const delay = Math.min(30_000, 1000 * 2 ** reconnectAttempts);
  reconnectAttempts += 1;
  reconnectTimeout = setTimeout(() => {
    reconnectTimeout = null;
    connectToHaWebSocket();
  }, delay);
}

function startHaPing(socket: WebSocket): void {
  stopHaPing();
  pingInterval = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: haMessageId++, type: 'ping' }));
    }
  }, 25_000);
}

function stopHaPing(): void {
  if (pingInterval) {
    clearInterval(pingInterval);
    pingInterval = null;
  }
}

function connectToHaWebSocket(): void {
  if (!HA_ACCESS_TOKEN) {
    setHaWsStatus('disconnected', 'Home Assistant access token is not configured');
    return;
  }
  if (haWs && (haWs.readyState === WebSocket.OPEN || haWs.readyState === WebSocket.CONNECTING)) {
    return;
  }

  setHaWsStatus('connecting');
  haWsError = '';

  let socket: WebSocket;
  try {
    socket = new WebSocket(buildHaWsUrl(), {
      headers: { Authorization: `Bearer ${HA_ACCESS_TOKEN}` },
      ...(haProxyAgent ? { agent: haProxyAgent } : {}),
    });
  } catch {
    setHaWsStatus('error', 'Could not create the Home Assistant WebSocket');
    scheduleHaReconnect();
    return;
  }

  haWs = socket;
  let authenticated = false;

  socket.onopen = () => {
    // Home Assistant sends auth_required first. The token is sent in onmessage.
  };

  socket.onmessage = (event) => {
    let data: any;
    try {
      data = JSON.parse(event.data.toString());
    } catch {
      return;
    }

    if (data.type === 'auth_required') {
      socket.send(JSON.stringify({ type: 'auth', access_token: HA_ACCESS_TOKEN }));
      return;
    }

    if (data.type === 'auth_invalid') {
      setHaWsStatus('error', 'Authentication failed - check HA_ACCESS_TOKEN');
      socket.close();
      return;
    }

    if (data.type === 'auth_ok') {
      authenticated = true;
      reconnectAttempts = 0;
      setHaWsStatus('connected');
      socket.send(
        JSON.stringify({ id: haMessageId++, type: 'subscribe_events', event_type: 'state_changed' }),
      );
      startHaPing(socket);
      return;
    }

    if (data.type === 'event' && data.event?.event_type === 'state_changed') {
      handleStateChanged(data.event.data);
      return;
    }

    if (data.type === 'pong') return;
  };

  socket.onerror = () => {
    if (!authenticated) haWsError = 'Cannot reach the Home Assistant WebSocket';
  };

  socket.onclose = () => {
    stopHaPing();
    if (haWs !== socket) return;
    haWs = null;
    if (authenticated) {
      setHaWsStatus('disconnected', 'WebSocket closed - reconnecting');
    } else {
      setHaWsStatus('error', haWsError || 'WebSocket connection failed');
    }
    scheduleHaReconnect();
  };
}

function handleStateChanged(payload: any): void {
  const { entity_id, new_state, old_state } = payload || {};
  if (!entity_id || !new_state) return;

  const oldStateStr = old_state?.state ?? 'unknown';
  const newStateStr = new_state.state ?? 'unknown';
  if (oldStateStr === newStateStr) return;

  const entityType = String(entity_id).split('.')[0];
  const attributes = new_state.attributes || {};
  const friendlyName = attributes.friendly_name || entity_id;
  const room = attributes.room || '';
  const timestamp = new Date().toISOString();
  lastSync = timestamp;

  broadcast({
    type: 'state_changed',
    entity_id,
    entity_name: friendlyName,
    room,
    old_state: oldStateStr,
    new_state: newStateStr,
    timestamp,
    attributes,
    last_changed: new_state.last_changed || timestamp,
  });

  const unavailable = newStateStr === 'unavailable' || newStateStr === 'unknown';
  const wasUnavailable = oldStateStr === 'unavailable' || oldStateStr === 'unknown';

  if (unavailable && !wasUnavailable) {
    void evaluateAutomationTriggers(entity_id, newStateStr, oldStateStr, friendlyName);
    recordActivityEvent({
      type: 'device_unavailable',
      entityId: entity_id,
      entityName: friendlyName,
      room,
      state: newStateStr,
      description: `${friendlyName} became unavailable`,
    });
    return;
  }

  if (!unavailable && wasUnavailable) {
    void evaluateAutomationTriggers(entity_id, newStateStr, oldStateStr, friendlyName);
    recordActivityEvent({
      type: 'device_available',
      entityId: entity_id,
      entityName: friendlyName,
      room,
      state: newStateStr,
      description: `${friendlyName} became available`,
    });
  }

  if (entityType === 'binary_sensor' && String(entity_id).includes('motion')) {
    void evaluateAutomationTriggers(entity_id, newStateStr, oldStateStr, friendlyName);
    if (newStateStr === 'on') {
      recordActivityEvent({
        type: 'motion_detected',
        entityId: entity_id,
        entityName: friendlyName,
        room,
        state: newStateStr,
        description: `Motion detected by ${friendlyName}`,
      });
    } else if (newStateStr === 'off') {
      recordActivityEvent({
        type: 'motion_cleared',
        entityId: entity_id,
        entityName: friendlyName,
        room,
        state: newStateStr,
        description: `Motion cleared by ${friendlyName}`,
      });
    }
  }

  if (entityType === 'light') {
    if (newStateStr === 'on' || newStateStr === 'off') {
      recordActivityEvent({
        type: newStateStr === 'on' ? 'light_on' : 'light_off',
        entityId: entity_id,
        entityName: friendlyName,
        room,
        state: newStateStr,
        description: `${friendlyName} turned ${newStateStr === 'on' ? 'ON' : 'OFF'}`,
      });

      void evaluateAutomationTriggers(entity_id, newStateStr, oldStateStr, friendlyName);
      checkLightTimers(entity_id, newStateStr);
    }
  }
}

function recordActivityEvent(event: Omit<ActivityRecord, 'id' | 'timestamp'>): void {
  const record = addActivity(event);
  if (!record) return;
  broadcast({ type: 'activity_event', event: record });
}

// ===== Phase 4 automation engine =====

const DEFAULT_COOLDOWN_SECONDS = 5;
const MAX_EXECUTIONS_PER_MINUTE = 10;
const LOOP_SUPPRESS_MS = 3000;
const OVERRIDE_MINUTES = 15;

let statesCache: { states: any[]; at: number } | null = null;
let sunCacheAt = 0;

// State changes caused by our own actions, used for loop protection
const recentActionTargets = new Map<string, number>();
const executionTimes = new Map<string, number[]>();

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function localHhMm(date: Date): string {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function minutesOfDay(value: string): number {
  const parts = value.split(':');
  return Number(parts[0] ?? 0) * 60 + Number(parts[1] ?? 0);
}

async function getAllStates(force = false): Promise<any[]> {
  if (!force && statesCache && Date.now() - statesCache.at < 3000) return statesCache.states;
  const states = await fetchFromHA('/api/states');
  statesCache = { states, at: Date.now() };
  return states;
}

async function getEntityState(entityId: string, force = false): Promise<any | null> {
  try {
    const states = await getAllStates(force);
    return states.find((state) => state.entity_id === entityId) || null;
  } catch (error) {
    console.error('Could not read entity state:', error);
    return null;
  }
}

async function getSunState(): Promise<any | null> {
  if (Date.now() - sunCacheAt < 10 * 60_000) {
    const cached = await getEntityState('sun.sun');
    if (cached) return cached;
  }
  const sun = await getEntityState('sun.sun', true);
  if (sun) sunCacheAt = Date.now();
  return sun;
}

function logAutomationEvent(
  automationId: string,
  automationName: string,
  event: HistoryEvent,
  result: 'success' | 'failed' | 'skipped',
  message: string,
): HistoryEntry {
  const entry = addHistory({ automationId, automationName, event, result, message });
  broadcast({ type: 'automation_history', entry });
  return entry;
}

async function evaluateAutomationTriggers(
  entityId: string,
  newState: string,
  oldState: string,
  entityName: string,
): Promise<void> {
  const triggerTypes: TriggerType[] = [];
  const nowUnavailable = newState === 'unavailable' || newState === 'unknown';
  const wasUnavailable = oldState === 'unavailable' || oldState === 'unknown';
  const domain = entityId.split('.')[0];

  if (nowUnavailable && !wasUnavailable) triggerTypes.push('device_unavailable');
  if (!nowUnavailable && wasUnavailable) triggerTypes.push('device_available');

  if (domain === 'binary_sensor' && entityId.includes('motion')) {
    if (newState === 'on') triggerTypes.push('motion_detected');
    if (newState === 'off') triggerTypes.push('motion_cleared');
  }

  if (domain === 'light') {
    if (newState === 'on') triggerTypes.push('light_on');
    if (newState === 'off') triggerTypes.push('light_off');
  }

  if (triggerTypes.length === 0) return;

  const matches = getAutomations().filter(
    (rule) =>
      rule.enabled && rule.trigger.entityId === entityId && triggerTypes.includes(rule.trigger.type),
  );
  if (matches.length === 0) return;

  const lastActionAt = recentActionTargets.get(entityId);
  const causedByThisApp = lastActionAt !== undefined && Date.now() - lastActionAt < LOOP_SUPPRESS_MS;

  for (const rule of matches) {
    if (causedByThisApp) {
      logAutomationEvent(
        rule.id,
        rule.name,
        'loop_blocked',
        'skipped',
        `Skipped: the state change on ${entityName} came from an action of this app (loop protection)`,
      );
      continue;
    }
    const label = `${(triggerTypes[0] ?? 'state change').replace(/_/g, ' ')} on ${entityName}`;
    await runAutomation(rule, { triggerLabel: `Trigger: ${label}` });
  }
}

async function runAutomation(
  rule: Automation,
  options: { manual?: boolean; triggerLabel?: string } = {},
): Promise<'success' | 'failed' | 'skipped'> {
  const manual = Boolean(options.manual);
  if (!manual && !rule.enabled) return 'skipped';

  logAutomationEvent(rule.id, rule.name, 'started', 'success', 'Automation started');
  if (manual) logAutomationEvent(rule.id, rule.name, 'manual_execution', 'success', 'Manual run requested');
  logAutomationEvent(
    rule.id,
    rule.name,
    'trigger_detected',
    'success',
    options.triggerLabel || 'Manual run',
  );

  const now = Date.now();
  if (!manual) {
    const recentRuns = (executionTimes.get(rule.id) || []).filter((time) => now - time < 60_000);
    if (recentRuns.length >= MAX_EXECUTIONS_PER_MINUTE) {
      executionTimes.set(rule.id, recentRuns);
      logAutomationEvent(
        rule.id,
        rule.name,
        'loop_blocked',
        'skipped',
        `Blocked: more than ${MAX_EXECUTIONS_PER_MINUTE} runs per minute (loop protection)`,
      );
      return 'skipped';
    }
    if (rule.lastExecuted && now - new Date(rule.lastExecuted).getTime() < rule.cooldownSeconds * 1000) {
      logAutomationEvent(
        rule.id,
        rule.name,
        'duplicate_suppressed',
        'skipped',
        `Skipped: cooldown of ${rule.cooldownSeconds}s is active`,
      );
      return 'skipped';
    }
  }

  const overrides = pruneOverrides();
  const conflict = overrides.find(
    (override) =>
      (override.automationIds.length === 0 || override.automationIds.includes(rule.id)) &&
      rule.actions.some((action) => action.entityId === override.entityId),
  );
  if (conflict) {
    logAutomationEvent(
      rule.id,
      rule.name,
      'override_active',
      'skipped',
      `Skipped: manual override is active for ${conflict.entityName} until ${new Date(conflict.until).toLocaleTimeString()}`,
    );
    return 'skipped';
  }

  const failure = await evaluateConditions(rule.conditions);
  if (failure) {
    rule.lastExecuted = new Date().toISOString();
    rule.lastResult = 'skipped';
    upsertAutomation(rule);
    broadcast({ type: 'automation_updated', automation: automationPayload(rule) });
    logAutomationEvent(rule.id, rule.name, 'conditions_failed', 'skipped', `Conditions failed: ${failure}`);
    return 'skipped';
  }
  logAutomationEvent(rule.id, rule.name, 'conditions_passed', 'success', 'All conditions passed');

  let failedActions = 0;
  for (const action of rule.actions) {
    try {
      const result = await executeAction(action);
      if (result.ok) {
        logAutomationEvent(rule.id, rule.name, 'action_executed', 'success', result.message);
      } else {
        failedActions += 1;
        logAutomationEvent(rule.id, rule.name, 'action_failed', 'failed', result.message);
      }
    } catch (error: any) {
      failedActions += 1;
      logAutomationEvent(
        rule.id,
        rule.name,
        'action_failed',
        'failed',
        `Could not run action: ${error.message || 'unknown error'}`,
      );
    }
  }

  rule.lastExecuted = new Date().toISOString();
  rule.lastResult = failedActions > 0 ? 'failed' : 'success';
  const runs = (executionTimes.get(rule.id) || []).filter((time) => Date.now() - time < 60_000);
  runs.push(Date.now());
  executionTimes.set(rule.id, runs);
  upsertAutomation(rule);

  broadcast({ type: 'automation_updated', automation: automationPayload(rule) });
  broadcast({
    type: 'automation_triggered',
    automationId: rule.id,
    automationName: rule.name,
    timestamp: rule.lastExecuted,
  });

  return failedActions > 0 ? 'failed' : 'success';
}

async function evaluateConditions(conditions: AutomationCondition[]): Promise<string | null> {
  if (!conditions || conditions.length === 0) return null;

  let states: any[];
  try {
    states = await getAllStates(true);
  } catch (error: any) {
    return `Could not read Home Assistant states: ${error.message || 'unknown error'}`;
  }
  const findState = (entityId: string) => states.find((state) => state.entity_id === entityId);
  const now = new Date();

  for (const condition of conditions) {
    switch (condition.type as ConditionType) {
      case 'time_range': {
        if (!condition.start || !condition.end) return 'Time range condition is missing a start or end time';
        const current = now.getHours() * 60 + now.getMinutes();
        const start = minutesOfDay(condition.start);
        const end = minutesOfDay(condition.end);
        const inside = start <= end ? current >= start && current < end : current >= start || current < end;
        if (!inside) return `Current time is outside ${condition.start}-${condition.end}`;
        break;
      }
      case 'day_of_week': {
        const days = condition.days || [];
        if (!days.includes(now.getDay())) return 'Today is not an allowed day of the week';
        break;
      }
      case 'light_state':
      case 'motion_state': {
        if (!condition.entityId) return 'State condition is missing an entity';
        const state = findState(condition.entityId);
        if (!state) return `${condition.entityName || condition.entityId} was not found`;
        if (state.state !== condition.state) {
          return `${condition.entityName || condition.entityId} is ${state.state}, expected ${condition.state}`;
        }
        break;
      }
      case 'availability': {
        if (!condition.entityId) return 'Availability condition is missing an entity';
        const state = findState(condition.entityId);
        if (!state) return `${condition.entityName || condition.entityId} was not found`;
        const unavailable = state.state === 'unavailable' || state.state === 'unknown';
        const wantAvailable = condition.state !== 'unavailable';
        if (wantAvailable === unavailable) {
          return `${condition.entityName || condition.entityId} is ${unavailable ? 'unavailable' : 'available'}`;
        }
        break;
      }
      case 'sun': {
        const sun = findState('sun.sun');
        if (!sun) return 'The sun.sun entity was not found';
        if (sun.state !== condition.state) return `Sun is ${sun.state}, expected ${condition.state}`;
        break;
      }
      default:
        return `Unknown condition type: ${condition.type}`;
    }
  }
  return null;
}

async function executeAction(action: AutomationAction): Promise<{ ok: boolean; message: string }> {
  const label = action.entityName || action.entityId;
  const state = await getEntityState(action.entityId, true);

  if (!state) return { ok: false, message: `Action target ${label} was not found in Home Assistant` };
  if (state.state === 'unavailable' || state.state === 'unknown') {
    return { ok: false, message: `Action target ${label} is unavailable - action not executed` };
  }

  const isScene = action.type === 'activate_scene';
  if (isScene && !action.entityId.startsWith('scene.')) {
    return { ok: false, message: `${label} is not a Home Assistant scene` };
  }
  if (!isScene && !action.entityId.startsWith('light.')) {
    return { ok: false, message: `${label} is not a light` };
  }

  let service = 'turn_on';
  const data: Record<string, unknown> = {};
  switch (action.type) {
    case 'turn_on':
      service = 'turn_on';
      break;
    case 'turn_off':
      service = 'turn_off';
      break;
    case 'toggle':
      service = 'toggle';
      break;
    case 'set_brightness':
      service = 'turn_on';
      data.brightness_pct = action.brightness ?? 100;
      break;
    case 'activate_scene':
      service = 'turn_on';
      break;
    default:
      return { ok: false, message: `Unknown action type: ${action.type}` };
  }

  // Mark the target before the service call: Home Assistant can send the
  // state_changed event before the HTTP response reaches us.
  recentActionTargets.set(action.entityId, Date.now());
  await callHaService(isScene ? 'scene' : 'light', service, action.entityId, data);
  recentActionTargets.set(action.entityId, Date.now());
  if (recentActionTargets.size > 200) {
    for (const [entity, time] of recentActionTargets) {
      if (Date.now() - time > 60_000) recentActionTargets.delete(entity);
    }
  }

  const description =
    action.type === 'set_brightness'
      ? `${label} brightness set to ${action.brightness ?? 100}%`
      : action.type === 'activate_scene'
        ? `Scene ${label} activated`
        : `${label} ${action.type.replace('_', ' ')}`;
  return { ok: true, message: description };
}

// ===== Scheduling =====

function computeNextRun(schedule: Schedule, from = new Date()): string | null {
  if (!schedule.enabled || schedule.days.length === 0) return null;
  const [hours = 0, minutes = 0] = schedule.time.split(':').map(Number);

  for (let offset = 0; offset < 8; offset += 1) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset);
    if (!schedule.days.includes(day.getDay())) continue;
    day.setHours(hours, minutes, 0, 0);
    if (day.getTime() > from.getTime()) return day.toISOString();
  }
  return null;
}

function computeNextAutomationRun(rule: Automation): string | null {
  if (!rule.enabled) return null;
  if (rule.trigger.type !== 'time' || !rule.trigger.time) return null;

  const dayConditions = rule.conditions.filter((condition) => condition.type === 'day_of_week');
  const allowedDays = new Set<number>();
  for (const condition of dayConditions) {
    for (const day of condition.days || []) allowedDays.add(day);
  }

  const from = new Date();
  const [hours = 0, minutes = 0] = rule.trigger.time.split(':').map(Number);
  for (let offset = 0; offset < 8; offset += 1) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset);
    if (allowedDays.size > 0 && !allowedDays.has(day.getDay())) continue;
    day.setHours(hours, minutes, 0, 0);
    if (day.getTime() > from.getTime()) return day.toISOString();
  }
  return null;
}

async function runSchedule(schedule: Schedule): Promise<void> {
  const historyId = `schedule:${schedule.id}`;
  logAutomationEvent(
    historyId,
    `Schedule: ${schedule.name}`,
    'trigger_detected',
    'success',
    `Scheduled time ${schedule.time} reached`,
  );

  const state = await getEntityState(schedule.lightId, true);
  if (!state) {
    logAutomationEvent(historyId, `Schedule: ${schedule.name}`, 'action_failed', 'failed', `Target ${schedule.lightName} was not found`);
    return;
  }
  if (state.state === 'unavailable' || state.state === 'unknown') {
    logAutomationEvent(
      historyId,
      `Schedule: ${schedule.name}`,
      'action_failed',
      'failed',
      `${schedule.lightName} is unavailable - schedule not executed`,
    );
    return;
  }

  try {
    recentActionTargets.set(schedule.lightId, Date.now());
    await callHaService('light', schedule.action === 'on' ? 'turn_on' : 'turn_off', schedule.lightId);
    recentActionTargets.set(schedule.lightId, Date.now());
    logAutomationEvent(
      historyId,
      `Schedule: ${schedule.name}`,
      'action_executed',
      'success',
      `${schedule.lightName} turned ${schedule.action.toUpperCase()}`,
    );
  } catch (error: any) {
    logAutomationEvent(
      historyId,
      `Schedule: ${schedule.name}`,
      'action_failed',
      'failed',
      `Could not run schedule: ${error.message || 'unknown error'}`,
    );
  }
}

let schedulerTimer: NodeJS.Timeout | null = null;

async function schedulerTick(): Promise<void> {
  const now = new Date();
  const time = localHhMm(now);
  const dateKey = localDateKey(now);
  const day = now.getDay();

  for (const rule of [...getAutomations()]) {
    if (!rule.enabled) continue;

    if (rule.trigger.type === 'time' && rule.trigger.time === time) {
      const key = `${dateKey}|${time}`;
      if (rule.lastTimeKey === key) continue;
      rule.lastTimeKey = key;
      upsertAutomation(rule);
      await runAutomation(rule, { triggerLabel: `Time trigger ${time}` });
      continue;
    }

    if (rule.trigger.type === 'sunrise' || rule.trigger.type === 'sunset') {
      const key = `${dateKey}|${rule.trigger.type}`;
      if (rule.lastTimeKey === key) continue;
      const sun = await getSunState();
      if (!sun) continue;
      const iso = rule.trigger.type === 'sunrise' ? sun.attributes?.next_rising : sun.attributes?.next_setting;
      const eventTime = iso ? new Date(iso).getTime() : Number.NaN;
      if (!Number.isFinite(eventTime)) continue;
      if (Math.abs(now.getTime() - eventTime) <= 90_000) {
        rule.lastTimeKey = key;
        upsertAutomation(rule);
        await runAutomation(rule, { triggerLabel: rule.trigger.type });
      }
      continue;
    }
  }

  for (const schedule of getSchedules()) {
    if (!schedule.enabled || schedule.time !== time || !schedule.days.includes(day)) continue;
    const key = `${dateKey}|${time}`;
    if (schedule.lastRunKey === key) continue;
    schedule.lastRunKey = key;
    schedule.lastRunAt = now.toISOString();
    upsertSchedule(schedule);
    broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
    await runSchedule(schedule);
  }

  const remainingOverrides = pruneOverrides();
  broadcast({ type: 'automation_overrides', overrides: remainingOverrides });
}

function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    schedulerTick().catch((error) => console.error('Scheduler error:', error));
  }, 15_000);
  console.log('Automation scheduler started (15 s cycle, server timezone)');
}

function schedulePayload(schedule: Schedule) {
  return { ...schedule, nextRun: computeNextRun(schedule) };
}

function automationPayload(rule: Automation) {
  return {
    ...rule,
    isEnabled: rule.enabled,
    lastTriggered: rule.lastExecuted,
    nextRun: computeNextAutomationRun(rule),
    entityId: rule.trigger.entityId || '',
    entityName: rule.trigger.entityName || rule.trigger.entityId || '',
    actionLightId: rule.actions[0]?.entityId || '',
    actionLightName: rule.actions[0]?.entityName || rule.actions[0]?.entityId || '',
  };
}

function checkLightTimers(entityId: string, newState: string) {
  lightTimers.forEach((timer) => {
    if (!timer.isEnabled) return;
    if (timer.lightId !== entityId) return;

    // If light turned ON, schedule auto-off after delay
    if (newState === 'on') {
      setTimeout(() => {
        // Turn off the light via HA API
        callHaService('light', 'turn_off', entityId).catch((err) => {
          console.error('Error auto-turning off light:', err);
        });

        timer.triggeredAt = new Date().toISOString();

        recordActivityEvent({
          type: 'light_off',
          entityId,
          entityName: timer.lightName,
          room: timer.room,
          state: 'off',
          description: `Auto-off timer: ${timer.lightName} turned OFF`,
        });

        const msg = JSON.stringify({
          type: 'timer_triggered',
          timerId: timer.id,
          lightId: entityId,
          lightName: timer.lightName,
          timestamp: new Date().toISOString(),
        });
        frontendClients.forEach((client) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(msg);
          }
        });
      }, timer.delayMinutes * 60 * 1000);
    }
  });
}

// Health check endpoint (public, minimal information for uptime checks).
// Detailed Home Assistant status is available on the authenticated /api/status route.
app.get('/health', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

// Full system status: backend, Home Assistant REST and Home Assistant WebSocket
app.get('/api/status', async (_req: Request, res: Response) => {
  await checkHaRest();
  res.json({
    success: true,
    backend: {
      status: 'connected',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
    },
    ha: haStatusPayload(),
  });
});

// Retry the Home Assistant connections
app.post('/api/ha/reconnect', async (_req: Request, res: Response) => {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }
  reconnectAttempts = 0;

  if (haWs) {
    const socket = haWs;
    haWs = null;
    stopHaPing();
    try {
      socket.close();
    } catch {
      // The socket may already be closed
    }
  }

  connectToHaWebSocket();
  await checkHaRest(true);
  res.json({ success: true, ha: haStatusPayload() });
});

// Get all HA entities
app.get('/api/ha/entities', requireHaConfig, async (_req: Request, res: Response) => {
  try {
    const entities = await fetchFromHA('/api/states');
    res.json({ success: true, entities, count: entities.length });
  } catch (error: any) {
    console.error('Error fetching HA entities:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get lights from HA
app.get('/api/ha/lights', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const entities = await fetchFromHA('/api/states');
    const lights = entities.filter((entity: any) => 
      entity.entity_id && entity.entity_id.startsWith('light.')
    );

    const formattedLights = lights.map((entity: any) => ({
      id: entity.entity_id,
      name: entity.attributes.friendly_name || entity.entity_id,
      room: entity.attributes.room || '',
      state: entity.state,
      available: entity.state !== 'unavailable',
      brightness: entity.attributes.brightness,
      brightnessPct:
        typeof entity.attributes.brightness === 'number'
          ? Math.round((entity.attributes.brightness / 255) * 100)
          : null,
      color: entity.attributes.rgb_color,
      lastChanged: entity.last_changed || null,
    }));

    res.json({ success: true, lights: formattedLights });
  } catch (error: any) {
    console.error('Error fetching lights:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get motion sensors from HA
app.get('/api/ha/motion-sensors', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const entities = await fetchFromHA('/api/states');
    const sensors = entities.filter((entity: any) => 
      entity.entity_id && entity.entity_id.startsWith('binary_sensor.') && 
      entity.entity_id.includes('motion')
    );

    const formattedSensors = sensors.map((entity: any) => ({
      id: entity.entity_id,
      name: entity.attributes.friendly_name || entity.entity_id,
      room: entity.attributes.room || '',
      motionDetected: entity.state === 'on' || entity.attributes.is_motion_detected === true,
      unavailable: entity.state === 'unavailable',
      lastDetected: entity.attributes.last_motion_detected || null,
      lastUpdate: entity.last_changed || entity.last_updated || null,
    }));

    res.json({ success: true, sensors: formattedSensors });
  } catch (error: any) {
    console.error('Error fetching motion sensors:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Toggle a light via HA API
app.post('/api/ha/lights/:entity_id/toggle', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const rawEntityId = req.params.entity_id as string;
    // Accept both "light.living_room" and "living_room"
    const entity_id = rawEntityId.includes('.') ? rawEntityId : `light.${rawEntityId}`;

    // Get current state first
    const stateData = await fetchFromHA(`/api/states/${entity_id}`);
    const currentState = stateData.state;
    if (currentState === 'unavailable' || currentState === 'unknown') {
      return res.status(409).json({ success: false, error: `${entity_id} is unavailable` });
    }
    const newState = currentState === 'on' ? 'off' : 'on';

    // Call HA service to toggle
    await callHaService('light', newState === 'on' ? 'turn_on' : 'turn_off', entity_id);

    // Manual control from the UI creates a temporary override for automations
    // that would change the same light. The automations stay enabled.
    const affectedAutomations = getAutomations().filter(
      (rule) => rule.enabled && rule.actions.some((action) => action.entityId === entity_id),
    );
    if (affectedAutomations.length > 0) {
      addOverride({
        entityId: entity_id,
        entityName: stateData.attributes?.friendly_name || entity_id,
        automationIds: affectedAutomations.map((rule) => rule.id),
        minutes: OVERRIDE_MINUTES,
      });
      broadcast({ type: 'automation_overrides', overrides: getOverrides() });
      logAutomationEvent(
        'manual-override',
        'Manual override',
        'manual_execution',
        'success',
        `Manual control of ${stateData.attributes?.friendly_name || entity_id}. ${affectedAutomations.length} automation(s) paused for ${OVERRIDE_MINUTES} minutes.`,
      );
    }

    res.json({ success: true, entity_id, newState });
  } catch (error: any) {
    console.error('Error toggling light:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Device and light summary for the dashboard
app.get('/api/ha/summary', requireHaConfig, async (_req: Request, res: Response) => {
  try {
    const states = await fetchFromHA('/api/states');
    const isUnavailable = (state: any) => state.state === 'unavailable' || state.state === 'unknown';
    const lights = states.filter((state: any) => state.entity_id?.startsWith('light.'));
    const motionSensors = states.filter(
      (state: any) =>
        state.entity_id?.startsWith('binary_sensor.') && state.entity_id.includes('motion'),
    );
    const deviceDomains = new Set([
      'light',
      'switch',
      'sensor',
      'binary_sensor',
      'cover',
      'climate',
      'fan',
      'lock',
    ]);
    const devices = states.filter((state: any) =>
      deviceDomains.has(String(state.entity_id).split('.')[0] ?? ''),
    );

    res.json({
      success: true,
      summary: {
        lights: {
          total: lights.length,
          on: lights.filter((light: any) => light.state === 'on').length,
          off: lights.filter((light: any) => light.state === 'off').length,
          unavailable: lights.filter(isUnavailable).length,
        },
        motion: {
          total: motionSensors.length,
          active: motionSensors.filter((sensor: any) => sensor.state === 'on').length,
          clear: motionSensors.filter((sensor: any) => sensor.state === 'off').length,
          unavailable: motionSensors.filter(isUnavailable).length,
        },
        devices: {
          total: devices.length,
          available: devices.filter((device: any) => !isUnavailable(device)).length,
          unavailable: devices.filter(isUnavailable).length,
        },
        lastSync,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching summary:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Home Assistant automations (monitoring only)
app.get('/api/ha/automations', requireHaConfig, async (_req: Request, res: Response) => {
  try {
    const states = await fetchFromHA('/api/states');
    const automations = states
      .filter((state: any) => state.entity_id?.startsWith('automation.'))
      .map((state: any) => ({
        id: state.entity_id,
        name: state.attributes?.friendly_name || state.entity_id,
        state: state.state,
        enabled: state.state === 'on',
        lastTriggered: state.attributes?.last_triggered || null,
        lastChanged: state.last_changed || null,
      }));

    res.json({ success: true, automations, count: automations.length, lastSync });
  } catch (error: any) {
    console.error('Error fetching automations:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get activity events
app.get('/api/activity', (req: Request, res: Response) => {
  let events = listActivities();

  const type = typeof req.query.type === 'string' ? req.query.type : '';
  if (type) {
    events = events.filter((event) => event.type === type);
  }

  const requestedLimit = Number(req.query.limit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(2000, Math.max(1, requestedLimit))
    : 2000;

  res.json({ success: true, events: events.slice(0, limit), count: events.length });
});

// Clear activity history
app.delete('/api/activity', async (_req: Request, res: Response) => {
  try {
    await clearActivities();
    broadcast({ type: 'activity_cleared' });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get light timers
app.get('/api/timers', (req: Request, res: Response) => {
  res.json({ success: true, timers: lightTimers });
});

// Add/update light timer
app.post('/api/timers', (req: Request, res: Response) => {
  try {
    const { id, lightId, lightName, room, delayMinutes, isEnabled } = req.body;

    if (typeof lightId !== 'string' || !lightId.trim() || typeof lightName !== 'string' || !lightName.trim()) {
      return res.status(400).json({ error: 'lightId and lightName are required' });
    }

    const delay = Number(delayMinutes);
    if (!Number.isFinite(delay) || delay < 1 || delay > 1440) {
      return res.status(400).json({ error: 'delayMinutes must be between 1 and 1440' });
    }

    const timer: LightTimer = {
      id: typeof id === 'string' && id ? id : `timer_${Date.now()}`,
      lightId,
      lightName,
      room: typeof room === 'string' ? room : '',
      delayMinutes: delay,
      isEnabled: isEnabled !== false,
    };

    const existingIndex = lightTimers.findIndex((t) => t.id === timer.id);
    if (existingIndex >= 0) {
      lightTimers[existingIndex] = timer;
    } else {
      lightTimers.push(timer);
    }

    res.json({ success: true, timer });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Delete light timer
app.delete('/api/timers/:id', (req: Request, res: Response) => {
  const index = lightTimers.findIndex((t) => t.id === req.params.id);
  if (index < 0) {
    return res.status(404).json({ error: 'Timer not found' });
  }
  lightTimers.splice(index, 1);
  res.json({ success: true });
});

// ===== Phase 4: automation management API =====

const TRIGGER_TYPES: TriggerType[] = [
  'motion_detected',
  'motion_cleared',
  'light_on',
  'light_off',
  'device_available',
  'device_unavailable',
  'time',
  'sunrise',
  'sunset',
];

const CONDITION_TYPES: ConditionType[] = [
  'time_range',
  'day_of_week',
  'light_state',
  'motion_state',
  'availability',
  'sun',
];

const ACTION_TYPES = ['turn_on', 'turn_off', 'toggle', 'set_brightness', 'activate_scene'];
const HHMM_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildTriggerPayload(trigger: any): Automation['trigger'] {
  const payload: Automation['trigger'] = { type: trigger.type };
  if (trigger.type === 'time') {
    payload.time = trigger.time;
  } else if (trigger.type !== 'sunrise' && trigger.type !== 'sunset') {
    payload.entityId = asTrimmedString(trigger.entityId);
    payload.entityName = asTrimmedString(trigger.entityName) || payload.entityId;
  }
  return payload;
}

function normalizeAutomationInput(
  body: any,
): { automation?: Automation; error?: string } {
  let payload = body || {};

  // Accept the old Phase 2/3 shape: entityId + triggerState + actionLightId
  if (!payload.trigger && payload.entityId && payload.triggerState && payload.actionLightId) {
    const domain = String(payload.entityId).split('.')[0];
    const isOn = payload.triggerState === 'on';
    const triggerType: TriggerType =
      domain === 'light'
        ? isOn
          ? 'light_on'
          : 'light_off'
        : domain === 'binary_sensor'
          ? isOn
            ? 'motion_detected'
            : 'motion_cleared'
          : isOn
            ? 'device_available'
            : 'device_unavailable';
    payload = {
      id: payload.id,
      name: payload.name,
      description: payload.description || '',
      enabled: payload.isEnabled !== false,
      trigger: {
        type: triggerType,
        entityId: payload.entityId,
        entityName: payload.entityName,
      },
      conditions: [],
      actions: [
        {
          type: isOn ? 'turn_on' : 'turn_off',
          entityId: payload.actionLightId,
          entityName: payload.actionLightName,
        },
      ],
    };
  }

  const name = asTrimmedString(payload.name);
  if (!name) return { error: 'Automation name is required' };
  if (name.length > 80) return { error: 'Automation name is too long (max 80 characters)' };

  const description = typeof payload.description === 'string' ? payload.description.trim() : '';
  if (description.length > 500) return { error: 'Description is too long (max 500 characters)' };

  const trigger = payload.trigger;
  if (!trigger || typeof trigger !== 'object') return { error: 'Automation trigger is required' };
  if (!TRIGGER_TYPES.includes(trigger.type)) return { error: `Unknown trigger type: ${trigger.type}` };

  if (trigger.type === 'time') {
    if (typeof trigger.time !== 'string' || !HHMM_PATTERN.test(trigger.time)) {
      return { error: 'Time trigger needs a time in HH:MM format' };
    }
  } else if (trigger.type !== 'sunrise' && trigger.type !== 'sunset') {
    if (!asTrimmedString(trigger.entityId).includes('.')) {
      return { error: `The ${trigger.type.replace('_', ' ')} trigger needs an entity` };
    }
  }

  const conditionsInput = Array.isArray(payload.conditions) ? payload.conditions : [];
  if (conditionsInput.length > 10) return { error: 'Too many conditions (max 10)' };
  const conditions: AutomationCondition[] = [];

  for (const raw of conditionsInput) {
    if (!raw || !CONDITION_TYPES.includes(raw.type)) {
      return { error: `Unknown condition type: ${raw?.type}` };
    }
    const condition: AutomationCondition = { type: raw.type };

    if (raw.type === 'time_range') {
      if (typeof raw.start !== 'string' || !HHMM_PATTERN.test(raw.start)) {
        return { error: 'Time range condition needs a start time in HH:MM format' };
      }
      if (typeof raw.end !== 'string' || !HHMM_PATTERN.test(raw.end)) {
        return { error: 'Time range condition needs an end time in HH:MM format' };
      }
      condition.start = raw.start;
      condition.end = raw.end;
    } else if (raw.type === 'day_of_week') {
      const days = Array.isArray(raw.days)
        ? raw.days.filter((day: unknown) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6)
        : [];
      if (days.length === 0) return { error: 'Day of week condition needs at least one day' };
      condition.days = days;
    } else if (raw.type === 'light_state' || raw.type === 'motion_state') {
      if (!asTrimmedString(raw.entityId).includes('.')) {
        return { error: `${raw.type.replace('_', ' ')} condition needs an entity` };
      }
      if (raw.state !== 'on' && raw.state !== 'off') {
        return { error: `${raw.type.replace('_', ' ')} condition state must be "on" or "off"` };
      }
      condition.entityId = asTrimmedString(raw.entityId);
      condition.entityName = asTrimmedString(raw.entityName) || condition.entityId;
      condition.state = raw.state;
    } else if (raw.type === 'availability') {
      if (!asTrimmedString(raw.entityId).includes('.')) {
        return { error: 'Availability condition needs an entity' };
      }
      if (raw.state !== 'available' && raw.state !== 'unavailable') {
        return { error: 'Availability condition state must be "available" or "unavailable"' };
      }
      condition.entityId = asTrimmedString(raw.entityId);
      condition.entityName = asTrimmedString(raw.entityName) || condition.entityId;
      condition.state = raw.state;
    } else if (raw.type === 'sun') {
      if (raw.state !== 'above_horizon' && raw.state !== 'below_horizon') {
        return { error: 'Sun condition state must be "above_horizon" or "below_horizon"' };
      }
      condition.state = raw.state;
    }

    conditions.push(condition);
  }

  const actionsInput = Array.isArray(payload.actions) ? payload.actions : [];
  if (actionsInput.length === 0) return { error: 'Automation needs at least one action' };
  if (actionsInput.length > 10) return { error: 'Too many actions (max 10)' };
  const actions: AutomationAction[] = [];

  for (const raw of actionsInput) {
    if (!raw || !ACTION_TYPES.includes(raw.type)) {
      return { error: `Unknown action type: ${raw?.type}` };
    }
    const entityId = asTrimmedString(raw.entityId);
    if (!entityId.includes('.')) return { error: `Action ${raw.type.replace('_', ' ')} needs a target entity` };

    const action: AutomationAction = {
      type: raw.type,
      entityId,
      entityName: asTrimmedString(raw.entityName) || entityId,
    };

    if (raw.type === 'activate_scene') {
      if (!entityId.startsWith('scene.')) return { error: `${entityId} is not a scene entity` };
    } else if (!entityId.startsWith('light.')) {
      return { error: `${entityId} is not a light entity` };
    }

    if (raw.type === 'set_brightness') {
      const brightness = Number(raw.brightness);
      if (!Number.isFinite(brightness) || brightness < 1 || brightness > 100) {
        return { error: 'Brightness must be between 1 and 100 percent' };
      }
      action.brightness = Math.round(brightness);
    }

    actions.push(action);
  }

  const cooldownRaw = payload.cooldownSeconds ?? payload.cooldown;
  const cooldownSeconds =
    cooldownRaw === undefined || cooldownRaw === null ? DEFAULT_COOLDOWN_SECONDS : Number(cooldownRaw);
  if (!Number.isFinite(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 3600) {
    return { error: 'Cooldown must be between 0 and 3600 seconds' };
  }

  const requestedId = asTrimmedString(payload.id);
  const existing = requestedId ? findAutomation(requestedId) : undefined;

  const automation: Automation = {
    id: existing?.id || newAutomationId(),
    name,
    description,
    trigger: buildTriggerPayload(trigger),
    conditions,
    actions,
    enabled:
      payload.enabled === undefined && payload.isEnabled === undefined
        ? true
        : payload.enabled !== undefined
          ? Boolean(payload.enabled)
          : Boolean(payload.isEnabled),
    createdAt: existing?.createdAt || new Date().toISOString(),
    lastExecuted: existing?.lastExecuted || null,
    lastResult: existing?.lastResult || null,
    cooldownSeconds: Math.round(cooldownSeconds),
    lastTimeKey:
      trigger.type === existing?.trigger.type ? existing?.lastTimeKey || null : null,
  };

  return { automation };
}

function normalizeScheduleInput(body: any): { schedule?: Schedule; error?: string } {
  const name = asTrimmedString(body?.name);
  if (!name) return { error: 'Schedule name is required' };
  if (name.length > 80) return { error: 'Schedule name is too long (max 80 characters)' };

  const lightId = asTrimmedString(body?.lightId);
  if (!lightId.startsWith('light.')) return { error: 'Schedule needs a light entity' };

  const action = body?.action;
  if (action !== 'on' && action !== 'off') return { error: 'Schedule action must be "on" or "off"' };

  const time = body?.time;
  if (typeof time !== 'string' || !HHMM_PATTERN.test(time)) {
    return { error: 'Schedule time must be in HH:MM format' };
  }

  const days = Array.isArray(body?.days)
    ? body.days.filter((day: unknown) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6)
    : [0, 1, 2, 3, 4, 5, 6];
  if (days.length === 0) return { error: 'Schedule needs at least one day' };

  const requestedId = asTrimmedString(body?.id);
  const existing = requestedId ? findSchedule(requestedId) : undefined;
  const schedule: Schedule = {
    id: existing?.id || newScheduleId(),
    name,
    lightId,
    lightName: asTrimmedString(body?.lightName) || lightId,
    action,
    time,
    days,
    enabled: body?.enabled === undefined ? true : Boolean(body.enabled),
    createdAt: existing?.createdAt || new Date().toISOString(),
    lastRunKey: existing?.lastRunKey || null,
    lastRunAt: existing?.lastRunAt || null,
  };

  return { schedule };
}

// List custom automations created in NEXA
app.get('/api/automations', (_req: Request, res: Response) => {
  res.json({
    success: true,
    rules: getAutomations().map(automationPayload),
    overrides: getOverrides(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    count: getAutomations().length,
  });
});

// Create or update an automation
app.post('/api/automations', (req: Request, res: Response) => {
  try {
    const { automation, error } = normalizeAutomationInput(req.body);
    if (!automation) return res.status(400).json({ success: false, error });

    upsertAutomation(automation);
    broadcast({ type: 'automation_updated', automation: automationPayload(automation) });
    res.json({ success: true, rule: automationPayload(automation), automation });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Execution history (filters: automationId, event, result, search, limit)
app.get('/api/automations/history', (req: Request, res: Response) => {
  let entries = getHistory();
  const automationId = asTrimmedString(req.query.automationId);
  const event = asTrimmedString(req.query.event);
  const result = asTrimmedString(req.query.result);
  const search = asTrimmedString(req.query.search).toLowerCase();

  if (automationId) entries = entries.filter((entry) => entry.automationId === automationId);
  if (event) entries = entries.filter((entry) => entry.event === event);
  if (result) entries = entries.filter((entry) => entry.result === result);
  if (search) {
    entries = entries.filter(
      (entry) =>
        entry.automationName.toLowerCase().includes(search) ||
        entry.message.toLowerCase().includes(search),
    );
  }

  const requestedLimit = Number(req.query.limit);
  const limit = Number.isFinite(requestedLimit)
    ? Math.min(2000, Math.max(1, requestedLimit))
    : 500;

  res.json({ success: true, entries: entries.slice(0, limit), count: entries.length });
});

app.delete('/api/automations/history', (_req: Request, res: Response) => {
  clearHistory();
  broadcast({ type: 'automation_history_cleared' });
  res.json({ success: true });
});

// Manual overrides
app.get('/api/automations/overrides', (_req: Request, res: Response) => {
  res.json({ success: true, overrides: pruneOverrides() });
});

app.post('/api/automations/overrides', (req: Request, res: Response) => {
  try {
    const entityId = asTrimmedString(req.body?.entityId);
    if (!entityId.includes('.')) return res.status(400).json({ success: false, error: 'entityId is required' });

    const minutes = Number(req.body?.minutes ?? OVERRIDE_MINUTES);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      return res.status(400).json({ success: false, error: 'Override minutes must be between 1 and 1440' });
    }

    const automationIds = getAutomations()
      .filter((rule) => rule.actions.some((action) => action.entityId === entityId))
      .map((rule) => rule.id);
    if (automationIds.length === 0) {
      return res.status(400).json({ success: false, error: 'No automation targets this device' });
    }

    const override = addOverride({
      entityId,
      entityName: asTrimmedString(req.body?.entityName) || entityId,
      automationIds,
      minutes,
    });
    broadcast({ type: 'automation_overrides', overrides: getOverrides() });
    res.json({ success: true, override });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.delete('/api/automations/overrides/:id', (req: Request, res: Response) => {
  if (!removeOverride(String(req.params.id))) {
    return res.status(404).json({ success: false, error: 'Override not found' });
  }
  broadcast({ type: 'automation_overrides', overrides: getOverrides() });
  res.json({ success: true });
});

// Enable or disable an automation
app.post('/api/automations/:id/enable', (req: Request, res: Response) => {
  const rule = findAutomation(String(req.params.id));
  if (!rule) return res.status(404).json({ success: false, error: 'Automation not found' });

  rule.enabled = Boolean(req.body?.enabled);
  upsertAutomation(rule);
  logAutomationEvent(
    rule.id,
    rule.name,
    rule.enabled ? 'automation_enabled' : 'automation_disabled',
    'success',
    rule.enabled ? 'Automation enabled' : 'Automation disabled',
  );
  broadcast({ type: 'automation_updated', automation: automationPayload(rule) });
  res.json({ success: true, automation: automationPayload(rule) });
});

// Run an automation manually
app.post('/api/automations/:id/run', async (req: Request, res: Response) => {
  const rule = findAutomation(String(req.params.id));
  if (!rule) return res.status(404).json({ success: false, error: 'Automation not found' });

  const result = await runAutomation(rule, {
    manual: true,
    triggerLabel: 'Manual run from NEXA',
  });
  res.json({ success: true, result, automation: automationPayload(rule) });
});

// Delete an automation (custom automations only)
app.delete('/api/automations/:id', (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!removeAutomation(id)) {
    return res.status(404).json({ success: false, error: 'Automation not found' });
  }
  broadcast({ type: 'automation_updated', deletedId: id });
  res.json({ success: true });
});

// ===== Schedules =====

app.get('/api/schedules', (_req: Request, res: Response) => {
  res.json({
    success: true,
    schedules: getSchedules().map(schedulePayload),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    count: getSchedules().length,
  });
});

app.post('/api/schedules', (req: Request, res: Response) => {
  try {
    const { schedule, error } = normalizeScheduleInput(req.body);
    if (!schedule) return res.status(400).json({ success: false, error });

    upsertSchedule(schedule);
    broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
    res.json({ success: true, schedule: schedulePayload(schedule) });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/schedules/:id/enable', (req: Request, res: Response) => {
  const schedule = findSchedule(String(req.params.id));
  if (!schedule) return res.status(404).json({ success: false, error: 'Schedule not found' });

  schedule.enabled = Boolean(req.body?.enabled);
  upsertSchedule(schedule);
  broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
  res.json({ success: true, schedule: schedulePayload(schedule) });
});

app.delete('/api/schedules/:id', (req: Request, res: Response) => {
  if (!removeSchedule(String(req.params.id))) {
    return res.status(404).json({ success: false, error: 'Schedule not found' });
  }
  broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
  res.json({ success: true });
});

// Connection test endpoint
app.get('/api/ha/test-connection', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const response = await fetchHA(`${HA_BASE_URL}/api/auth`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${HA_ACCESS_TOKEN}`,
      },
      ...(haProxyAgent ? { agent: haProxyAgent } : {}),
      signal: controller.signal,
    }).finally(() => clearTimeout(timeoutId));

    const result: { configured: boolean; reachable: boolean; user?: string } = {
      configured: Boolean(HA_ACCESS_TOKEN),
      reachable: response.ok,
    };

    if (response.ok) {
      result.user = response.headers.get('x-ha-user') || 'unknown';
    }

    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// ===== Phase 5: AI assistant =====

interface AiProposalAction {
  entityId: string;
  entityName: string;
  action: 'on' | 'off' | 'toggle' | 'set_brightness';
  brightness?: number;
}

const pendingProposals = new Map<
  string,
  { actions: AiProposalAction[]; createdAt: number; expiresAt: number }
>();
const PROPOSAL_TTL_MS = 5 * 60_000;
const ALLOWED_ACTIONS = ['on', 'off', 'toggle', 'set_brightness'];

function makeProposalToken(): string {
  return `prop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function clientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function rateLimited(req: Request, route: string, limit: number): boolean {
  const result = checkRateLimit(`${clientIp(req)}:${route}`, limit);
  return !result.ok;
}

async function buildHomeSnapshot() {
  const states = await getAllStates(true);
  const domainOf = (state: any) => String(state.entity_id).split('.')[0] ?? '';
  const friendly = (state: any) => state.attributes?.friendly_name || state.entity_id;
  const unavailable = (state: any) => state.state === 'unavailable' || state.state === 'unknown';

  const lights = states
    .filter((state: any) => domainOf(state) === 'light')
    .map((state: any) => ({
      entity_id: state.entity_id,
      name: friendly(state),
      room: state.attributes?.room || '',
      state: state.state,
      available: !unavailable(state),
      brightness_pct:
        typeof state.attributes?.brightness === 'number'
          ? Math.round((state.attributes.brightness / 255) * 100)
          : null,
    }));

  const motion = states
    .filter(
      (state: any) => domainOf(state) === 'binary_sensor' && state.entity_id.includes('motion'),
    )
    .map((state: any) => ({
      entity_id: state.entity_id,
      name: friendly(state),
      state: state.state,
      available: !unavailable(state),
    }));

  const deviceDomains = ['light', 'switch', 'sensor', 'binary_sensor', 'cover', 'climate', 'fan', 'lock'];
  const unavailableDevices = states
    .filter((state: any) => deviceDomains.includes(domainOf(state)) && unavailable(state))
    .map((state: any) => ({ entity_id: state.entity_id, name: friendly(state) }));

  return {
    lights,
    motion,
    unavailableDevices,
    lightCount: lights.length,
    lightsOn: lights.filter((light: any) => light.state === 'on').length,
    automations: getAutomations().map((rule) => ({
      name: rule.name,
      enabled: rule.enabled,
      trigger: rule.trigger.type,
      target: rule.actions.map((action) => action.entityName || action.entityId).join(', '),
    })),
  };
}

async function validateLightTargets(entityIds: string[]) {
  const states = await getAllStates(true);
  const valid: AiProposalAction[] = [];
  const errors: string[] = [];

  for (const entityId of entityIds) {
    if (!/^light\.[a-z0-9_]+$/i.test(entityId)) {
      errors.push(`${entityId} is not a light entity`);
      continue;
    }
    const state = states.find((item: any) => item.entity_id === entityId);
    if (!state) {
      errors.push(`${entityId} was not found in Home Assistant`);
      continue;
    }
    if (state.state === 'unavailable' || state.state === 'unknown') {
      errors.push(`${state.attributes?.friendly_name || entityId} is unavailable`);
      continue;
    }
    valid.push({
      entityId,
      entityName: state.attributes?.friendly_name || entityId,
      action: 'on',
    });
  }

  return { valid, errors };
}

async function executeLightActions(actions: AiProposalAction[]) {
  const results: { entityId: string; name: string; ok: boolean; message: string }[] = [];

  for (const action of actions) {
    const state = await getEntityState(action.entityId, true);
    if (!state) {
      results.push({ entityId: action.entityId, name: action.entityName, ok: false, message: 'Not found in Home Assistant' });
      continue;
    }
    if (state.state === 'unavailable' || state.state === 'unknown') {
      results.push({ entityId: action.entityId, name: action.entityName, ok: false, message: 'Device is unavailable' });
      continue;
    }

    const data: Record<string, unknown> = {};
    if (action.action === 'set_brightness') data.brightness_pct = action.brightness ?? 100;
    const service =
      action.action === 'on' || action.action === 'set_brightness'
        ? 'turn_on'
        : action.action === 'off'
          ? 'turn_off'
          : 'toggle';

    try {
      recentActionTargets.set(action.entityId, Date.now());
      await callHaService('light', service, action.entityId, data);
      recentActionTargets.set(action.entityId, Date.now());
      const label =
        action.action === 'set_brightness'
          ? `set to ${action.brightness ?? 100}%`
          : action.action === 'on'
            ? 'turned on'
            : action.action === 'off'
              ? 'turned off'
              : 'toggled';
      results.push({ entityId: action.entityId, name: action.entityName, ok: true, message: label });
    } catch (error: any) {
      results.push({ entityId: action.entityId, name: action.entityName, ok: false, message: error.message || 'Action failed' });
    }
  }

  return results;
}

const AI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_home_state',
      description: 'Read the current lights, motion sensors, unavailable devices and NEXA automations.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_recent_activity',
      description: 'Read the most recent home activity events stored by NEXA.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_automation_history',
      description: 'Read recent automation execution history, including skipped and failed runs.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 30 } },
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_lights',
      description:
        'Control one or more lights. Single-light commands execute immediately. Multi-light commands are returned as a proposal that the user must confirm in the UI.',
      parameters: {
        type: 'object',
        properties: {
          entity_ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Exact light entity ids, for example light.bedroom_light.',
          },
          action: { type: 'string', enum: ALLOWED_ACTIONS },
          brightness: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['entity_ids', 'action'],
        additionalProperties: false,
      },
    },
  },
];

async function runAiTool(
  name: string,
  args: any,
  turnProposals: AiProposalAction[],
): Promise<string> {
  switch (name) {
    case 'get_home_state':
      return JSON.stringify(await buildHomeSnapshot());
    case 'get_recent_activity': {
      const limit = Math.min(30, Math.max(1, Number(args?.limit) || 10));
      return JSON.stringify(listActivities().slice(0, limit));
    }
    case 'get_automation_history': {
      const limit = Math.min(30, Math.max(1, Number(args?.limit) || 10));
      return JSON.stringify(getHistory().slice(0, limit));
    }
    case 'control_lights': {
      const ids = Array.isArray(args?.entity_ids) ? args.entity_ids.map(String) : [];
      const action = String(args?.action || '');
      const brightness = args?.brightness === undefined ? undefined : Number(args.brightness);

      if (ids.length === 0 || ids.length > 20) return 'ERROR: entity_ids must contain 1 to 20 lights';
      if (!ALLOWED_ACTIONS.includes(action)) return 'ERROR: action is not allowed';
      if (
        action === 'set_brightness' &&
        (brightness === undefined || !Number.isFinite(brightness) || brightness < 1 || brightness > 100)
      ) {
        return 'ERROR: brightness must be between 1 and 100';
      }

      const { valid, errors } = await validateLightTargets(ids);
      if (errors.length > 0) return `ERROR: ${errors.join('; ')}`;

      valid.forEach((target) => {
        target.action = action as AiProposalAction['action'];
        if (action === 'set_brightness' && brightness !== undefined) target.brightness = brightness;
      });

      if (valid.length === 1) {
        const results = await executeLightActions(valid);
        if (results[0]?.ok) return `EXECUTED: ${results[0].name} ${results[0].message}.`;
        return `ERROR: ${results[0]?.message || 'action failed'}`;
      }

      turnProposals.push(...valid);
      return `PROPOSAL_CREATED: ${valid.length} lights will be changed. Tell the user to confirm the action in the chat. Do not claim it is done yet.`;
    }
    default:
      return `ERROR: tool ${name} is not allowed`;
  }
}

app.get('/api/ai/config', (_req: Request, res: Response) => {
  const settings = getPublicAiSettings();
  res.json({ success: true, ...settings });
});

app.post('/api/ai/chat', async (req: Request, res: Response) => {
  if (rateLimited(req, 'ai-chat', 20)) {
    return res.status(429).json({ success: false, error: 'Too many AI requests. Wait a minute and try again.' });
  }

  const rawMessages = Array.isArray(req.body?.messages) ? req.body.messages : null;
  if (!rawMessages || rawMessages.length === 0 || rawMessages.length > 30) {
    return res.status(400).json({ success: false, error: 'messages must contain 1 to 30 messages' });
  }

  const messages: ChatMessage[] = [];
  for (const message of rawMessages) {
    if (!message || !['user', 'assistant'].includes(message.role)) {
      return res.status(400).json({ success: false, error: 'Only user and assistant messages are allowed' });
    }
    if (typeof message.content !== 'string' || !message.content.trim() || message.content.length > 2000) {
      return res.status(400).json({ success: false, error: 'Each message must have text up to 2000 characters' });
    }
    messages.push({ role: message.role, content: message.content.trim() } as ChatMessage);
  }

  if (!getAiSettings().configured) {
    return res.status(503).json({
      success: false,
      configured: false,
      error:
        'AI provider is not configured. Set AI_API_KEY (or BYTEPLUS_API_KEY) and AI_MODEL (or BYTEPLUS_MODEL) in backend/.env.',
    });
  }

  try {
    let snapshot: any;
    try {
      snapshot = await buildHomeSnapshot();
    } catch {
      return res.status(503).json({
        success: false,
        configured: true,
        error: 'Home Assistant is not reachable, so the assistant cannot read your devices.',
      });
    }

    const systemMessage: ChatMessage = {
      role: 'system',
      content: [
        'You are NEXA, a concise smart home assistant.',
        'Always use the tools to read real data. Never invent device states, counts or times.',
        'Never claim an action happened unless a tool result starts with EXECUTED.',
        'You may only control lights. Never change Home Assistant automations, delete devices or expose tokens.',
        'If the device is ambiguous or missing, ask the user a short question instead of guessing.',
        'If a tool returns PROPOSAL_CREATED, tell the user to confirm in the chat UI.',
        'Answer in the same language as the user. Keep answers short and use device names.',
        `Current home snapshot: ${JSON.stringify(snapshot)}`,
      ].join(' '),
    };

    const conversation: any[] = [systemMessage, ...messages];
    const proposals: AiProposalAction[] = [];
    let reply = '';

    for (let round = 0; round < 3; round += 1) {
      const completion = await chatCompletion(conversation, AI_TOOLS, {
        temperature: 0.2,
        maxTokens: 600,
      });
      const choice = completion?.choices?.[0]?.message;
      if (!choice) throw new AiError('AI provider returned an empty response', 502);

      if (Array.isArray(choice.tool_calls) && choice.tool_calls.length > 0) {
        conversation.push({ role: 'assistant', content: choice.content ?? null, tool_calls: choice.tool_calls });
        for (const call of choice.tool_calls) {
          let result: string;
          try {
            const args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
            result = await runAiTool(call.function?.name || '', args, proposals);
          } catch (error: any) {
            result = `ERROR: ${error.message || 'tool failed'}`;
          }
          conversation.push({ role: 'tool', tool_call_id: call.id, content: result });
        }
        continue;
      }

      reply = typeof choice.content === 'string' ? choice.content.trim() : '';
      break;
    }

    if (!reply) reply = 'I could not complete that request. Please try again.';

    let token: string | null = null;
    if (proposals.length > 0) {
      token = makeProposalToken();
      const now = Date.now();
      pendingProposals.set(token, { actions: proposals, createdAt: now, expiresAt: now + PROPOSAL_TTL_MS });
      if (pendingProposals.size > 200) {
        for (const [key, value] of pendingProposals) {
          if (value.expiresAt < now) pendingProposals.delete(key);
        }
      }
    }

    res.json({
      success: true,
      configured: true,
      reply,
      proposals,
      token,
      expiresInSeconds: token ? Math.round(PROPOSAL_TTL_MS / 1000) : 0,
    });
  } catch (error: any) {
    const status = error instanceof AiError ? error.status : 500;
    console.error('AI chat error:', error?.message || error);
    res.status(status).json({ success: false, configured: true, error: error.message || 'AI request failed' });
  }
});

app.post('/api/ai/actions/execute', async (req: Request, res: Response) => {
  if (rateLimited(req, 'ai-execute', 30)) {
    return res.status(429).json({ success: false, error: 'Too many action requests. Wait a minute.' });
  }

  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const pending = token ? pendingProposals.get(token) : undefined;
  if (!pending || pending.expiresAt < Date.now()) {
    return res.status(400).json({ success: false, error: 'This confirmation expired or is unknown. Ask again.' });
  }

  pendingProposals.delete(token);
  const results = await executeLightActions(pending.actions);
  res.json({ success: true, results });
});

function extractJson(text: string): any {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI did not return JSON');
  return JSON.parse(trimmed.slice(start, end + 1));
}

app.post('/api/ai/automation', async (req: Request, res: Response) => {
  if (rateLimited(req, 'ai-automation', 8)) {
    return res.status(429).json({ success: false, error: 'Too many generation requests. Wait a minute.' });
  }

  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  if (description.length < 8 || description.length > 500) {
    return res.status(400).json({ success: false, error: 'Describe the automation in 8 to 500 characters' });
  }
  if (!getAiSettings().configured) {
    return res.status(503).json({ success: false, configured: false, error: 'AI provider is not configured.' });
  }

  try {
    let snapshot: any;
    try {
      snapshot = await buildHomeSnapshot();
    } catch {
      return res.status(503).json({ success: false, error: 'Home Assistant is not reachable.' });
    }

    const deviceList = {
      lights: snapshot.lights.map((light: any) => ({ id: light.entity_id, name: light.name, room: light.room })),
      motion: snapshot.motion.map((sensor: any) => ({ id: sensor.entity_id, name: sensor.name })),
      scenes: (await getAllStates()).filter((state: any) => state.entity_id.startsWith('scene.')).map((state: any) => ({ id: state.entity_id, name: state.attributes?.friendly_name || state.entity_id })),
      sunAvailable: (await getAllStates()).some((state: any) => state.entity_id === 'sun.sun'),
    };

    const completion = await chatCompletion(
      [
        {
          role: 'system',
          content: [
            'Convert a smart home request into one NEXA automation. Return ONLY JSON (no markdown, no explanation).',
            'Shape: {"name":string,"description":string,"trigger":{"type":"motion_detected|motion_cleared|light_on|light_off|device_available|device_unavailable|time|sunrise|sunset","entityId"?:string,"entityName"?:string,"time"?:"HH:MM"},"conditions":[{"type":"time_range","start":"HH:MM","end":"HH:MM"}|{"type":"day_of_week","days":[0-6]}|{"type":"light_state","entityId":string,"state":"on|off"}|{"type":"motion_state","entityId":string,"state":"on|off"}|{"type":"availability","entityId":string,"state":"available|unavailable"}|{"type":"sun","state":"above_horizon|below_horizon"}],"actions":[{"type":"turn_on|turn_off|toggle|set_brightness|activate_scene","entityId":string,"brightness"?:1-100}],"cooldownSeconds":number}',
            'Use ONLY entity ids from the device list. Never invent ids.',
            'Never enable the automation yourself. enabled stays false.',
            'If the request is not a clear home automation, return {"error":"short reason"}.',
            `Devices: ${JSON.stringify(deviceList)}`,
          ].join(' '),
        },
        { role: 'user', content: description },
      ],
      undefined,
      { temperature: 0.1, maxTokens: 700 },
    );

    const replyText = completion?.choices?.[0]?.message?.content || '';
    let parsed: any;
    try {
      parsed = extractJson(String(replyText));
    } catch {
      return res.status(422).json({ success: false, error: 'The AI response was not valid JSON. Try a clearer description.' });
    }

    if (parsed?.error) {
      return res.status(422).json({ success: false, error: String(parsed.error) });
    }

    const { automation, error } = normalizeAutomationInput({ ...parsed, enabled: false, id: undefined });
    if (!automation) {
      return res.status(422).json({ success: false, error: `The AI suggestion is invalid: ${error}` });
    }
    automation.enabled = false;

    const signature = (rule: Automation) =>
      `${rule.trigger.type}|${rule.trigger.entityId || ''}|${rule.trigger.time || ''}|${rule.actions
        .map((action) => `${action.type}:${action.entityId}`)
        .join(',')}`;

    const duplicate = getAutomations().find(
      (rule) =>
        rule.name.trim().toLowerCase() === automation.name.trim().toLowerCase() ||
        signature(rule) === signature(automation),
    );

    res.json({
      success: true,
      configured: true,
      preview: automationPayload(automation),
      automation,
      duplicate: Boolean(duplicate),
      warning: duplicate ? `A similar automation already exists: "${duplicate.name}".` : '',
      saved: false,
    });
  } catch (error: any) {
    const status = error instanceof AiError ? error.status : 500;
    console.error('AI automation generation error:', error?.message || error);
    res.status(status).json({ success: false, error: error.message || 'Generation failed' });
  }
});

async function collectInsights() {
  let states: any[] = [];
  let haAvailable = true;
  try {
    states = await getAllStates(true);
  } catch {
    haAvailable = false;
  }
  const insights = computeInsights(listActivities(), getHistory(), states, 7);
  const suggestions = computeSuggestions(listActivities(), getHistory(), states, getAutomations(), 7);
  return { insights, suggestions, haAvailable };
}

app.get('/api/ai/insights', async (_req: Request, res: Response) => {
  try {
    const data = await collectInsights();
    res.json({ success: true, ...data, source: 'measured' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/ai/suggestions', async (_req: Request, res: Response) => {
  try {
    const data = await collectInsights();
    res.json({ success: true, suggestions: data.suggestions, source: 'measured' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/ai/insights/observation', async (req: Request, res: Response) => {
  if (rateLimited(req, 'ai-observation', 5)) {
    return res.status(429).json({ success: false, error: 'Too many AI observations. Wait a minute.' });
  }
  if (!getAiSettings().configured) {
    return res.status(503).json({ success: false, configured: false, error: 'AI provider is not configured.' });
  }

  try {
    const { insights, suggestions } = await collectInsights();
    const completion = await chatCompletion(
      [
        {
          role: 'system',
          content: [
            'You write short smart home observations for a dashboard.',
            'Use ONLY the measured data in the JSON. Do not invent numbers, devices or trends.',
            'If the data does not support an observation, say so.',
            'Return between 2 and 4 short sentences, one per line, no bullet characters, no markdown.',
          ].join(' '),
        },
        {
          role: 'user',
          content: `Measured data: ${JSON.stringify({ insights, suggestions })}`,
        },
      ],
      undefined,
      { temperature: 0.2, maxTokens: 300 },
    );

    const text = String(completion?.choices?.[0]?.message?.content || '');
    const observations = text
      .split('\n')
      .map((line) => line.replace(/^[-*\d.\s]+/, '').trim())
      .filter(Boolean)
      .slice(0, 4);

    res.json({ success: true, source: 'ai', observations, model: getAiSettings().model });
  } catch (error: any) {
    const status = error instanceof AiError ? error.status : 500;
    res.status(status).json({ success: false, error: error.message || 'Observation failed' });
  }
});

app.get('/api/ai/energy', async (_req: Request, res: Response) => {
  try {
    const states = await getAllStates(true);
    res.json({ success: true, energy: buildEnergySummary(states) });
  } catch {
    res.status(503).json({
      success: false,
      error: 'Home Assistant is not reachable, so energy sensors cannot be read.',
    });
  }
});

function startEnergySampler(): void {
  const sample = async () => {
    try {
      const states = await getAllStates(true);
      const now = new Date().toISOString();
      const samples = states
        .filter((state: any) => isEnergySensor(state) || isPowerSensor(state))
        .map((state: any) => ({
          entityId: state.entity_id,
          timestamp: now,
          value: isEnergySensor(state) ? (energyKwh(state) ?? 0) : (powerWatts(state) ?? 0),
        }))
        .filter((sample: any) => Number.isFinite(sample.value));
      addEnergySamples(samples);
    } catch {
      // Home Assistant offline: skip this sample.
    }
  };

  void sample();
  setInterval(() => void sample(), 5 * 60_000);
}

// Error handling middleware
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ error: 'Request body too large' });
  }
  if (err instanceof SyntaxError && (err as { status?: number }).status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  console.error('Server error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// Start HTTP server and WebSocket server
await loadActivityStore();
await loadAutomationStore();
await loadEnergyStore();

const server = app.listen(PORT, () => {
  console.log(`NEXA HA Bridge server running on http://localhost:${PORT}`);

  // Connect to Home Assistant in the background
  void checkHaRest(true);
  startScheduler();
  startEnergySampler();
  if (HA_ACCESS_TOKEN) {
    connectToHaWebSocket();
  } else {
    setHaWsStatus('disconnected', 'Home Assistant access token is not configured');
    console.warn('HA_ACCESS_TOKEN is not set. Add it to backend/.env to use Home Assistant.');
  }
});

// WebSocket server for frontend clients.
// The browser sends its JWT as ?token=... because browser WebSockets cannot
// set an Authorization header. The token is checked before the upgrade.
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: (info, done) => {
    // Browsers always send Origin on WebSocket upgrades. Check it against the
    // same allowlist as HTTP CORS. Non-browser clients without Origin still
    // need a valid JWT below.
    const origin = typeof info.req.headers.origin === 'string' ? info.req.headers.origin : '';
    if (origin && !isOriginAllowed(origin)) {
      done(false, 403, 'Origin not allowed');
      return;
    }
    let token = '';
    try {
      const url = new URL(info.req.url || '', 'http://localhost');
      token = url.searchParams.get('token') || '';
    } catch {
      token = '';
    }
    const payload = token ? verifyAccessToken(token) : null;
    if (!payload) {
      done(false, 401, 'Unauthorized');
      return;
    }
    (info.req as unknown as { auth?: unknown }).auth = payload;
    done(true);
  },
});

wss.on('connection', (ws, req) => {
  const auth = (req as unknown as { auth?: { jti?: string } }).auth;
  console.log('Frontend client connected via WebSocket');
  frontendClients.add(ws);
  if (auth?.jti) wsTokenJtis.set(ws, auth.jti);

  // Send current activity events on connect
  ws.send(
    JSON.stringify({
      type: 'initial_activity',
      events: listActivities().slice(0, 50),
    }),
  );
  ws.send(JSON.stringify({ type: 'automation_overrides', overrides: pruneOverrides() }));

  ws.on('close', () => {
    console.log('Frontend client disconnected');
    frontendClients.delete(ws);
    wsTokenJtis.delete(ws);
  });

  ws.on('error', (error) => {
    console.error('Frontend WebSocket error:', error);
  });
});

export { server, wss, connectToHaWebSocket };