// Shared test isolation helpers for spawned backend processes.
// Tests must use createIsolatedEnv() instead of spreading process.env directly.
// The helper sets NEXA_TEST_ISOLATION=1, removes inherited PostgreSQL
// credentials, and then applies explicit test-only overrides.
export const TEST_ISOLATION_ENV = 'NEXA_TEST_ISOLATION';

const INHERITED_DATABASE_ENV_KEYS = [
  'DATABASE_URL',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGDATABASE',
  'PGSERVICE',
  'PGSERVICEFILE',
];

export function createIsolatedEnv(overrides = {}, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of INHERITED_DATABASE_ENV_KEYS) delete env[key];
  env[TEST_ISOLATION_ENV] = '1';
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = String(value);
  }
  return env;
}

export function enableTestIsolation(env = process.env) {
  for (const key of INHERITED_DATABASE_ENV_KEYS) delete env[key];
  env[TEST_ISOLATION_ENV] = '1';
  return env;
}

// Complete synthetic production configuration for tests that exercise
// NODE_ENV=production startup. Values are test-only placeholders; callers must
// override service URLs/credentials for their disposable local infrastructure.
export const PRODUCTION_TEST_CONFIG = Object.freeze({
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://nexa_test:test-only-password@127.0.0.1:1/nexa_test',
  STORAGE_BACKEND: '',
  REDIS_URL: 'redis://127.0.0.1:6379',
  REDIS_ALLOW_INSECURE_LOCAL: 'true',
  JWT_SECRET: 'test-only-production-jwt-secret-0123456789abcdef',
  JWT_EXPIRES_IN: '10m',
  AUTH_ADMIN_EMAIL: 'admin@test.local',
  AUTH_ADMIN_PASSWORD_HASH: '$2b$04$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
  MFA_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  HA_BASE_URL: 'http://127.0.0.1:1',
  HA_ACCESS_TOKEN: 'test-only-ha-access-token',
  SOCKS_PROXY_URL: 'socks5://127.0.0.1:1055',
  TS_AUTHKEY: 'tskey-test-only-fixture',
  CORS_ORIGINS: 'https://app.example.test',
  ALLOWED_LIGHT_ENTITIES: 'light.test_lamp,scene.test_scene',
});

export function createProductionTestEnv(overrides = {}, baseEnv = process.env) {
  return createIsolatedEnv(
    {
      ...PRODUCTION_TEST_CONFIG,
      ...overrides,
    },
    baseEnv,
  );
}
