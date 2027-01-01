// Provisions a disposable Redis for the smoke tests.
// 1. TEST_REDIS_URL set  -> use that Redis and flush its database before the run.
// 2. Otherwise           -> start a local redis-server executable
//                           (REDIS_SERVER_BIN or "redis-server" on PATH) on a
//                           free loopback port with persistence disabled.
// The backend's real REDIS_URL is never used automatically, so a smoke test can
// never flush a production database by accident.
import { spawn } from 'node:child_process';
import net from 'node:net';
import { createRequire } from 'node:module';
import { createIsolatedEnv } from './test-isolation.mjs';

const require = createRequire(import.meta.url);
const ioredisModule = require('ioredis');
const Redis = ioredisModule.Redis || ioredisModule.default || ioredisModule;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function probeClient(url) {
  const client = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 500,
    retryStrategy: () => null,
  });
  client.on('error', () => {});
  return client;
}

export async function ensureTestRedis() {
  const external = (process.env.TEST_REDIS_URL || '').trim();
  let child = null;
  let url = external;

  if (!url) {
    const bin = (process.env.REDIS_SERVER_BIN || 'redis-server').trim();
    const port = await freePort();
    url = `redis://127.0.0.1:${port}`;
    child = spawn(bin, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], {
      stdio: 'ignore',
      env: createIsolatedEnv(),
    });
    let spawnError = null;
    child.on('error', (error) => {
      spawnError = error;
    });

    let ready = false;
    for (let attempt = 0; attempt < 60 && !spawnError; attempt += 1) {
      const probe = probeClient(url);
      try {
        await probe.connect();
        await probe.ping();
        ready = true;
        probe.disconnect();
        break;
      } catch {
        try { probe.disconnect(); } catch {}
        await sleep(150);
      }
    }
    if (!ready) {
      try { child.kill(); } catch {}
      throw new Error(
        `Could not start a local test Redis using "${bin}"${spawnError ? ` (${spawnError.message})` : ''}. ` +
          'Set TEST_REDIS_URL to a disposable Redis (its database is flushed by the test) or set REDIS_SERVER_BIN to a redis-server executable.',
      );
    }
  }

  const client = probeClient(url);
  try {
    await client.connect();
    await client.ping();
    await client.flushdb();
  } catch (error) {
    try { client.disconnect(); } catch {}
    if (child) { try { child.kill(); } catch {} }
    throw new Error(`Test Redis at ${url} is not reachable: ${error?.message || error}`);
  }

  return {
    url,
    async flush() {
      await client.flushdb();
    },
    async stop() {
      try { client.disconnect(); } catch {}
      if (child) {
        try { child.kill(); } catch {}
      }
    },
  };
}
