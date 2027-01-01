import { randomBytes } from 'node:crypto';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import helmet from 'helmet';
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
  findTimer,
  listTimers,
  loadTimerStore,
  removeTimer,
  upsertTimer,
  type LightTimer,
} from './timerStore.js';
import { getDatabaseDiagnostics, initDatabase, isDatabasePersistenceError } from './database.js';
import { loadEnvironment } from './testIsolation.js';
import {
  deriveHaWebSocketUrl,
  normalizeHaBaseUrl,
  normalizeHaWebSocketUrl,
  validateProductionConfig,
} from './productionConfig.js';
import { evaluateReadiness } from './readiness.js';
import { getTailscaleDiagnostics } from './tailscaleReadiness.js';
import { getRetentionConfig, startRetentionScheduler } from './retention.js';
import {
  buildHaInventory,
  emptyRegistrySnapshot,
  isDoorEntity,
  isMotionEntity,
  motionSensorsFromInventory,
  type HaInventory,
  type HaRegistrySnapshot,
} from './haInventory.js';
import { buildDashboardVoltage } from './dashboardVoltage.js';
import {
  parseBatteryHistoryPoints,
  reconcileBatteryAlerts,
  type BatteryAlertChange,
  type BatteryAlertState,
} from './batteryMonitor.js';
import {
  buildActivityReport,
  isActivityRange,
  isDetectionSensor,
  resolveActivityBounds,
} from './activityMonitor.js';
import {
  AiError,
  AI_NOT_CONFIGURED_MESSAGE,
  chatCompletion,
  getAiSettings,
  getPublicAiSettings,
  type ChatMessage,
} from './aiService.js';
import { getSecurityStoreDiagnostics, initRedis, isSecurityStoreError } from './redis.js';
import {
  consumeWsTicketDetailed,
  issueWsTicket,
  rateLimitMiddleware,
  readRateLimitEnv,
  type RateLimitResult,
} from './securityStore.js';
import {
  activityQuerySchema,
  aiAutomationBodySchema,
  aiChatBodySchema,
  aiExecuteBodySchema,
  auditAlertSummaryQuerySchema,
  auditAlertsQuerySchema,
  auditEventsQuerySchema,
  automationBodySchema,
  emptyBodySchema,
  emptyQuerySchema,
  enableBodySchema,
  historyQuerySchema,
  idParamsSchema,
  lightControlBodySchema,
  lightEntityParamsSchema,
  loginBodySchema,
  mfaDisableBodySchema,
  mfaEnrollConfirmBodySchema,
  mfaVerifyBodySchema,
  overrideBodySchema,
  parseAuditDateBound,
  parseWith,
  scheduleBodySchema,
  timerBodySchema,
} from './validation.js';
import { getOrCreateRequestId, recordAuditEvent, serializeAlert, serializeAuditEvent, type AuditRequestLike } from './auditLog.js';
import type { AuditActorType } from './auditTypes.js';
import { queryAlerts, queryAuditEvents, summarizeAlerts } from './auditStore.js';
import { computeInsights, computeSuggestions } from './insights.js';
import {
  clearLoginFailures,
  extractBearerToken,
  getAdminEmail,
  getClientIp,
  getLoginBlock,
  isAuthConfigured,
  MAX_ACCESS_TOKEN_SECONDS,
  issueAccessToken,
  recordLoginFailure,
  requireAuth,
  revokeToken,
  verifyAccessTokenDetailed,
  verifyCredentials,
  type AuthRequest,
} from './auth.js';
import {
  checkAccessSessionState,
  clearRefreshCookie,
  issueRefreshSession,
  readRefreshTokenFromRequest,
  revokeRefreshFamilyById,
  revokeRefreshToken,
  rotateRefreshToken,
  setRefreshCookie,
} from './refreshStore.js';
import {
  MfaUnavailableError,
  confirmMfaEnrollment,
  createMfaChallenge,
  disableMfaForEmail,
  getMfaEpoch,
  getMfaStatus,
  isMfaEnabled,
  isMfaEncryptionConfigured,
  startMfaEnrollment,
  verifyMfaForDisable,
  verifyMfaLogin,
} from './mfa.js';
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
  restoreOverride,
  upsertAutomation,
  upsertSchedule,
  type Automation,
  type AutomationAction,
  type AutomationCondition,
  type ConditionType,
  type HistoryEntry,
  type HistoryEvent,
  type ManualOverride,
  type Schedule,
  type TriggerType,
} from './automationStore.js';

// Automated tests set NEXA_TEST_ISOLATION=1. In that mode, do not load
// backend/.env and ignore inherited non-loopback DATABASE_URL values.
loadEnvironment();

// Browser origins allowed to call this API. Set CORS_ORIGINS as a comma-separated
// list (for example https://my-app.web.app,https://my-app.firebaseapp.com).
// Required in production; missing configuration refuses startup. In non-production
// an empty list falls back to local Vite development origins.
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
  .filter(Boolean);
if (IS_PRODUCTION && CORS_ORIGINS.length === 0) {
  console.error('CORS_ORIGINS must be explicitly configured in production. Refusing to start.');
  process.exit(1);
}
if (IS_PRODUCTION) {
  const configIssues = validateProductionConfig(process.env);
  if (configIssues.length > 0) {
    console.error('Production configuration is invalid. Refusing to start:');
    for (const issue of configIssues) {
      console.error(`  - ${issue.variable} [${issue.code}]: ${issue.message}`);
    }
    process.exit(1);
  }
}
const allowedOrigins = new Set(
  CORS_ORIGINS.length > 0 ? CORS_ORIGINS : IS_PRODUCTION ? [] : DEFAULT_DEV_ORIGINS,
);

// Connect to Upstash Redis (or local Redis for development). If Redis is
// unreachable the server still starts and health checks stay green, while
// authentication, WebSocket tickets and rate limiting fail closed with 503.
await initRedis();

const app = express();
const rawPort = (process.env.PORT || '').trim();
const parsedPort = rawPort ? Number(rawPort) : 3001;
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 3001;
const HOST = '0.0.0.0';
if (rawPort && PORT !== parsedPort) {
  console.warn(`PORT is invalid. Using ${PORT}.`);
}

// Render runs behind a reverse proxy. Trust one proxy hop so req.ip is the real
// client IP (used by the login rate limiter).
app.set('trust proxy', 1);
app.disable('x-powered-by');

// Baseline security headers for the API. This server only returns JSON, so the
// CSP denies rendering it as a document; COEP stays disabled for API consumers.
app.use(
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    hsts: {
      maxAge: 31536000,
      includeSubDomains: true,
      preload: false,
    },
  }),
);

// Request ID for audit correlation. A safe client-supplied X-Request-Id is
// accepted; otherwise a new UUID is generated. Response echoes the ID.
app.use((req: Request, res: Response, next: NextFunction) => {
  const requestId = getOrCreateRequestId(req);
  (req as Request & { requestId?: string }).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});

app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Record every /api validation failure (HTTP 400) as a security.invalid_input
// audit event before sending the response. Routes that emit a more specific
// event can set res.locals.auditInvalidRecorded to skip this generic one.
app.use((req: Request, res: Response, next: NextFunction) => {
  const originalJson = res.json.bind(res);
  res.json = ((body: any) => {
    if (
      res.statusCode === 400 &&
      req.path.startsWith('/api') &&
      !res.locals.auditInvalidRecorded &&
      !res.locals.auditInvalidPending
    ) {
      res.locals.auditInvalidPending = true;
      const reason = typeof body?.error === 'string' ? body.error : 'Invalid request';
      void recordAuditEvent({
        eventType: 'security.invalid_input',
        action: 'request.validate',
        result: 'FAILURE',
        req,
        metadata: { reason, method: req.method, path: req.path },
      }).finally(() => {
        res.locals.auditInvalidPending = false;
        res.locals.auditInvalidRecorded = true;
        originalJson(body);
      });
      return res;
    }
    return originalJson(body);
  }) as Response['json'];
  next();
});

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
app.use(async (req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin)) {
    try {
      await recordAuditEvent({
        eventType: 'security.request.suspicious',
        action: 'origin.rejected',
        result: 'FAILURE',
        req,
        metadata: { reason: 'origin_not_allowed', origin, method: req.method, path: req.path },
      });
    } catch {
      // Audit failures must never change the rejected response.
    }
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

// ===== Shared rate limiting (Redis-backed) =====
// Limits are stored in Redis so every backend instance enforces the same
// counters. Override with environment variables if needed.
const GLOBAL_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_GLOBAL_MAX', 300);
const LOGIN_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_LOGIN_MAX', 20);
const WS_TICKET_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_WS_TICKET_MAX', 30);
const SENSITIVE_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_SENSITIVE_MAX', 60);
const AUDIT_API_RATE_LIMIT_MAX = readRateLimitEnv('AUDIT_API_RATE_LIMIT_MAX', 60);
const REFRESH_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_REFRESH_MAX', 30);
const MFA_VERIFY_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_MFA_MAX', 10);
const MFA_MANAGE_RATE_LIMIT_MAX = readRateLimitEnv('RATE_LIMIT_MFA_MANAGE_MAX', 10);

const GLOBAL_LIMIT_MESSAGE = 'Too many requests. Please slow down and try again shortly.';
const WS_TICKET_LIMIT_MESSAGE = 'Too many WebSocket ticket requests. Please wait a minute and try again.';

const sessionRateKey = (req: Request) => `${getClientIp(req)}|${(req as AuthRequest).auth?.jti || 'anonymous'}`;

async function auditRateLimitExceeded(
  req: Request,
  limiterName: string,
  result: RateLimitResult,
): Promise<void> {
  await recordAuditEvent({
    eventType: 'security.rate_limit.exceeded',
    action: 'rate_limit.enforce',
    result: 'FAILURE',
    req,
    metadata: {
      limiter: limiterName,
      limit: result.limit,
      retryAfterSeconds: result.retryAfterSeconds,
    },
  });
}

const globalApiRateLimiter = rateLimitMiddleware({
  name: 'global',
  limit: GLOBAL_RATE_LIMIT_MAX,
  key: (req) => getClientIp(req),
  message: GLOBAL_LIMIT_MESSAGE,
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'global', result),
});

app.use('/api', globalApiRateLimiter);

const loginRateLimiter = rateLimitMiddleware({
  name: 'login-ip',
  limit: LOGIN_RATE_LIMIT_MAX,
  key: (req) => getClientIp(req),
  message: 'Too many login attempts. Please wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'login-ip', result),
});

const wsTicketIpRateLimiter = rateLimitMiddleware({
  name: 'ws-ticket-ip',
  limit: WS_TICKET_RATE_LIMIT_MAX * 2,
  key: (req) => getClientIp(req),
  message: WS_TICKET_LIMIT_MESSAGE,
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ws-ticket-ip', result),
});

const wsTicketSessionRateLimiter = rateLimitMiddleware({
  name: 'ws-ticket-session',
  limit: WS_TICKET_RATE_LIMIT_MAX,
  key: (req) => (req as AuthRequest).auth?.jti || getClientIp(req),
  message: WS_TICKET_LIMIT_MESSAGE,
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ws-ticket-session', result),
});

// Applied to state-changing endpoints (light control, timers, automations,
// schedules, overrides, history/activity deletion, AI actions).
const sensitiveRateLimiter = rateLimitMiddleware({
  name: 'sensitive',
  limit: SENSITIVE_RATE_LIMIT_MAX,
  key: sessionRateKey,
  message: GLOBAL_LIMIT_MESSAGE,
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'sensitive', result),
});

const aiChatRateLimiter = rateLimitMiddleware({
  name: 'ai-chat',
  limit: 20,
  key: sessionRateKey,
  message: 'Too many AI requests. Wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ai-chat', result),
});
const aiExecuteRateLimiter = rateLimitMiddleware({
  name: 'ai-execute',
  limit: 30,
  key: sessionRateKey,
  message: 'Too many action requests. Wait a minute.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ai-execute', result),
});
const aiAutomationRateLimiter = rateLimitMiddleware({
  name: 'ai-automation',
  limit: 8,
  key: sessionRateKey,
  message: 'Too many generation requests. Wait a minute.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ai-automation', result),
});
const aiObservationRateLimiter = rateLimitMiddleware({
  name: 'ai-observation',
  limit: 5,
  key: sessionRateKey,
  message: 'Too many AI observations. Wait a minute.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'ai-observation', result),
});
const auditApiRateLimiter = rateLimitMiddleware({
  name: 'audit-api',
  limit: AUDIT_API_RATE_LIMIT_MAX,
  key: (req) => `audit|${sessionRateKey(req)}`,
  message: 'Too many audit requests. Please wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'audit-api', result),
});
const refreshRateLimiter = rateLimitMiddleware({
  name: 'refresh-ip',
  limit: REFRESH_RATE_LIMIT_MAX,
  key: (req) => getClientIp(req),
  message: 'Too many session refresh requests. Please wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'refresh-ip', result),
});
const mfaVerifyRateLimiter = rateLimitMiddleware({
  name: 'mfa-verify-ip',
  limit: MFA_VERIFY_RATE_LIMIT_MAX,
  key: (req) => getClientIp(req),
  message: 'Too many verification attempts. Please wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'mfa-verify-ip', result),
});
const mfaManageRateLimiter = rateLimitMiddleware({
  name: 'mfa-manage',
  limit: MFA_MANAGE_RATE_LIMIT_MAX,
  key: (req) => sessionRateKey(req),
  message: 'Too many MFA requests. Please wait a minute and try again.',
  onExceeded: (req, result) => auditRateLimitExceeded(req, 'mfa-manage', result),
});

// Administrator check shared by MFA management and the Stage 4 audit API.
const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
  const auth = (req as AuthRequest).auth;
  const adminEmail = getAdminEmail();
  if (!auth || !adminEmail || auth.email.toLowerCase() !== adminEmail) {
    try {
      await recordAuditEvent({
        eventType: 'security.request.suspicious',
        action: 'admin.authorize',
        result: 'FAILURE',
        req,
        metadata: { reason: 'administrator_required', method: req.method, path: req.path },
      });
    } catch {
      // Do not change the authorization response if audit fails.
    }
    return res.status(403).json({ success: false, error: 'Administrator access required' });
  }
  next();
};

async function createSessionForEmail(
  email: string,
  res: Response,
  options: { mfaVerified: boolean; mfaEpoch: number },
) {
  const refresh = await issueRefreshSession(email, options);
  const access = issueAccessToken(email, {
    fid: refresh.familyId,
    mfaVerified: options.mfaVerified,
    mfaEpoch: options.mfaEpoch,
  });
  setRefreshCookie(res, refresh.token, refresh.expiresAt);
  return { access, refresh };
}

// ===== Authentication =====
// Login is the only public /api route. All other /api routes need a valid JWT.
app.post('/api/auth/login', loginRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  if (!isAuthConfigured()) {
    return res.status(503).json({
      success: false,
      error: 'Admin login is not configured on the server',
    });
  }

  const parsed = parseWith(loginBodySchema, req.body ?? {});
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const { email, password } = parsed.data;
  const ip = getClientIp(req);

  try {
    const block = await getLoginBlock(ip, email);
    if (block.blocked) {
      res.setHeader('Retry-After', String(block.retryAfterSeconds));
      await recordAuditEvent({
        eventType: 'auth.account.locked',
        action: 'auth.login',
        result: 'FAILURE',
        req,
        actor: email,
        metadata: { retryAfterSeconds: block.retryAfterSeconds },
      });
      return res.status(429).json({
        success: false,
        error: `Too many failed attempts. Try again in ${block.retryAfterSeconds} seconds.`,
        retryAfterSeconds: block.retryAfterSeconds,
      });
    }

    const ok = await verifyCredentials(email, password);
    if (!ok) {
      await recordLoginFailure(ip, email);
      await recordAuditEvent({
        eventType: 'auth.login.failed',
        action: 'auth.login',
        result: 'FAILURE',
        req,
        actor: email,
        metadata: { reason: 'invalid_credentials' },
      });
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    await clearLoginFailures(ip, email);

    // Stage 5: when TOTP MFA is enabled, do not issue a session here. Return a
    // short-lived single-use challenge and finish authentication at /mfa/verify.
    if (await isMfaEnabled(email)) {
      if (!isMfaEncryptionConfigured()) {
        return res.status(503).json({ success: false, error: 'MFA service unavailable' });
      }
      const challenge = await createMfaChallenge(email);
      await recordAuditEvent({
        eventType: 'auth.mfa.challenge.issued',
        action: 'auth.login',
        result: 'SUCCESS',
        req,
        actor: email,
        metadata: { expiresInSeconds: challenge.expiresInSeconds, mfaRequired: true },
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        success: true,
        mfaRequired: true,
        mfaToken: challenge.mfaToken,
        expiresInSeconds: challenge.expiresInSeconds,
      });
    }

    const mfaEpoch = await getMfaEpoch(email);
    const session = await createSessionForEmail(email, res, { mfaVerified: false, mfaEpoch });
    const { token, expiresInSeconds, expiresAt, jti } = session.access;
    await recordAuditEvent({
      eventType: 'auth.login.success',
      action: 'auth.login',
      result: 'SUCCESS',
      req,
      actor: email,
      sessionJti: jti,
      metadata: { expiresInSeconds, mfaEnabled: false },
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      token,
      expiresInSeconds,
      expiresAt,
      user: { email },
    });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    console.error('Login failed:', error);
    return res.status(500).json({ success: false, error: 'Login failed' });
  }
});

