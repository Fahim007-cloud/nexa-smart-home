# NEXA Smart Home

NEXA is a smart-home dashboard and automation service. The frontend is a React/Vite PWA, the backend is an Express/TypeScript service that connects to Home Assistant, and optional Supabase PostgreSQL storage and Redis provide persistence and security state.

## Architecture

- `src/`: React frontend, built with Vite and served from Firebase Hosting (`firebase.json`).
- `backend/`: Express API, Home Assistant WebSocket bridge, automation/scheduler engine, authentication, audit logging, and PostgreSQL durable outbox.
- `backend/migrations/`: idempotent PostgreSQL migrations, including RLS policies.
- `render.yaml`: Render blueprint for the backend Docker service on the Free plan.

## Local development

Requirements: Node.js 24, npm, a Redis server for secured API routes, and optionally a Home Assistant instance and Supabase project.

Backend:

```powershell
cd backend
npm install
Copy-Item .env.example .env
# Fill in the values in .env. Never commit .env.
npm run dev
```

Frontend:

```powershell
npm install
npm run dev
```

Useful checks from `backend/`:

```powershell
npm run typecheck
npm run build
node --import tsx scripts/f5-database-tls-test.mjs
node --import tsx scripts/f5-production-readiness-test.mjs
node --import tsx scripts/production-readiness-test.mjs
```

Use the other `scripts/*test.mjs` suites for database reliability, outbox recovery, security, audit logging, and RLS verification. Tests use disposable local services; do not point `TEST_REDIS_URL` or test database URLs at production.

## Render Free deployment

The backend service is defined in `render.yaml` as a Docker web service with `plan: free` and health check `/health`. Deploy it from Render with **New > Blueprint** using this repository. The blueprint uses `autoDeploy: false`; trigger deploys manually.

Set the secrets marked `sync: false` in the Render dashboard. Do not put them in the repository. Important backend variables:

- `CORS_ORIGINS`: required, comma-separated browser origins such as the Firebase Hosting origin.
- `AUTH_ADMIN_EMAIL`, `AUTH_ADMIN_PASSWORD_HASH`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`: authentication and MFA configuration.
- `REDIS_URL`: required in production. Remote Redis must use `rediss://` (for example an Upstash TLS URL). Plaintext `redis://` is rejected for remote hosts.
- `DATABASE_URL`: required in production. Supabase PostgreSQL connection string. Use the session pooler for Render Free and keep TLS verification enabled with the bundled CA at `/app/certs/prod-ca-2021.crt`.
- `HA_BASE_URL`, `HA_ACCESS_TOKEN`: required production Home Assistant URL and token. `HA_BASE_URL` is trimmed, must be a valid `http://` or `https://` URL, and trailing slashes are removed.
- `WS_BASE_URL`: optional. When omitted or empty, it is derived from `HA_BASE_URL`: `http://` maps to `ws://`, `https://` maps to `wss://`, and `/api/websocket` is appended.
- `ALLOWED_LIGHT_ENTITIES` and `ALLOWED_SCENE_ENTITIES`: explicit Home Assistant entity allowlists. `ALLOWED_LIGHT_ENTITIES` is required in production; empty lists deny control.
- `TS_AUTHKEY`: required production Tailscale auth key used to reach Home Assistant through the userspace SOCKS5 proxy.
- `SOCKS_PROXY_URL`: required production SOCKS5 proxy URL for Home Assistant (`socks5://` or `socks5h://`).

When `NODE_ENV=production`, the backend validates configuration before connecting to any dependency or listening for traffic. Missing or unsafe required settings, `STORAGE_BACKEND=json`, invalid Redis URLs, and invalid TLS settings refuse startup with exit code 1 and log only `variable [code]: message` entries, never raw values or credentials. The first CORS refusal keeps its dedicated message.

Frontend hosting is separate. Build the Vite app and deploy `dist/` to Firebase Hosting. The frontend uses `https://nexa-smart-home-backend.onrender.com` by default and accepts `VITE_API_URL` (and optional `VITE_WS_URL`) at build time if the backend address differs. The Firebase origin must also be listed in `CORS_ORIGINS`.

### Render Free limitations and operational rules

