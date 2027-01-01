import { Redis } from 'ioredis';

// Shared Redis client used for all security state (token revocation, WebSocket
// one-time tickets, login attempt tracking and rate-limit counters). Production
// uses Upstash Redis over TLS (rediss://). Security state is never kept in
// process memory: when Redis is missing or unreachable, secured operations fail
// closed with a SecurityStoreUnavailableError instead of falling back.

export class SecurityStoreUnavailableError extends Error {
  constructor(message = 'Security service unavailable') {
    super(message);
    this.name = 'SecurityStoreUnavailableError';
  }
}

export function isSecurityStoreError(error: unknown): error is SecurityStoreUnavailableError {
  return (
    error instanceof SecurityStoreUnavailableError ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'SecurityStoreUnavailableError')
  );
}

export type SecurityStoreFailureReason = 'not_configured' | 'unavailable' | 'operation_failed' | 'connection_error';

export type RedisConfigurationErrorCode =
  | 'invalid_url'
  | 'unsupported_protocol'
  | 'remote_plaintext_forbidden'
  | 'production_plaintext_forbidden';

export class RedisConfigurationError extends Error {
  constructor(readonly code: RedisConfigurationErrorCode) {
    super(`Invalid Redis configuration (${code})`);
    this.name = 'RedisConfigurationError';
  }
}

function isLoopbackRedisHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

// Remote Redis must use TLS. Plaintext is only accepted for loopback: freely
// outside production, and in production only with an explicit opt-in so a
// local development/test value cannot weaken a production deployment silently.
export function validateRedisUrl(
  raw: string,
  options: { production?: boolean; allowInsecureLocal?: boolean } = {},
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new RedisConfigurationError('invalid_url');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new RedisConfigurationError('unsupported_protocol');
  }
  if (!parsed.hostname) throw new RedisConfigurationError('invalid_url');
  if (parsed.protocol === 'redis:') {
    if (!isLoopbackRedisHost(parsed.hostname)) {
      throw new RedisConfigurationError('remote_plaintext_forbidden');
    }
    const production = options.production ?? process.env.NODE_ENV === 'production';
    const allowInsecureLocal =
      options.allowInsecureLocal ??
      (process.env.REDIS_ALLOW_INSECURE_LOCAL || '').trim().toLowerCase() === 'true';
    if (production && !allowInsecureLocal) {
      throw new RedisConfigurationError('production_plaintext_forbidden');
    }
  }
  return parsed;
}

export interface SecurityStoreFailureEvent {
  operation: string;
  reason: SecurityStoreFailureReason;
}

type SecurityStoreFailureListener = (event: SecurityStoreFailureEvent) => void;
type SecurityStoreReadyListener = () => void;

const failureListeners = new Set<SecurityStoreFailureListener>();
const readyListeners = new Set<SecurityStoreReadyListener>();

// Security-critical code (audit logging, alerting) subscribes to store failures
// and reconnects without importing Redis internals. Listener errors are ignored
// so observability can never break the fail-closed security path.
export function onSecurityStoreFailure(listener: SecurityStoreFailureListener): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

export function onSecurityStoreReady(listener: SecurityStoreReadyListener): () => void {
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}

function notifyFailure(event: SecurityStoreFailureEvent): void {
  for (const listener of failureListeners) {
    try {
      listener(event);
    } catch {
      // Observability listeners must never break the security store.
    }
  }
}

function notifyReady(): void {
  for (const listener of readyListeners) {
    try {
      listener();
    } catch {
      // Observability listeners must never break the security store.
    }
  }
}

let client: Redis | null = null;
let initialized = false;
let lastLoggedError = '';
let lastLoggedAt = 0;
let lastConfigErrorCode: RedisConfigurationErrorCode | null = null;

function getRedisUrl(): string {
  return (process.env.REDIS_URL || '').trim();
}

function reportConfigurationError(error: RedisConfigurationError): void {
  if (error.code !== lastConfigErrorCode) {
    lastConfigErrorCode = error.code;
    console.error(
      `Security store (Redis) configuration rejected (${error.code}); secured endpoints will fail closed. Use rediss:// for remote Redis. REDIS_ALLOW_INSECURE_LOCAL=true is accepted only for loopback development/tests.`,
    );
    notifyFailure({ operation: 'security_store', reason: 'not_configured' });
  }
}

function sanitizeRedisUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return 'configured';
  }
}