// Stage 5 public MFA verification endpoint (completes password login).
app.post('/api/auth/mfa/verify', mfaVerifyRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = parseWith(mfaVerifyBodySchema, req.body ?? {});
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  try {
    const result = await verifyMfaLogin(parsed.data.mfaToken, parsed.data.code);
    if (result.status === 'ok') {
      const session = await createSessionForEmail(result.email, res, {
        mfaVerified: true,
        mfaEpoch: result.mfaEpoch,
      });
      await recordAuditEvent({
        eventType: 'auth.login.success',
        action: 'auth.login',
        result: 'SUCCESS',
        req,
        actor: result.email,
        sessionJti: session.access.jti,
        metadata: { expiresInSeconds: session.access.expiresInSeconds, mfaVerified: true, method: result.method },
      });
      await recordAuditEvent({
        eventType: 'auth.mfa.verify.success',
        action: 'mfa.verify',
        result: 'SUCCESS',
        req,
        actor: result.email,
        sessionJti: session.access.jti,
        metadata: { method: result.method, recoveryRemaining: result.recoveryCodesRemaining },
      });
      if (result.method === 'recovery_code') {
        await recordAuditEvent({
          eventType: 'auth.mfa.recovery.used',
          action: 'mfa.recovery',
          result: 'SUCCESS',
          req,
          actor: result.email,
          sessionJti: session.access.jti,
          metadata: { recoveryRemaining: result.recoveryCodesRemaining },
        });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        success: true,
        token: session.access.token,
        expiresInSeconds: session.access.expiresInSeconds,
        expiresAt: session.access.expiresAt,
        user: { email: result.email },
        mfaVerified: true,
      });
    }
    if (result.status === 'failed') {
      await recordAuditEvent({
        eventType: 'auth.mfa.verify.failed',
        action: 'mfa.verify',
        result: 'FAILURE',
        req,
        actor: result.email,
        metadata: { attempts: result.attempts, locked: result.locked },
      });
      if (result.locked) {
        await recordAuditEvent({
          eventType: 'auth.mfa.locked',
          action: 'mfa.verify',
          result: 'FAILURE',
          req,
          actor: result.email,
          metadata: { attempts: result.attempts },
        });
        return res.status(429).json({
          success: false,
          error: 'Too many verification attempts. Sign in again.',
        });
      }
      return res.status(401).json({ success: false, error: 'Invalid verification code' });
    }
    if (result.status === 'locked') {
      await recordAuditEvent({
        eventType: 'auth.mfa.locked',
        action: 'mfa.verify',
        result: 'FAILURE',
        req,
        metadata: { reason: 'attempt_limit' },
      });
      return res.status(429).json({ success: false, error: 'Too many verification attempts. Sign in again.' });
    }
    await recordAuditEvent({
      eventType: 'auth.mfa.verify.failed',
      action: 'mfa.verify',
      result: 'FAILURE',
      req,
      metadata: { reason: 'invalid_challenge' },
    });
    return res.status(401).json({ success: false, error: 'Verification challenge expired. Sign in again.' });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    console.error('MFA verification failed:', error);
    return res.status(500).json({ success: false, error: 'Verification failed' });
  }
});

// Stage 5 refresh-token rotation. The refresh token is read only from the
// HttpOnly cookie and is never returned in JSON or logs.
app.post('/api/auth/refresh', refreshRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = readRefreshTokenFromRequest(req);
    if (!token) {
      clearRefreshCookie(res);
      res.setHeader('Cache-Control', 'no-store');
      await recordAuditEvent({
        eventType: 'auth.refresh.failed',
        action: 'auth.refresh',
        result: 'FAILURE',
        req,
        metadata: { reason: 'missing' },
      });
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const outcome = await rotateRefreshToken(token);
    try {
    const result = outcome.result;
    if (result.status === 'ok') {
      const access = issueAccessToken(result.email, {
        fid: result.familyId,
        mfaVerified: result.mfaVerified,
        mfaEpoch: result.mfaEpoch,
      });
      setRefreshCookie(res, result.token, result.expiresAt);
      await recordAuditEvent({
        eventType: 'auth.refresh.rotated',
        action: 'auth.refresh',
        result: 'SUCCESS',
        req,
        actor: result.email,
        sessionJti: access.jti,
        metadata: { expiresInSeconds: access.expiresInSeconds, mfaVerified: result.mfaVerified },
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({
        success: true,
        token: access.token,
        expiresInSeconds: access.expiresInSeconds,
        expiresAt: access.expiresAt,
        user: { email: result.email },
      });
    }
    if (result.status === 'in_progress') {
      res.setHeader('Retry-After', '1');
      res.setHeader('Cache-Control', 'no-store');
      return res.status(409).json({ success: false, error: 'Refresh already in progress' });
    }
    clearRefreshCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    if (result.status === 'reused') {
      if (result.familyId) closeWebSocketClientsForFamily(result.familyId);
      await recordAuditEvent({
        eventType: 'auth.refresh.reuse_detected',
        action: 'auth.refresh',
        result: 'FAILURE',
        req,
        actor: result.email,
        metadata: { reason: 'refresh_token_reuse', familyRevoked: true },
      });
      await recordAuditEvent({
        eventType: 'auth.refresh.failed',
        action: 'auth.refresh',
        result: 'FAILURE',
        req,
        actor: result.email,
        metadata: { reason: 'reused' },
      });
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    await recordAuditEvent({
      eventType: 'auth.refresh.failed',
      action: 'auth.refresh',
      result: 'FAILURE',
      req,
      metadata: { reason: result.status },
    });
    return res.status(401).json({ success: false, error: 'Authentication required' });
    } finally {
      await outcome.release();
    }
  } catch (error) {
    if (isSecurityStoreError(error)) return next(error);
    console.error('Refresh failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to refresh session' });
  }
});

// Current user (used by the frontend to check a saved session)
app.get('/api/auth/me', requireAuth, (req: Request, res: Response) => {
  const auth = (req as AuthRequest).auth;
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, user: { email: auth?.email || '' } });
});

// ===== Stage 5 MFA management (administrator only) =====

app.get('/api/auth/mfa/status', requireAuth, requireAdmin, async (req: Request, res: Response, next: NextFunction) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return res.status(401).json({ success: false, error: 'Authentication required' });
  try {
    const status = await getMfaStatus(auth.email);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({ success: true, ...status });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    return next(error);
  }
});

app.post('/api/auth/mfa/enroll/start', requireAuth, requireAdmin, mfaManageRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return res.status(401).json({ success: false, error: 'Authentication required' });
  const queryParsed = parseWith(emptyQuerySchema, { ...req.query });
  if (!queryParsed.ok) return res.status(400).json({ success: false, error: queryParsed.error });
  const bodyParsed = parseWith(emptyBodySchema, req.body);
  if (!bodyParsed.ok) return res.status(400).json({ success: false, error: bodyParsed.error });
  try {
    const result = await startMfaEnrollment(auth.email);
    if (result.status === 'already_enabled') {
      return res.status(409).json({ success: false, error: 'MFA is already enabled' });
    }
    await recordAuditEvent({
      eventType: 'auth.mfa.enrollment.started',
      action: 'mfa.enroll',
      result: 'SUCCESS',
      req,
      actor: auth.email,
      sessionJti: auth.jti,
      metadata: { method: 'totp', expiresInSeconds: result.expiresInSeconds },
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      otpauthUrl: result.otpauthUrl,
      qrCodeDataUrl: result.qrCodeDataUrl,
      expiresInSeconds: result.expiresInSeconds,
    });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    console.error('MFA enrollment start failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to start MFA enrollment' });
  }
});

app.post('/api/auth/mfa/enroll/confirm', requireAuth, requireAdmin, mfaManageRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return res.status(401).json({ success: false, error: 'Authentication required' });
  const parsed = parseWith(mfaEnrollConfirmBodySchema, req.body ?? {});
  if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
  try {
    const result = await confirmMfaEnrollment(auth.email, parsed.data.code);
    if (result.status === 'not_pending') {
      return res.status(400).json({ success: false, error: 'MFA enrollment is not pending' });
    }
    if (result.status === 'invalid' || result.status === 'locked') {
      await recordAuditEvent({
        eventType: 'auth.mfa.verify.failed',
        action: 'mfa.enroll.confirm',
        result: 'FAILURE',
        req,
        actor: auth.email,
        sessionJti: auth.jti,
        metadata: { reason: result.status === 'locked' ? 'attempt_limit' : 'invalid_code' },
      });
      if (result.status === 'locked') {
        await recordAuditEvent({
          eventType: 'auth.mfa.locked',
          action: 'mfa.enroll.confirm',
          result: 'FAILURE',
          req,
          actor: auth.email,
          sessionJti: auth.jti,
          metadata: { reason: 'attempt_limit' },
        });
        return res.status(429).json({ success: false, error: 'Too many verification attempts. Start enrollment again.' });
      }
      return res.status(400).json({ success: false, error: 'Invalid verification code' });
    }
    const oldFamilyId = auth.fid;
    if (oldFamilyId) await revokeRefreshFamilyById(oldFamilyId);
    closeAllFrontendWebSocketClients();
    const session = await createSessionForEmail(auth.email, res, {
      mfaVerified: true,
      mfaEpoch: result.mfaEpoch,
    });
    await recordAuditEvent({
      eventType: 'auth.mfa.enrollment.confirmed',
      action: 'mfa.enroll.confirm',
      result: 'SUCCESS',
      req,
      actor: auth.email,
      sessionJti: session.access.jti,
      metadata: { recoveryRemaining: result.recoveryCodes.length, mfaEpoch: result.mfaEpoch },
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      token: session.access.token,
      expiresInSeconds: session.access.expiresInSeconds,
      expiresAt: session.access.expiresAt,
      user: { email: auth.email },
      mfaEnabled: true,
      recoveryCodes: result.recoveryCodes,
    });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    console.error('MFA enrollment confirm failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to confirm MFA enrollment' });
  }
});

app.post('/api/auth/mfa/disable', requireAuth, requireAdmin, mfaManageRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const auth = (req as AuthRequest).auth;
  if (!auth) return res.status(401).json({ success: false, error: 'Authentication required' });
  const parsed = parseWith(mfaDisableBodySchema, req.body ?? {});
  if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
  try {
    const status = await getMfaStatus(auth.email);
    if (!status.enabled) {
      return res.status(400).json({ success: false, error: 'MFA is not enabled' });
    }
    const passwordOk = await verifyCredentials(auth.email, parsed.data.password);
    if (!passwordOk) {
      await recordAuditEvent({
        eventType: 'auth.mfa.verify.failed',
        action: 'mfa.disable',
        result: 'FAILURE',
        req,
        actor: auth.email,
        sessionJti: auth.jti,
        metadata: { reason: 'invalid_password' },
      });
      return res.status(401).json({ success: false, error: 'Invalid password or verification code' });
    }
    // The verification code is checked (and consumed) only after the password
    // succeeds, so a wrong-password attempt never burns a TOTP step or a
    // single-use recovery code.
    const codeResult = await verifyMfaForDisable(auth.email, parsed.data.code);
    if (codeResult.status !== 'ok') {
      if (codeResult.status === 'not_enabled') {
        return res.status(400).json({ success: false, error: 'MFA is not enabled' });
      }
      await recordAuditEvent({
        eventType: 'auth.mfa.verify.failed',
        action: 'mfa.disable',
        result: 'FAILURE',
        req,
        actor: auth.email,
        sessionJti: auth.jti,
        metadata: { reason: 'invalid_code' },
      });
      return res.status(401).json({ success: false, error: 'Invalid password or verification code' });
    }
    const oldFamilyId = auth.fid;
    const mfaEpoch = await disableMfaForEmail(auth.email);
    if (oldFamilyId) await revokeRefreshFamilyById(oldFamilyId);
    closeAllFrontendWebSocketClients();
    const session = await createSessionForEmail(auth.email, res, {
      mfaVerified: false,
      mfaEpoch,
    });
    await recordAuditEvent({
      eventType: 'auth.mfa.disabled',
      action: 'mfa.disable',
      result: 'SUCCESS',
      req,
      actor: auth.email,
      sessionJti: session.access.jti,
      metadata: { method: codeResult.method, sessionsInvalidated: true },
    });
    if (codeResult.method === 'recovery_code') {
      await recordAuditEvent({
        eventType: 'auth.mfa.recovery.used',
        action: 'mfa.recovery',
        result: 'SUCCESS',
        req,
        actor: auth.email,
        sessionJti: session.access.jti,
        metadata: { recoveryRemaining: codeResult.recoveryCodesRemaining, context: 'mfa_disable' },
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      token: session.access.token,
      expiresInSeconds: session.access.expiresInSeconds,
      expiresAt: session.access.expiresAt,
      user: { email: auth.email },
      mfaEnabled: false,
    });
  } catch (error) {
    if (isSecurityStoreError(error) || error instanceof MfaUnavailableError) return next(error);
    console.error('MFA disable failed:', error);
    return res.status(500).json({ success: false, error: 'Unable to disable MFA' });
  }
});

// Issue a short-lived single-use ticket for the frontend WebSocket. The JWT
// stays in the Authorization header and is never returned in the response.
// Tickets live in Redis hashed by SHA-256, so the raw ticket is never stored.
app.post(
  '/api/auth/ws-ticket',
  requireAuth,
  wsTicketIpRateLimiter,
  wsTicketSessionRateLimiter,
  async (req: Request, res: Response, next: NextFunction) => {
    const auth = (req as AuthRequest).auth;
    if (!auth) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }
    const queryParsed = parseWith(emptyQuerySchema, { ...req.query });
    if (!queryParsed.ok) {
      return res.status(400).json({ success: false, error: 'Unexpected request parameters' });
    }
    const bodyParsed = parseWith(emptyBodySchema, req.body);
    if (!bodyParsed.ok) {
      return res.status(400).json({ success: false, error: 'Unexpected request body' });
    }
    try {
      const { ticket, expiresInSeconds } = await issueWsTicket(auth);
      await recordAuditEvent({
        eventType: 'session.ws_ticket.issued',
        action: 'ws_ticket.issue',
        result: 'SUCCESS',
        req,
        metadata: { expiresInSeconds },
      });
      res.setHeader('Cache-Control', 'no-store');
      return res.json({ success: true, ticket, expiresInSeconds });
    } catch (error) {
      return next(error);
    }
  },
);

// Logout: revoke the access token and refresh family, close matching WebSocket
// clients and clear the HttpOnly refresh cookie. A valid access token is not
// required so an expired session can still clear its server-side refresh token.
app.post('/api/auth/logout', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const bearer = extractBearerToken(req);
    let detail: Awaited<ReturnType<typeof verifyAccessTokenDetailed>> | null = null;
    if (bearer) {
      detail = await verifyAccessTokenDetailed(bearer);
      if (detail.ok) {
        (req as AuthRequest).auth = detail.payload;
        await revokeToken(detail.payload.jti, detail.payload.exp);
        closeWebSocketClientsForToken(detail.payload.jti);
      }
    }

    let refreshFamilyId = '';
    const refreshToken = readRefreshTokenFromRequest(req);
    if (refreshToken) {
      const revoked = await revokeRefreshToken(refreshToken);
      if (revoked.revoked && revoked.familyId) refreshFamilyId = revoked.familyId;
    } else if (detail?.ok && detail.payload.fid) {
      const revoked = await revokeRefreshFamilyById(detail.payload.fid);
      if (revoked.revoked) refreshFamilyId = detail.payload.fid;
    }
    if (refreshFamilyId) closeWebSocketClientsForFamily(refreshFamilyId);
    clearRefreshCookie(res);
    res.setHeader('Cache-Control', 'no-store');
    const actor = detail?.ok ? detail.payload.email : detail?.email;
    await recordAuditEvent({
      eventType: 'auth.logout.success',
      action: 'auth.logout',
      result: 'SUCCESS',
      req,
      actor,
      metadata: { refreshSessionRevoked: Boolean(refreshFamilyId) },
    });
    await recordAuditEvent({
      eventType: 'session.revoked',
      action: 'session.revoke',
      result: 'SUCCESS',
      req,
      actor,
      metadata: { reason: 'logout' },
    });
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
});

// Protect every other /api route (Home Assistant, AI, automations, activity, timers)
app.use('/api', requireAuth);

// ===== Stage 4 audit API (administrator only) =====

app.get('/api/security/audit/events', requireAdmin, auditApiRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = parseWith(auditEventsQuerySchema, req.query);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const fromMs = parsed.data.from ? parseAuditDateBound(parsed.data.from, false) : undefined;
  const toMs = parsed.data.to ? parseAuditDateBound(parsed.data.to, true) : undefined;
  if (fromMs === null || toMs === null) {
    return res.status(400).json({ success: false, error: 'Invalid date range' });
  }
  try {
    const result = await queryAuditEvents({
      eventType: parsed.data.eventType,
      severity: parsed.data.severity,
      category: parsed.data.category,
      actorType: parsed.data.actorType,
      result: parsed.data.result,
      fromMs,
      toMs,
      page: parsed.data.page,
      pageSize: parsed.data.pageSize,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      events: result.events.map(serializeAuditEvent),
      total: result.total,
      page: parsed.data.page,
      pageSize: parsed.data.pageSize,
      totalPages: Math.ceil(result.total / parsed.data.pageSize),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/security/audit/alerts', requireAdmin, auditApiRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = parseWith(auditAlertsQuerySchema, req.query);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const fromMs = parsed.data.from ? parseAuditDateBound(parsed.data.from, false) : undefined;
  const toMs = parsed.data.to ? parseAuditDateBound(parsed.data.to, true) : undefined;
  if (fromMs === null || toMs === null) {
    return res.status(400).json({ success: false, error: 'Invalid date range' });
  }
  try {
    const [result, summary] = await Promise.all([
      queryAlerts({
        alertType: parsed.data.alertType,
        severity: parsed.data.severity,
        fromMs,
        toMs,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
      }),
      summarizeAlerts(fromMs, toMs),
    ]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      alerts: result.alerts.map(serializeAlert),
      summary,
      total: result.total,
      page: parsed.data.page,
      pageSize: parsed.data.pageSize,
      totalPages: Math.ceil(result.total / parsed.data.pageSize),
    });
  } catch (error) {
    next(error);
  }
});

app.get('/api/security/audit/alerts/summary', requireAdmin, auditApiRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = parseWith(auditAlertSummaryQuerySchema, req.query);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const fromMs = parsed.data.from ? parseAuditDateBound(parsed.data.from, false) : undefined;
  const toMs = parsed.data.to ? parseAuditDateBound(parsed.data.to, true) : undefined;
  if (fromMs === null || toMs === null) {
    return res.status(400).json({ success: false, error: 'Invalid date range' });
  }
  try {
    const summary = await summarizeAlerts(fromMs, toMs);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, summary });
  } catch (error) {
    next(error);
  }
});