- **Ephemeral filesystem:** Render Free does not provide a persistent disk. On spin-down, restart, or redeploy, `/app/data` is lost, including local JSON stores and `DATA_DIR/db-outbox.json`. Durable application data must live in Supabase PostgreSQL. Never rely on the local outbox as a backup on Render Free.
- **Production fail-closed storage:** when `NODE_ENV=production`, `DATABASE_URL` is required and a disconnected or misconfigured database disables writes. `/health` remains 200 so the process can recover, `/ready` returns 503 with `status: "degraded"`, `ready: false`, `storage.strictMode: true`, `storage.writesAvailable: false`, and a safe `issues` list, and write API calls return 503 `"Persistent storage is unavailable"`. Data is not silently accepted into volatile JSON storage.
- **Cold starts and spin-down:** idle Free services spin down. The first request after inactivity can take tens of seconds. The frontend and other clients should retry idempotent reads and expect occasional 503/timeout responses during wake-up.
- **Tailscale readiness marker:** the container starts Node immediately and joins Tailscale in a background worker. `start.sh` exports `NEXA_TAILSCALE_READY_FILE` and writes the marker only after `tailscale up` succeeds; it removes the marker before Node/worker startup, on retries, on failure, and on shutdown. `/health` can be 200 before Home Assistant is reachable. `/ready` gates on the marker when managed, and logs still include `Tailscale is connected.` Because Free has no persistent disk, each cold start rejoins using `TS_AUTHKEY`; use a valid reusable key and rotate it if revoked or expires. If Tailscale cannot connect, the backend stays alive but `/ready` returns 503 and Home Assistant calls fail.
- **Critical automations:** keep essential safety or time-critical automations in Home Assistant itself. NEXA, Render Free cold starts, network outages, and Tailscale reconnection are not guaranteed to run them on time.
- **Redis failures:** production startup refuses missing, invalid, or unsafe Redis URLs. If a valid Redis URL is unreachable at runtime, `/health` stays 200, `/ready` returns 503 with `security_store_unavailable`, and auth, WebSocket tickets, audit fallbacks, and rate-limited routes fail closed with 503. Remote Redis requires `rediss://`. `REDIS_ALLOW_INSECURE_LOCAL=true` is only for loopback development and disposable tests, never for a Render deployment.

### Verify a deployment

1. Check `GET /health` returns 200 and the Render logs show the active storage backend and no configuration refusal.
2. Check `GET /ready`. With all dependencies ready it returns 200 with `ready: true`, `status: "ready"`, empty `issues`, `storage.activeBackend: "postgres"`, and `securityStore`, `tailscale`, and `homeAssistant` diagnostics. Any failed production dependency returns 503 with `ready: false` and stable issue codes such as `storage_unavailable`, `security_store_unavailable`, `tailscale_unavailable`, or `home_assistant_unavailable`.
3. Sign in through the frontend and confirm authenticated API reads work.
4. Confirm a persisted mutation (for example creating and updating a schedule) appears in Supabase and survives a backend restart.
5. Confirm Render logs include `Tailscale is connected.` and that Home Assistant-backed views load.
6. Confirm `/health`, `/ready`, and API errors never expose database URLs, Redis credentials, passwords, hostnames, entity IDs, or tokens.

## Storage and security behavior

| Condition | Non-production | Production |
| --- | --- | --- |
| PostgreSQL connected | PostgreSQL primary, JSON fallback/outbox available | PostgreSQL primary; `/ready` 200 only when Redis, Tailscale, and Home Assistant are also ready |
| PostgreSQL disconnected | JSON fallback with durable outbox; `/ready` 200 `ready: true`, `status: "degraded"` when writes are available and Redis is ready | Startup allowed only with valid config; writes return 503, state unchanged, `/ready` 503 `ready: false` with `storage_unavailable`, `/health` 200 |
| `DATABASE_URL` empty | JSON-only storage; `/ready` 200 when Redis is ready | Startup refused (`DATABASE_URL [missing]`) |
| `STORAGE_BACKEND=json` | JSON-only storage permitted | Startup refused (`STORAGE_BACKEND [invalid_storage_backend]`) |

Readiness composition:

- Redis is always required. Missing or unreachable Redis sets `securityStore.required: true` and yields `security_store_not_configured` or `security_store_unavailable`.
- Tailscale is required in production or when managed; managed-but-unready yields `tailscale_unavailable`.
- Home Assistant is required in production and gates on REST connectivity when configured; WebSocket status is informational. Missing production configuration yields `home_assistant_not_configured`; REST failure yields `home_assistant_unavailable`.
- Non-production keeps existing degraded fallback behavior when PostgreSQL is disconnected but JSON writes are available.

Redis URL requirements:

- `rediss://...` works for remote and loopback hosts.
- `redis://...` is accepted only for `localhost`, `127.0.0.1`, or `::1`; production loopback plaintext additionally requires `REDIS_ALLOW_INSECURE_LOCAL=true` for development or disposable tests only.
- In production, missing, invalid, unsupported, or forbidden URLs refuse startup safely without printing credentials. Outside production, an invalid config is rejected safely, the backend still starts for health checks, and secured endpoints return 503 until fixed.

See `backend/.env.example` for all supported variables and bounded defaults. PostgreSQL pool size defaults to 5 with a minimum of 2 and a maximum of 20.

## Additional documentation

- `backend/SUPABASE_VERIFICATION.md`: repeatable procedure for validating a fresh Supabase project, TLS, migrations, RLS, outbox recovery, and production fail-closed behavior. Do not run it against production data.