function logStoreError(
  error: unknown,
  operation = 'security_store',
  reason: SecurityStoreFailureReason = 'connection_error',
): void {
  const message = error instanceof Error ? error.message : 'unknown error';
  const now = Date.now();
  // Suppress duplicate connection errors so an offline Redis does not flood logs.
  if (message === lastLoggedError && now - lastLoggedAt < 5000) return;
  lastLoggedError = message;
  lastLoggedAt = now;
  console.error('Security store (Redis) error:', message);
  notifyFailure({ operation, reason });
}

function createClient(url: string): Redis {
  const redis = new Redis(url, {
    // Never buffer commands while disconnected: fail fast so endpoints return 503.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    commandTimeout: 3000,
    lazyConnect: true,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  });
  redis.on('error', (error) => {
    if (initialized) logStoreError(error);
  });
  redis.on('ready', () => {
    console.log(`Security store (Redis) ready at ${sanitizeRedisUrl(url)}`);
    notifyReady();
  });
  return redis;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Redis connection timed out')), ms);
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function getClient(): Redis {
  const url = getRedisUrl();
  if (!url) throw new SecurityStoreUnavailableError('Security store is not configured');
  try {
    validateRedisUrl(url);
  } catch (error) {
    if (!(error instanceof RedisConfigurationError)) throw error;
    reportConfigurationError(error);
    throw new SecurityStoreUnavailableError('Security store is unavailable');
  }
  lastConfigErrorCode = null;
  if (!client) client = createClient(url);
  return client;
}

// Call once after dotenv has loaded environment variables and before the HTTP
// server starts listening. Waits briefly for the first connection so a healthy
// Redis is ready when the first request arrives, but never blocks startup when
// Redis is down: the server still starts and security endpoints fail closed.
export async function initRedis(): Promise<void> {
  initialized = true;
  const url = getRedisUrl();
  if (!url) {
    console.error(
      'REDIS_URL is not configured. Authentication, WebSocket tickets and rate limiting will fail closed until Redis is configured.',
    );
    return;
  }
  try {
    validateRedisUrl(url);
  } catch (error) {
    if (!(error instanceof RedisConfigurationError)) throw error;
    reportConfigurationError(error);
    console.error(
      'Security store (Redis) is not initialized because the configured URL was rejected; secured endpoints will fail closed until REDIS_URL is corrected.',
    );
    return;
  }
  const redis = getClient();
  try {
    await withTimeout(redis.connect(), 3000);
  } catch (error) {
    logStoreError(error);
    console.error('Security store (Redis) is unreachable at startup; secured endpoints will fail closed until it reconnects.');
  }
}

// Run one Redis operation. Throws SecurityStoreUnavailableError for any
// configuration, connection or command failure so callers fail closed.
export async function withRedis<T>(operation: (redis: Redis) => Promise<T>): Promise<T> {
  const redis = getClient();
  if (redis.status === 'wait') {
    void redis.connect().catch(() => {});
  }
  if (redis.status !== 'ready') {
    const error = new SecurityStoreUnavailableError('Security store is unavailable');
    logStoreError(error);
    throw error;
  }
  try {
    return await operation(redis);
  } catch (error) {
    if (isSecurityStoreError(error)) throw error;
    logStoreError(error);
    throw new SecurityStoreUnavailableError('Security store operation failed');
  }
}

export type SecurityStoreDiagnosticStatus =
  | 'not_configured'
  | 'invalid_configuration'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export interface SecurityStoreDiagnostics {
  configured: boolean;
  ready: boolean;
  status: SecurityStoreDiagnosticStatus;
}

// Read-only readiness snapshot based on the client's current connection state.
// It never issues a Redis command, so readiness probes cannot load the store.
export function getSecurityStoreDiagnostics(): SecurityStoreDiagnostics {
  const configured = getRedisUrl().length > 0;
  if (!configured) return { configured: false, ready: false, status: 'not_configured' };
  if (lastConfigErrorCode) return { configured: true, ready: false, status: 'invalid_configuration' };
  if (!client) return { configured: true, ready: false, status: 'disconnected' };
  if (client.status === 'ready') return { configured: true, ready: true, status: 'connected' };
  if (client.status === 'connecting' || client.status === 'connect') {
    return { configured: true, ready: false, status: 'connecting' };
  }
  if (client.status === 'reconnecting') return { configured: true, ready: false, status: 'reconnecting' };
  return { configured: true, ready: false, status: 'disconnected' };
}