// Home Assistant configuration
const DEFAULT_HA_BASE_URL = 'http://localhost:8123';
const HA_BASE_URL = normalizeHaBaseUrl(process.env.HA_BASE_URL || DEFAULT_HA_BASE_URL) || DEFAULT_HA_BASE_URL;
const HA_ACCESS_TOKEN = process.env.HA_ACCESS_TOKEN || '';
const WS_BASE_URL =
  normalizeHaWebSocketUrl(process.env.WS_BASE_URL || '', HA_BASE_URL) ||
  deriveHaWebSocketUrl(DEFAULT_HA_BASE_URL) ||
  'ws://localhost:8123/api/websocket';

// Build a Home Assistant REST URL from the normalized base URL without
// introducing double slashes.
function haRestUrl(path: string): string {
  return `${HA_BASE_URL}${path.startsWith('/') ? path : `/${path}`}`;
}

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
    const response = await fetchHA(haRestUrl(path), {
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
  const normalizedDomain = typeof domain === 'string' ? domain.trim().toLowerCase() : '';
  if (normalizedDomain === 'light') {
    assertLightEntityPermitted(entityId, 'ha_service');
  } else if (normalizedDomain === 'scene') {
    assertSceneEntityPermitted(entityId, 'ha_service');
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetchHA(haRestUrl(`/api/services/${domain}/${service}`), {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${HA_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ...data, entity_id: entityId }),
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

// Light and scene control requests are restricted to allowlisted Home
// Assistant entities. Object IDs are lowercase slugs, so other domains (switch,
// sensor, automation, script, ...) and malformed identifiers are rejected
// before any HA request.
type EntityPolicyFailureReason =
  | 'invalid_entity'
  | 'entity_not_allowlisted'
  | 'invalid_allowlist_config';

class LightEntityPolicyError extends Error {
  readonly reason: EntityPolicyFailureReason;

  constructor(reason: EntityPolicyFailureReason) {
    super('Light entity is not permitted');
    this.name = 'LightEntityPolicyError';
    this.reason = reason;
  }
}

class SceneEntityPolicyError extends Error {
  readonly reason: EntityPolicyFailureReason;

  constructor(reason: EntityPolicyFailureReason) {
    super('Scene entity is not permitted');
    this.name = 'SceneEntityPolicyError';
    this.reason = reason;
  }
}

const LIGHT_ENTITY_PATTERN = /^light\.[a-z0-9_]+$/;
const SCENE_ENTITY_PATTERN = /^scene\.[a-z0-9_]+$/;

function parseEntityAllowlist(
  variableName: string,
  rawValue: string | undefined,
  pattern: RegExp,
  controlLabel: string,
): { entities: Set<string>; configError: boolean } {
  const raw = (rawValue || '').trim();
  const entries = raw
    .split(',')
    .map((entityId) => entityId.trim().toLowerCase())
    .filter(Boolean);
  const invalidEntries = entries.filter((entityId) => !pattern.test(entityId));
  const entities = new Set(entries.filter((entityId) => pattern.test(entityId)));
  const configError = invalidEntries.length > 0 || (raw.length > 0 && entities.size === 0);
  if (configError) {
    console.error(
      `${variableName} contains invalid entries; ${controlLabel} is disabled until the configuration is corrected.`,
    );
  }
  return { entities, configError };
}

// Explicit allowlists (comma-separated ids). Empty, missing or invalid
// configurations fail closed; no light or scene is controllable unless listed.
// ALLOWED_LIGHT_ENTITIES also accepts scene.* ids for deployments that share one
// allowlist; ALLOWED_SCENE_ENTITIES adds scene.* ids to the shared scene set.
const SHARED_ENTITY_ALLOWLIST_PATTERN = /^(?:light|scene)\.[a-z0-9_]+$/;
const sharedAllowlist = parseEntityAllowlist(
  'ALLOWED_LIGHT_ENTITIES',
  process.env.ALLOWED_LIGHT_ENTITIES,
  SHARED_ENTITY_ALLOWLIST_PATTERN,
  'light control',
);
const ALLOWED_LIGHT_ENTITIES = new Set(
  [...sharedAllowlist.entities].filter((entityId) => LIGHT_ENTITY_PATTERN.test(entityId)),
);
const ALLOWED_LIGHT_ENTITIES_CONFIG_ERROR = sharedAllowlist.configError;

const sceneAllowlist = parseEntityAllowlist(
  'ALLOWED_SCENE_ENTITIES',
  process.env.ALLOWED_SCENE_ENTITIES,
  SCENE_ENTITY_PATTERN,
  'scene control',
);
const sharedSceneEntities = sharedAllowlist.configError
  ? []
  : [...sharedAllowlist.entities].filter((entityId) => SCENE_ENTITY_PATTERN.test(entityId));
const ALLOWED_SCENE_ENTITIES = new Set([...sharedSceneEntities, ...sceneAllowlist.entities]);
const ALLOWED_SCENE_ENTITIES_CONFIG_ERROR = sceneAllowlist.configError;

function lightEntityPolicyFailure(entityId: unknown): EntityPolicyFailureReason | null {
  if (typeof entityId !== 'string' || !LIGHT_ENTITY_PATTERN.test(entityId)) return 'invalid_entity';
  if (ALLOWED_LIGHT_ENTITIES_CONFIG_ERROR) return 'invalid_allowlist_config';
  if (!ALLOWED_LIGHT_ENTITIES.has(entityId)) return 'entity_not_allowlisted';
  return null;
}

function sceneEntityPolicyFailure(entityId: unknown): EntityPolicyFailureReason | null {
  if (typeof entityId !== 'string' || !SCENE_ENTITY_PATTERN.test(entityId)) return 'invalid_entity';
  if (ALLOWED_SCENE_ENTITIES_CONFIG_ERROR) return 'invalid_allowlist_config';
  if (!ALLOWED_SCENE_ENTITIES.has(entityId)) return 'entity_not_allowlisted';
  return null;
}

function isAllowedLightEntity(entityId: unknown): boolean {
  return lightEntityPolicyFailure(entityId) === null;
}

function isAllowedSceneEntity(entityId: unknown): boolean {
  return sceneEntityPolicyFailure(entityId) === null;
}

function assertLightEntityPermitted(entityId: unknown, context: string): asserts entityId is string {
  const failure = lightEntityPolicyFailure(entityId);
  if (!failure) return;
  console.warn(`Blocked light control (${context}): ${failure}`);
  throw new LightEntityPolicyError(failure);
}

function assertSceneEntityPermitted(entityId: unknown, context: string): asserts entityId is string {
  const failure = sceneEntityPolicyFailure(entityId);
  if (!failure) return;
  console.warn(`Blocked scene control (${context}): ${failure}`);
  throw new SceneEntityPolicyError(failure);
}

// Log the full error server-side and return a generic message to the client so
// internal URLs, upstream bodies, and configuration details never leak.
function sendServerError(res: Response, context: string, error: unknown): void {
  if (isDatabasePersistenceError(error)) {
    console.error(`${context}: ${error.code}`);
    res.status(503).json({ success: false, error: 'Persistent storage is unavailable' });
    return;
  }
  console.error(`${context}:`, error);
  res.status(500).json({ success: false, error: 'Unable to complete the request' });
}

function logBackgroundError(context: string, error: unknown): void {
  if (isDatabasePersistenceError(error)) {
    console.error(`${context}: ${error.code}`);
    return;
  }
  console.error(`${context}:`, error);
}

function logAiError(context: string, error: unknown): void {
  if (error instanceof AiError) {
    console.error(`${context}: ${error.code} (HTTP ${error.status}): ${error.diagnostic}`);
    return;
  }
  const rawName =
    error && typeof error === 'object' && 'name' in error ? error.name : typeof error;
  const name = typeof rawName === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test(rawName) ? rawName : 'unknown';
  console.error(`${context}: unexpected ${name}`);
}

function sendAiServerError(res: Response, context: string, error: unknown): void {
  logAiError(context, error);
  res.status(500).json({ success: false, error: 'Unable to complete the request' });
}

// Remove expired manual overrides and audit each expiration exactly once.
async function pruneOverridesWithAudit() {
  const before = getOverrides();
  const remaining = pruneOverrides();
  const remainingIds = new Set(remaining.map((override) => override.id));
  for (const override of before) {
    if (remainingIds.has(override.id)) continue;
    await recordAuditEvent({
      eventType: 'override.expired',
      action: 'override.expire',
      result: 'SUCCESS',
      actorType: 'system',
      resourceId: override.id,
      metadata: {
        entityId: override.entityId,
        automationCount: override.automationIds.length,
      },
    });
  }
  return remaining;
}

// Entity domains the UI actually consumes (rooms list, automation pickers).
// Everything else (automation, sun, person, ...) stays server-side.
const ENTITY_PROJECTION_DOMAINS = new Set(['light', 'switch', 'sensor', 'binary_sensor', 'scene']);

function projectEntityForUi(entity: any): {
  entity_id: string;
  state: string;
  attributes: {
    friendly_name: string;
    room: string;
    device_class: string;
    unit_of_measurement: string;
  };
} {
  const entityId = typeof entity?.entity_id === 'string' ? entity.entity_id : '';
  return {
    entity_id: entityId,
    state: typeof entity?.state === 'string' ? entity.state : 'unknown',
    attributes: {
      friendly_name: entity?.attributes?.friendly_name || entityId,
      room: typeof entity?.attributes?.room === 'string' ? entity.attributes.room : '',
      device_class: typeof entity?.attributes?.device_class === 'string' ? entity.attributes.device_class : '',
      unit_of_measurement:
        typeof entity?.attributes?.unit_of_measurement === 'string'
          ? entity.attributes.unit_of_measurement
          : '',
    },
  };
}

// Activity events are persisted to data/activity.json (see activityStore.ts)

// Timer configuration storage lives in timerStore.ts (PostgreSQL with JSON fallback).
const activeLightTimerTimeouts = new Map<string, NodeJS.Timeout>();

// Connected frontend WebSocket clients
const frontendClients: Set<WebSocket> = new Set();

interface FrontendWsAuth {
  jti: string;
  fid?: string;
  email: string;
  mfaEpoch: number;
  sessionExpiresAt: number;
}

interface FrontendWsSession {
  jti: string;
  fid?: string;
  email: string;
  mfaEpoch: number;
  sessionExpiresAt: number;
  connectionExpiresAt: number;
  expiryTimer: NodeJS.Timeout | null;
}

const wsSessions = new Map<WebSocket, FrontendWsSession>();

const WS_CLOSE_SESSION_ENDED = 4401;
const WS_CLOSE_SERVICE_UNAVAILABLE = 1011;
const WS_CLOSE_FORCE_TERMINATE_MS = 1_000;
const WS_REVALIDATION_INTERVAL_DEFAULT_MS = 10_000;
const WS_REVALIDATION_INTERVAL_MIN_MS = 100;
const WS_REVALIDATION_INTERVAL_MAX_MS = 60_000;
const WS_MAX_CONNECTION_LIFETIME_DEFAULT_MS = MAX_ACCESS_TOKEN_SECONDS * 1000;
const WS_MAX_CONNECTION_LIFETIME_MIN_MS = 1_000;
const WS_MAX_CONNECTION_LIFETIME_MAX_MS = MAX_ACCESS_TOKEN_SECONDS * 1000;

function readWsDurationEnv(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  const raw = Number(rawText);
  if (!rawText || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

const WS_REVALIDATION_INTERVAL_MS = readWsDurationEnv(
  'WS_REVALIDATION_INTERVAL_MS',
  WS_REVALIDATION_INTERVAL_DEFAULT_MS,
  WS_REVALIDATION_INTERVAL_MIN_MS,
  WS_REVALIDATION_INTERVAL_MAX_MS,
);
const WS_MAX_CONNECTION_LIFETIME_MS = readWsDurationEnv(
  'WS_MAX_CONNECTION_LIFETIME_MS',
  WS_MAX_CONNECTION_LIFETIME_DEFAULT_MS,
  WS_MAX_CONNECTION_LIFETIME_MIN_MS,
  WS_MAX_CONNECTION_LIFETIME_MAX_MS,
);

function unregisterFrontendClient(socket: WebSocket): void {
  const session = wsSessions.get(socket);
  if (session) {
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    wsSessions.delete(socket);
  }
  frontendClients.delete(socket);
}

function closeFrontendClient(socket: WebSocket, code: number, reason: string): void {
  unregisterFrontendClient(socket);
  try {
    socket.close(code, reason);
  } catch {
    try {
      socket.terminate();
    } catch {
      // The socket may already be closed
    }
    return;
  }
  const terminateTimer = setTimeout(() => {
    if (socket.readyState !== WebSocket.CLOSED) {
      try {
        socket.terminate();
      } catch {
        // The socket may already be closed
      }
    }
  }, WS_CLOSE_FORCE_TERMINATE_MS);
  terminateTimer.unref();
}

function closeWebSocketClientsForToken(jti?: string): void {
  if (!jti) return;
  for (const [socket, session] of [...wsSessions]) {
    if (session.jti !== jti) continue;
    closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, 'Session ended');
  }
}

function closeWebSocketClientsForFamily(familyId?: string): void {
  if (!familyId) return;
  for (const [socket, session] of [...wsSessions]) {
    if (session.fid !== familyId) continue;
    closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, 'Session ended');
  }
}

function closeAllFrontendWebSocketClients(): void {
  for (const socket of [...frontendClients]) {
    closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, 'Session ended');
  }
}

function wsSessionExpiryReason(session: FrontendWsSession): string {
  return session.sessionExpiresAt <= session.connectionExpiresAt ? 'Session expired' : 'Connection lifetime exceeded';
}

let wsRevalidationInFlight = false;

async function revalidateFrontendWebSocketSessions(): Promise<void> {
  if (wsRevalidationInFlight || wsSessions.size === 0) return;
  wsRevalidationInFlight = true;
  let failureMessage: string | null = null;
  try {
    await Promise.all(
      [...wsSessions.entries()].map(async ([socket, session]) => {
        if (wsSessions.get(socket) !== session) return;
        if (Date.now() >= session.connectionExpiresAt) {
          closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, wsSessionExpiryReason(session));
          return;
        }
        try {
          const state = await checkAccessSessionState(session.jti, session.fid, session.email, session.mfaEpoch);
          if (wsSessions.get(socket) !== session) return;
          if (state !== 'ok') {
            closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, 'Session ended');
            return;
          }
          if (Date.now() >= session.connectionExpiresAt) {
            closeFrontendClient(socket, WS_CLOSE_SESSION_ENDED, wsSessionExpiryReason(session));
          }
        } catch (error) {
          if (wsSessions.get(socket) !== session) return;
          if (!failureMessage) {
            failureMessage = error instanceof Error ? error.message : 'security store unavailable';
          }
          closeFrontendClient(socket, WS_CLOSE_SERVICE_UNAVAILABLE, 'Service unavailable');
        }
      }),
    );
    if (failureMessage) {
      console.warn('WebSocket session revalidation failed closed:', failureMessage);
    }
  } finally {
    wsRevalidationInFlight = false;
  }
}

const wsRevalidationTimer = setInterval(() => {
  void revalidateFrontendWebSocketSessions();
}, WS_REVALIDATION_INTERVAL_MS);
wsRevalidationTimer.unref();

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

// Device, entity and area registry cache. Registries are fetched through the
// existing authenticated HA WebSocket and refreshed on reconnect / TTL expiry.
const HA_REGISTRY_TTL_MS = 30_000;
const HA_REGISTRY_RETRY_MS = 15_000;
const HA_REGISTRY_COMMAND_TIMEOUT_MS = 3500;
const HA_REGISTRY_EVENT_TYPES = new Set([
  'area_registry_updated',
  'device_registry_updated',
  'entity_registry_updated',
]);
let registryEventRefreshTimer: NodeJS.Timeout | null = null;

let registryCache: { snapshot: HaRegistrySnapshot; at: number } = {
  snapshot: emptyRegistrySnapshot(),
  at: 0,
};
let registryRefreshing: Promise<HaRegistrySnapshot | null> | null = null;
let registryLastFailureAt = 0;

interface PendingHaCommand {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}
const pendingHaCommands = new Map<number, PendingHaCommand>();

function rejectPendingHaCommands(reason: string): void {
  for (const [id, pending] of pendingHaCommands) {
    clearTimeout(pending.timer);
    pendingHaCommands.delete(id);
    pending.reject(new Error(reason));
  }
}

function hasRegistryData(snapshot: HaRegistrySnapshot): boolean {
  return snapshot.devices.length > 0 || snapshot.entities.length > 0 || snapshot.areas.length > 0;
}

function sendHaWsCommand<T = any>(
  type: string,
  extra: Record<string, unknown> = {},
  timeoutMs = HA_REGISTRY_COMMAND_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!haWs || haWs.readyState !== WebSocket.OPEN || haWsStatus !== 'connected') {
      reject(new Error('Home Assistant WebSocket is not connected'));
      return;
    }
    const id = haMessageId++;
    const timer = setTimeout(() => {
      pendingHaCommands.delete(id);
      reject(new Error(`Home Assistant WebSocket command timed out: ${type}`));
    }, timeoutMs);
    pendingHaCommands.set(id, {
      resolve: (value: any) => resolve(value as T),
      reject,
      timer,
    });
    try {
      haWs.send(JSON.stringify({ id, type, ...extra }));
    } catch {
      clearTimeout(timer);
      pendingHaCommands.delete(id);
      reject(new Error('Could not send Home Assistant WebSocket command'));
    }
  });
}

