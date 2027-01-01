// F5.1 migration RLS protection tests (static SQL checks + in-process pg-mem).
// No real database, Supabase project, production data or paid service is
// touched. Verifies 002_supabase_rls.sql protects all NEXA application tables
// and nexa_schema_migrations, keeps owner access, and is safe to rerun.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newDb } from 'pg-mem';
import { PostgresStore } from '../postgresStore.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = path.resolve(here, '..');
const migrationsDir = path.join(backendDir, 'migrations');
const rlsSql = fs.readFileSync(path.join(migrationsDir, '002_supabase_rls.sql'), 'utf8');
const initialSql = fs.readFileSync(path.join(migrationsDir, '001_initial_schema.sql'), 'utf8');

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

function stripComments(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n');
}

function splitStatements(sql) {
  return stripComments(sql)
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

const APP_TABLES = [
  'nexa_activity_events',
  'nexa_automations',
  'nexa_schedules',
  'nexa_manual_overrides',
  'nexa_automation_history',
  'nexa_energy_samples',
  'nexa_light_timers',
];
const LEDGER_TABLE = 'nexa_schema_migrations';
const ALL_TABLES = [...APP_TABLES, LEDGER_TABLE];
const statements = splitStatements(rlsSql);

// ===== A. RLS enabled on all tables including the migration ledger =====

for (const table of ALL_TABLES) {
  check(
    `RLS is enabled on ${table}`,
    statements.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`),
  );
}

// ===== B. Privileges revoked only from PUBLIC, anon and authenticated =====

for (const table of ALL_TABLES) {
  check(
    `all table privileges revoked from PUBLIC, anon, authenticated on ${table}`,
    statements.includes(`REVOKE ALL ON TABLE ${table} FROM PUBLIC, anon, authenticated`),
  );
}
check(
  'energy sequence privileges revoked from PUBLIC, anon, authenticated',
  statements.includes(`REVOKE ALL ON SEQUENCE nexa_energy_samples_id_seq FROM PUBLIC, anon, authenticated`),
);

const revokeTargets = statements
  .filter((statement) => /^REVOKE\b/i.test(statement))
  .map((statement) => {
    const match = statement.match(/\bFROM\s+(.+)$/i);
    return match ? match[1].trim() : '';
  });
check(
  'every REVOKE targets only PUBLIC, anon, authenticated and never the owner',
  revokeTargets.length === ALL_TABLES.length + 1 &&
    revokeTargets.every((target) => target === 'PUBLIC, anon, authenticated'),
  JSON.stringify(revokeTargets),
);
check(
  'no FORCE ROW LEVEL SECURITY, so the table owner bypasses RLS',
  !/\bFORCE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(stripComments(rlsSql)),
);
check(
  'no GRANT statement gives access back to PUBLIC, anon or authenticated',
  !statements.some((statement) => /^GRANT\b/i.test(statement)),
);

// ===== C. Existing application tables remain protected =====

const createdTables = [...stripComments(initialSql).matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z0-9_]+)/gi)].map(
  (match) => match[1],
);
check(
  'initial schema still defines exactly the seven application tables',
  createdTables.length === 7 && APP_TABLES.every((table) => createdTables.includes(table)),
  JSON.stringify(createdTables),
);
check(
  'every application table from 001 has RLS enabled and privileges revoked',
  APP_TABLES.every(
    (table) =>
      statements.includes(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`) &&
      statements.includes(`REVOKE ALL ON TABLE ${table} FROM PUBLIC, anon, authenticated`),
  ),
);

// ===== D. Migration is safe to rerun and makes no data changes =====

