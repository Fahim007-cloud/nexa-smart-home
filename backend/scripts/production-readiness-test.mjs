import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  deriveHaWebSocketUrl,
  normalizeHaBaseUrl,
  normalizeHaWebSocketUrl,
  validateProductionConfig,
} from '../productionConfig.ts';
import { evaluateReadiness } from '../readiness.ts';
import { getTailscaleDiagnostics, TAILSCALE_READY_FILE_ENV } from '../tailscaleReadiness.ts';
import { createProductionTestEnv } from './test-isolation.mjs';

let passes = 0;
let failures = 0;
function check(name, condition, detail = '') {
  if (condition) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${detail ? ` -> ${String(detail).slice(0, 700)}` : ''}`);
  }
}

const baseEnv = createProductionTestEnv();
const withEnv = (overrides) => ({ ...baseEnv, ...overrides });
const issuesFor = (overrides) => validateProductionConfig(withEnv(overrides));
const hasIssue = (issues, variable, code) => issues.some((issue) => issue.variable === variable && (!code || issue.code === code));
const summary = (issues) => JSON.stringify(issues);

function testProductionConfig() {
  console.log('\n===== A. Production configuration validation =====');
  check('complete production fixture is valid', validateProductionConfig(baseEnv).length === 0, summary(validateProductionConfig(baseEnv)));
  check('validation is disabled outside production', validateProductionConfig({ NODE_ENV: 'test' }).length === 0);

  const required = [
    'DATABASE_URL',
    'REDIS_URL',
    'JWT_SECRET',
    'AUTH_ADMIN_EMAIL',
    'AUTH_ADMIN_PASSWORD_HASH',
    'MFA_ENCRYPTION_KEY',
    'HA_ACCESS_TOKEN',
    'HA_BASE_URL',
    'SOCKS_PROXY_URL',
    'TS_AUTHKEY',
    'CORS_ORIGINS',
    'ALLOWED_LIGHT_ENTITIES',
  ];
  for (const variable of required) {
    const issues = issuesFor({ [variable]: '' });
    check(`${variable} missing is reported without a value`, hasIssue(issues, variable, 'missing') && !summary(issues).includes('secret-value'), summary(issues));
  }

  const cases = [
    ['DATABASE_URL invalid scheme', { DATABASE_URL: 'mysql://user:pw@localhost/db' }, 'DATABASE_URL', 'invalid_url'],
    ['DATABASE_URL missing host', { DATABASE_URL: 'postgres:///nexa' }, 'DATABASE_URL', 'invalid_url'],
    ['REDIS_URL malformed', { REDIS_URL: 'not a url' }, 'REDIS_URL', 'invalid_url'],
    ['REDIS_URL remote plaintext', { REDIS_URL: 'redis://user:pw@redis.example.test:6379' }, 'REDIS_URL', 'invalid_url'],
    ['REDIS_URL production loopback plaintext without opt-in', { REDIS_ALLOW_INSECURE_LOCAL: 'false' }, 'REDIS_URL', 'invalid_url'],
    ['STORAGE_BACKEND=json', { STORAGE_BACKEND: 'json' }, 'STORAGE_BACKEND', 'invalid_storage_backend'],
    ['STORAGE_BACKEND unknown', { STORAGE_BACKEND: 'sqlite' }, 'STORAGE_BACKEND', 'invalid_storage_backend'],
    ['JWT_SECRET weak', { JWT_SECRET: 'too-short' }, 'JWT_SECRET', 'weak_secret'],
    ['AUTH_ADMIN_EMAIL invalid', { AUTH_ADMIN_EMAIL: 'not-an-email' }, 'AUTH_ADMIN_EMAIL', 'invalid_email'],
    ['AUTH_ADMIN_PASSWORD_HASH malformed', { AUTH_ADMIN_PASSWORD_HASH: '$2b$04$short' }, 'AUTH_ADMIN_PASSWORD_HASH', 'invalid_bcrypt_hash'],
    ['AUTH_ADMIN_PASSWORD_HASH invalid cost', { AUTH_ADMIN_PASSWORD_HASH: baseEnv.AUTH_ADMIN_PASSWORD_HASH.replace('$2b$04$', '$2b$03$') }, 'AUTH_ADMIN_PASSWORD_HASH', 'invalid_bcrypt_hash'],
    ['MFA_ENCRYPTION_KEY invalid', { MFA_ENCRYPTION_KEY: 'abc123' }, 'MFA_ENCRYPTION_KEY', 'invalid_encryption_key'],
    ['HA_ACCESS_TOKEN whitespace', { HA_ACCESS_TOKEN: 'token with space' }, 'HA_ACCESS_TOKEN', 'invalid_value'],
    ['HA_BASE_URL unsupported scheme', { HA_BASE_URL: 'ftp://127.0.0.1' }, 'HA_BASE_URL', 'invalid_url'],
    ['HA_BASE_URL credentials', { HA_BASE_URL: 'http://user:pw@127.0.0.1:8123' }, 'HA_BASE_URL', 'invalid_url'],
    ['HA_BASE_URL query', { HA_BASE_URL: 'http://127.0.0.1:8123/?x=1' }, 'HA_BASE_URL', 'invalid_url'],
    ['WS_BASE_URL invalid scheme', { WS_BASE_URL: 'http://127.0.0.1:8123' }, 'WS_BASE_URL', 'invalid_url'],
    ['SOCKS_PROXY_URL invalid scheme', { SOCKS_PROXY_URL: 'http://127.0.0.1:1055' }, 'SOCKS_PROXY_URL', 'invalid_url'],
    ['TS_AUTHKEY whitespace', { TS_AUTHKEY: 'tskey value' }, 'TS_AUTHKEY', 'invalid_value'],
    ['CORS_ORIGINS wildcard', { CORS_ORIGINS: '*' }, 'CORS_ORIGINS', 'invalid_origin'],
    ['CORS_ORIGINS wildcard subdomain', { CORS_ORIGINS: 'https://*.example.test' }, 'CORS_ORIGINS', 'invalid_origin'],
    ['CORS_ORIGINS path', { CORS_ORIGINS: 'https://app.example.test/login' }, 'CORS_ORIGINS', 'invalid_origin'],
    ['CORS_ORIGINS credentials', { CORS_ORIGINS: 'https://user:pw@app.example.test' }, 'CORS_ORIGINS', 'invalid_origin'],
    ['ALLOWED_LIGHT_ENTITIES invalid entry', { ALLOWED_LIGHT_ENTITIES: 'switch.bad' }, 'ALLOWED_LIGHT_ENTITIES', 'invalid_entity_allowlist'],
    ['ALLOWED_SCENE_ENTITIES invalid entry', { ALLOWED_SCENE_ENTITIES: 'light.not_a_scene' }, 'ALLOWED_SCENE_ENTITIES', 'invalid_entity_allowlist'],
    ['JWT_EXPIRES_IN invalid', { JWT_EXPIRES_IN: 'forever' }, 'JWT_EXPIRES_IN', 'invalid_value'],
    ['JWT_EXPIRES_IN zero rejected', { JWT_EXPIRES_IN: '0s' }, 'JWT_EXPIRES_IN', 'invalid_value'],
    ['JWT_REQUIRE_ISSUER_AUDIENCE invalid boolean', { JWT_REQUIRE_ISSUER_AUDIENCE: 'yes' }, 'JWT_REQUIRE_ISSUER_AUDIENCE', 'invalid_value'],
    ['JWT_REQUIRE_ISSUER_AUDIENCE true needs issuer', { JWT_REQUIRE_ISSUER_AUDIENCE: 'true', JWT_ISSUER: '', JWT_AUDIENCE: 'nexa' }, 'JWT_ISSUER', 'missing'],
    ['JWT_REQUIRE_ISSUER_AUDIENCE true needs audience', { JWT_REQUIRE_ISSUER_AUDIENCE: 'true', JWT_ISSUER: 'nexa', JWT_AUDIENCE: '' }, 'JWT_AUDIENCE', 'missing'],
    ['AUTH_REFRESH_COOKIE_SECURE invalid boolean', { AUTH_REFRESH_COOKIE_SECURE: 'sometimes' }, 'AUTH_REFRESH_COOKIE_SECURE', 'invalid_value'],
    ['AUTH_REFRESH_COOKIE_SAMESITE invalid', { AUTH_REFRESH_COOKIE_SAMESITE: 'cross' }, 'AUTH_REFRESH_COOKIE_SAMESITE', 'invalid_value'],
    ['SameSite=None refuses Secure=false', { AUTH_REFRESH_COOKIE_SAMESITE: 'none', AUTH_REFRESH_COOKIE_SECURE: 'false' }, 'AUTH_REFRESH_COOKIE_SECURE', 'invalid_value'],
    ['remote DATABASE_URL cannot disable TLS', { DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa', DATABASE_SSL: 'false' }, 'DATABASE_URL', 'invalid_database_tls'],
    ['remote DATABASE_URL rejects TLS query parameters', { DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa?sslmode=disable' }, 'DATABASE_URL', 'invalid_database_tls'],
    ['DATABASE_URL rejects duplicate sslmode parameters', { DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa?sslmode=disable&sslmode=require' }, 'DATABASE_URL', 'invalid_database_tls'],
    ['DATABASE_URL rejects sslmode=no-verify', { DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa?sslmode=no-verify' }, 'DATABASE_URL', 'invalid_database_tls'],
    ['DATABASE_URL rejects conflicting duplicate host parameters', { DATABASE_URL: 'postgres://u:p@localhost:5432/nexa?host=localhost&host=remote.example.test' }, 'DATABASE_URL', 'invalid_url'],
    ['remote DATABASE_URL rejects insecure verification override', { DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa', DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' }, 'DATABASE_URL', 'invalid_database_tls'],
    ['DATABASE_SSL unknown value', { DATABASE_SSL: 'sometimes' }, 'DATABASE_SSL', 'invalid_value'],
    ['DATABASE_SSL_REJECT_UNAUTHORIZED invalid boolean', { DATABASE_SSL_REJECT_UNAUTHORIZED: 'no' }, 'DATABASE_SSL_REJECT_UNAUTHORIZED', 'invalid_value'],
  ];
  for (const [name, overrides, variable, code] of cases) {
    const issues = issuesFor(overrides);
    check(name, hasIssue(issues, variable, code), summary(issues));
  }

  const caMissing = issuesFor({
    DATABASE_URL: 'postgres://u:p@db.example.test:5432/nexa',
    DATABASE_SSL_CA_PATH: 'C:/definitely-missing/nexa-test-ca.pem',
  });
  check('remote DATABASE_URL reports unreadable CA path safely', hasIssue(caMissing, 'DATABASE_URL', 'invalid_database_tls') && !summary(caMissing).includes('definitely-missing'), summary(caMissing));

  check('loopback HTTP Home Assistant URL remains valid', issuesFor({ HA_BASE_URL: 'http://127.0.0.1:8123' }).length === 0);
  check('Tailscale 100.64/10 Home Assistant URL remains valid', issuesFor({ HA_BASE_URL: 'http://100.100.10.20:8123' }).length === 0);
  check('base64 MFA encryption key is accepted', issuesFor({ MFA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') }).length === 0);
  check('multiple CORS origins are accepted', issuesFor({ CORS_ORIGINS: 'https://app.example.test,http://localhost:5173' }).length === 0);
  check('strict issuer/audience with both configured is accepted', issuesFor({ JWT_REQUIRE_ISSUER_AUDIENCE: 'true', JWT_ISSUER: 'issuer', JWT_AUDIENCE: 'audience' }).length === 0);
  check('optional scene allowlist can be empty', issuesFor({ ALLOWED_SCENE_ENTITIES: '' }).length === 0);
  check('valid optional WS_BASE_URL is accepted', issuesFor({ WS_BASE_URL: 'wss://ha.example.test/ws' }).length === 0);

  check(
    'HA_BASE_URL normalization trims whitespace, accepts uppercase scheme, and removes trailing slashes',
    normalizeHaBaseUrl('  HTTP://HA.EXAMPLE.TEST:8123///  ') === 'http://ha.example.test:8123' &&
      normalizeHaBaseUrl('  HTTPS://ha.example.test/base///  ') === 'https://ha.example.test/base',
  );
  check(
    'HA WebSocket URL is derived with protocol mapping from HA_BASE_URL',
    deriveHaWebSocketUrl('http://ha.example.test:8123') === 'ws://ha.example.test:8123/api/websocket' &&
      deriveHaWebSocketUrl('https://ha.example.test/base') === 'wss://ha.example.test/base/api/websocket',
  );
  check(
    'explicit WS_BASE_URL normalization avoids double slashes and duplicate endpoint suffix',
    normalizeHaWebSocketUrl('  WSS://HA.EXAMPLE.TEST:443///ws///  ') === 'wss://ha.example.test/ws/api/websocket' &&
      normalizeHaWebSocketUrl('ws://ha.example.test:8123/api/websocket/') === 'ws://ha.example.test:8123/api/websocket',
  );
  check(
    'production config accepts trimmed uppercase HA_BASE_URL with omitted WS_BASE_URL',
    issuesFor({ HA_BASE_URL: '  HTTPS://ha.example.test:8123///  ', WS_BASE_URL: '' }).length === 0,
    summary(issuesFor({ HA_BASE_URL: '  HTTPS://ha.example.test:8123///  ', WS_BASE_URL: '' })),
  );

  const sentinel = 'DO_NOT_ECHO_SENTINEL_42';
  const aggregate = issuesFor({
    JWT_SECRET: sentinel,
    MFA_ENCRYPTION_KEY: sentinel,
    HA_ACCESS_TOKEN: `${sentinel} extra`,
    AUTH_ADMIN_PASSWORD_HASH: sentinel,
    DATABASE_URL: sentinel,
    REDIS_URL: sentinel,
  });
  check(
    'validation aggregates multiple issues without echoing raw values',
    aggregate.length >= 6 && aggregate.every((issue) => issue.variable && issue.code && issue.message) && !summary(aggregate).includes(sentinel),
    summary(aggregate),
  );
}

function baseReadiness() {
  return {
    production: true,
    storage: {
      configured: true,
      connected: true,
      strictMode: true,
      writesAvailable: true,
      mode: 'postgres',
      activeBackend: 'postgres',
      fallbackActive: false,
      outboxPending: 0,
    },
    securityStore: { configured: true, ready: true, status: 'connected' },
    tailscale: { managed: true, ready: true, status: 'connected' },
    homeAssistant: { configured: true, rest: 'connected', ws: 'connected', proxyConfigured: true },
  };
}

function testReadinessComposition() {
  console.log('\n===== B. Readiness composition =====');
  const healthy = evaluateReadiness(baseReadiness());
  check(
    'all production dependencies ready yields ready with additive diagnostics',
    healthy.ready === true &&
      healthy.status === 'ready' &&
      healthy.issues.length === 0 &&
      healthy.securityStore.required === true &&
      healthy.securityStore.status === 'connected' &&
      healthy.tailscale.required === true &&
      healthy.tailscale.managed === true &&
      healthy.homeAssistant.required === true &&
      healthy.homeAssistant.ready === true &&
      healthy.homeAssistant.proxyConfigured === true,
    JSON.stringify(healthy),
  );

  const prodDbDown = baseReadiness();
  prodDbDown.storage.connected = false;
  prodDbDown.storage.writesAvailable = false;
  prodDbDown.storage.mode = 'json';
  prodDbDown.storage.activeBackend = 'json-fallback';
  prodDbDown.storage.fallbackActive = true;
  const prodDown = evaluateReadiness(prodDbDown);
  check('production storage outage is not ready', prodDown.ready === false && prodDown.status === 'degraded' && prodDown.issues.includes('storage_unavailable'), JSON.stringify(prodDown));

  const prodDbMissing = baseReadiness();
  prodDbMissing.storage.configured = false;
  prodDbMissing.storage.connected = false;
  prodDbMissing.storage.writesAvailable = false;
  check('production requires configured storage even when JSON writes exist', evaluateReadiness(prodDbMissing).issues.includes('storage_unavailable'));

  const devFallback = baseReadiness();
  devFallback.production = false;
  devFallback.storage.strictMode = false;
  devFallback.storage.connected = false;
  devFallback.storage.writesAvailable = true;
  devFallback.storage.mode = 'json';
  devFallback.storage.activeBackend = 'json-fallback';
  devFallback.storage.fallbackActive = true;
  devFallback.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  devFallback.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  const dev = evaluateReadiness(devFallback);
  check(
    'non-production DB outage with writable JSON fallback stays ready and degraded',
    dev.ready === true && dev.status === 'degraded' && dev.issues.length === 0 && dev.tailscale.required === false && dev.homeAssistant.required === false,
    JSON.stringify(dev),
  );

  const devNoWrites = baseReadiness();
  devNoWrites.production = false;
  devNoWrites.storage.connected = false;
  devNoWrites.storage.writesAvailable = false;
  devNoWrites.storage.strictMode = false;
  devNoWrites.storage.fallbackActive = true;
  devNoWrites.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  devNoWrites.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  check('non-production configured storage without writes is not ready', evaluateReadiness(devNoWrites).issues.includes('storage_unavailable'));

  const plainDev = baseReadiness();
  plainDev.production = false;
  plainDev.storage.configured = false;
  plainDev.storage.connected = false;
  plainDev.storage.strictMode = false;
  plainDev.storage.writesAvailable = true;
  plainDev.storage.mode = 'json';
  plainDev.storage.activeBackend = 'json';
  plainDev.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  plainDev.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  const plain = evaluateReadiness(plainDev);
  check('non-production JSON-only mode is ready when security store is connected', plain.ready === true && plain.status === 'ready' && plain.issues.length === 0, JSON.stringify(plain));

  for (const production of [true, false]) {
    const missingRedis = baseReadiness();
    missingRedis.production = production;
    missingRedis.securityStore = { configured: false, ready: false, status: 'not_configured' };
    const result = evaluateReadiness(missingRedis);
    check(`${production ? 'production' : 'non-production'} requires configured security store`, result.ready === false && result.issues.includes('security_store_not_configured') && result.securityStore.required === true, JSON.stringify(result));

    const downRedis = baseReadiness();
    downRedis.production = production;
    downRedis.securityStore = { configured: true, ready: false, status: 'reconnecting' };
    const down = evaluateReadiness(downRedis);
    check(`${production ? 'production' : 'non-production'} requires connected security store`, down.ready === false && down.issues.includes('security_store_unavailable') && !down.issues.includes('security_store_not_configured'), JSON.stringify(down));
  }

  const prodUnmanaged = baseReadiness();
  prodUnmanaged.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  const unmanagedProd = evaluateReadiness(prodUnmanaged);
  check('production requires managed Tailscale', unmanagedProd.ready === false && unmanagedProd.tailscale.required === true && unmanagedProd.issues.includes('tailscale_unavailable'), JSON.stringify(unmanagedProd));

  const devManagedWaiting = baseReadiness();
  devManagedWaiting.production = false;
  devManagedWaiting.tailscale = { managed: true, ready: false, status: 'initializing' };
  devManagedWaiting.storage.configured = false;
  devManagedWaiting.storage.connected = false;
  devManagedWaiting.storage.writesAvailable = true;
  devManagedWaiting.storage.mode = 'json';
  devManagedWaiting.storage.activeBackend = 'json';
  devManagedWaiting.storage.strictMode = false;
  devManagedWaiting.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  const waitingDev = evaluateReadiness(devManagedWaiting);
  check('managed Tailscale gates non-production readiness until connected', waitingDev.ready === false && waitingDev.tailscale.required === true && waitingDev.issues.includes('tailscale_unavailable'), JSON.stringify(waitingDev));

  const prodHaMissing = baseReadiness();
  prodHaMissing.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  const haMissing = evaluateReadiness(prodHaMissing);
  check('production requires Home Assistant configuration', haMissing.ready === false && haMissing.issues.includes('home_assistant_not_configured') && haMissing.homeAssistant.required === true, JSON.stringify(haMissing));

  const prodHaDown = baseReadiness();
  prodHaDown.homeAssistant.rest = 'error';
  const haDown = evaluateReadiness(prodHaDown);
  check('production Home Assistant REST outage is not ready even when WebSocket is connected', haDown.ready === false && haDown.issues.includes('home_assistant_unavailable') && haDown.homeAssistant.ws === 'connected', JSON.stringify(haDown));

  const prodWsDown = baseReadiness();
  prodWsDown.homeAssistant.ws = 'error';
  const wsDown = evaluateReadiness(prodWsDown);
  check('Home Assistant WebSocket status is informational when REST is connected', wsDown.ready === true && wsDown.issues.length === 0 && wsDown.homeAssistant.ws === 'error', JSON.stringify(wsDown));

  const devHaUnconfigured = baseReadiness();
  devHaUnconfigured.production = false;
  devHaUnconfigured.homeAssistant = { configured: false, rest: 'disconnected', ws: 'disconnected', proxyConfigured: false };
  devHaUnconfigured.storage.configured = false;
  devHaUnconfigured.storage.connected = false;
  devHaUnconfigured.storage.writesAvailable = true;
  devHaUnconfigured.storage.mode = 'json';
  devHaUnconfigured.storage.activeBackend = 'json';
  devHaUnconfigured.storage.strictMode = false;
  devHaUnconfigured.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  check('non-production Home Assistant is optional when unconfigured', evaluateReadiness(devHaUnconfigured).ready === true);

  const devHaConfiguredDown = baseReadiness();
  devHaConfiguredDown.production = false;
  devHaConfiguredDown.homeAssistant.rest = 'error';
  devHaConfiguredDown.storage.configured = false;
  devHaConfiguredDown.storage.connected = false;
  devHaConfiguredDown.storage.writesAvailable = true;
  devHaConfiguredDown.storage.mode = 'json';
  devHaConfiguredDown.storage.activeBackend = 'json';
  devHaConfiguredDown.storage.strictMode = false;
  devHaConfiguredDown.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  const devHaDown = evaluateReadiness(devHaConfiguredDown);
  check('non-production configured Home Assistant REST outage is not ready', devHaDown.ready === false && devHaDown.homeAssistant.required === true && devHaDown.issues.includes('home_assistant_unavailable'), JSON.stringify(devHaDown));

  const many = baseReadiness();
  many.storage.connected = false;
  many.storage.writesAvailable = false;
  many.securityStore = { configured: false, ready: false, status: 'not_configured' };
  many.tailscale = { managed: false, ready: false, status: 'unmanaged' };
  many.homeAssistant.rest = 'error';
  const manyResult = evaluateReadiness(many);
  check(
    'readiness aggregates every blocking issue',
    manyResult.ready === false &&
      ['storage_unavailable', 'security_store_not_configured', 'tailscale_unavailable', 'home_assistant_unavailable'].every((code) => manyResult.issues.includes(code)),
    JSON.stringify(manyResult),
  );
}

function testTailscaleMarker() {
  console.log('\n===== C. Tailscale readiness marker =====');
  const unmanaged = getTailscaleDiagnostics({}, () => true);
  check('missing marker setting reports unmanaged', unmanaged.managed === false && unmanaged.ready === false && unmanaged.status === 'unmanaged', JSON.stringify(unmanaged));
  const blank = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: '   ' }, () => true);
  check('blank marker setting reports unmanaged', blank.managed === false && blank.ready === false, JSON.stringify(blank));
  const waiting = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: 'ready.marker' }, () => false);
  check('managed backend without marker is initializing', waiting.managed === true && waiting.ready === false && waiting.status === 'initializing', JSON.stringify(waiting));
  const connected = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: 'ready.marker' }, () => true);
  check('managed backend with marker is connected', connected.managed === true && connected.ready === true && connected.status === 'connected', JSON.stringify(connected));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-tailscale-marker-'));
  const markerPath = path.join(dir, 'nexa-tailscale-ready');
  try {
    const before = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: markerPath });
    check('real filesystem marker absence reports initializing', before.managed === true && before.ready === false && before.status === 'initializing', JSON.stringify(before));
    fs.writeFileSync(markerPath, 'connected\n');
    const after = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: markerPath });
    check('real filesystem marker presence reports connected', after.managed === true && after.ready === true && after.status === 'connected', JSON.stringify(after));
    fs.rmSync(markerPath);
    const removed = getTailscaleDiagnostics({ [TAILSCALE_READY_FILE_ENV]: markerPath });
    check('removing the real marker returns to initializing', removed.managed === true && removed.ready === false && removed.status === 'initializing', JSON.stringify(removed));
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

testProductionConfig();
testReadinessComposition();
testTailscaleMarker();
console.log(`\nRESULT: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
