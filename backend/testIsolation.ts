import dotenv from 'dotenv';
import {
  PostgresConnectionStringError,
  getPostgresConnectionHost,
  isLoopbackPostgresHost,
} from './postgresConnectionString.js';

// Centralized automation-test isolation.
// Tests set NEXA_TEST_ISOLATION=1. In that mode:
// - server.ts does not load backend/.env;
// - inherited non-loopback DATABASE_URL values are removed;
// - database.ts rejects non-loopback PostgreSQL hosts before creating a pool.
// Normal production and development behavior is unchanged when the flag is off.

export const TEST_ISOLATION_ENV = 'NEXA_TEST_ISOLATION';

export class TestDatabaseIsolationError extends Error {
  readonly code = 'TEST_DATABASE_ISOLATION_ERROR';

  constructor(
    message = 'Test isolation blocks PostgreSQL connections to non-loopback hosts; use localhost, 127.0.0.1, or ::1.',
  ) {
    super(message);
    this.name = 'TestDatabaseIsolationError';
  }
}

export function isTestIsolationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env[TEST_ISOLATION_ENV] || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export function getDatabaseHost(connectionString: string): string | null {
  try {
    return getPostgresConnectionHost(connectionString);
  } catch (error) {
    if (error instanceof PostgresConnectionStringError) return null;
    return null;
  }
}

export function isLoopbackDatabaseHost(host: string | null): boolean {
  return isLoopbackPostgresHost(host);
}

export function assertDatabaseHostAllowed(
  connectionString: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isTestIsolationEnabled(env)) return;
  let host: string | null;
  try {
    host = getPostgresConnectionHost(connectionString);
  } catch (error) {
    // Unsafe, malformed or ambiguous URLs fail closed in isolated tests.
    if (error instanceof PostgresConnectionStringError) {
      throw new TestDatabaseIsolationError();
    }
    throw error;
  }
  if (!isLoopbackPostgresHost(host)) {
    throw new TestDatabaseIsolationError();
  }
}

// Remove inherited non-loopback database credentials when tests run isolated.
// Tests that need a local database explicitly pass a loopback URL.
export function prepareTestIsolationEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  if (!isTestIsolationEnabled(env)) return;
  const connectionString = (env.DATABASE_URL || '').trim();
  if (!connectionString) return;
  const host = getDatabaseHost(connectionString);
  if (!isLoopbackDatabaseHost(host)) {
    delete env.DATABASE_URL;
    console.warn('Test isolation active: ignored inherited non-loopback DATABASE_URL.');
  }
}

// Load dotenv only in normal development and production processes. The optional
// path exists so the isolation test can use a temporary canary file without
// reading backend/.env.
export function loadEnvironment(
  options: { envPath?: string; env?: NodeJS.ProcessEnv } = {},
): void {
  const env = options.env ?? process.env;
  if (isTestIsolationEnabled(env)) {
    prepareTestIsolationEnvironment(env);
    return;
  }
  if (options.envPath) {
    dotenv.config({ path: options.envPath });
  } else {
    dotenv.config();
  }
}
