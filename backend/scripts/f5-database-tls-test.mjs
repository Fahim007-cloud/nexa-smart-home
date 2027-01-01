// F5 PostgreSQL TLS verification tests.
// Uses only local loopback TLS servers and ephemeral test certificates.
// No real database, Supabase project, production data or credentials are used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { spawnSync } from 'node:child_process';
import {
  DatabaseTlsConfigError,
  getDatabaseDiagnostics,
  getDatabaseSslConfig,
  initDatabase,
  shutdownDatabase,
} from '../database.ts';
import { enableTestIsolation } from './test-isolation.mjs';

// Generate all test certificates in a temporary directory outside the repository.
// No private key is read from or written to the repository.
function runOpenSsl(cwd, args) {
  const result = spawnSync('openssl', args, { cwd, encoding: 'utf8', timeout: 30_000 });
  if (result.error) {
    throw new Error(`Failed to run openssl for the F5 TLS test: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim().slice(0, 500);
    throw new Error(`openssl failed (${args[0]}): ${detail}`);
  }
}

function generateTestCertificates(dir) {
  runOpenSsl(dir, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '2', '-sha256',
    '-subj', '/CN=NEXA Test Root CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  runOpenSsl(dir, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'untrusted-ca.key', '-out', 'untrusted-ca.crt', '-days', '2', '-sha256',
    '-subj', '/CN=NEXA Untrusted Test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  runOpenSsl(dir, [
    'req', '-new', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'server.key', '-out', 'server.csr', '-sha256',
    '-subj', '/CN=db.example.test',
  ]);
  fs.writeFileSync(
    path.join(dir, 'server.ext'),
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      'subjectAltName=DNS:db.example.test',
      '',
    ].join('\n'),
    'utf8',
  );
  runOpenSsl(dir, [
    'x509', '-req', '-in', 'server.csr',
    '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '2', '-sha256', '-extfile', 'server.ext',
  ]);
  return {
    caPath: path.join(dir, 'ca.crt'),
    untrustedCaPath: path.join(dir, 'untrusted-ca.crt'),
    serverCertPath: path.join(dir, 'server.crt'),
    serverKeyPath: path.join(dir, 'server.key'),
  };
}

// Use local test certificates and a fake remote hostname only; the isolation
// guard runs before any real pool is created.
enableTestIsolation();

const ENV_KEYS = [
  'DATABASE_URL',
  'STORAGE_BACKEND',
  'DATABASE_SSL',
  'DATABASE_SSL_REJECT_UNAUTHORIZED',
  'DATABASE_SSL_CA_PATH',
  'DATABASE_SSL_CA_CERT',
  'DATABASE_CONNECT_TIMEOUT_MS',
  'DB_RETRY_INTERVAL_MS',
  'DATABASE_SKIP_RLS_MIGRATION',
  'DATA_DIR',
  'NODE_ENV',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

function setRemoteEnv() {
  restoreEnv();
  process.env.DATABASE_URL = 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa';
  process.env.STORAGE_BACKEND = '';
  delete process.env.DATABASE_SSL;
  delete process.env.DATABASE_SSL_REJECT_UNAUTHORIZED;
  delete process.env.DATABASE_SSL_CA_PATH;
  delete process.env.DATABASE_SSL_CA_CERT;
}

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

function startTlsServer(certs) {
  return new Promise((resolve, reject) => {
    const server = tls.createServer(
      {
        key: fs.readFileSync(certs.serverKeyPath),
        cert: fs.readFileSync(certs.serverCertPath),
        minVersion: 'TLSv1.2',
      },
      (socket) => socket.end(),
    );
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function stopTlsServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function tlsHandshake(port, sslConfig) {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      ...sslConfig,
    });
    socket.once('secureConnect', () => {
      const result = {
        success: true,
        authorized: socket.authorized,
        protocol: socket.getProtocol(),
        servername: socket.servername,
      };
      socket.end();
      resolve(result);
    });
    socket.once('error', (error) => {
      resolve({ success: false, code: error.code || '', message: error.message });
    });
  });
}

function catchesTlsConfigError(fn, expectedText) {
  try {
    fn();
    return false;
  } catch (error) {
    return (
      error instanceof DatabaseTlsConfigError &&
      error.code === 'DATABASE_TLS_CONFIG_ERROR' &&
      String(error.message).includes(expectedText)
    );
  }
}

const tempCertDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-tls-certs-'));
const missingPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexa-f5-tls-missing-'));
let server;
try {
  const certs = generateTestCertificates(tempCertDir);
  const { caPath, untrustedCaPath } = certs;
  const started = await startTlsServer(certs);
  server = started.server;
  const { port } = started;
  console.log('\n===== F5 PostgreSQL TLS certificate validation =====');

  // Valid CA file: chain and hostname succeed, including production mode.
  setRemoteEnv();
  process.env.NODE_ENV = 'production';
  process.env.DATABASE_SSL_CA_PATH = caPath;
  const validFileConfig = getDatabaseSslConfig();
  check(
    'valid CA file enables strict TLS verification and hostname checking',
    validFileConfig !== false &&
      validFileConfig.rejectUnauthorized === true &&
      Boolean(validFileConfig.ca?.includes('BEGIN CERTIFICATE')) &&
      validFileConfig.servername === 'db.example.test',
    JSON.stringify(validFileConfig),
  );
  const validFileHandshake = await tlsHandshake(port, validFileConfig);
  check(
    'valid CA file verifies the certificate chain and hostname',
    validFileHandshake.success === true &&
      validFileHandshake.authorized === true &&
      validFileHandshake.servername === 'db.example.test',
    JSON.stringify(validFileHandshake),
  );

  // Valid inline CA PEM.
  setRemoteEnv();
  process.env.DATABASE_SSL_CA_CERT = fs.readFileSync(caPath, 'utf8');
  const validInlineConfig = getDatabaseSslConfig();
  const validInlineHandshake = await tlsHandshake(port, validInlineConfig);
  check(
    'inline CA certificate verifies the certificate chain and hostname',
    validInlineConfig !== false &&
      validInlineConfig.rejectUnauthorized === true &&
      validInlineHandshake.success === true &&
      validInlineHandshake.authorized === true,
    JSON.stringify(validInlineHandshake),
  );

  // Invalid CA (unrelated trusted root).
  setRemoteEnv();
  process.env.DATABASE_SSL_CA_PATH = untrustedCaPath;
  const invalidCaConfig = getDatabaseSslConfig();
  const invalidCaHandshake = await tlsHandshake(port, invalidCaConfig);
  check(
    'invalid CA remains strict and rejects the server certificate chain',
    invalidCaConfig !== false &&
      invalidCaConfig.rejectUnauthorized === true &&
      invalidCaHandshake.success === false &&
      invalidCaHandshake.code !== '',
    JSON.stringify(invalidCaHandshake),
  );

  // Missing CA configuration: use system trust store, never disable verification.
  setRemoteEnv();
  const missingCaConfig = getDatabaseSslConfig();
  const missingCaHandshake = await tlsHandshake(port, missingCaConfig);
  check(
    'missing CA keeps rejectUnauthorized=true and does not trust an unknown CA',
    missingCaConfig !== false &&
      missingCaConfig.rejectUnauthorized === true &&
      !('ca' in missingCaConfig) &&
      missingCaHandshake.success === false &&
      missingCaHandshake.code !== '',
    JSON.stringify({ config: missingCaConfig, handshake: missingCaHandshake }),
  );

  // Missing CA file path fails closed with a non-secret configuration error.
  setRemoteEnv();
  process.env.DATABASE_SSL_CA_PATH = path.join(missingPathDir, 'does-not-exist.crt');
  check(
    'missing CA file fails closed with a configuration error',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'missing or unreadable'),
  );

  // Malformed CA file.
  const badCaPath = path.join(missingPathDir, 'not-a-certificate.crt');
  fs.writeFileSync(badCaPath, 'this is not a certificate', 'utf8');
  setRemoteEnv();
  process.env.DATABASE_SSL_CA_PATH = badCaPath;
  check(
    'invalid CA file contents fail closed with a configuration error',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'valid PEM CA certificate'),
  );

  // Hostname mismatch with a valid CA must still fail.
  setRemoteEnv();
  process.env.DATABASE_URL = 'postgres://nexa_test:not-a-real-password@wrong.example.test:5432/nexa';
  process.env.DATABASE_SSL_CA_PATH = caPath;
  const wrongHostConfig = getDatabaseSslConfig();
  const wrongHostHandshake = await tlsHandshake(port, wrongHostConfig);
  check(
    'valid CA still rejects a certificate for the wrong hostname',
    wrongHostConfig !== false &&
      wrongHostConfig.rejectUnauthorized === true &&
      wrongHostConfig.servername === 'wrong.example.test' &&
      wrongHostHandshake.success === false &&
      wrongHostHandshake.code === 'ERR_TLS_CERT_ALTNAME_INVALID',
    JSON.stringify(wrongHostHandshake),
  );

  // Explicit attempts to disable verification must fail closed for remote hosts.
  setRemoteEnv();
  process.env.DATABASE_SSL_CA_PATH = caPath;
  process.env.DATABASE_SSL_REJECT_UNAUTHORIZED = 'false';
  check(
    'explicit rejectUnauthorized=false is rejected instead of downgrading',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'cannot be disabled'),
  );

  setRemoteEnv();
  process.env.DATABASE_SSL = 'false';
  check(
    'disabling TLS for a non-local database is rejected',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'cannot be disabled for non-local hosts'),
  );

  setRemoteEnv();
  process.env.DATABASE_SSL_CA_PATH = caPath;
  process.env.DATABASE_SSL_CA_CERT = fs.readFileSync(caPath, 'utf8');
  check(
    'setting both CA environment variables is rejected as ambiguous',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'Set only one'),
  );

  // pg-connection-string lets URL query SSL options override a Pool's ssl
  // option. They must be rejected so a URL cannot downgrade verification.
  const urlTlsOverrides = [
    ['ssl=0', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?ssl=0'],
    ['sslmode=disable', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslmode=disable'],
    ['sslmode=no-verify', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslmode=no-verify'],
    ['sslmode=require', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslmode=require'],
    ['sslrootcert', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslrootcert=/tmp/ca.crt'],
    ['sslnegotiation', 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslnegotiation=direct'],
    [
      'duplicate sslmode',
      'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa?sslmode=disable&sslmode=require',
    ],
    [
      'query host with malformed authority',
      'postgres://nexa_test:not-a-real-password@/nexa?host=remote.example.test&sslmode=no-verify',
    ],
  ];
  for (const [label, url] of urlTlsOverrides) {
    setRemoteEnv();
    process.env.DATABASE_URL = url;
    process.env.DATABASE_SSL_CA_PATH = caPath;
    check(
      `DATABASE_URL TLS override is rejected (${label})`,
      catchesTlsConfigError(() => getDatabaseSslConfig(), 'not allowed'),
    );
  }

  // Conflicting duplicate host parameters must fail closed rather than letting
  // the last parser value bypass the localhost TLS exemption.
  setRemoteEnv();
  process.env.DATABASE_URL =
    'postgres://nexa_test:not-a-real-password@localhost:5432/nexa?host=localhost&host=remote.example.test';
  process.env.DATABASE_SSL_CA_PATH = caPath;
  check(
    'conflicting duplicate host parameters are rejected before TLS classification',
    catchesTlsConfigError(() => getDatabaseSslConfig(), 'conflicting duplicate host'),
  );

  // Existing localhost behavior stays JSON/plain-compatible without TLS.
  setRemoteEnv();
  process.env.DATABASE_URL = 'postgres://test@localhost:5432/nexa';
  process.env.DATABASE_SSL = 'false';
  check('localhost still disables TLS explicitly', getDatabaseSslConfig() === false);

  // pg-connection-string lets a ?host= query parameter override the URL
  // authority, so local/remote classification must follow the same host.
  setRemoteEnv();
  process.env.DATABASE_URL =
    'postgres://nexa_test:not-a-real-password@localhost:5432/nexa?host=remote.example.test';
  process.env.DATABASE_SSL_CA_PATH = caPath;
  const queryOverrideConfig = getDatabaseSslConfig();
  check(
    'query host override cannot bypass TLS using a localhost URL authority',
    queryOverrideConfig !== false &&
      queryOverrideConfig.rejectUnauthorized === true &&
      queryOverrideConfig.servername === 'remote.example.test',
    JSON.stringify(queryOverrideConfig),
  );

  // Misconfiguration is surfaced by initDatabase as sanitized JSON fallback,
  // without creating a pool, running migrations or exposing credentials.
  setRemoteEnv();
  process.env.DATABASE_URL = 'postgres://nexa_test:not-a-real-password@db.example.test:5432/nexa';
  process.env.DATABASE_SSL_CA_PATH = path.join(missingPathDir, 'does-not-exist.crt');
  process.env.DATA_DIR = missingPathDir;
  process.env.DATABASE_CONNECT_TIMEOUT_MS = '2000';
  process.env.DB_RETRY_INTERVAL_MS = '60000';
  process.env.DATABASE_SKIP_RLS_MIGRATION = 'true';
  try {
    const init = await initDatabase();
    const diagnostics = getDatabaseDiagnostics();
    check(
      'initDatabase keeps JSON fallback on TLS misconfiguration without migrations',
      init.connected === false &&
        init.mode === 'json' &&
        init.migrations === undefined &&
        diagnostics.lastError?.includes('DATABASE_TLS_CONFIG_ERROR') === true &&
        !diagnostics.lastError?.includes('not-a-real-password'),
      JSON.stringify({ init, lastError: diagnostics.lastError }),
    );
  } finally {
    await shutdownDatabase();
  }
} finally {
  restoreEnv();
  if (server) await stopTlsServer(server);
  fs.rmSync(tempCertDir, { recursive: true, force: true });
  fs.rmSync(missingPathDir, { recursive: true, force: true });
}

console.log(`\nTLS test summary: ${passes} passed, ${failures} failed`);
if (failures > 0) process.exitCode = 1;
