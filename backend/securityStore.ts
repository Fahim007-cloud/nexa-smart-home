import { createHash, randomBytes } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { SecurityStoreUnavailableError, withRedis } from './redis.js';

// All security state lives in Redis under a configurable key prefix so token
// revocation, WebSocket tickets, login tracking and rate-limit counters are
// shared across backend instances and survive backend restarts.

function keyPrefix(): string {
  const raw = (process.env.REDIS_KEY_PREFIX || 'nexa:sec').trim().replace(/[^A-Za-z0-9_:-]/g, '');
  return `${raw || 'nexa:sec'}:`;
}

function keyPart(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Shared key helpers for Stage 5 refresh-session and MFA storage so all
// security state stays under the same configured namespace and is hashed.
export function getSecurityKeyPrefix(): string {
  return keyPrefix();
}

export function hashSecurityKey(value: string): string {
  return keyPart(value);
}

function readEnvInt(name: string, fallback: number, min: number, max: number): number {
  const rawText = (process.env[name] || '').trim();
  if (!rawText) return fallback;
  const raw = Number(rawText);
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(raw)));
}

export function readRateLimitEnv(name: string, fallback: number): number {
  return readEnvInt(name, fallback, 1, 100_000);
}

// ===== Revoked tokens (logout) =====

export async function revokeToken(jti: string, expSeconds: number): Promise<void> {
  if (!jti) return;
  const ttlMs = Math.max(1000, expSeconds * 1000 - Date.now() + 5000);
  const key = `${keyPrefix()}revoked:${keyPart(jti)}`;
  await withRedis((redis) => redis.set(key, '1', 'PX', ttlMs));
}

export async function isTokenRevoked(jti: string): Promise<boolean> {
  if (!jti) return false;
  const key = `${keyPrefix()}revoked:${keyPart(jti)}`;
  const exists = await withRedis((redis) => redis.exists(key));
  return exists === 1;
}

// ===== WebSocket one-time tickets =====

export const WS_TICKET_TTL_MS = 30_000;

export interface WsTicketRecord {
  jti: string;
  email: string;
  mfaEpoch: number;
  sessionExpiresAt: number;
  expiresAt: number;
  fid?: string;
}

// Atomic get-and-delete: two concurrent upgrades (even on different backend
// instances) can never consume the same ticket. A short-lived hashed marker is
// kept for a successful/seen ticket so a replay can be reported as suspicious
// reuse instead of a generic invalid ticket. The raw ticket is never stored.
const WS_TICKET_REUSE_MARKER_TTL_MS = 5 * 60_000;
const CONSUME_TICKET_SCRIPT = `
local value = redis.call('GET', KEYS[1])
if value then
  redis.call('DEL', KEYS[1])
  redis.call('SET', KEYS[2], '1', 'PX', ARGV[1])
  return value
end
if redis.call('EXISTS', KEYS[2]) == 1 then
  return '__REUSED__'
end
return nil
`;

function wsTicketHash(ticket: string): string {
  return createHash('sha256').update(ticket).digest('hex');
}

function wsTicketKey(ticket: string): string {
  return `${keyPrefix()}wsticket:${wsTicketHash(ticket)}`;
}

function wsTicketReuseKey(ticket: string): string {
  return `${keyPrefix()}wsticket-used:${wsTicketHash(ticket)}`;
}

export async function issueWsTicket(auth: {
  jti: string;
  exp: number;
  email: string;
  fid?: string;
  mfaEpoch?: number;
}): Promise<{ ticket: string; expiresInSeconds: number }> {
  const ticket = randomBytes(32).toString('base64url');
  const now = Date.now();
  const record: WsTicketRecord = {
    jti: auth.jti,
    email: auth.email,
    mfaEpoch: auth.mfaEpoch ?? 0,
    sessionExpiresAt: auth.exp * 1000,
    expiresAt: now + WS_TICKET_TTL_MS,
    ...(auth.fid ? { fid: auth.fid } : {}),
  };
  await withRedis((redis) => redis.set(wsTicketKey(ticket), JSON.stringify(record), 'PX', WS_TICKET_TTL_MS));
  return { ticket, expiresInSeconds: Math.floor(WS_TICKET_TTL_MS / 1000) };
}