async function fetchRegistriesFromHa(): Promise<HaRegistrySnapshot> {
  const [devices, entities, areas] = await Promise.all([
    sendHaWsCommand<any[]>('config/device_registry/list'),
    sendHaWsCommand<any[]>('config/entity_registry/list'),
    sendHaWsCommand<any[]>('config/area_registry/list'),
  ]);
  return {
    devices: Array.isArray(devices) ? devices : [],
    entities: Array.isArray(entities) ? entities : [],
    areas: Array.isArray(areas) ? areas : [],
  };
}

async function refreshRegistryCache(force = false): Promise<HaRegistrySnapshot | null> {
  const now = Date.now();
  if (!force && registryCache.at > 0 && now - registryCache.at < HA_REGISTRY_TTL_MS) {
    return registryCache.snapshot;
  }
  if (
    !force &&
    registryLastFailureAt > 0 &&
    now - registryLastFailureAt < HA_REGISTRY_RETRY_MS
  ) {
    return hasRegistryData(registryCache.snapshot) ? registryCache.snapshot : null;
  }
  if (registryRefreshing) return registryRefreshing;

  const refresh = (async (): Promise<HaRegistrySnapshot | null> => {
    try {
      const snapshot = await fetchRegistriesFromHa();
      registryCache = { snapshot, at: Date.now() };
      registryLastFailureAt = 0;
      return snapshot;
    } catch (error) {
      registryLastFailureAt = Date.now();
      console.warn(
        'Could not refresh Home Assistant registries:',
        error instanceof Error ? error.message : 'unknown error',
      );
      return hasRegistryData(registryCache.snapshot) ? registryCache.snapshot : null;
    } finally {
      registryRefreshing = null;
    }
  })();
  registryRefreshing = refresh;
  return refresh;
}

async function getRegistrySnapshot(): Promise<HaRegistrySnapshot> {
  const snapshot = await refreshRegistryCache(false);
  return snapshot || registryCache.snapshot;
}

// Resolve an entity's room from the Home Assistant Area registry (entity Area
// first, then device Area, then any explicit room attribute). Entities without
// an Area get an empty room; NEXA never invents an "Unassigned" room.
function buildEntityRoomResolver(
  snapshot: HaRegistrySnapshot,
): (entity: any) => string {
  const areas = new Map<string, string>();
  for (const area of snapshot.areas || []) {
    const id = typeof area?.area_id === 'string' ? area.area_id : typeof area?.id === 'string' ? area.id : '';
    const name = typeof area?.name === 'string' ? area.name.trim() : '';
    if (id && name) areas.set(id, name);
  }
  const entities = new Map<string, any>();
  for (const reg of snapshot.entities || []) {
    if (typeof reg?.entity_id === 'string') entities.set(reg.entity_id, reg);
  }
  const devices = new Map<string, any>();
  for (const device of snapshot.devices || []) {
    if (typeof device?.id === 'string') devices.set(device.id, device);
  }
  return (entity: any): string => {
    const entityId = typeof entity?.entity_id === 'string' ? entity.entity_id : '';
    const reg = entityId ? entities.get(entityId) : undefined;
    const deviceId = typeof reg?.device_id === 'string' ? reg.device_id : '';
    const device = deviceId ? devices.get(deviceId) : undefined;
    const areaId =
      (typeof reg?.area_id === 'string' && reg.area_id) ||
      (typeof device?.area_id === 'string' && device.area_id) ||
      '';
    const mapped = areaId ? areas.get(areaId) || '' : '';
    const attributeRoom =
      typeof entity?.attributes?.room === 'string' ? entity.attributes.room.trim() : '';
    return mapped || attributeRoom;
  };
}

// Resolve a room name for live state-change events using the same Area
// registry precedence as the inventory routes.
function roomForStateEvent(entityId: string, attributes: Record<string, any>): string {
  const attributeRoom =
    typeof attributes?.room === 'string' ? attributes.room.trim() : '';
  const snapshot = registryCache.snapshot;
  if (!hasRegistryData(snapshot)) return attributeRoom;
  const reg = (snapshot.entities || []).find(
    (entity: any) => entity?.entity_id === entityId,
  );
  const deviceId = typeof reg?.device_id === 'string' ? reg.device_id : '';
  const device = deviceId
    ? (snapshot.devices || []).find((item: any) => item?.id === deviceId)
    : undefined;
  const areaId =
    (typeof reg?.area_id === 'string' && reg.area_id) ||
    (typeof device?.area_id === 'string' && device.area_id) ||
    '';
  const area = areaId
    ? (snapshot.areas || []).find(
        (item: any) => (item?.area_id || item?.id) === areaId,
      )
    : undefined;
  const mapped = typeof area?.name === 'string' ? area.name.trim() : '';
  return mapped || attributeRoom;
}

async function getHaInventory(forceRegistry = false): Promise<HaInventory> {
  const [states, snapshot] = await Promise.all([
    fetchFromHA('/api/states'),
    forceRegistry
      ? refreshRegistryCache(true).then((refreshed) => refreshed || registryCache.snapshot)
      : getRegistrySnapshot(),
  ]);
  return buildHaInventory(Array.isArray(states) ? states : [], snapshot);
}

// Re-read Home Assistant registries when Home Assistant emits a registry
// update event, then tell open NEXA pages to reload their inventory so new
// Areas and device assignments appear without a manual refresh.
function scheduleRegistryRefreshBroadcast(): void {
  if (registryEventRefreshTimer) return;
  registryEventRefreshTimer = setTimeout(() => {
    registryEventRefreshTimer = null;
    void refreshRegistryCache(true).then((snapshot) => {
      if (!snapshot || !hasRegistryData(snapshot)) return;
      broadcast({ type: 'inventory_updated' });
      scheduleBatteryAlertEvaluation();
    });
  }, 250);
}

let haConfigCache: { timeZone: string; at: number } | null = null;

async function getHaTimeZone(): Promise<string> {
  if (haConfigCache && Date.now() - haConfigCache.at < 10 * 60_000) {
    return haConfigCache.timeZone;
  }
  try {
    const config = await fetchFromHA('/api/config');
    const timeZone =
      typeof config?.time_zone === 'string' && config.time_zone.trim()
        ? config.time_zone.trim()
        : Intl.DateTimeFormat().resolvedOptions().timeZone;
    haConfigCache = { timeZone, at: Date.now() };
    return timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

// ===== Battery monitoring =====
// Alert state lives on the server so repeated WS state_changed events for an
// unchanged alert band do not emit duplicate notifications. Notifications use
// the existing Activity History event stream (recordActivityEvent/broadcast).
const batteryAlertState = new Map<string, BatteryAlertState>();
let batteryAlertsInitialized = false;
let batteryEvaluationTimer: NodeJS.Timeout | null = null;
let batteryEvaluationRunning: Promise<void> | null = null;
let batteryEvaluationSilentPending = true;

function formatBatteryPercent(value: number | null): string {
  if (value === null) return '';
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 10) / 10);
}

function seedBatteryAlerts(inventory: HaInventory): void {
  if (batteryAlertsInitialized) return;
  reconcileBatteryAlerts(batteryAlertState, inventory.batteryDevices, { silent: true });
  batteryAlertsInitialized = true;
}

function applyBatteryAlertChanges(changes: BatteryAlertChange[]): void {
  for (const change of changes) {
    const device = change.device;
    const percent = formatBatteryPercent(device.percentage);
    const percentText = percent ? ` at ${percent}%` : '';
    const entityId =
      device.batteryEntityId || device.lowBatteryIndicator?.entityId || device.deviceId;
    let description: string;
    if (change.type === 'battery_critical') {
      description = `${device.deviceName} battery is critical${percentText}`;
    } else if (change.type === 'battery_low') {
      description = `${device.deviceName} battery is low${percentText}`;
    } else {
      const recoveredText = percent ? ` to ${percent}%` : '';
      description = `${device.deviceName} battery recovered${recoveredText}`;
    }
    recordActivityEvent({
      type: change.type,
      entityId,
      entityName: device.deviceName,
      room: device.room,
      state: percent ? `${percent}%` : device.status,
      description,
    });
  }
}

async function evaluateBatteryAlerts(silent = false): Promise<void> {
  if (batteryEvaluationRunning) return batteryEvaluationRunning;
  batteryEvaluationRunning = (async () => {
    try {
      const inventory = await getHaInventory();
      if (!batteryAlertsInitialized) {
        seedBatteryAlerts(inventory);
        return;
      }
      const changes = reconcileBatteryAlerts(batteryAlertState, inventory.batteryDevices, {
        silent,
      });
      applyBatteryAlertChanges(changes);
    } catch (error) {
      console.warn(
        'Could not evaluate battery alerts:',
        error instanceof Error ? error.message : 'unknown error',
      );
    } finally {
      batteryEvaluationRunning = null;
    }
  })();
  return batteryEvaluationRunning;
}

function scheduleBatteryAlertEvaluation(silent = false): void {
  batteryEvaluationSilentPending = batteryEvaluationSilentPending && silent;
  if (batteryEvaluationTimer) return;
  batteryEvaluationTimer = setTimeout(() => {
    batteryEvaluationTimer = null;
    const shouldBeSilent = batteryEvaluationSilentPending;
    batteryEvaluationSilentPending = true;
    void evaluateBatteryAlerts(shouldBeSilent);
  }, 400);
}

function isBatteryRelevantStateChange(
  entityId: string,
  entityType: string,
  attributes: Record<string, any>,
): boolean {
  const deviceClass = String(attributes?.device_class || '').toLowerCase();
  const id = entityId.toLowerCase();
  if (entityType === 'sensor') {
    if (deviceClass === 'battery' || deviceClass === 'voltage') {
      return id.includes('battery') || id.includes('batt') || Object.prototype.hasOwnProperty.call(attributes, 'battery_voltage');
    }
    if (id.includes('battery') || id.includes('batt')) return true;
  }
  if (entityType === 'binary_sensor') {
    if (deviceClass === 'battery' || deviceClass === 'low_battery') return true;
    if (/low[_ ]?battery|battery[_ ]?low/.test(id)) return true;
  }
  return Object.prototype.hasOwnProperty.call(attributes, 'battery_voltage');
}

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
      const response = await fetchHA(haRestUrl('/api/'), {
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
  return WS_BASE_URL;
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
      for (const eventType of HA_REGISTRY_EVENT_TYPES) {
        socket.send(
          JSON.stringify({ id: haMessageId++, type: 'subscribe_events', event_type: eventType }),
        );
      }
      startHaPing(socket);
      void recoverPendingTimerTriggers();
      void refreshRegistryCache(true).then((snapshot) => {
        if (snapshot && hasRegistryData(snapshot)) {
          broadcast({ type: 'inventory_updated' });
          scheduleBatteryAlertEvaluation(true);
        }
      });
      return;
    }

    if (typeof data.id === 'number' && pendingHaCommands.has(data.id)) {
      const pending = pendingHaCommands.get(data.id);
      if (pending) {
        pendingHaCommands.delete(data.id);
        clearTimeout(pending.timer);
        if (data.success === false) {
          pending.reject(
            new Error(
              `Home Assistant WebSocket command failed: ${data.error?.message || data.error?.code || 'unknown error'}`,
            ),
          );
        } else {
          pending.resolve(data.result);
        }
      }
      return;
    }

    if (data.type === 'event') {
      const eventType = data.event?.event_type;
      if (eventType === 'state_changed') {
        handleStateChanged(data.event.data);
        return;
      }
      if (HA_REGISTRY_EVENT_TYPES.has(eventType)) {
        scheduleRegistryRefreshBroadcast();
        return;
      }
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
    rejectPendingHaCommands('Home Assistant WebSocket disconnected');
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

  const entityType = String(entity_id).split('.')[0] || '';
  const attributes = new_state.attributes || {};
  const batteryRelevant = isBatteryRelevantStateChange(String(entity_id), entityType, attributes);
  if (batteryRelevant) scheduleBatteryAlertEvaluation();
  const friendlyName = attributes.friendly_name || entity_id;
  const room = roomForStateEvent(String(entity_id), attributes);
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
    evaluateAutomationTriggersInBackground(entity_id, newStateStr, oldStateStr, friendlyName, attributes);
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
    evaluateAutomationTriggersInBackground(entity_id, newStateStr, oldStateStr, friendlyName, attributes);
    recordActivityEvent({
      type: 'device_available',
      entityId: entity_id,
      entityName: friendlyName,
      room,
      state: newStateStr,
      description: `${friendlyName} became available`,
    });
  }

  if (entityType === 'binary_sensor' && isMotionEntity(entity_id, attributes)) {
    evaluateAutomationTriggersInBackground(entity_id, newStateStr, oldStateStr, friendlyName, attributes);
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

  if (entityType === 'binary_sensor' && isDoorEntity(entity_id, attributes)) {
    if (!wasUnavailable && newStateStr === 'on') {
      recordActivityEvent({
        type: 'door_window_opened',
        entityId: entity_id,
        entityName: friendlyName,
        room,
        state: newStateStr,
        description: `${friendlyName} opened`,
      });
    } else if (!wasUnavailable && newStateStr === 'off') {
      recordActivityEvent({
        type: 'door_window_closed',
        entityId: entity_id,
        entityName: friendlyName,
        room,
        state: newStateStr,
        description: `${friendlyName} closed`,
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

      evaluateAutomationTriggersInBackground(entity_id, newStateStr, oldStateStr, friendlyName, attributes);
      checkLightTimers(entity_id, newStateStr);
    }
  }
}

function recordActivityEvent(event: Omit<ActivityRecord, 'id' | 'timestamp'>): void {
  try {
    const record = addActivity(event);
    if (!record) return;
    broadcast({ type: 'activity_event', event: record });
  } catch (error) {
    if (!isDatabasePersistenceError(error)) throw error;
    logBackgroundError('Activity event was not persisted', error);
  }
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
  attributes: Record<string, any> | null = null,
): Promise<void> {
  const triggerTypes: TriggerType[] = [];
  const nowUnavailable = newState === 'unavailable' || newState === 'unknown';
  const wasUnavailable = oldState === 'unavailable' || oldState === 'unknown';
  const domain = entityId.split('.')[0];

  if (nowUnavailable && !wasUnavailable) triggerTypes.push('device_unavailable');
  if (!nowUnavailable && wasUnavailable) triggerTypes.push('device_available');

  if (domain === 'binary_sensor' && isMotionEntity(entityId, attributes)) {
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
    await runAutomation(rule, { triggerLabel: `Trigger: ${label}`, actorType: 'automation' });
  }
}

function evaluateAutomationTriggersInBackground(
  entityId: string,
  newState: string,
  oldState: string,
  entityName: string,
  attributes: Record<string, any>,
): void {
  void evaluateAutomationTriggers(entityId, newState, oldState, entityName, attributes).catch((error) => {
    logBackgroundError('Automation trigger evaluation failed', error);
  });
}

async function runAutomation(
  rule: Automation,
  options: { manual?: boolean; triggerLabel?: string; req?: Request; actorType?: AuditActorType } = {},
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

  const overrides = await pruneOverridesWithAudit();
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
    const skippedRule: Automation = {
      ...rule,
      lastExecuted: new Date().toISOString(),
      lastResult: 'skipped',
    };
    upsertAutomation(skippedRule);
    broadcast({ type: 'automation_updated', automation: automationPayload(skippedRule) });
    logAutomationEvent(skippedRule.id, skippedRule.name, 'conditions_failed', 'skipped', `Conditions failed: ${failure}`);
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
      console.error('Automation action failed:', error);
      logAutomationEvent(
        rule.id,
        rule.name,
        'action_failed',
        'failed',
        'Could not run action',
      );
    }
  }

  const finalResult = failedActions > 0 ? 'failed' : 'success';
  const completedRule: Automation = {
    ...rule,
    lastExecuted: new Date().toISOString(),
    lastResult: finalResult,
  };
  const runs = (executionTimes.get(rule.id) || []).filter((time) => Date.now() - time < 60_000);
  runs.push(Date.now());
  upsertAutomation(completedRule);
  executionTimes.set(rule.id, runs);

  broadcast({ type: 'automation_updated', automation: automationPayload(completedRule) });
  broadcast({
    type: 'automation_triggered',
    automationId: completedRule.id,
    automationName: completedRule.name,
    timestamp: completedRule.lastExecuted,
  });

  await recordAuditEvent({
    eventType: finalResult === 'success' ? 'automation.execution.success' : 'automation.execution.failure',
    action: 'automation.execute',
    result: finalResult === 'success' ? 'SUCCESS' : 'FAILURE',
    req: options.req,
    actorType: options.actorType ?? (manual ? 'admin' : 'automation'),
    reasonCode: finalResult === 'failed' ? 'action_failed' : undefined,
    resourceId: rule.id,
    metadata: {
      name: rule.name,
      manual,
      failedActions,
      actionCount: rule.actions.length,
    },
  });

  return finalResult;
}

async function evaluateConditions(conditions: AutomationCondition[]): Promise<string | null> {
  if (!conditions || conditions.length === 0) return null;

  let states: any[];
  try {
    states = await getAllStates(true);
  } catch (error: any) {
    console.error('Could not read Home Assistant states:', error);
    return 'Could not read Home Assistant states';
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
  const isScene = action.type === 'activate_scene';
  const policyFailure = isScene
    ? sceneEntityPolicyFailure(action.entityId)
    : lightEntityPolicyFailure(action.entityId);
  if (policyFailure) {
    console.warn(`Blocked ${isScene ? 'scene' : 'light'} control (automation): ${policyFailure}`);
    return {
      ok: false,
      message: isScene ? 'Action target is not an allowed scene' : 'Action target is not an allowed light',
    };
  }

  const state = await getEntityState(action.entityId, true);

  if (!state) return { ok: false, message: `Action target ${label} was not found in Home Assistant` };
  if (state.state === 'unavailable' || state.state === 'unknown') {
    return { ok: false, message: `Action target ${label} is unavailable - action not executed` };
  }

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

  const policyFailure = lightEntityPolicyFailure(schedule.lightId);
  if (policyFailure) {
    console.warn(`Blocked light control (schedule): ${policyFailure}`);
    logAutomationEvent(
      historyId,
      `Schedule: ${schedule.name}`,
      'action_failed',
      'failed',
      'Could not run schedule',
    );
    await recordAuditEvent({
      eventType: 'schedule.execution.rejected',
      action: 'schedule.execute',
      result: 'REJECTED',
      actorType: 'scheduler',
      resourceId: schedule.lightId,
      metadata: { scheduleId: schedule.id, reason: policyFailure },
    });
    return;
  }

  const state = await getEntityState(schedule.lightId, true);
  if (!state) {
    logAutomationEvent(historyId, `Schedule: ${schedule.name}`, 'action_failed', 'failed', `Target ${schedule.lightName} was not found`);
    await recordAuditEvent({
      eventType: 'schedule.execution.failure',
      action: 'schedule.execute',
      result: 'FAILURE',
      actorType: 'scheduler',
      resourceId: schedule.lightId,
      metadata: { scheduleId: schedule.id, reason: 'entity_not_found' },
    });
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
    await recordAuditEvent({
      eventType: 'schedule.execution.failure',
      action: 'schedule.execute',
      result: 'FAILURE',
      actorType: 'scheduler',
      resourceId: schedule.lightId,
      metadata: { scheduleId: schedule.id, reason: 'entity_unavailable' },
    });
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
    await recordAuditEvent({
      eventType: 'schedule.execution.success',
      action: 'schedule.execute',
      result: 'SUCCESS',
      actorType: 'scheduler',
      resourceId: schedule.lightId,
      metadata: { scheduleId: schedule.id, lightAction: schedule.action },
    });
  } catch (error: any) {
    console.error('Could not run schedule:', error);
    logAutomationEvent(
      historyId,
      `Schedule: ${schedule.name}`,
      'action_failed',
      'failed',
      'Could not run schedule',
    );
    await recordAuditEvent({
      eventType: 'schedule.execution.failure',
      action: 'schedule.execute',
      result: 'FAILURE',
      actorType: 'scheduler',
      resourceId: schedule.lightId,
      metadata: { scheduleId: schedule.id, reason: 'home_assistant_request_failed' },
    });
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
      const triggeredRule: Automation = { ...rule, lastTimeKey: key };
      upsertAutomation(triggeredRule);
      await runAutomation(triggeredRule, { triggerLabel: `Time trigger ${time}`, actorType: 'scheduler' });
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
        const triggeredRule: Automation = { ...rule, lastTimeKey: key };
        upsertAutomation(triggeredRule);
        await runAutomation(triggeredRule, { triggerLabel: triggeredRule.trigger.type, actorType: 'scheduler' });
      }
      continue;
    }
  }

  for (const schedule of getSchedules()) {
    if (!schedule.enabled || schedule.time !== time || !schedule.days.includes(day)) continue;
    const key = `${dateKey}|${time}`;
    if (schedule.lastRunKey === key) continue;
    const triggeredSchedule: Schedule = {
      ...schedule,
      lastRunKey: key,
      lastRunAt: now.toISOString(),
    };
    upsertSchedule(triggeredSchedule);
    broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
    await runSchedule(triggeredSchedule);
  }

  const remainingOverrides = await pruneOverridesWithAudit();
  broadcast({ type: 'automation_overrides', overrides: remainingOverrides });
}

function startScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    schedulerTick().catch((error) => logBackgroundError('Scheduler error', error));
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

function clearLightTimerTimeout(timerId: string): void {
  const handle = activeLightTimerTimeouts.get(timerId);
  if (!handle) return;
  clearTimeout(handle);
  activeLightTimerTimeouts.delete(timerId);
}

async function executeLightTimer(timer: LightTimer): Promise<void> {
  // Verify the timer still exists, is still enabled and is still the same
  // timer configuration before making any Home Assistant call.
  const currentTimer = findTimer(timer.id);
  if (!currentTimer || currentTimer !== timer || !currentTimer.isEnabled) return;

  const entityId = timer.lightId;
  const policyFailure = lightEntityPolicyFailure(entityId);
  if (policyFailure) {
    console.warn(`Blocked light control (timer): ${policyFailure}`);
    await recordAuditEvent({
      eventType: 'timer.execution.rejected',
      action: 'timer.execute',
      result: 'REJECTED',
      actorType: 'scheduler',
      resourceId: entityId,
      metadata: { timerId: timer.id, reason: policyFailure },
    });
    return;
  }

  // Persist the timer trigger before calling Home Assistant. In strict
  // production mode a storage failure must not leave the light changed.
  const previousTimer: LightTimer = { ...timer };
  const triggeredTimer: LightTimer = { ...timer, triggeredAt: new Date().toISOString() };
  try {
    upsertTimer(triggeredTimer);
  } catch (error) {
    logBackgroundError('Automatic timer update was not persisted', error);
    await recordAuditEvent({
      eventType: 'timer.execution.failure',
      action: 'timer.execute',
      result: 'FAILURE',
      actorType: 'scheduler',
      resourceId: entityId,
      metadata: {
        timerId: timer.id,
        reason: isDatabasePersistenceError(error) ? 'persistence_unavailable' : 'timer_persistence_failed',
      },
    });
    return;
  }

  let timerRollbackFailed = false;
  try {
    await callHaService('light', 'turn_off', entityId);
  } catch (error) {
    if (findTimer(timer.id) === triggeredTimer) {
      try {
        upsertTimer(previousTimer);
      } catch (rollbackError) {
        timerRollbackFailed = true;
        logBackgroundError('Automatic timer rollback failed after Home Assistant error', rollbackError);
        const rollbackReason = isDatabasePersistenceError(rollbackError)
          ? 'persistence_unavailable'
          : 'rollback_failed';
        try {
          await recordAuditEvent({
            eventType: 'timer.rollback.failure',
            action: 'timer.rollback',
            result: 'FAILURE',
            actorType: 'scheduler',
            resourceId: entityId,
            reasonCode: rollbackReason,
            metadata: { timerId: timer.id, reason: rollbackReason },
          });
        } catch (auditError) {
          logBackgroundError('Timer rollback failure audit could not be recorded', auditError);
        }
      }
    }
    console.error('Error auto-turning off light:', error);
    await recordAuditEvent({
      eventType: 'timer.execution.failure',
      action: 'timer.execute',
      result: 'FAILURE',
      actorType: 'scheduler',
      resourceId: entityId,
      metadata: {
        timerId: timer.id,
        reason: 'home_assistant_request_failed',
        ...(timerRollbackFailed ? { rollbackFailed: true } : {}),
      },
    });
    return;
  }

  // The pre-action triggeredAt is an in-flight marker. Clear it after success
  // so a later restart cannot mistake a completed trigger for an interrupted one.
  const completedTimer: LightTimer = { ...triggeredTimer };
  delete completedTimer.triggeredAt;
  if (findTimer(timer.id) === triggeredTimer) {
    try {
      upsertTimer(completedTimer);
    } catch (error) {
      logBackgroundError('Timer completion marker was not persisted after Home Assistant success', error);
    }
  }

  recordActivityEvent({
    type: 'light_off',
    entityId,
    entityName: timer.lightName,
    room: timer.room,
    state: 'off',
    description: `Auto-off timer: ${timer.lightName} turned OFF`,
  });

  broadcast({
    type: 'timer_triggered',
    timerId: timer.id,
    lightId: entityId,
    lightName: timer.lightName,
    timestamp: new Date().toISOString(),
  });

  await recordAuditEvent({
    eventType: 'timer.execution.success',
    action: 'timer.execute',
    result: 'SUCCESS',
    actorType: 'scheduler',
    resourceId: entityId,
    metadata: { timerId: timer.id, delayMinutes: timer.delayMinutes },
  });
}

const recoveringTimerTriggers = new Set<string>();
let timerRecoveryInProgress = false;
let timerRecoveryRetryTimer: NodeJS.Timeout | null = null;

function scheduleTimerRecoveryRetry(): void {
  if (timerRecoveryRetryTimer) return;
  timerRecoveryRetryTimer = setTimeout(() => {
    timerRecoveryRetryTimer = null;
    void recoverPendingTimerTriggers();
  }, 15_000);
  timerRecoveryRetryTimer.unref();
}

// Recover timers that were persisted with triggeredAt before a crash. A persisted
// marker is only left behind when execution was interrupted or its completion
// update could not be written. Check Home Assistant state before retrying so an
// already-completed auto-off is not repeated, then clear the marker.
async function recoverPendingTimerTriggers(): Promise<void> {
  if (!HA_ACCESS_TOKEN || timerRecoveryInProgress) return;
  timerRecoveryInProgress = true;
  let retryNeeded = false;
  try {
  const pending = listTimers().filter((timer) => timer.isEnabled && Boolean(timer.triggeredAt));
  if (pending.length === 0) return;

  for (const pendingTimer of pending) {
    if (recoveringTimerTriggers.has(pendingTimer.id)) continue;
    const currentTimer = findTimer(pendingTimer.id);
    if (!currentTimer || currentTimer !== pendingTimer || !currentTimer.isEnabled || !currentTimer.triggeredAt) {
      continue;
    }
    const policyFailure = lightEntityPolicyFailure(currentTimer.lightId);
    if (policyFailure) {
      console.warn(`Blocked timer recovery (${currentTimer.id}): ${policyFailure}`);
      continue;
    }

    recoveringTimerTriggers.add(currentTimer.id);
    try {
      let stateData: any;
      try {
        stateData = await fetchFromHA(`/api/states/${currentTimer.lightId}`);
      } catch (error) {
        retryNeeded = true;
        logBackgroundError('Timer recovery could not read Home Assistant state', error);
        try {
          await recordAuditEvent({
            eventType: 'timer.execution.failure',
            action: 'timer.execute',
            result: 'FAILURE',
            actorType: 'scheduler',
            resourceId: currentTimer.lightId,
            metadata: {
              timerId: currentTimer.id,
              reason: 'recovery_state_unavailable',
              stage: 'recovery',
            },
          });
        } catch (auditError) {
          logBackgroundError('Timer recovery failure audit could not be recorded', auditError);
        }
        continue;
      }

      const latestTimer = findTimer(currentTimer.id);
      if (!latestTimer || latestTimer !== currentTimer) continue;
      const state = String(stateData?.state ?? '');
      if (state === 'on') {
        console.log(`Timer recovery retrying interrupted auto-off for ${currentTimer.id}`);
        await executeLightTimer(currentTimer);
      } else if (state === 'off') {
        const recoveredTimer: LightTimer = { ...currentTimer };
        delete recoveredTimer.triggeredAt;
        if (findTimer(currentTimer.id) === currentTimer) {
          try {
            upsertTimer(recoveredTimer);
            console.log(`Timer recovery cleared interrupted trigger marker for ${currentTimer.id}`);
          } catch (error) {
            retryNeeded = true;
            logBackgroundError('Timer recovery marker update was not persisted', error);
          }
        }
      } else {
        retryNeeded = true;
        console.error(`Timer recovery could not confirm Home Assistant state for ${currentTimer.id}`);
        try {
          await recordAuditEvent({
            eventType: 'timer.execution.failure',
            action: 'timer.execute',
            result: 'FAILURE',
            actorType: 'scheduler',
            resourceId: currentTimer.lightId,
            metadata: {
              timerId: currentTimer.id,
              reason: 'recovery_state_unverified',
              stage: 'recovery',
              currentState: state || 'empty',
            },
          });
        } catch (auditError) {
          logBackgroundError('Timer recovery failure audit could not be recorded', auditError);
        }
      }
      if (findTimer(currentTimer.id)?.triggeredAt) retryNeeded = true;
    } catch (error) {
      retryNeeded = true;
      logBackgroundError('Timer recovery failed', error);
    } finally {
      recoveringTimerTriggers.delete(currentTimer.id);
    }
  }

  } finally {
    timerRecoveryInProgress = false;
  }
  if (retryNeeded) scheduleTimerRecoveryRetry();
}

function armLightTimer(timer: LightTimer): void {
  if (!timer.isEnabled) return;
  // A timer can only have one active timeout at a time. Repeated light-on
  // events must not create duplicate auto-off actions.
  if (activeLightTimerTimeouts.has(timer.id)) return;
  let handle: NodeJS.Timeout | null = null;
  handle = setTimeout(() => {
    if (handle && activeLightTimerTimeouts.get(timer.id) === handle) {
      activeLightTimerTimeouts.delete(timer.id);
    }
    void executeLightTimer(timer).catch((error) => logBackgroundError('Automatic timer execution failed', error));
  }, timer.delayMinutes * 60 * 1000);
  handle.unref();
  activeLightTimerTimeouts.set(timer.id, handle);
}

function checkLightTimers(entityId: string, newState: string) {
  const matchingTimers = listTimers().filter((timer) => timer.isEnabled && timer.lightId === entityId);
  if (matchingTimers.length === 0) return;
  if (newState !== 'on') return;

  const policyFailure = lightEntityPolicyFailure(entityId);
  if (policyFailure) {
    console.warn(`Blocked light control (timer): ${policyFailure}`);
    void recordAuditEvent({
      eventType: 'timer.execution.rejected',
      action: 'timer.execute',
      result: 'REJECTED',
      actorType: 'scheduler',
      resourceId: entityId,
      metadata: { reason: policyFailure, timerCount: matchingTimers.length },
    });
    return;
  }

  for (const timer of matchingTimers) {
    // Light turned ON: schedule auto-off after delay.
    armLightTimer(timer);
  }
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

// Readiness and dependency diagnostics. /health is liveness only and stays 200.
// /ready returns 200 only when every required dependency is ready, otherwise
// 503. It never exposes connection strings, credentials, hosts or raw errors.
app.get('/ready', async (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  const db = getDatabaseDiagnostics();
  const haConfigured = Boolean(HA_BASE_URL && HA_ACCESS_TOKEN);
  if (haConfigured) await checkHaRest();
  const snapshot = evaluateReadiness({
    production: IS_PRODUCTION,
    storage: db,
    securityStore: getSecurityStoreDiagnostics(),
    tailscale: getTailscaleDiagnostics(),
    homeAssistant: {
      configured: haConfigured,
      rest: restStatus,
      ws: haWsStatus,
      proxyConfigured: Boolean(SOCKS_PROXY_URL),
    },
  });
  res.status(snapshot.ready ? 200 : 503).json({
    status: snapshot.status,
    ready: snapshot.ready,
    timestamp: new Date().toISOString(),
    issues: snapshot.issues,
    storage: {
      configured: db.configured,
      connected: db.connected,
      strictMode: db.strictMode,
      writesAvailable: db.writesAvailable,
      mode: db.mode,
      activeBackend: db.activeBackend,
      fallbackActive: db.fallbackActive,
      outboxPending: db.outboxPending,
    },
    securityStore: snapshot.securityStore,
    tailscale: snapshot.tailscale,
    homeAssistant: snapshot.homeAssistant,
  });
});

app.get('/api/database/status', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    success: true,
    database: getDatabaseDiagnostics(),
    retention: getRetentionConfig(),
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
    database: getDatabaseDiagnostics(),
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
    const [entities, snapshot] = await Promise.all([
      fetchFromHA('/api/states'),
      getRegistrySnapshot(),
    ]);
    const roomFor = buildEntityRoomResolver(snapshot);
    // Only expose the safe fields the UI needs and only for domains the UI
    // consumes; other entity types stay server-side.
    const projected = entities
      .filter((entity: any) => {
        const entityId = typeof entity?.entity_id === 'string' ? entity.entity_id : '';
        const domain = entityId.split('.')[0] || '';
        return ENTITY_PROJECTION_DOMAINS.has(domain);
      })
      .map((entity: any) => {
        const projectedEntity = projectEntityForUi(entity);
        return {
          ...projectedEntity,
          attributes: { ...projectedEntity.attributes, room: roomFor(entity) },
        };
      });
    res.json({ success: true, entities: projected, count: projected.length });
  } catch (error: any) {
    sendServerError(res, 'Error fetching HA entities', error);
  }
});

// Get lights from HA
app.get('/api/ha/lights', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const [entities, snapshot] = await Promise.all([
      fetchFromHA('/api/states'),
      getRegistrySnapshot(),
    ]);
    const roomFor = buildEntityRoomResolver(snapshot);
    const lights = entities.filter((entity: any) => 
      entity.entity_id && entity.entity_id.startsWith('light.')
    );

    const formattedLights = lights.map((entity: any) => ({
      id: entity.entity_id,
      name: entity.attributes.friendly_name || entity.entity_id,
      room: roomFor(entity),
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
    sendServerError(res, 'Error fetching lights', error);
  }
});

// Get motion sensors from HA (category + device-class based, legacy shape kept)
app.get('/api/ha/motion-sensors', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const inventory = await getHaInventory();
    const formattedSensors = motionSensorsFromInventory(inventory);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, sensors: formattedSensors });
  } catch (error: any) {
    sendServerError(res, 'Error fetching motion sensors', error);
  }
});

// Complete sensor discovery (active states + disabled registry entities)
app.get('/api/ha/sensors', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const inventory = await getHaInventory(req.query.refresh === '1');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      generatedAt: inventory.generatedAt,
      sensors: inventory.sensors,
      counts: inventory.counts,
      batterySummary: inventory.batterySummary,
      batteryThresholds: inventory.batteryThresholds,
      registryAvailable: hasRegistryData(registryCache.snapshot),
    });
  } catch (error: any) {
    sendServerError(res, 'Error fetching HA sensors', error);
  }
});

// Complete device discovery from the HA device, entity and area registries
app.get('/api/ha/devices', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const inventory = await getHaInventory(req.query.refresh === '1');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      generatedAt: inventory.generatedAt,
      devices: inventory.devices,
      counts: inventory.counts,
      batterySummary: inventory.batterySummary,
      batteryThresholds: inventory.batteryThresholds,
      registryAvailable: hasRegistryData(registryCache.snapshot),
    });
  } catch (error: any) {
    sendServerError(res, 'Error fetching HA devices', error);
  }
});

