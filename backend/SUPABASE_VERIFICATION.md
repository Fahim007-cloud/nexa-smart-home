# NEXA Real Supabase Verification Procedure

This procedure must be completed on a fresh Supabase project before the PostgreSQL
path is treated as production-ready. It uses no production data and no paid plan.

## 1. Create a fresh Supabase project

1. Create a Supabase project on the Free plan in a region near the backend.
2. Keep the project **paused or isolated** until verification is finished.
3. Do not reuse a production project or production data.

## 2. Choose a connection mode

Use the Supabase **Session Pooler** URI for Render Free / IPv4 compatibility:

`postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres`

- Session mode (port 5432 on the pooler) supports normal `pg` connections,
  transactions, and the session advisory lock used by the migration runner.
- Avoid the transaction pooler (port 6543) for migrations if you see session or
  advisory-lock errors.
- URL-encode special characters in the password.
- Keep this URL server-side only. Never put it in frontend code, Firebase env,
  or a committed file.
- Remove TLS query parameters (`ssl`, `sslmode`, `sslrootcert`, `sslcert`,
  `sslkey`, `uselibpqcompat`, `sslnegotiation`) from `DATABASE_URL`; they are
  rejected so the URL cannot override strict TLS configuration.

## 3. Configure backend-only environment variables and trusted CA

Set these locally or in a non-production Render service:

- `DATABASE_URL` = the Supabase Session Pooler URI
- `DATABASE_SSL` = leave empty (TLS is mandatory for non-local hosts;
  `DATABASE_SSL=false` is rejected)
- `DATABASE_SSL_REJECT_UNAUTHORIZED` = `true` (certificate chain and hostname
  verification are always enforced; `false` is rejected and never downgrades TLS)
- `DATABASE_SSL_CA_PATH` = `/app/certs/prod-ca-2021.crt` in the backend Docker
  image/container; for local development, point it at `certs/prod-ca-2021.crt`
  from `backend/` or an absolute host path outside the container
- `DATABASE_SSL_CA_CERT` = optional inline PEM alternative to
  `DATABASE_SSL_CA_PATH`; set only one of these two variables
- `DB_RETENTION_ENABLED` = `false` during verification
- `DB_OUTBOX_MAX_OPERATIONS` = `1000` (default) or a lower test value
- `DATABASE_POOL_MAX` = `5` (default), bounded to 2-20; optional
  `DATABASE_IDLE_TIMEOUT_MS` (default 30000, bounded 1000-600000) and
  `DATABASE_CONNECT_TIMEOUT_MS` (default 10000, bounded 1000-60000)

The public Supabase Root 2021 CA is bundled in the backend image at
`/app/certs/prod-ca-2021.crt` (root-owned and read-only, with read access for the
runtime `node` user). Its source file is `backend/certs/prod-ca-2021.crt`; it is
unignored for tracking and must be committed with the backend deployment. It
must contain only the public certificate. Do not put private keys or
`DATABASE_URL` in `backend/certs/`; the Docker build context allows only
`certs/prod-ca-2021.crt`. For an alternative deployment, mount the CA read-only
and set `DATABASE_SSL_CA_PATH` to its container path.

The bundled CA is the official Supabase certificate downloaded from
`https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt`
(X.509 SHA-256 fingerprint
`80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`).

The CA is public trust material, not a secret, but it is backend-only and must
never be shipped to the frontend or exposed by an API. Never set
`NODE_TLS_REJECT_UNAUTHORIZED=0` or disable hostname verification; the
certificate must match the hostname in `DATABASE_URL`.

TLS misconfiguration is fail-closed: the backend logs
`code=DATABASE_TLS_CONFIG_ERROR` without printing credentials. Outside
production it keeps the JSON fallback and durable outbox. In production with
`DATABASE_URL` configured, strict mode is active: writes return 503 without
changing state, `/ready` returns 503 with `storage.strictMode: true` and
`storage.writesAvailable: false`, and `/health` remains 200 for diagnosis and
recovery. If both CA variables are unset, Node falls back to its built-in CA
trust store (not the host OS store by default); a private Supabase CA then fails
closed during the TLS handshake rather than disabling verification.

Before running migrations, verify the TLS code with the local loopback test
(no real database is contacted):

`npx tsx scripts/f5-database-tls-test.mjs`

## 4. Apply migrations and verify locking/idempotency

Only proceed after the backend can connect with strict TLS verification using the
trusted CA configured above.

From `backend/`:

1. Run `npm run db:migrate`.
2. Confirm it applies `001_initial_schema.sql` and
   `003_retention_indexes.sql`; `002_supabase_rls.sql` is applied unless
   `DATABASE_SKIP_RLS_MIGRATION=true`.
3. Run `npm run db:migrate` again. It must apply no new migrations.
4. Run two `db:migrate` processes at the same time against the fresh project.
   Both must finish without duplicate ledger rows or DDL errors. This checks the
   PostgreSQL advisory lock.
5. Confirm in Supabase Table Editor / SQL Editor:
   - Tables exist: `nexa_activity_events`, `nexa_automations`, `nexa_schedules`,
     `nexa_manual_overrides`, `nexa_automation_history`, `nexa_energy_samples`,
     `nexa_light_timers`, `nexa_schema_migrations`.
   - `nexa_schema_migrations` has one row per applied migration.
   - Unique constraint on `nexa_energy_samples (entity_id, timestamp)` exists.
   - Cleanup indexes `idx_nexa_activity_cleanup`, `idx_nexa_history_cleanup`,
     `idx_nexa_energy_cleanup` exist.

