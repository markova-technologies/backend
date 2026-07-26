# Markova Backend

Self-contained production backend for the Markova platform: API gateway, seven
microservices, a shared kernel, database schema/migrations, and a background
worker. Deployable standalone — this folder has everything it needs and no
dependency on anything outside it (the `ai call center/` playground is
intentionally excluded).

```text
backend/
  services/
    api-gateway/        NestJS — public entry point, auth, rate limiting, routing
    auth-service/        register/login, RS256 JWT issuance + verification
    tenant-service/      companies, API keys, billing (webhook-driven)
    agent-builder/       agent CRUD, call dispatch to the orchestrator
    tool-engine/         Pro/Plus workflow + tool execution, approval routing
    connector-hub/       Google Sheets / external API / DB connectors
    knowledge-service/   document upload + pgvector similarity search (RAG)
    orchestrator/        Twilio voice loop: STT → LLM → TTS, tenant-scoped
  kernel/                shared identity (JWT/tenant/RLS), events, billing,
                         AI adapters, and connector helpers used by the
                         services above via relative imports
  packages/              shared-validation, shared-types, shared-auth,
                         observability, event-schemas
  workers/connector-worker/   background connector sync queue processor
  infrastructure/postgres/    schema.sql (tables + RLS) and init-roles.sql
  infrastructure/migrations/  numbered, ordered SQL migrations
  scripts/               migrate.js (idempotent migration runner),
                         generate-jwt-keys.js (RSA key pair helper)
  openapi.yaml           API contract — source of truth
  docker-compose.yml     full local stack (Postgres, Redis, all services)
  render.yaml            Render Blueprint for this bundle
  .env.example           local dev environment template
```

## Local development

```bash
cd backend
cp .env.example .env      # fill in SERVICE_AUTH_SECRET, BILLING_WEBHOOK_SECRET, POSTGRES_PASSWORD
docker-compose up --build
```

This starts Postgres (with `schema.sql` + `init-roles.sql` applied automatically
via `docker-entrypoint-initdb.d` on first run), Redis, all eight services, and
the connector worker. The gateway is reachable at `http://localhost:8000`.

```bash
curl -X POST http://localhost:8000/v1/auth/register \
  -H "Content-Type: application/json" \
  -d '{"name":"Selam Bekele","companyName":"Bekele Dental","email":"selam@example.com","password":"a-long-passphrase"}'
```

## Deploying to Render

Two Blueprints are checked in:

| File | Topology | Cost |
| --- | --- | --- |
| `render.yaml` | Free tier — every service is a public web service, no background worker | $0 |
| `render.paid.yaml` | Production — private services, background worker, managed Postgres/Key Value | ~$93/mo |

`render.yaml` is what Render picks up by default. It exists because Render's
Free instance type covers only web services, Postgres, and Key Value — private
services and background workers have no Free tier, and a Free web service can
send private-network traffic but can't receive it. The trade-offs (public
services, 15-minute idle spin-down, 30-day Postgres expiry, no connector
worker) are documented at the top of the file. To deploy the production
topology instead, swap `render.paid.yaml` into `render.yaml`.

The steps below apply to either file.

1. **Push this repo to GitHub/GitLab** (Render deploys from a connected repo).
2. In Render, choose **New → Blueprint**, pick this repo, and set the Blueprint
   file to `backend/render.yaml` (or set the Blueprint's root directory to
   `backend/` if prompted). Render will read [`render.yaml`](render.yaml) and
   provision:
   - `markova-postgres` — managed Postgres (pgvector; `schema.sql` runs
     `CREATE EXTENSION IF NOT EXISTS vector`, supported on Render Postgres).
   - `markova-redis` — managed Redis.
   - One public web service, `markova-api-gateway`.
   - Six private services (`markova-auth-service`, `markova-tenant-service`,
     `markova-agent-builder`, `markova-tool-engine`, `markova-connector-hub`,
     `markova-knowledge-service`, `markova-orchestrator`) — reachable only
     from other services in the same Render project, never from the public
     internet.
   - One background worker, `markova-connector-worker`.
3. **Generate stable JWT keys before the first deploy** (see below) and paste
   them into the `markova-shared-secrets` environment group Render creates,
   or directly on `markova-auth-service` if you skip the group.
4. Fill in the `sync: false` secrets Render will prompt for: Twilio
   credentials, LLM/STT/TTS provider keys, `PUBLIC_BASE_URL` (the
   `markova-orchestrator` service's Render URL), and `EMBEDDING_API_KEY`
   (optional — knowledge-service falls back to a deterministic local
   embedding if unset).
5. Deploy. `markova-tenant-service` runs `node scripts/migrate.js` as its
   `preDeployCommand` before every deploy, applying `schema.sql` and any new
   files under `infrastructure/migrations/` exactly once (tracked in a
   `_migrations` table) — so redeploys are safe and never re-run or skip a
   migration.
6. Point your dashboard's `VITE_API_URL` at the `markova-api-gateway` public
   URL. It's the only backend URL the dashboard (or any external client)
   should ever talk to.

### Why JWT keys need to be stable

`auth-service` signs JWTs with an RSA key pair. By default (no
`JWT_PRIVATE_KEY`/`JWT_PUBLIC_KEY` set) it generates one and writes it to
local disk on first boot — fine for docker-compose, but **Render's
filesystem is ephemeral**: every deploy or restart is a fresh container, so
a freshly generated key pair would invalidate every previously issued JWT
and API key session. Generate a pair once and set it as an env var so it
survives redeploys:

```bash
cd backend
node scripts/generate-jwt-keys.js
# prints JWT_PRIVATE_KEY=... and JWT_PUBLIC_KEY=... (newlines escaped as \n)
```

Paste both lines into the `markova-shared-secrets` environment group on
Render (or your local `.env` — optional there).

### Voice calls behind the gateway

`markova-orchestrator` is a private service with no public URL of its own.
Since it generates TwiML `<Play>` and recording-callback URLs, it needs to
know the *public* URL Twilio can reach — that's what `PUBLIC_BASE_URL` is for
(defaulted in `render.yaml` to the gateway's Render URL), and why the gateway
proxies `/audio*` through to the orchestrator alongside the existing
`/incoming-call`, `/twilio*`, `/handle-input`, `/stream-response` routes.
If you attach a custom domain to `markova-api-gateway`, update
`PUBLIC_BASE_URL` to match.

### Known limitations (carried over, not fixed by this bundle)

- `connector-hub`'s upload directory and `knowledge-service`'s local upload
  directory are on container-local disk, which Render's private services do
  not persist across deploys. Fine for the current feature set (files are
  processed synchronously and not re-read later); attach a Render Disk if
  that changes.
- `infrastructure/postgres/init-roles.sql` creates local-only
  `markova_admin` / `markova_app` Postgres roles for docker-compose. Managed
  Postgres providers (including Render) don't allow creating `SUPERUSER`
  roles, so `scripts/migrate.js` intentionally does not run it — Render
  deploys use the single connection role Render provisions for you.

## Verifying a deployment

```bash
# Every service exposes GET /health
curl https://<gateway-url>/health

# Full auth round-trip through the gateway
curl -X POST https://<gateway-url>/v1/auth/register -H "Content-Type: application/json" \
  -d '{"name":"...","companyName":"...","email":"...","password":"..."}'
curl -X POST https://<gateway-url>/v1/auth/login -H "Content-Type: application/json" \
  -d '{"email":"...","password":"..."}'
curl https://<gateway-url>/v1/auth/me -H "Authorization: Bearer <token>"
```
