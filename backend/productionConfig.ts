import { getDatabaseSslConfig, DatabaseTlsConfigError } from './database.js';
import {
  PostgresConnectionStringError,
  getPostgresConnectionHost,
} from './postgresConnectionString.js';
import { RedisConfigurationError, validateRedisUrl } from './redis.js';

export type ProductionConfigIssueCode =
  | 'missing'
  | 'invalid_url'
  | 'invalid_origin'
  | 'invalid_email'
  | 'invalid_bcrypt_hash'
  | 'invalid_encryption_key'
  | 'invalid_entity_allowlist'
  | 'invalid_storage_backend'
  | 'invalid_value'
  | 'insecure_url'
  | 'weak_secret'
  | 'invalid_database_tls';

export interface ProductionConfigIssue {
  variable: string;
  code: ProductionConfigIssueCode;
  message: string;
}

const SHARED_LIGHT_ENTITY_PATTERN = /^(?:light|scene)\.[a-z0-9_]+$/;
const SCENE_ENTITY_PATTERN = /^scene\.[a-z0-9_]+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BCRYPT_HASH_PATTERN = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;
const JWT_EXPIRES_PATTERN = /^(\d+)\s*[smhd]?$/i;
const BOOLEAN_VALUES = new Set(['', 'true', 'false']);
const DATABASE_SSL_VALUES = new Set([
  '',
  'true',
  'false',
  '1',
  '0',
  'on',
  'off',
  'yes',
  'no',
  'enable',
  'enabled',
  'disable',
  'disabled',
  'require',
]);
const STORAGE_BACKENDS = new Set(['', 'postgres', 'postgresql', 'json']);

function read(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] || '').trim();
}

function isBase64EncryptionKey(raw: string): boolean {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) return false;
  try {
    return Buffer.from(raw, 'base64').length === 32;
  } catch {
    return false;
  }
}

function isValidEncryptionKey(raw: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(raw) || isBase64EncryptionKey(raw);
}

function isValidBcryptHash(raw: string): boolean {
  const match = BCRYPT_HASH_PATTERN.exec(raw);
  if (!match) return false;
  const cost = Number(match[1]);
  return Number.isInteger(cost) && cost >= 4 && cost <= 31;
}