// Real battery monitoring inventory from Home Assistant.
app.get('/api/ha/batteries', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const inventory = await getHaInventory(req.query.refresh === '1');
    seedBatteryAlerts(inventory);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      success: true,
      generatedAt: inventory.generatedAt,
      devices: inventory.batteryDevices,
      summary: inventory.batterySummary,
      thresholds: inventory.batteryThresholds,
      registryAvailable: hasRegistryData(registryCache.snapshot),
    });
  } catch (error: any) {
    sendServerError(res, 'Error fetching battery data', error);
  }
});

// Most Used & Detected activity statistics from real Home Assistant Recorder
// history. Only meaningful inactive -> active transitions are counted. If
// history is unavailable, the endpoint returns available:false and no counts.
app.get('/api/ha/activity', requireHaConfig, async (req: Request, res: Response) => {
  const rawRange = typeof req.query.range === 'string' ? req.query.range : 'today';
  if (!isActivityRange(rawRange)) {
    return res.status(400).json({ success: false, error: 'Invalid activity range' });
  }
  const range = rawRange;
  try {
    const [inventory, timeZone] = await Promise.all([getHaInventory(), getHaTimeZone()]);
    const now = new Date();
    const bounds = resolveActivityBounds(range, now, timeZone);
    const detectionSensors = inventory.sensors.filter(isDetectionSensor);
    const entityIds = detectionSensors.map((sensor) => sensor.entityId);

    let historyPayload: unknown = null;
    let historyAvailable = true;
    if (entityIds.length > 0) {
      const query = `filter_entity_id=${encodeURIComponent(entityIds.join(','))}&end_time=${encodeURIComponent(bounds.end.toISOString())}&minimal_response`;
      const path = `/api/history/period/${encodeURIComponent(bounds.start.toISOString())}?${query}`;
      try {
        historyPayload = await fetchFromHA(path);
      } catch (error) {
        historyAvailable = false;
        console.warn(
          'Activity history request failed:',
          error instanceof Error ? error.message : 'unknown error',
        );
      }
    } else {
      historyAvailable = false;
    }

    const report = buildActivityReport(inventory, historyPayload, {
      range,
      bounds,
      historyAvailable,
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      generatedAt: new Date().toISOString(),
      rangeStart: bounds.start.toISOString(),
      rangeEnd: bounds.end.toISOString(),
      source: 'home_assistant_history',
      timeZone,
      ...report,
    });
  } catch (error: any) {
    return sendServerError(res, 'Error fetching activity history', error);
  }
});

// Real Home Assistant history for one battery percentage entity. Only points
// returned by Home Assistant are sent; unsupported history returns an empty list.
app.get('/api/ha/batteries/:entityId/history', requireHaConfig, async (req: Request, res: Response) => {
  const entityId = typeof req.params.entityId === 'string' ? req.params.entityId : '';
  if (!/^sensor\.[a-z0-9_]+$/.test(entityId)) {
    return res.status(400).json({ success: false, error: 'Invalid battery entity id' });
  }
  const rawHours = typeof req.query.hours === 'string' ? req.query.hours : '24';
  if (!/^\d+$/.test(rawHours)) {
    return res.status(400).json({ success: false, error: 'Invalid history range' });
  }
  const hours = Math.min(168, Math.max(1, Number.parseInt(rawHours, 10)));
  try {
    const inventory = await getHaInventory();
    const batteryDevice = inventory.batteryDevices.find(
      (device) => device.batteryEntityId === entityId,
    );
    if (!batteryDevice) {
      return res.status(404).json({ success: false, error: 'Battery entity not found' });
    }
    const start = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const path = `/api/history/period/${encodeURIComponent(start)}?filter_entity_id=${encodeURIComponent(entityId)}&minimal_response`;
    let historyPayload: unknown = [];
    let historyAvailableFromHa = true;
    let message: string | undefined;
    try {
      historyPayload = await fetchFromHA(path);
    } catch (error) {
      historyAvailableFromHa = false;
      message = 'Battery history is not available from Home Assistant.';
      console.warn(
        'Battery history request failed:',
        error instanceof Error ? error.message : 'unknown error',
      );
    }
    const points = historyAvailableFromHa ? parseBatteryHistoryPoints(historyPayload) : [];
    const available = historyAvailableFromHa && points.some((point) => point.percentage !== null);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      success: true,
      entityId,
      deviceId: batteryDevice.deviceId,
      deviceName: batteryDevice.deviceName,
      room: batteryDevice.room,
      hours,
      available,
      points,
      currentPercentage: batteryDevice.percentage,
      lastUpdated: batteryDevice.lastUpdated,
      fetchedAt: new Date().toISOString(),
      ...(message ? { message } : {}),
    });
  } catch (error: any) {
    return sendServerError(res, 'Error fetching battery history', error);
  }
});

// Toggle a light via HA API
app.post('/api/ha/lights/:entity_id/toggle', requireHaConfig, sensitiveRateLimiter, async (req: Request, res: Response) => {
  const rawEntityId = typeof req.params.entity_id === 'string' ? req.params.entity_id : '';
  let overrideRollbackFailed = false;
  try {
    const paramsParsed = parseWith(lightEntityParamsSchema, req.params);
    if (!paramsParsed.ok) {
      await recordAuditEvent({
        eventType: 'device.light.invalid_entity',
        action: 'light.toggle',
        result: 'FAILURE',
        req,
        metadata: { reason: 'invalid_entity_format', entityId: rawEntityId },
      });
      res.locals.auditInvalidRecorded = true;
      return res.status(400).json({ success: false, error: 'Invalid light entity id' });
    }
    const bodyParsed = parseWith(lightControlBodySchema, req.body);
    if (!bodyParsed.ok) {
      return res.status(400).json({ success: false, error: bodyParsed.error });
    }
    const entity_id = paramsParsed.data.entity_id;
    const policyFailure = lightEntityPolicyFailure(entity_id);
    if (policyFailure) {
      await recordAuditEvent({
        eventType: 'device.light.unauthorized',
        action: 'light.toggle',
        result: 'FAILURE',
        req,
        resourceId: entity_id,
        metadata: { reason: policyFailure },
      });
      res.locals.auditInvalidRecorded = true;
      return res.status(400).json({ success: false, error: 'Invalid light entity id' });
    }

    // Get current state first
    const stateData = await fetchFromHA(`/api/states/${entity_id}`);
    const currentState = stateData.state;
    if (currentState === 'unavailable' || currentState === 'unknown') {
      await recordAuditEvent({
        eventType: 'device.light.control_failed',
        action: 'light.toggle',
        result: 'FAILURE',
        req,
        resourceId: entity_id,
        metadata: { reason: 'entity_unavailable', currentState },
      });
      return res.status(409).json({ success: false, error: `${entity_id} is unavailable` });
    }
    const newState = currentState === 'on' ? 'off' : 'on';

    // Manual control from the UI creates a temporary override for automations
    // that would change the same light. Persist it before changing the physical
    // device so a strict persistence failure cannot leave the light changed.
    // The automations stay enabled.
    const affectedAutomations = getAutomations().filter(
      (rule) => rule.enabled && rule.actions.some((action) => action.entityId === entity_id),
    );
    let previousOverride: ManualOverride | null = null;
    let createdOverride: ManualOverride | null = null;
    let affectedAutomationCount = 0;
    if (affectedAutomations.length > 0) {
      affectedAutomationCount = affectedAutomations.length;
      const existingOverride = getOverrides().find((override) => override.entityId === entity_id);
      previousOverride = existingOverride
        ? { ...existingOverride, automationIds: [...existingOverride.automationIds] }
        : null;
      createdOverride = addOverride({
        entityId: entity_id,
        entityName: stateData.attributes?.friendly_name || entity_id,
        automationIds: affectedAutomations.map((rule) => rule.id),
        minutes: OVERRIDE_MINUTES,
      });
    }

    // Call HA service to toggle
    try {
      await callHaService('light', newState === 'on' ? 'turn_on' : 'turn_off', entity_id);
    } catch (error) {
      if (createdOverride) {
        const currentOverride = getOverrides().find((override) => override.entityId === entity_id);
        // Only roll back when this request's override is still active, so a
        // concurrent update is never overwritten.
        if (currentOverride === createdOverride) {
          try {
            if (previousOverride) {
              restoreOverride(previousOverride);
            } else {
              removeOverride(createdOverride.id);
            }
            broadcast({ type: 'automation_overrides', overrides: getOverrides() });
          } catch (rollbackError) {
            overrideRollbackFailed = true;
            logBackgroundError('Manual override rollback failed after Home Assistant error', rollbackError);
            const rollbackReason = isDatabasePersistenceError(rollbackError)
              ? 'persistence_unavailable'
              : 'rollback_failed';
            try {
              await recordAuditEvent({
                eventType: 'override.rollback.failure',
                action: 'override.rollback',
                result: 'FAILURE',
                req,
                actorType: 'system',
                resourceId: createdOverride.id,
                reasonCode: rollbackReason,
                metadata: { entityId: entity_id, reason: rollbackReason },
              });
            } catch (auditError) {
              logBackgroundError('Override rollback failure audit could not be recorded', auditError);
            }
          }
        }
      }
      throw error;
    }

    if (createdOverride) {
      broadcast({ type: 'automation_overrides', overrides: getOverrides() });
      logAutomationEvent(
        'manual-override',
        'Manual override',
        'manual_execution',
        'success',
        `Manual control of ${stateData.attributes?.friendly_name || entity_id}. ${affectedAutomationCount} automation(s) paused for ${OVERRIDE_MINUTES} minutes.`,
      );
      await recordAuditEvent({
        eventType: previousOverride ? 'override.updated' : 'override.created',
        action: previousOverride ? 'override.update' : 'override.create',
        result: 'SUCCESS',
        req,
        actorType: 'admin',
        resourceId: createdOverride.id,
        metadata: {
          entityId: entity_id,
          automationCount: createdOverride.automationIds.length,
          source: 'manual_toggle',
          minutes: OVERRIDE_MINUTES,
        },
      });
    }

    await recordAuditEvent({
      eventType: newState === 'on' ? 'device.light.on' : 'device.light.off',
      action: 'light.toggle',
      result: 'SUCCESS',
      req,
      resourceId: entity_id,
      metadata: { previousState: currentState, newState },
    });
    res.json({ success: true, entity_id, newState });
  } catch (error: any) {
    await recordAuditEvent({
      eventType: 'device.light.control_failed',
      action: 'light.toggle',
      result: 'FAILURE',
      req,
      resourceId: rawEntityId,
      metadata: {
        reason: isDatabasePersistenceError(error)
          ? 'persistence_unavailable'
          : 'home_assistant_request_failed',
        ...(overrideRollbackFailed ? { rollbackFailed: true } : {}),
      },
    });
    sendServerError(res, 'Error toggling light', error);
  }
});

// Device and light summary for the dashboard
app.get('/api/ha/summary', requireHaConfig, async (_req: Request, res: Response) => {
  try {
    const [states, snapshot] = await Promise.all([
      fetchFromHA('/api/states'),
      getRegistrySnapshot(),
    ]);
    const isUnavailable = (state: any) => state.state === 'unavailable' || state.state === 'unknown';
    const lights = states.filter((state: any) => state.entity_id?.startsWith('light.'));
    const motionSensors = states.filter((state: any) =>
      isMotionEntity(String(state.entity_id || ''), state.attributes || {}),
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

    // Use real device-registry counts and the real Maadi Tube Device voltage
    // entity when registries are available. Fall back to state-domain counts
    // and an unavailable voltage card if registries are not ready.
    let deviceSummary = {
      total: devices.length,
      available: devices.filter((device: any) => !isUnavailable(device)).length,
      unavailable: devices.filter(isUnavailable).length,
    };
    let voltage = buildDashboardVoltage(null);
    if (hasRegistryData(snapshot)) {
      const inventory = buildHaInventory(states, snapshot);
      deviceSummary = {
        total: inventory.counts.devices,
        available: inventory.counts.availableDevices,
        unavailable: inventory.counts.unavailableDevices,
      };
      voltage = buildDashboardVoltage(inventory);
    }

    res.setHeader('Cache-Control', 'no-store');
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
        devices: deviceSummary,
        voltage,
        lastSync,
        generatedAt: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    sendServerError(res, 'Error fetching summary', error);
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
    sendServerError(res, 'Error fetching automations', error);
  }
});

// Get activity events
app.get('/api/activity', (req: Request, res: Response) => {
  const parsed = parseWith(activityQuerySchema, req.query);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  let events = listActivities();

  const type = parsed.data.type;
  if (type) {
    events = events.filter((event) => event.type === type);
  }

  const limit = parsed.data.limit;

  res.json({ success: true, events: events.slice(0, limit), count: events.length });
});

// Clear activity history
app.delete('/api/activity', sensitiveRateLimiter, async (req: Request, res: Response) => {
  try {
    await clearActivities();
    broadcast({ type: 'activity_cleared' });
    await recordAuditEvent({
      eventType: 'activity.cleared',
      action: 'activity.clear',
      result: 'SUCCESS',
      req,
      metadata: { scope: 'activity_history' },
    });
    res.json({ success: true });
  } catch (error: any) {
    sendServerError(res, 'Error clearing activity', error);
  }
});

// Get light timers
app.get('/api/timers', (req: Request, res: Response) => {
  res.json({ success: true, timers: listTimers() });
});

// Add/update light timer
app.post('/api/timers', sensitiveRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = parseWith(timerBodySchema, req.body ?? {});
    if (!parsed.ok) {
      return res.status(400).json({ error: parsed.error });
    }
    const { id, lightId, lightName, room, delayMinutes, isEnabled } = parsed.data;
    const policyFailure = lightEntityPolicyFailure(lightId);
    if (policyFailure) {
      console.warn(`Blocked light control (timer): ${policyFailure}`);
      await recordAuditEvent({
        eventType: 'timer.rejected',
        action: 'timer.create',
        result: 'REJECTED',
        req,
        resourceId: lightId,
        metadata: { entityId: lightId, reason: policyFailure },
      });
      res.locals.auditInvalidRecorded = true;
      return res.status(400).json({ error: 'Invalid light entity id' });
    }

    const timer: LightTimer = {
      id: id || `timer_${Date.now()}`,
      lightId,
      lightName,
      room: room ?? '',
      delayMinutes,
      isEnabled: isEnabled !== false,
    };

    const currentTimers = listTimers();
    const existingIndex = currentTimers.findIndex((t) => t.id === timer.id);
    const existingTimer = existingIndex >= 0 ? currentTimers[existingIndex] : undefined;
    const hadActiveTimeout = Boolean(
      existingTimer &&
        activeLightTimerTimeouts.has(timer.id) &&
        existingTimer.lightId === timer.lightId,
    );
    // Always clear any armed timeout for this timer ID. A disabled or changed
    // timer must not keep an old auto-off pending.
    upsertTimer(timer);
    clearLightTimerTimeout(timer.id);
    if (timer.isEnabled && hadActiveTimeout) {
      armLightTimer(timer);
    }

    await recordAuditEvent({
      eventType: existingIndex >= 0 ? 'timer.updated' : 'timer.created',
      action: existingIndex >= 0 ? 'timer.update' : 'timer.create',
      result: 'SUCCESS',
      req,
      resourceId: timer.id,
      metadata: {
        entityId: timer.lightId,
        delayMinutes: timer.delayMinutes,
        enabled: timer.isEnabled,
      },
    });
    res.json({ success: true, timer });
  } catch (error: any) {
    sendServerError(res, 'Error saving timer', error);
  }
});

// Delete light timer
app.delete('/api/timers/:id', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(idParamsSchema, req.params);
  if (!parsed.ok) {
    return res.status(400).json({ error: 'Invalid id' });
  }
  const removed = removeTimer(parsed.data.id);
  if (!removed) {
    return res.status(404).json({ error: 'Timer not found' });
  }
  clearLightTimerTimeout(parsed.data.id);
  await recordAuditEvent({
    eventType: 'timer.cancelled',
    action: 'timer.cancel',
    result: 'SUCCESS',
    req,
    resourceId: parsed.data.id,
    metadata: {
      entityId: removed?.lightId || '',
      delayMinutes: removed?.delayMinutes ?? 0,
    },
  });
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
    } else if (!LIGHT_ENTITY_PATTERN.test(entityId)) {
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
  if (!LIGHT_ENTITY_PATTERN.test(lightId)) return { error: 'Schedule needs a light entity' };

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
app.post('/api/automations', sensitiveRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = parseWith(automationBodySchema, req.body ?? {});
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    const { automation, error } = normalizeAutomationInput(parsed.data);
    if (!automation) return res.status(400).json({ success: false, error });

    const existingAutomation = findAutomation(automation.id);
    upsertAutomation(automation);
    broadcast({ type: 'automation_updated', automation: automationPayload(automation) });
    await recordAuditEvent({
      eventType: existingAutomation ? 'automation.updated' : 'automation.created',
      action: existingAutomation ? 'automation.update' : 'automation.create',
      result: 'SUCCESS',
      req,
      resourceId: automation.id,
      metadata: {
        name: automation.name,
        enabled: automation.enabled,
        triggerType: automation.trigger.type,
        actionCount: automation.actions.length,
      },
    });
    res.json({ success: true, rule: automationPayload(automation), automation });
  } catch (error: any) {
    sendServerError(res, 'Error saving automation', error);
  }
});

// Execution history (filters: automationId, event, result, search, limit)
app.get('/api/automations/history', (req: Request, res: Response) => {
  const parsed = parseWith(historyQuerySchema, req.query);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const { automationId, event, result, limit } = parsed.data;
  const search = parsed.data.search.toLowerCase();
  let entries = getHistory();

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

  res.json({ success: true, entries: entries.slice(0, limit), count: entries.length });
});

app.delete('/api/automations/history', sensitiveRateLimiter, async (req: Request, res: Response) => {
  clearHistory();
  broadcast({ type: 'automation_history_cleared' });
  await recordAuditEvent({
    eventType: 'automation.history.cleared',
    action: 'automation.history.clear',
    result: 'SUCCESS',
    req,
    metadata: { scope: 'automation_history' },
  });
  res.json({ success: true });
});