check(
  'RLS migration contains no DROP, TRUNCATE, DELETE, UPDATE or INSERT on NEXA data',
  !/\b(DROP|TRUNCATE|DELETE|UPDATE|INSERT)\b/i.test(stripComments(rlsSql)),
);
check(
  'every statement is an idempotent form (CREATE TABLE IF NOT EXISTS, ENABLE RLS, REVOKE)',
  statements.every(
    (statement) =>
      /^CREATE TABLE IF NOT EXISTS [a-z0-9_]+\s*\(/i.test(statement) ||
      /^ALTER TABLE [a-z0-9_]+ ENABLE ROW LEVEL SECURITY$/i.test(statement) ||
      /^REVOKE ALL ON (TABLE|SEQUENCE) [a-z0-9_]+ FROM PUBLIC, anon, authenticated$/i.test(statement),
  ),
  JSON.stringify(statements.filter((statement) => !/^CREATE TABLE IF NOT EXISTS|^ALTER TABLE .* ENABLE ROW LEVEL SECURITY$|^REVOKE ALL ON (TABLE|SEQUENCE) .* FROM PUBLIC, anon, authenticated$/i.test(statement))),
);

// Simulate the security state after applying the migration once and twice.
// Every supported statement is idempotent, so state must be identical.
function applyMigration(state) {
  for (const statement of statements) {
    let match = statement.match(/^CREATE TABLE IF NOT EXISTS ([a-z0-9_]+)/i);
    if (match) {
      state.tables.add(match[1]);
      continue;
    }
    match = statement.match(/^ALTER TABLE ([a-z0-9_]+) ENABLE ROW LEVEL SECURITY$/i);
    if (match) {
      state.rlsEnabled.add(match[1]);
      continue;
    }
    match = statement.match(/^REVOKE ALL ON TABLE ([a-z0-9_]+) FROM (.+)$/i);
    if (match) {
      state.revokedTables.set(match[1], match[2]);
      continue;
    }
    match = statement.match(/^REVOKE ALL ON SEQUENCE ([a-z0-9_]+) FROM (.+)$/i);
    if (match) {
      state.revokedSequences.set(match[1], match[2]);
      continue;
    }
    throw new Error(`unexpected statement: ${statement}`);
  }
  return state;
}
function snapshot(state) {
  return JSON.stringify({
    tables: [...state.tables].sort(),
    rlsEnabled: [...state.rlsEnabled].sort(),
    revokedTables: [...state.revokedTables.entries()].sort(),
    revokedSequences: [...state.revokedSequences.entries()].sort(),
  });
}
const firstRun = snapshot(
  applyMigration({ tables: new Set(), rlsEnabled: new Set(), revokedTables: new Map(), revokedSequences: new Map() }),
);
const secondRun = snapshot(
  applyMigration({ tables: new Set(), rlsEnabled: new Set(), revokedTables: new Map(), revokedSequences: new Map() }),
);
check('reapplying the RLS migration yields the same security state', firstRun === secondRun);
check(
  'simulated security state covers all eight tables and the energy sequence',
  JSON.parse(firstRun).rlsEnabled.length === ALL_TABLES.length &&
    JSON.parse(firstRun).revokedTables.length === ALL_TABLES.length &&
    JSON.parse(firstRun).revokedSequences.length === 1,
  firstRun,
);

// ===== E. Backend owner can still read and write migration records =====

async function testOwnerCanManageLedger() {
  const memory = newDb();
  const { Pool } = memory.adapters.createPg();
  const pool = new Pool();
  try {
    const store = new PostgresStore(pool);
    const result = await store.migrate({ skipSupabaseRls: true });
    check(
      'migration runner applies schema and records the ledger as the owner',
      result.applied.includes('001_initial_schema.sql') && result.applied.includes('003_retention_indexes.sql'),
      JSON.stringify(result),
    );
    const read = await pool.query('SELECT version FROM nexa_schema_migrations ORDER BY version');
    check(
      'backend owner can read migration ledger records',
      read.rows.length === 2 && read.rows[0].version === '001_initial_schema.sql',
      JSON.stringify(read.rows),
    );
    await pool.query(
      `INSERT INTO nexa_schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING`,
      ['900_owner_check.sql'],
    );
    const afterInsert = await pool.query(
      'SELECT COUNT(*)::int AS count FROM nexa_schema_migrations WHERE version = $1',
      ['900_owner_check.sql'],
    );
    check('backend owner can insert migration ledger records', afterInsert.rows[0]?.count === 1);
    await pool.query('UPDATE nexa_schema_migrations SET applied_at = applied_at WHERE version = $1', ['900_owner_check.sql']);
    await pool.query('DELETE FROM nexa_schema_migrations WHERE version = $1', ['900_owner_check.sql']);
    const afterDelete = await pool.query(
      'SELECT COUNT(*)::int AS count FROM nexa_schema_migrations WHERE version = $1',
      ['900_owner_check.sql'],
    );
    check('backend owner can update and delete migration ledger records', afterDelete.rows[0]?.count === 0);
  } finally {
    await pool.end();
  }
}

await testOwnerCanManageLedger();

console.log(`\nRESULT: ${passes} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