function isOrigin(raw: string): boolean {
  if (!raw || raw.includes('*')) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || parsed.username || parsed.password) return false;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    return parsed.origin === `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return false;
  }
}

// Normalizes HA_BASE_URL for both config validation and runtime use.
// Trims whitespace, accepts HTTP/HTTPS in any letter case through URL
// parsing, and removes all trailing slashes from the path.
export function normalizeHaBaseUrl(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    parsed.pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    const normalized = parsed.toString().replace(/\/+$/, '');
    return normalized || null;
  } catch {
    return null;
  }
}

// Derives the Home Assistant WebSocket URL from a normalized HA_BASE_URL.
// URL.protocol gives case-insensitive scheme matching, so HTTP -> WS and
// HTTPS -> WSS without case-sensitive string replacement.
export function deriveHaWebSocketUrl(normalizedBaseUrl: string): string | null {
  try {
    const parsed = new URL(normalizedBaseUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    const base = parsed.toString().replace(/\/+$/, '');
    return `${base}/api/websocket`;
  } catch {
    return null;
  }
}

// Normalizes an explicit WS_BASE_URL (or derives one from HA_BASE_URL when
// omitted) and always returns a single /api/websocket endpoint without double
// slashes.
export function normalizeHaWebSocketUrl(raw: string, haBaseUrl?: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return haBaseUrl ? deriveHaWebSocketUrl(haBaseUrl) : null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    if (parsed.search || parsed.hash) return null;
    parsed.pathname = parsed.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
    let base = parsed.toString().replace(/\/+$/, '');
    if (!base.endsWith('/api/websocket')) base = `${base}/api/websocket`;
    return base;
  } catch {
    return null;
  }
}

function isSocksUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') return false;
    if (!parsed.hostname) return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function isDatabaseUrl(raw: string): boolean {
  try {
    return getPostgresConnectionHost(raw) !== null;
  } catch (error) {
    if (error instanceof PostgresConnectionStringError) {
      // TLS override errors are classified by getDatabaseSslConfig below so
      // they keep the dedicated invalid_database_tls code.
      return error.reason === 'tls_parameter_not_allowed' || error.reason === 'duplicate_tls_parameter';
    }
    throw error;
  }
}

export function validateProductionConfig(env: NodeJS.ProcessEnv): ProductionConfigIssue[] {
  if (read(env, 'NODE_ENV') !== 'production') return [];

  const issues: ProductionConfigIssue[] = [];
  const add = (variable: string, code: ProductionConfigIssueCode, message: string) => {
    issues.push({ variable, code, message });
  };
  const requireValue = (variable: string): string => {
    const value = read(env, variable);
    if (!value) add(variable, 'missing', `${variable} is required in production.`);
    return value;
  };

  const storageBackend = read(env, 'STORAGE_BACKEND').toLowerCase();
  if (!STORAGE_BACKENDS.has(storageBackend)) {
    add('STORAGE_BACKEND', 'invalid_storage_backend', 'STORAGE_BACKEND must be postgres, postgresql, json, or empty.');
  } else if (storageBackend === 'json') {
    add('STORAGE_BACKEND', 'invalid_storage_backend', 'Persistent PostgreSQL storage is required in production; STORAGE_BACKEND=json is refused.');
  }

  const databaseUrl = requireValue('DATABASE_URL');
  if (databaseUrl) {
    if (!isDatabaseUrl(databaseUrl)) {
      add('DATABASE_URL', 'invalid_url', 'DATABASE_URL must be a valid postgres:// or postgresql:// URL with a hostname.');
    } else {
      try {
        getDatabaseSslConfig(databaseUrl, env);
      } catch (error) {
        if (error instanceof DatabaseTlsConfigError) {
          add('DATABASE_URL', 'invalid_database_tls', 'PostgreSQL TLS configuration is invalid or cannot be loaded.');
        } else {
          add('DATABASE_URL', 'invalid_database_tls', 'PostgreSQL TLS configuration could not be validated.');
        }
      }
    }
  }

  const databaseSsl = read(env, 'DATABASE_SSL').toLowerCase();
  if (!DATABASE_SSL_VALUES.has(databaseSsl)) {
    add('DATABASE_SSL', 'invalid_value', 'DATABASE_SSL must be a recognized enable/disable or verification value.');
  }
  const rejectUnauthorized = read(env, 'DATABASE_SSL_REJECT_UNAUTHORIZED').toLowerCase();
  if (rejectUnauthorized && rejectUnauthorized !== 'true' && rejectUnauthorized !== 'false') {
    add('DATABASE_SSL_REJECT_UNAUTHORIZED', 'invalid_value', 'DATABASE_SSL_REJECT_UNAUTHORIZED must be true or false.');
  }

  const redisUrl = requireValue('REDIS_URL');
  if (redisUrl) {
    try {
      validateRedisUrl(redisUrl, {
        production: true,
        allowInsecureLocal: read(env, 'REDIS_ALLOW_INSECURE_LOCAL').toLowerCase() === 'true',
      });
    } catch (error) {
      if (error instanceof RedisConfigurationError) {
        add('REDIS_URL', 'invalid_url', 'REDIS_URL violates the production Redis connection policy.');
      } else {
        add('REDIS_URL', 'invalid_url', 'REDIS_URL could not be validated.');
      }
    }
  }

  const jwtSecret = requireValue('JWT_SECRET');
  if (jwtSecret && jwtSecret.length < 32) {
    add('JWT_SECRET', 'weak_secret', 'JWT_SECRET must be at least 32 characters in production.');
  }

  const adminEmail = requireValue('AUTH_ADMIN_EMAIL');
  if (adminEmail && !EMAIL_PATTERN.test(adminEmail)) {
    add('AUTH_ADMIN_EMAIL', 'invalid_email', 'AUTH_ADMIN_EMAIL must be a valid email address.');
  }

  const passwordHash = requireValue('AUTH_ADMIN_PASSWORD_HASH');
  if (passwordHash && !isValidBcryptHash(passwordHash)) {
    add('AUTH_ADMIN_PASSWORD_HASH', 'invalid_bcrypt_hash', 'AUTH_ADMIN_PASSWORD_HASH must be a valid bcrypt hash.');
  }

  const mfaKey = requireValue('MFA_ENCRYPTION_KEY');
  if (mfaKey && !isValidEncryptionKey(mfaKey)) {
    add('MFA_ENCRYPTION_KEY', 'invalid_encryption_key', 'MFA_ENCRYPTION_KEY must be 64 hex characters or base64 encoding 32 bytes.');
  }

  const haToken = requireValue('HA_ACCESS_TOKEN');
  if (haToken && /\s/.test(haToken)) {
    add('HA_ACCESS_TOKEN', 'invalid_value', 'HA_ACCESS_TOKEN must not contain whitespace.');
  }

  const haBaseUrl = requireValue('HA_BASE_URL');
  if (haBaseUrl && !normalizeHaBaseUrl(haBaseUrl)) {
    add('HA_BASE_URL', 'invalid_url', 'HA_BASE_URL must be a valid http:// or https:// URL without credentials, query, or fragment.');
  }

  const wsBaseUrl = read(env, 'WS_BASE_URL');
  if (wsBaseUrl && !normalizeHaWebSocketUrl(wsBaseUrl)) {
    add('WS_BASE_URL', 'invalid_url', 'WS_BASE_URL must be a valid ws:// or wss:// URL without credentials, query, or fragment.');
  }

  const socksProxyUrl = requireValue('SOCKS_PROXY_URL');
  if (socksProxyUrl && !isSocksUrl(socksProxyUrl)) {
    add('SOCKS_PROXY_URL', 'invalid_url', 'SOCKS_PROXY_URL must be a valid socks5:// or socks5h:// proxy URL.');
  }

  const tailscaleAuthKey = requireValue('TS_AUTHKEY');
  if (tailscaleAuthKey && /\s/.test(tailscaleAuthKey)) {
    add('TS_AUTHKEY', 'invalid_value', 'TS_AUTHKEY must be a single non-empty token.');
  }

  const corsRaw = read(env, 'CORS_ORIGINS');
  if (!corsRaw) {
    add('CORS_ORIGINS', 'missing', 'CORS_ORIGINS must be explicitly configured in production.');
  } else {
    const origins = corsRaw.split(',').map((origin) => origin.trim()).filter(Boolean);
    if (origins.length === 0 || origins.some((origin) => !isOrigin(origin))) {
      add('CORS_ORIGINS', 'invalid_origin', 'CORS_ORIGINS must contain only explicit http:// or https:// origins without wildcards, paths, credentials, query, or fragment.');
    }
  }

  const lightsRaw = requireValue('ALLOWED_LIGHT_ENTITIES');
  if (lightsRaw) {
    const entries = lightsRaw.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (entries.length === 0 || entries.some((entry) => !SHARED_LIGHT_ENTITY_PATTERN.test(entry))) {
      add('ALLOWED_LIGHT_ENTITIES', 'invalid_entity_allowlist', 'ALLOWED_LIGHT_ENTITIES must list valid light.* or scene.* entity IDs.');
    }
  }

  const scenesRaw = read(env, 'ALLOWED_SCENE_ENTITIES');
  if (scenesRaw) {
    const entries = scenesRaw.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean);
    if (entries.length === 0 || entries.some((entry) => !SCENE_ENTITY_PATTERN.test(entry))) {
      add('ALLOWED_SCENE_ENTITIES', 'invalid_entity_allowlist', 'ALLOWED_SCENE_ENTITIES must list valid scene.* entity IDs.');
    }
  }

  const jwtExpires = read(env, 'JWT_EXPIRES_IN');
  const jwtExpiresMatch = JWT_EXPIRES_PATTERN.exec(jwtExpires);
  if (jwtExpires && (!jwtExpiresMatch || Number(jwtExpiresMatch[1]) <= 0)) {
    add('JWT_EXPIRES_IN', 'invalid_value', 'JWT_EXPIRES_IN must be a positive duration such as 5m or 300s.');
  }

  const requireIssuerAudience = read(env, 'JWT_REQUIRE_ISSUER_AUDIENCE').toLowerCase();
  if (!BOOLEAN_VALUES.has(requireIssuerAudience)) {
    add('JWT_REQUIRE_ISSUER_AUDIENCE', 'invalid_value', 'JWT_REQUIRE_ISSUER_AUDIENCE must be true or false.');
  } else if (requireIssuerAudience === 'true') {
    if (!read(env, 'JWT_ISSUER')) add('JWT_ISSUER', 'missing', 'JWT_ISSUER is required when JWT_REQUIRE_ISSUER_AUDIENCE is true.');
    if (!read(env, 'JWT_AUDIENCE')) add('JWT_AUDIENCE', 'missing', 'JWT_AUDIENCE is required when JWT_REQUIRE_ISSUER_AUDIENCE is true.');
  }

  const cookieSecure = read(env, 'AUTH_REFRESH_COOKIE_SECURE').toLowerCase();
  if (!BOOLEAN_VALUES.has(cookieSecure)) {
    add('AUTH_REFRESH_COOKIE_SECURE', 'invalid_value', 'AUTH_REFRESH_COOKIE_SECURE must be true or false.');
  }
  const cookieSameSite = read(env, 'AUTH_REFRESH_COOKIE_SAMESITE').toLowerCase();
  if (cookieSameSite && !['lax', 'strict', 'none'].includes(cookieSameSite)) {
    add('AUTH_REFRESH_COOKIE_SAMESITE', 'invalid_value', 'AUTH_REFRESH_COOKIE_SAMESITE must be lax, strict, or none.');
  }
  if (cookieSameSite === 'none' && cookieSecure === 'false') {
    add('AUTH_REFRESH_COOKIE_SECURE', 'invalid_value', 'AUTH_REFRESH_COOKIE_SECURE cannot be false when SameSite=None.');
  }

  return issues;
}
