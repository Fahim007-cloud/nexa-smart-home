// Automated test-isolation safety checks.
// No real Supabase or external database connection is made. Dotenv checks use a
// temporary canary file and never read backend/.env.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { newDb } from 'pg-mem';
import {
  createIsolatedEnv,
  enableTestIsolation,
  TEST_ISOLATION_ENV,
} from './test-isolation.mjs';
import {
  assertDatabaseHostAllowed,
  getDatabaseHost,
  isLoopbackDatabaseHost,
  isTestIsolationEnabled,
  loadEnvironment,
  prepareTestIsolationEnvironment,
  TestDatabaseIsolationError,
} from '../testIsolation.ts';
import {
  getDatabaseDiagnostics,
  getDatabaseSslConfig,
  initDatabase,
  shutdownDatabase,
} from '../database.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');

let passes = 0;
let failures = 0;
function check(name, cond, extra = '') {
  if (cond) {
    passes += 1;
    console.log(`PASS  ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL  ${name}${extra ? ` -> ${String(extra).slice(0, 500)}` : ''}`);
  }
}

const ENV_KEYS = [
  TEST_ISOLATION_ENV,
  'DATABASE_URL',
  'DATA_DIR',
  'STORAGE_BACKEND',
  'DATABASE_SKIP_RLS_MIGRATION',
  'DB_RETRY_INTERVAL_MS',
  'DATABASE_SSL',
  'DATABASE_SSL_CA_PATH',
  'DATABASE_SSL_CA_CERT',
  'DATABASE_SSL_REJECT_UNAUTHORIZED',
  'NEXA_TEST_CANARY',
  'PGHOST',
  'PGPASSWORD',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

const SUPABASE_TEST_URL = 'postgres://testuser:testpass@db.example.supabase.co:5432/postgres';
const EXTERNAL_TEST_URL = 'postgres://testuser:testpass@db.example.test:5432/nexa';
const LOCALHOST_URL = 'postgres://testuser:testpass@localhost:5432/nexa';
const LOOPBACK_V4_URL = 'postgres://testuser:testpass@127.0.0.1:5432/nexa';
const LOOPBACK_V6_URL = 'postgresql://testuser:testpass@[::1]:5432/nexa';
const RELIABILITY_LOOPBACK_URL = 'postgres://testuser:testsecret@127.0.0.1:1/testdb';

function rejectsAsExternalHost(url) {
  try {
    assertDatabaseHostAllowed(url);
    return false;
  } catch (error) {
    return error instanceof TestDatabaseIsolationError && error.code === 'TEST_DATABASE_ISOLATION_ERROR';
  }
}

function allowsHost(url) {
  try {
    assertDatabaseHostAllowed(url);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  // ===== A. dotenv is not loaded in isolated mode =====
  console.log('\n===== A. dotenv isolation =====');
  const canaryDir = makeTempDir('nexa-isolation-dotenv-');
  const canaryPath = path.join(canaryDir, '.env');
  fs.writeFileSync(canaryPath, 'NEXA_TEST_CANARY=temp-canary-value\n', 'utf8');
  delete process.env.NEXA_TEST_CANARY;

  process.env[TEST_ISOLATION_ENV] = '1';
  loadEnvironment({ envPath: canaryPath });
  check(
    'isolated loadEnvironment does not load a dotenv file',
    process.env.NEXA_TEST_CANARY === undefined,
    process.env.NEXA_TEST_CANARY ? 'canary was loaded' : '',
  );

  delete process.env[TEST_ISOLATION_ENV];
  loadEnvironment({ envPath: canaryPath });
  check(
    'normal loadEnvironment still loads dotenv when isolation is disabled',
    process.env.NEXA_TEST_CANARY === 'temp-canary-value',
  );
  delete process.env.NEXA_TEST_CANARY;

  process.env[TEST_ISOLATION_ENV] = '1';
  process.env.DATABASE_URL = SUPABASE_TEST_URL;
  prepareTestIsolationEnvironment();
  check(
    'isolated environment removes an inherited non-loopback DATABASE_URL',
    process.env.DATABASE_URL === undefined,
  );

  // ===== B. Fail-closed host guard =====
  console.log('\n===== B. Database host guard =====');
  process.env[TEST_ISOLATION_ENV] = '1';
  check('Supabase hostname is rejected', rejectsAsExternalHost(SUPABASE_TEST_URL));
  check('arbitrary external PostgreSQL hostname is rejected', rejectsAsExternalHost(EXTERNAL_TEST_URL));
  check('localhost is permitted', allowsHost(LOCALHOST_URL));
  check('127.0.0.1 is permitted', allowsHost(LOOPBACK_V4_URL));
  check('::1 is permitted', allowsHost(LOOPBACK_V6_URL));
  check(
    'host parser handles query host overrides and IPv6 brackets',
    getDatabaseHost('postgres://u:p@localhost:5432/db?host=db.example.supabase.co') === 'db.example.supabase.co' &&
      getDatabaseHost(LOOPBACK_V6_URL) === '::1' &&
      isLoopbackDatabaseHost('localhost') &&
      isLoopbackDatabaseHost('127.0.0.1') &&
      isLoopbackDatabaseHost('::1'),
  );
  const duplicateHostBypassUrl =
    'postgres://u:p@localhost:5432/db?host=localhost&host=remote.example.test';
  check(
    'conflicting duplicate host parameters cannot use the localhost authority',
    rejectsAsExternalHost(duplicateHostBypassUrl) && getDatabaseHost(duplicateHostBypassUrl) === null,
  );
  check(
    'duplicate identical localhost host parameters remain permitted',
    allowsHost('postgres://u:p@localhost:5432/db?host=localhost&host=localhost'),
  );
  const duplicateSslmodeUrl =
    'postgres://u:p@localhost:5432/db?sslmode=disable&sslmode=require';
  check(
    'duplicate sslmode parameters fail closed under test isolation',
    rejectsAsExternalHost(duplicateSslmodeUrl) && getDatabaseHost(duplicateSslmodeUrl) === null,
  );
  const noVerifyUrl = 'postgres://u:p@db.example.test:5432/db?sslmode=no-verify';
  check(
    'sslmode=no-verify is rejected and cannot bypass TLS validation',
    rejectsAsExternalHost(noVerifyUrl),
  );
  let tlsError = null;
  try {
    getDatabaseSslConfig(noVerifyUrl, process.env);
  } catch (error) {
    tlsError = error;
  }
  check(
    'sslmode=no-verify fails closed in runtime TLS configuration',
    Boolean(tlsError) && String(tlsError.message).includes('not allowed'),
    tlsError?.message,
  );

  // ===== C. Connection path rejects external hosts before creating a pool =====
  console.log('\n===== C. Connection path guard =====');
  const guardDir = makeTempDir('nexa-isolation-guard-');
  process.env[TEST_ISOLATION_ENV] = '1';
  process.env.DATA_DIR = guardDir;
  process.env.STORAGE_BACKEND = '';
  process.env.DATABASE_SKIP_RLS_MIGRATION = 'true';
  process.env.DB_RETRY_INTERVAL_MS = '60000';
  delete process.env.DATABASE_SSL;
  delete process.env.DATABASE_SSL_CA_PATH;
  delete process.env.DATABASE_SSL_CA_CERT;
  delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  process.env.DATABASE_URL = SUPABASE_TEST_URL;
  try {
    const init = await initDatabase();
    const diagnostics = getDatabaseDiagnostics();
    check(
      'initDatabase rejects a Supabase host before any pool or network connection',
      init.connected === false &&
        init.mode === 'json' &&
        diagnostics.lastError?.includes('TEST_DATABASE_ISOLATION_ERROR') === true &&
        !diagnostics.lastError?.includes('testpass'),
      JSON.stringify({ init, lastError: diagnostics.lastError }),
    );
  } finally {
    await shutdownDatabase();
    delete process.env.DATABASE_URL;
  }

  // ===== D. pg-mem remains usable =====
  console.log('\n===== D. pg-mem and loopback reliability =====');
  {
    const memory = newDb();
    const { Pool } = memory.adapters.createPg();
    const pool = new Pool();
    try {
      const result = await pool.query('SELECT 1 AS ok');
      check('pg-mem still works under test isolation', Number(result.rows[0]?.ok) === 1);
    } finally {
      await pool.end();
    }
  }

  // ===== E. Intentional loopback reliability tests remain permitted =====
  const reliabilityDir = makeTempDir('nexa-isolation-loopback-');
  process.env[TEST_ISOLATION_ENV] = '1';
  process.env.DATA_DIR = reliabilityDir;
  process.env.STORAGE_BACKEND = '';
  process.env.DATABASE_SKIP_RLS_MIGRATION = 'true';
  process.env.DB_RETRY_INTERVAL_MS = '60000';
  process.env.DATABASE_URL = RELIABILITY_LOOPBACK_URL;
  {
    const memory = newDb();
    const { Pool } = memory.adapters.createPg();
    const pool = new Pool();
    try {
      const init = await initDatabase({ poolFactory: () => pool, skipSupabaseRls: true });
      check(
        'intentional loopback reliability database configuration still works',
        init.connected === true && init.mode === 'postgres',
        JSON.stringify(init),
      );
    } finally {
      await shutdownDatabase();
      await pool.end();
    }
  }

  // ===== F. Spawned processes inherit isolation and lose inherited credentials =====
  console.log('\n===== F. Spawn inheritance =====');
  process.env.DATABASE_URL = SUPABASE_TEST_URL;
  process.env.PGHOST = 'db.example.supabase.co';
  process.env.PGPASSWORD = 'inherited-test-password';
  const isolated = createIsolatedEnv();
  check('isolated child environment enables missing flag automatically', isolated[TEST_ISOLATION_ENV] === '1');
  check(
    'isolated child environment removes inherited PostgreSQL credentials',
    isolated.DATABASE_URL === undefined &&
      isolated.PGHOST === undefined &&
      isolated.PGPASSWORD === undefined,
  );

  const childResult = await new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        'process.stdout.write(JSON.stringify({flag:process.env.NEXA_TEST_ISOLATION||null,db:process.env.DATABASE_URL||null}))',
      ],
      {
        cwd: backendDir,
        env: isolated,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.once('close', (code) => resolve({ code, out, err }));
  });
  let childState = null;
  try {
    childState = JSON.parse(childResult.out);
  } catch {}
  check(
    'spawned child process inherits isolation and has no inherited DATABASE_URL',
    childResult.code === 0 && childState?.flag === '1' && childState?.db === null,
    childResult.err.slice(0, 300),
  );

  const explicitLoopback = createIsolatedEnv({ DATABASE_URL: RELIABILITY_LOOPBACK_URL });
  check(
    'isolated helper preserves an explicit loopback database override',
    explicitLoopback[TEST_ISOLATION_ENV] === '1' && explicitLoopback.DATABASE_URL === RELIABILITY_LOOPBACK_URL,
  );

  // ===== G. Normal production database configuration still works =====
  console.log('\n===== G. Normal non-isolated behavior =====');
  delete process.env[TEST_ISOLATION_ENV];
  process.env.DATABASE_URL = SUPABASE_TEST_URL;
  process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = 'true';
  delete process.env.DATABASE_SSL_CA_PATH;
  delete process.env.DATABASE_SSL_CA_CERT;
  delete process.env.DATABASE_SSL;
  const guardAllowsProductionHost = allowsHost(SUPABASE_TEST_URL);
  const productionSsl = getDatabaseSslConfig();
  check(
    'normal production host is allowed when test isolation is disabled',
    isTestIsolationEnabled() === false && guardAllowsProductionHost === true,
  );
  check(
    'strict production TLS configuration still applies to a remote host',
    productionSsl !== false &&
      productionSsl.rejectUnauthorized === true &&
      productionSsl.servername === 'db.example.supabase.co',
    JSON.stringify(productionSsl),
  );

  // Ensure a clean isolated setup is available for other tests.
  enableTestIsolation();
}

try {
  await main();
} finally {
  await shutdownDatabase();
  restoreEnv();
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

console.log(`\nRESULT: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