// Manual overrides
app.get('/api/automations/overrides', async (_req: Request, res: Response) => {
  res.json({ success: true, overrides: await pruneOverridesWithAudit() });
});

app.post('/api/automations/overrides', sensitiveRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = parseWith(overrideBodySchema, req.body ?? {});
    if (!parsed.ok) {
      return res.status(400).json({ success: false, error: parsed.error });
    }
    const { entityId, entityName, minutes } = parsed.data;
    if (entityId.startsWith('light.')) {
      const policyFailure = lightEntityPolicyFailure(entityId);
      if (policyFailure) {
        console.warn(`Blocked light control (override): ${policyFailure}`);
        await recordAuditEvent({
          eventType: 'override.rejected',
          action: 'override.create',
          result: 'REJECTED',
          req,
          resourceId: entityId,
          metadata: { entityId, reason: policyFailure },
        });
        res.locals.auditInvalidRecorded = true;
        return res.status(400).json({ success: false, error: 'Invalid light entity id' });
      }
    }

    const automationIds = getAutomations()
      .filter((rule) => rule.actions.some((action) => action.entityId === entityId))
      .map((rule) => rule.id);
    if (automationIds.length === 0) {
      return res.status(400).json({ success: false, error: 'No automation targets this device' });
    }

    const existingOverride = getOverrides().find((override) => override.entityId === entityId);
    const override = addOverride({
      entityId,
      entityName: entityName || entityId,
      automationIds,
      minutes,
    });
    broadcast({ type: 'automation_overrides', overrides: getOverrides() });
    await recordAuditEvent({
      eventType: existingOverride ? 'override.updated' : 'override.created',
      action: existingOverride ? 'override.update' : 'override.create',
      result: 'SUCCESS',
      req,
      resourceId: override.id,
      metadata: {
        entityId,
        automationCount: override.automationIds.length,
        minutes,
      },
    });
    res.json({ success: true, override });
  } catch (error: any) {
    sendServerError(res, 'Error creating override', error);
  }
});

app.delete('/api/automations/overrides/:id', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(idParamsSchema, req.params);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const existingOverride = getOverrides().find((override) => override.id === parsed.data.id);
  if (!removeOverride(parsed.data.id)) {
    return res.status(404).json({ success: false, error: 'Override not found' });
  }
  broadcast({ type: 'automation_overrides', overrides: getOverrides() });
  await recordAuditEvent({
    eventType: 'override.deleted',
    action: 'override.delete',
    result: 'SUCCESS',
    req,
    resourceId: parsed.data.id,
    metadata: { entityId: existingOverride?.entityId || '' },
  });
  res.json({ success: true });
});

// Enable or disable an automation
app.post('/api/automations/:id/enable', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const paramsParsed = parseWith(idParamsSchema, req.params);
  if (!paramsParsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const bodyParsed = parseWith(enableBodySchema, req.body ?? {});
  if (!bodyParsed.ok) {
    return res.status(400).json({ success: false, error: bodyParsed.error });
  }
  const rule = findAutomation(paramsParsed.data.id);
  if (!rule) return res.status(404).json({ success: false, error: 'Automation not found' });

  const updatedRule: Automation = { ...rule, enabled: bodyParsed.data.enabled };
  upsertAutomation(updatedRule);
  logAutomationEvent(
    updatedRule.id,
    updatedRule.name,
    updatedRule.enabled ? 'automation_enabled' : 'automation_disabled',
    'success',
    updatedRule.enabled ? 'Automation enabled' : 'Automation disabled',
  );
  broadcast({ type: 'automation_updated', automation: automationPayload(updatedRule) });
  await recordAuditEvent({
    eventType: updatedRule.enabled ? 'automation.enabled' : 'automation.disabled',
    action: updatedRule.enabled ? 'automation.enable' : 'automation.disable',
    result: 'SUCCESS',
    req,
    resourceId: updatedRule.id,
    metadata: { name: updatedRule.name, enabled: updatedRule.enabled },
  });
  res.json({ success: true, automation: automationPayload(updatedRule) });
});

// Run an automation manually
app.post('/api/automations/:id/run', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const paramsParsed = parseWith(idParamsSchema, req.params);
  if (!paramsParsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const rule = findAutomation(paramsParsed.data.id);
  if (!rule) return res.status(404).json({ success: false, error: 'Automation not found' });

  const result = await runAutomation(rule, {
    manual: true,
    triggerLabel: 'Manual run from NEXA',
    req,
    actorType: 'admin',
  });
  res.json({ success: true, result, automation: automationPayload(findAutomation(rule.id) ?? rule) });
});

// Delete an automation (custom automations only)
app.delete('/api/automations/:id', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const paramsParsed = parseWith(idParamsSchema, req.params);
  if (!paramsParsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const id = paramsParsed.data.id;
  const existingAutomation = findAutomation(id);
  if (!removeAutomation(id)) {
    return res.status(404).json({ success: false, error: 'Automation not found' });
  }
  broadcast({ type: 'automation_updated', deletedId: id });
  await recordAuditEvent({
    eventType: 'automation.deleted',
    action: 'automation.delete',
    result: 'SUCCESS',
    req,
    resourceId: id,
    metadata: { name: existingAutomation?.name || '' },
  });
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

app.post('/api/schedules', sensitiveRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = parseWith(scheduleBodySchema, req.body ?? {});
    if (!parsed.ok) return res.status(400).json({ success: false, error: parsed.error });
    const { schedule, error } = normalizeScheduleInput(parsed.data);
    if (!schedule) return res.status(400).json({ success: false, error });
    const policyFailure = lightEntityPolicyFailure(schedule.lightId);
    if (policyFailure) {
      console.warn(`Blocked light control (schedule): ${policyFailure}`);
      await recordAuditEvent({
        eventType: 'schedule.rejected',
        action: 'schedule.create',
        result: 'REJECTED',
        req,
        resourceId: schedule.id,
        metadata: { entityId: schedule.lightId, reason: policyFailure },
      });
      res.locals.auditInvalidRecorded = true;
      return res.status(400).json({ success: false, error: 'Invalid light entity id' });
    }

    const existingSchedule = findSchedule(schedule.id);
    upsertSchedule(schedule);
    broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
    await recordAuditEvent({
      eventType: existingSchedule ? 'schedule.updated' : 'schedule.created',
      action: existingSchedule ? 'schedule.update' : 'schedule.create',
      result: 'SUCCESS',
      req,
      resourceId: schedule.id,
      metadata: {
        entityId: schedule.lightId,
        lightAction: schedule.action,
        time: schedule.time,
        dayCount: schedule.days.length,
        enabled: schedule.enabled,
      },
    });
    res.json({ success: true, schedule: schedulePayload(schedule) });
  } catch (error: any) {
    sendServerError(res, 'Error saving schedule', error);
  }
});

app.post('/api/schedules/:id/enable', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const paramsParsed = parseWith(idParamsSchema, req.params);
  if (!paramsParsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const bodyParsed = parseWith(enableBodySchema, req.body ?? {});
  if (!bodyParsed.ok) {
    return res.status(400).json({ success: false, error: bodyParsed.error });
  }
  const schedule = findSchedule(paramsParsed.data.id);
  if (!schedule) return res.status(404).json({ success: false, error: 'Schedule not found' });

  const updatedSchedule: Schedule = { ...schedule, enabled: bodyParsed.data.enabled };
  upsertSchedule(updatedSchedule);
  broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
  await recordAuditEvent({
    eventType: updatedSchedule.enabled ? 'schedule.enabled' : 'schedule.disabled',
    action: updatedSchedule.enabled ? 'schedule.enable' : 'schedule.disable',
    result: 'SUCCESS',
    req,
    resourceId: updatedSchedule.id,
    metadata: { entityId: updatedSchedule.lightId, enabled: updatedSchedule.enabled },
  });
  res.json({ success: true, schedule: schedulePayload(updatedSchedule) });
});

app.delete('/api/schedules/:id', sensitiveRateLimiter, async (req: Request, res: Response) => {
  const paramsParsed = parseWith(idParamsSchema, req.params);
  if (!paramsParsed.ok) {
    return res.status(400).json({ success: false, error: 'Invalid id' });
  }
  const existingSchedule = findSchedule(paramsParsed.data.id);
  if (!removeSchedule(paramsParsed.data.id)) {
    return res.status(404).json({ success: false, error: 'Schedule not found' });
  }
  broadcast({ type: 'schedules_updated', schedules: getSchedules().map(schedulePayload) });
  await recordAuditEvent({
    eventType: 'schedule.deleted',
    action: 'schedule.delete',
    result: 'SUCCESS',
    req,
    resourceId: paramsParsed.data.id,
    metadata: { entityId: existingSchedule?.lightId || '' },
  });
  res.json({ success: true });
});