## 5. Verify RLS and permissions on the real project

Do not rely on text inspection or pg-mem for this step.

1. Open Supabase **Project Settings → API** and copy only the public
   `anon` key for this test.
2. Call the auto-generated REST API with the anon key, for example:
   `curl "https://<project-ref>.supabase.co/rest/v1/nexa_automations?select=*" -H "apikey: <ANON_KEY>" -H "Authorization: Bearer <ANON_KEY>"`
3. Expected result: permission denied or an empty/no-access response. It must
   not return NEXA rows.
4. Repeat the same request for each NEXA table, including
   `nexa_energy_samples`.
5. In the SQL Editor, verify RLS is enabled:
   `select tablename, rowsecurity from pg_tables where tablename like 'nexa_%';`
6. Verify the backend role can still read and write (the backend connects through
   `DATABASE_URL`, not the anon key).
7. Verify `anon` and `authenticated` cannot use the energy sequence. Attempt a
   REST insert into `nexa_energy_samples` with the anon key; it must fail.

## 6. Verify CRUD, JSONB, bigserial and transactions

1. Start the backend locally with `DATABASE_URL` set.
2. Confirm logs show `Persistence: active storage backend = PostgreSQL`.
3. Create, update and delete:
   - a schedule with days `[1,2,3]` (JSONB array)
   - a timer
   - an automation with conditions and actions (JSONB objects/arrays)
   - a manual override
4. Confirm rows appear in Supabase and API response formats are unchanged.
5. Confirm energy samples insert and repeated identical samples do not duplicate
   (`ON CONFLICT (entity_id, timestamp) DO NOTHING`).
6. Confirm `nexa_energy_samples.id` increments correctly (BIGSERIAL).

## 7. Verify production fail-closed behavior and non-production outbox recovery

### 7a. Production strict mode (same disposable database)

1. Start the backend with `NODE_ENV=production`, an explicit `CORS_ORIGINS`, a
   valid TLS Redis URL, and a deliberately unreachable configured
   `DATABASE_URL` (or block network access). Do not point this test at
   production data or run it on a deployed Render service.
2. Confirm **`/health` returns 200** so the process stays alive for recovery.
3. Confirm `GET /ready` returns **503** with `status: "degraded"` and
   `storage.configured: true`, `storage.connected: false`,
   `storage.strictMode: true`, `storage.writesAvailable: false`.
4. Call a write endpoint such as enabling or deleting a test automation, saving
   a timer, or clearing history. Confirm it returns 503
   `"Persistent storage is unavailable"`.
5. Confirm the rejected write did not change the API read state, did not create
   `DATA_DIR/db-outbox.json`, and did not log SQL, `DATABASE_URL`, passwords, or
   credentials.
6. Restore the valid `DATABASE_URL` and restart. Confirm `/ready` returns 200
   with `storage.connected: true`, `storage.strictMode: true`,
   `storage.writesAvailable: true`, and writes succeed.

### 7b. Non-production durable outbox (local verification only)

Run this part with `NODE_ENV=test` (or local development), never with
`NODE_ENV=production`:

1. Set an invalid `DATABASE_URL` (or block network access) and start the backend
   outside production. If using local plaintext loopback Redis, the non-
   production default permits it.
2. Confirm `/health` returns 200 and `/ready` returns 200 with
   `status: "degraded"`, `storage.strictMode: false`,
   `storage.writesAvailable: true`, and `storage.activeBackend: "json-fallback"`.
3. Create/update/delete automations, timers, schedules and overrides.
4. Confirm `DATA_DIR/db-outbox.json` exists and contains queued operations.
5. Stop the backend process abruptly and restart it with the valid
   `DATABASE_URL`.
6. Confirm the outbox drains, `db-outbox.json` entries become empty, and all
   creates, updates and deletes are present exactly once in PostgreSQL.
7. Repeat after setting `DB_OUTBOX_MAX_OPERATIONS=3` and making more than three
   distinct changes while offline. Confirm the log reports compaction into one
   snapshot resync operation and no pending record is lost.

The outbox and JSON fallback are local recovery features. On Render Free the
filesystem is ephemeral, so `db-outbox.json` is not durable across spin-down,
restart, or redeploy; do not use this procedure as a backup strategy there.

## 8. Verify retention safely

1. Leave `DB_RETENTION_ENABLED=false`. Start the backend and confirm no old rows
   are deleted.
2. Insert test rows with old timestamps (for example 40 days old in
   `nexa_activity_events`).
3. Set `DB_RETENTION_ENABLED=true` with small periods and restart or wait for the
   scheduler. Confirm only rows older than the configured cutoff are deleted,
   and boundary rows remain.
4. Set `DB_RETENTION_ENABLED=false` again. This is the required default.

## 9. Verify diagnostics and secret safety

1. Call `GET /health`, `GET /ready`, and authenticated
   `GET /api/database/status`.
2. Confirm responses contain connection status, `strictMode`/`writesAvailable`,
   and outbox counts only.
3. Confirm no response or log contains `DATABASE_URL`, a password, SQL text, or
   internal query details.
4. Confirm startup logs name the active storage backend.

## 10. Record results

Write the date, Supabase project reference (not the password), strict TLS/CA
verification result, migration results, RLS results, outbox test result,
retention test result, and any deviations. Do not mark the PostgreSQL path
production-ready until every step above passes on the real project.