export type WsTicketFailureReason = 'invalid' | 'expired' | 'session_expired' | 'revoked' | 'reused';

export type WsTicketConsumeResult =
  | { ok: true; record: WsTicketRecord }
  | { ok: false; reason: WsTicketFailureReason };

export async function consumeWsTicketDetailed(ticket: string): Promise<WsTicketConsumeResult> {
  if (!ticket || ticket.length > 256) return { ok: false, reason: 'invalid' };
  const raw = await withRedis((redis) =>
    redis.eval(
      CONSUME_TICKET_SCRIPT,
      2,
      wsTicketKey(ticket),
      wsTicketReuseKey(ticket),
      String(WS_TICKET_REUSE_MARKER_TTL_MS),
    ),
  );
  if (raw === '__REUSED__') return { ok: false, reason: 'reused' };
  if (typeof raw !== 'string' || !raw) return { ok: false, reason: 'invalid' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: 'invalid' };
  const { jti, email, mfaEpoch, sessionExpiresAt, expiresAt, fid } = parsed as Record<string, unknown>;
  if (
    typeof jti !== 'string' ||
    !jti ||
    typeof email !== 'string' ||
    !email ||
    typeof mfaEpoch !== 'number' ||
    !Number.isFinite(mfaEpoch) ||
    mfaEpoch < 0 ||
    typeof sessionExpiresAt !== 'number' ||
    !Number.isFinite(sessionExpiresAt) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt)
  ) {
    return { ok: false, reason: 'invalid' };
  }

  const now = Date.now();
  if (expiresAt <= now) return { ok: false, reason: 'expired' };
  if (sessionExpiresAt <= now) return { ok: false, reason: 'session_expired' };
  if (await isTokenRevoked(jti)) return { ok: false, reason: 'revoked' };
  return {
    ok: true,
    record: {
      jti,
      email,
      mfaEpoch,
      sessionExpiresAt,
      expiresAt,
      ...(typeof fid === 'string' && fid ? { fid } : {}),
    },
  };
}

export async function consumeWsTicket(ticket: string): Promise<WsTicketRecord | null> {
  const result = await consumeWsTicketDetailed(ticket);
  return result.ok ? result.record : null;
}

// ===== Shared rate limiting (fixed window, atomic in Redis) =====