// Connection test endpoint
app.get('/api/ha/test-connection', requireHaConfig, async (req: Request, res: Response) => {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const response = await fetchHA(haRestUrl('/api/auth'), {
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
    sendServerError(res, 'Error testing Home Assistant connection', error);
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
  return `prop_${randomBytes(32).toString('base64url')}`;
}

async function buildHomeSnapshot() {
  const states = await getAllStates(true);
  const domainOf = (state: any) => String(state.entity_id).split('.')[0] ?? '';
  const friendly = (state: any) => state.attributes?.friendly_name || state.entity_id;
  const unavailable = (state: any) => state.state === 'unavailable' || state.state === 'unknown';

  const lights = states
    .filter((state: any) => domainOf(state) === 'light' && isAllowedLightEntity(state.entity_id))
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
      (state: any) =>
        domainOf(state) === 'binary_sensor' &&
        isMotionEntity(state.entity_id, state.attributes || {}),
    )
    .map((state: any) => ({
      entity_id: state.entity_id,
      name: friendly(state),
      state: state.state,
      available: !unavailable(state),
    }));

  const deviceDomains = ['light', 'switch', 'sensor', 'binary_sensor', 'cover', 'climate', 'fan', 'lock'];
  const unavailableDevices = states
    .filter(
      (state: any) =>
        deviceDomains.includes(domainOf(state)) &&
        unavailable(state) &&
        (domainOf(state) !== 'light' || isAllowedLightEntity(state.entity_id)),
    )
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

async function validateLightTargets(entityIds: string[], req?: Request) {
  let states: any[];
  try {
    states = await getAllStates(true);
  } catch (error) {
    await recordAuditEvent({
      eventType: 'ai.action.failed',
      action: 'ai.action.validate',
      result: 'FAILURE',
      actorType: 'ai',
      req,
      reasonCode: 'home_assistant_unavailable',
      metadata: { reason: 'home_assistant_unavailable', stage: 'validation' },
    });
    throw error;
  }
  const valid: AiProposalAction[] = [];
  const errors: string[] = [];
  const seenErrors = new Set<string>();

  const addError = (message: string) => {
    if (seenErrors.has(message)) return;
    seenErrors.add(message);
    errors.push(message);
  };

  for (const entityId of entityIds) {
    const policyFailure = lightEntityPolicyFailure(entityId);
    if (policyFailure) {
      console.warn(`Blocked light control (ai): ${policyFailure}`);
      await recordAuditEvent({
        eventType: 'ai.action.rejected',
        action: 'ai.action.validate',
        result: 'REJECTED',
        actorType: 'ai',
        req,
        resourceId: entityId,
        metadata: { reason: policyFailure, stage: 'validation' },
      });
      addError(
        policyFailure === 'invalid_entity'
          ? 'One or more requested light entities are invalid'
          : 'One or more requested lights are not allowed',
      );
      continue;
    }
    const state = states.find((item: any) => item.entity_id === entityId);
    if (!state) {
      await recordAuditEvent({
        eventType: 'ai.action.failed',
        action: 'ai.action.validate',
        result: 'FAILURE',
        actorType: 'ai',
        req,
        resourceId: entityId,
        metadata: { reason: 'entity_not_found', stage: 'validation' },
      });
      addError('One or more requested lights were not found in Home Assistant');
      continue;
    }
    if (state.state === 'unavailable' || state.state === 'unknown') {
      await recordAuditEvent({
        eventType: 'ai.action.failed',
        action: 'ai.action.validate',
        result: 'FAILURE',
        actorType: 'ai',
        req,
        resourceId: entityId,
        metadata: { reason: 'entity_unavailable', stage: 'validation' },
      });
      addError('One or more requested lights are unavailable');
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

async function executeLightActions(
  actions: AiProposalAction[],
  audit?: { req?: Request; source: 'direct' | 'confirmation' },
) {
  const source = audit?.source || 'unknown';
  for (const action of actions) {
    try {
      assertLightEntityPermitted(action.entityId, 'ai');
    } catch (error) {
      if (error instanceof LightEntityPolicyError) {
        await recordAuditEvent({
          eventType: 'ai.action.rejected',
          action: 'ai.action.execute',
          result: 'REJECTED',
          actorType: 'ai',
          req: audit?.req,
          resourceId: action.entityId,
          metadata: { reason: error.reason, stage: 'execution', source },
        });
      }
      throw error;
    }
    if (!ALLOWED_ACTIONS.includes(action.action)) {
      await recordAuditEvent({
        eventType: 'ai.action.rejected',
        action: 'ai.action.execute',
        result: 'REJECTED',
        actorType: 'ai',
        req: audit?.req,
        resourceId: action.entityId,
        metadata: { reason: 'invalid_action', stage: 'execution', source },
      });
      throw new Error('Invalid light action');
    }
    if (
      action.action === 'set_brightness' &&
      (typeof action.brightness !== 'number' ||
        !Number.isFinite(action.brightness) ||
        action.brightness < 1 ||
        action.brightness > 100)
    ) {
      await recordAuditEvent({
        eventType: 'ai.action.rejected',
        action: 'ai.action.execute',
        result: 'REJECTED',
        actorType: 'ai',
        req: audit?.req,
        resourceId: action.entityId,
        metadata: { reason: 'invalid_brightness', stage: 'execution', source },
      });
      throw new Error('Invalid light brightness');
    }
  }

  let states: any[];
  try {
    states = await getAllStates(true);
  } catch (error) {
    await recordAuditEvent({
      eventType: 'ai.action.failed',
      action: 'ai.action.execute',
      result: 'FAILURE',
      actorType: 'ai',
      req: audit?.req,
      metadata: { reason: 'home_assistant_unavailable', source },
    });
    throw error;
  }
  const stateByEntity = new Map(states.map((state: any) => [state.entity_id, state]));
  const preflight = actions.map((action) => {
    const state = stateByEntity.get(action.entityId);
    if (!state) {
      return { entityId: action.entityId, name: action.entityName, ok: false, message: 'Not found in Home Assistant' };
    }
    if (state.state === 'unavailable' || state.state === 'unknown') {
      return { entityId: action.entityId, name: action.entityName, ok: false, message: 'Device is unavailable' };
    }
    return null;
  });

  if (preflight.some((result) => result !== null)) {
    for (let index = 0; index < actions.length; index += 1) {
      const action = actions[index];
      if (!action) continue;
      const failure = preflight[index];
      if (failure) {
        const reason = failure.message === 'Not found in Home Assistant' ? 'entity_not_found' : 'entity_unavailable';
        await recordAuditEvent({
          eventType: 'ai.action.failed',
          action: 'ai.action.execute',
          result: 'FAILURE',
          actorType: 'ai',
          req: audit?.req,
          resourceId: action.entityId,
          metadata: { reason, source },
        });
      } else {
        await recordAuditEvent({
          eventType: 'ai.action.rejected',
          action: 'ai.action.execute',
          result: 'REJECTED',
          actorType: 'ai',
          req: audit?.req,
          resourceId: action.entityId,
          metadata: { reason: 'blocked_by_preflight', source },
        });
      }
    }
    return actions.map(
      (action, index) =>
        preflight[index] ?? {
          entityId: action.entityId,
          name: action.entityName,
          ok: false,
          message: 'Action not executed because another target failed validation',
        },
    );
  }

  const results: { entityId: string; name: string; ok: boolean; message: string }[] = [];

  for (const action of actions) {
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
      await recordAuditEvent({
        eventType: 'ai.action.executed',
        action: 'ai.action.execute',
        result: 'SUCCESS',
        actorType: 'ai',
        req: audit?.req,
        resourceId: action.entityId,
        metadata: { lightAction: action.action, source },
      });
    } catch (error: unknown) {
      logAiError('Light action failed', error);
      results.push({ entityId: action.entityId, name: action.entityName, ok: false, message: 'Action failed' });
      await recordAuditEvent({
        eventType: 'ai.action.failed',
        action: 'ai.action.execute',
        result: 'FAILURE',
        actorType: 'ai',
        req: audit?.req,
        resourceId: action.entityId,
        metadata: { reason: 'home_assistant_request_failed', lightAction: action.action, source },
      });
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
  req: Request,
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

      const rejectToolInput = async (reason: string, extra: Record<string, string | number> = {}) => {
        await recordAuditEvent({
          eventType: 'ai.action.rejected',
          action: 'ai.action.validate',
          result: 'REJECTED',
          actorType: 'ai',
          req,
          reasonCode: reason,
          metadata: { reason, stage: 'tool', ...extra },
        });
      };

      if (ids.length === 0 || ids.length > 20) {
        await rejectToolInput('invalid_target_count', { requestedCount: ids.length });
        return 'ERROR: entity_ids must contain 1 to 20 lights';
      }
      if (!ALLOWED_ACTIONS.includes(action)) {
        await rejectToolInput('invalid_action');
        return 'ERROR: action is not allowed';
      }
      if (
        action === 'set_brightness' &&
        (brightness === undefined || !Number.isFinite(brightness) || brightness < 1 || brightness > 100)
      ) {
        await rejectToolInput('invalid_brightness');
        return 'ERROR: brightness must be between 1 and 100';
      }

      const { valid, errors } = await validateLightTargets(ids, req);
      if (errors.length > 0) return `ERROR: ${errors.join('; ')}`;

      valid.forEach((target) => {
        target.action = action as AiProposalAction['action'];
        if (action === 'set_brightness' && brightness !== undefined) target.brightness = brightness;
      });

      if (valid.length === 1) {
        const results = await executeLightActions(valid, { req, source: 'direct' });
        if (results[0]?.ok) return `EXECUTED: ${results[0].name} ${results[0].message}.`;
        return `ERROR: ${results[0]?.message || 'action failed'}`;
      }

      turnProposals.push(...valid);
      return `PROPOSAL_CREATED: ${valid.length} lights will be changed. Tell the user to confirm the action in the chat. Do not claim it is done yet.`;
    }
    default:
      await recordAuditEvent({
        eventType: 'ai.action.rejected',
        action: 'ai.action.validate',
        result: 'REJECTED',
        actorType: 'ai',
        req,
        reasonCode: 'unknown_tool',
        metadata: { reason: 'unknown_tool', stage: 'tool' },
      });
      return `ERROR: tool ${name} is not allowed`;
  }
}

app.get('/api/ai/config', (_req: Request, res: Response) => {
  const settings = getPublicAiSettings();
  res.json({ success: true, ...settings });
});

app.post('/api/ai/chat', aiChatRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(aiChatBodySchema, req.body ?? {});
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const messages: ChatMessage[] = parsed.data.messages.map(
    (message) => ({ role: message.role, content: message.content }) as ChatMessage,
  );

  if (!getAiSettings().configured) {
    return res.status(503).json({
      success: false,
      configured: false,
      error: AI_NOT_CONFIGURED_MESSAGE,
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
      if (!choice) throw new AiError('invalid_response', 502, 'AI provider returned an empty response');

      if (Array.isArray(choice.tool_calls) && choice.tool_calls.length > 0) {
        conversation.push({ role: 'assistant', content: choice.content ?? null, tool_calls: choice.tool_calls });
        for (const call of choice.tool_calls) {
          let result: string;
          try {
            const args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
            result = await runAiTool(call.function?.name || '', args, proposals, req);
          } catch (error: unknown) {
            logAiError('AI tool failed', error);
            result = 'ERROR: tool failed';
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
          if (value.expiresAt <= now) pendingProposals.delete(key);
        }
      }
      await recordAuditEvent({
        eventType: 'ai.proposal.created',
        action: 'ai.proposal.create',
        result: 'SUCCESS',
        actorType: 'ai',
        req,
        metadata: {
          targetCount: proposals.length,
          targets: proposals.map((proposal) => proposal.entityId).join(','),
          lightActions: [...new Set(proposals.map((proposal) => proposal.action))].join(','),
        },
      });
    }

    res.json({
      success: true,
      configured: true,
      reply,
      proposals,
      token,
      expiresInSeconds: token ? Math.round(PROPOSAL_TTL_MS / 1000) : 0,
    });
  } catch (error: unknown) {
    const status = error instanceof AiError ? error.status : 500;
    logAiError('AI chat error', error);
    res.status(status).json({
      success: false,
      configured: true,
      error: error instanceof AiError ? error.message : 'AI request failed',
    });
  }
});

app.post('/api/ai/actions/execute', aiExecuteRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(aiExecuteBodySchema, req.body ?? {});
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const token = parsed.data.token;
  const now = Date.now();
  const pending = pendingProposals.get(token);
  if (!pending || pending.expiresAt <= now) {
    await recordAuditEvent({
      eventType: 'ai.proposal.rejected',
      action: 'ai.proposal.confirm',
      result: 'REJECTED',
      actorType: 'ai',
      req,
      metadata: { reason: pending ? 'proposal_expired' : 'proposal_unknown' },
    });
    res.locals.auditInvalidRecorded = true;
    return res.status(400).json({ success: false, error: 'This confirmation expired or is unknown. Ask again.' });
  }

  pendingProposals.delete(token);
  const confirmedMetadata = {
    targetCount: pending.actions.length,
    targets: pending.actions.map((action) => action.entityId).join(','),
  };
  try {
    const results = await executeLightActions(pending.actions, { req, source: 'confirmation' });
    const allSucceeded = results.length > 0 && results.every((result) => result.ok);
    const blockedOnly =
      !allSucceeded &&
      results.length > 0 &&
      results.every(
        (result) => !result.ok && result.message === 'Action not executed because another target failed validation',
      );
    const confirmedResult = allSucceeded ? 'SUCCESS' : blockedOnly ? 'REJECTED' : 'FAILURE';
    const failedCount = results.filter((result) => !result.ok).length;
    const successfulCount = results.length - failedCount;
    const partialFailure = failedCount > 0 && successfulCount > 0;
    await recordAuditEvent({
      eventType: 'ai.proposal.confirmed',
      action: 'ai.proposal.confirm',
      result: confirmedResult,
      actorType: 'ai',
      req,
      reasonCode:
        confirmedResult === 'SUCCESS'
          ? undefined
          : confirmedResult === 'REJECTED'
            ? 'action_rejected'
            : 'action_failed',
      metadata: {
        ...confirmedMetadata,
        failedCount,
        successfulCount,
      },
    });
    res.json({
      success: allSucceeded,
      results,
      failedCount,
      successfulCount,
      partialFailure,
      rolledBack: false,
      ...(allSucceeded
        ? {}
        : {
            message: partialFailure
              ? 'Some actions failed. Previously successful actions were not automatically rolled back.'
              : 'All actions failed. No device changes were made.',
          }),
    });
  } catch (error) {
    const rejected = error instanceof LightEntityPolicyError;
    await recordAuditEvent({
      eventType: 'ai.proposal.confirmed',
      action: 'ai.proposal.confirm',
      result: rejected ? 'REJECTED' : 'FAILURE',
      actorType: 'ai',
      req,
      reasonCode: rejected ? 'action_rejected' : 'execution_failed',
      metadata: {
        ...confirmedMetadata,
        failedCount: pending.actions.length,
      },
    });
    if (rejected) {
      return res.status(400).json({ success: false, error: 'One or more requested lights are not allowed' });
    }
    sendAiServerError(res, 'Error executing AI light actions', error);
  }
});

function extractJson(text: string): any {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('AI did not return JSON');
  return JSON.parse(trimmed.slice(start, end + 1));
}

app.post('/api/ai/automation', aiAutomationRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(aiAutomationBodySchema, req.body ?? {});
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: parsed.error });
  }
  const description = parsed.data.description;
  if (!getAiSettings().configured) {
    return res.status(503).json({ success: false, configured: false, error: AI_NOT_CONFIGURED_MESSAGE });
  }

  try {
    let snapshot: any;
    try {
      snapshot = await buildHomeSnapshot();
    } catch {
      return res.status(503).json({ success: false, error: 'Home Assistant is not reachable.' });
    }

    const states = await getAllStates();
    const deviceList = {
      lights: snapshot.lights.map((light: any) => ({ id: light.entity_id, name: light.name, room: light.room })),
      motion: snapshot.motion.map((sensor: any) => ({ id: sensor.entity_id, name: sensor.name })),
      scenes: states
        .filter(
          (state: any) =>
            typeof state.entity_id === 'string' &&
            state.entity_id.startsWith('scene.') &&
            isAllowedSceneEntity(state.entity_id),
        )
        .map((state: any) => ({ id: state.entity_id, name: state.attributes?.friendly_name || state.entity_id })),
      sunAvailable: states.some((state: any) => state.entity_id === 'sun.sun'),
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
      return res.status(422).json({
        success: false,
        error: 'The AI could not create an automation from that description. Try a clearer description.',
      });
    }

    const { automation } = normalizeAutomationInput({ ...parsed, enabled: false, id: undefined });
    if (!automation) {
      return res.status(422).json({
        success: false,
        error: 'The AI suggestion was invalid. Try a clearer description.',
      });
    }
    const disallowedAction = automation.actions
      .map((action) => ({
        action,
        reason:
          action.type === 'activate_scene'
            ? sceneEntityPolicyFailure(action.entityId)
            : lightEntityPolicyFailure(action.entityId),
      }))
      .find((entry) => entry.reason !== null);
    if (disallowedAction) {
      const { action, reason } = disallowedAction;
      const isScene = action.type === 'activate_scene';
      console.warn(`Blocked ${isScene ? 'scene' : 'light'} control (ai_automation): ${reason}`);
      await recordAuditEvent({
        eventType: 'automation.rejected',
        action: 'automation.ai_preview',
        result: 'REJECTED',
        actorType: 'ai',
        req,
        resourceId: action.entityId,
        metadata: { reason: reason || 'entity_not_allowlisted' },
      });
      return res.status(422).json({
        success: false,
        error: 'The AI suggestion targets an entity that is not allowed',
      });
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
  } catch (error: unknown) {
    const status = error instanceof AiError ? error.status : 500;
    logAiError('AI automation generation error', error);
    res.status(status).json({
      success: false,
      error: error instanceof AiError ? error.message : 'Generation failed',
    });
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
  } catch (error: unknown) {
    sendAiServerError(res, 'Error collecting insights', error);
  }
});

app.get('/api/ai/suggestions', async (_req: Request, res: Response) => {
  try {
    const data = await collectInsights();
    res.json({ success: true, suggestions: data.suggestions, source: 'measured' });
  } catch (error: unknown) {
    sendAiServerError(res, 'Error collecting suggestions', error);
  }
});

app.post('/api/ai/insights/observation', aiObservationRateLimiter, async (req: Request, res: Response) => {
  const parsed = parseWith(emptyBodySchema, req.body);
  if (!parsed.ok) {
    return res.status(400).json({ success: false, error: 'Unexpected request body' });
  }
  if (!getAiSettings().configured) {
    return res.status(503).json({ success: false, configured: false, error: AI_NOT_CONFIGURED_MESSAGE });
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
  } catch (error: unknown) {
    const status = error instanceof AiError ? error.status : 500;
    logAiError('AI observation error', error);
    res.status(status).json({
      success: false,
      error: error instanceof AiError ? error.message : 'Observation failed',
    });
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
    } catch (error) {
      if (isDatabasePersistenceError(error)) {
        logBackgroundError('Energy sample was not persisted', error);
      }
      // Home Assistant offline or storage unavailable: skip this sample.
    }
  };

  void sample();
  setInterval(() => void sample(), 5 * 60_000);
}

// Error handling middleware
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (isDatabasePersistenceError(err)) {
    return res.status(503).json({ success: false, error: 'Persistent storage is unavailable' });
  }
  // Redis unavailable: authorization, tickets and rate limits fail closed.
  if (isSecurityStoreError(err)) {
    return res.status(503).json({ success: false, error: 'Security service unavailable' });
  }
  if (err instanceof MfaUnavailableError || err?.name === 'MfaUnavailableError') {
    return res.status(503).json({ success: false, error: 'MFA service unavailable' });
  }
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
await initDatabase();
await loadActivityStore();
await loadAutomationStore();
await loadEnergyStore();
await loadTimerStore();
startRetentionScheduler();

console.log(`Starting NEXA backend listener on ${HOST}:${PORT}`);
const server = app.listen(PORT, HOST, () => {
  console.log(`NEXA HA Bridge server running on http://${HOST}:${PORT}`);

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
  setTimeout(() => {
    void recoverPendingTimerTriggers();
  }, 1000).unref();
});
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(`NEXA backend listener error on ${HOST}:${PORT}: ${error.code || error.name}: ${error.message}`);
  process.exitCode = 1;
});

// WebSocket server for frontend clients.
// The browser sends a short-lived single-use ticket as ?ticket=... because
// browser WebSockets cannot set an Authorization header. The ticket is
// consumed before the upgrade; JWTs are never accepted in the URL.
const wss = new WebSocketServer({
  server,
  path: '/ws',
  // Frontend clients only send small ping/ack messages; cap frames at 64 KiB.
  maxPayload: 64 * 1024,
  verifyClient: (info, done) => {
    const rawReq = info.req as unknown as AuditRequestLike;
    rawReq.requestId = getOrCreateRequestId(rawReq);
    // Browsers always send Origin on WebSocket upgrades. Check it against the
    // same allowlist as HTTP CORS before consuming the ticket. Non-browser
    // clients without Origin still need a valid ticket below.
    const origin = typeof info.req.headers.origin === 'string' ? info.req.headers.origin : '';
    if (origin && !isOriginAllowed(origin)) {
      void (async () => {
        try {
          await recordAuditEvent({
            eventType: 'session.ws_connection.rejected',
            action: 'ws.connect',
            result: 'FAILURE',
            req: rawReq,
            metadata: { reason: 'origin_not_allowed', origin, method: 'GET', path: '/ws' },
          });
        } catch {
          // Audit failures must never accept or change the rejected upgrade.
        }
        done(false, 403, 'Origin not allowed');
      })();
      return;
    }
    let ticket = '';
    try {
      const url = new URL(info.req.url || '', 'http://localhost');
      ticket = url.searchParams.get('ticket') || '';
    } catch {
      ticket = '';
    }
    if (!ticket) {
      void (async () => {
        try {
          await recordAuditEvent({
            eventType: 'session.ws_auth.failure',
            action: 'ws.authenticate',
            result: 'FAILURE',
            req: rawReq,
            metadata: { reason: 'missing_ticket', method: 'GET', path: '/ws' },
          });
        } catch {
          // Ignore audit failures.
        }
        done(false, 401, 'Unauthorized');
      })();
      return;
    }
    // Tickets are consumed atomically in Redis. Fail closed with 503 when the
    // security store is unavailable instead of accepting the connection.
    void (async () => {
      try {
        const outcome = await consumeWsTicketDetailed(ticket);
        if (!outcome.ok) {
          if (outcome.reason === 'reused') {
            await recordAuditEvent({
              eventType: 'session.ws_ticket.reuse_suspected',
              action: 'ws.authenticate',
              result: 'FAILURE',
              req: rawReq,
              metadata: { reason: 'ticket_reuse', method: 'GET', path: '/ws' },
            });
            await recordAuditEvent({
              eventType: 'session.ws_auth.failure',
              action: 'ws.authenticate',
              result: 'FAILURE',
              req: rawReq,
              metadata: { reason: 'ticket_reused', method: 'GET', path: '/ws' },
            });
          } else {
            await recordAuditEvent({
              eventType: 'session.ws_auth.failure',
              action: 'ws.authenticate',
              result: 'FAILURE',
              req: rawReq,
              metadata: { reason: outcome.reason, method: 'GET', path: '/ws' },
            });
          }
          done(false, 401, 'Unauthorized');
          return;
        }
        const sessionState = await checkAccessSessionState(
          outcome.record.jti,
          outcome.record.fid,
          outcome.record.email,
          outcome.record.mfaEpoch,
        );
        const sessionExpired = Date.now() >= outcome.record.sessionExpiresAt;
        if (sessionState !== 'ok' || sessionExpired) {
          await recordAuditEvent({
            eventType: 'session.ws_auth.failure',
            action: 'ws.authenticate',
            result: 'FAILURE',
            req: rawReq,
            metadata: { reason: sessionExpired ? 'session_expired' : 'session_revoked', method: 'GET', path: '/ws' },
          });
          done(false, 401, 'Unauthorized');
          return;
        }
        const upgradeAuth: FrontendWsAuth = {
          jti: outcome.record.jti,
          ...(outcome.record.fid ? { fid: outcome.record.fid } : {}),
          email: outcome.record.email,
          mfaEpoch: outcome.record.mfaEpoch,
          sessionExpiresAt: outcome.record.sessionExpiresAt,
        };
        (info.req as unknown as { auth?: FrontendWsAuth }).auth = upgradeAuth;
        done(true);
      } catch (error) {
        if (isSecurityStoreError(error)) {
          try {
            await recordAuditEvent({
              eventType: 'session.ws_connection.rejected',
              action: 'ws.authenticate',
              result: 'FAILURE',
              req: rawReq,
              metadata: { reason: 'security_store_unavailable', method: 'GET', path: '/ws' },
            });
          } catch {
            // Ignore audit failures while the security store is unavailable.
          }
          done(false, 503, 'Service Unavailable');
        } else {
          console.error('WebSocket ticket verification failed:', error);
          done(false, 500, 'Internal Server Error');
        }
      }
    })();
  },
});

wss.on('connection', (ws, req) => {
  ws.on('error', (error) => {
    console.error('Frontend WebSocket error:', error);
  });

  const auth = (req as unknown as { auth?: FrontendWsAuth }).auth;
  if (
    !auth ||
    !auth.jti ||
    !auth.email ||
    !Number.isFinite(auth.mfaEpoch) ||
    !Number.isFinite(auth.sessionExpiresAt)
  ) {
    ws.close(WS_CLOSE_SESSION_ENDED, 'Session ended');
    return;
  }
  const connectedAt = Date.now();
  const connectionExpiresAt = Math.min(auth.sessionExpiresAt, connectedAt + WS_MAX_CONNECTION_LIFETIME_MS);
  if (connectionExpiresAt <= connectedAt) {
    ws.close(WS_CLOSE_SESSION_ENDED, 'Session expired');
    return;
  }
  console.log('Frontend client connected via WebSocket');
  const session: FrontendWsSession = {
    jti: auth.jti,
    ...(auth.fid ? { fid: auth.fid } : {}),
    email: auth.email,
    mfaEpoch: auth.mfaEpoch,
    sessionExpiresAt: auth.sessionExpiresAt,
    connectionExpiresAt,
    expiryTimer: null,
  };
  session.expiryTimer = setTimeout(() => {
    if (wsSessions.get(ws) !== session) return;
    closeFrontendClient(ws, WS_CLOSE_SESSION_ENDED, wsSessionExpiryReason(session));
  }, Math.max(0, connectionExpiresAt - connectedAt));
  session.expiryTimer.unref();
  wsSessions.set(ws, session);
  frontendClients.add(ws);

  // Send current activity events on connect
  ws.send(
    JSON.stringify({
      type: 'initial_activity',
      events: listActivities().slice(0, 50),
    }),
  );
  void pruneOverridesWithAudit()
    .then((overrides) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'automation_overrides', overrides }));
      }
    })
    .catch((error) => logBackgroundError('Override pruning failed', error));

  ws.on('close', () => {
    console.log('Frontend client disconnected');
    unregisterFrontendClient(ws);
  });
});

export { server, wss, connectToHaWebSocket };