const RATE_LIMIT_SCRIPT = `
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

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
}

export async function consumeRateLimit(
  name: string,
  identifier: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const key = `${keyPrefix()}rl:${name}:${keyPart(identifier)}`;
  const raw = await withRedis((redis) => redis.eval(RATE_LIMIT_SCRIPT, 1, key, String(windowMs)));
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new SecurityStoreUnavailableError('Invalid rate limit response');
  }
  const count = Number(raw[0]);
  const ttl = Number(raw[1]);
  if (!Number.isFinite(count) || !Number.isFinite(ttl)) {
    throw new SecurityStoreUnavailableError('Invalid rate limit response');
  }
  const allowed = count <= limit;
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil(ttl / 1000)),
  };
}

export interface RateLimitMiddlewareOptions {
  name: string;
  limit: number;
  windowMs?: number;
  key?: (req: Request) => string;
  message?: string;
  onExceeded?: (req: Request, result: RateLimitResult) => void | Promise<void>;
}

export function rateLimitMiddleware(options: RateLimitMiddlewareOptions): RequestHandler {
  const windowMs = options.windowMs ?? 60_000;
  const message = options.message ?? 'Too many requests. Please slow down and try again shortly.';
  const keyFn = options.key ?? ((req: Request) => req.ip || req.socket.remoteAddress || 'unknown');

  return (req: Request, res: Response, next: NextFunction) => {
    void (async () => {
      try {
        const identifier = keyFn(req);
        const result = await consumeRateLimit(options.name, identifier, options.limit, windowMs);
        res.setHeader('X-RateLimit-Limit', String(result.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.remaining));
        if (!result.allowed) {
          res.setHeader('Retry-After', String(result.retryAfterSeconds));
          res.setHeader('Cache-Control', 'no-store');
          if (options.onExceeded) {
            try {
              await options.onExceeded(req, result);
            } catch {
              // Audit/alerting failures must never change the rate-limit response.
            }
          }
          res.status(429).json({
            success: false,
            error: message,
            retryAfterSeconds: result.retryAfterSeconds,
          });
          return;
        }
        next();
      } catch (error) {
        next(error);
      }
    })();
  };
}

// ===== Login attempt tracking =====

export function getLoginMaxAttempts(): number {
  return readEnvInt('AUTH_LOGIN_MAX_ATTEMPTS', 5, 1, 100);
}

export function getLoginWindowMs(): number {
  return readEnvInt('AUTH_LOGIN_WINDOW_MINUTES', 15, 1, 1440) * 60_000;
}

// Per-account limit is higher so a distributed attack from many IPs is still
// blocked without letting a few failures from one IP lock out the admin.
function getAccountMaxAttempts(maxAttempts: number): number {
  return Math.max(maxAttempts * 4, 20);
}

interface LoginScope {
  key: string;
  threshold: number;
}

function loginScopes(ip: string, email: string): LoginScope[] {
  const maxAttempts = getLoginMaxAttempts();
  const scopes: LoginScope[] = [{ key: `login:ip:${keyPart(ip)}`, threshold: maxAttempts }];
  if (email) {
    scopes.push({
      key: `login:ip-email:${keyPart(`${ip}\n${email}`)}`,
      threshold: maxAttempts,
    });
    scopes.push({
      key: `login:account:${keyPart(email)}`,
      threshold: getAccountMaxAttempts(maxAttempts),
    });
  }
  return scopes;
}

// Returns the longest remaining lock (seconds) across all scopes, or 0 when not
// blocked. Keys only expire (their TTL is set on the first failure and never
// extended), so locks are always time-bounded.
const LOGIN_BLOCK_SCRIPT = `
local retry = 0
for i = 1, #KEYS do
  local count = tonumber(redis.call('GET', KEYS[i]) or '0')
  local threshold = tonumber(ARGV[i]) or 0
  local ttl = redis.call('PTTL', KEYS[i])
  if count >= threshold and ttl > 0 then
    local seconds = math.ceil(ttl / 1000)
    if seconds > retry then
      retry = seconds
    end
  end
end
return retry
`;

export async function getLoginBlock(ip: string, email: string): Promise<{ blocked: boolean; retryAfterSeconds: number }> {
  const scopes = loginScopes(ip, email);
  const keys = scopes.map((scope) => `${keyPrefix()}${scope.key}`);
  const thresholds = scopes.map((scope) => String(scope.threshold));
  const raw = await withRedis((redis) => redis.eval(LOGIN_BLOCK_SCRIPT, keys.length, ...keys, ...thresholds));
  const retryAfterSeconds = Number(raw);
  if (!Number.isFinite(retryAfterSeconds) || retryAfterSeconds < 0) {
    throw new SecurityStoreUnavailableError('Invalid login block response');
  }
  return { blocked: retryAfterSeconds > 0, retryAfterSeconds };
}

const LOGIN_FAILURE_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return current
`;

export async function recordLoginFailure(ip: string, email: string): Promise<void> {
  const scopes = loginScopes(ip, email);
  const windowMs = getLoginWindowMs();
  await withRedis(async (redis) => {
    await Promise.all(
      scopes.map((scope) => redis.eval(LOGIN_FAILURE_SCRIPT, 1, `${keyPrefix()}${scope.key}`, String(windowMs))),
    );
  });
}

export async function clearLoginFailures(ip: string, email: string): Promise<void> {
  const keys = loginScopes(ip, email).map((scope) => `${keyPrefix()}${scope.key}`);
  await withRedis((redis) => redis.del(...keys));
}
