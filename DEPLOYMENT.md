# CINDERMARCH ENGINE HUB — PRODUCTION DEPLOYMENT GUIDE

## 1. Deployment Model

The Hub ships as **one Node.js service** that serves the REST API, the compiled React dashboard, and the background reminder scheduler from a single process (`backend/dist/server.js`).

Production is a **single Render Docker web service** defined in `render.yaml`:

- `type: web`, `env: docker`, built from `Dockerfile`
- Health check: `GET /health`
- Persistent disk: 10 GB mounted at `/app/data`
- Database: **SQLite** file on that disk (`DATABASE_PATH=/app/data/cindermarch.db`)

There is no separate worker, bot process, or external database server.

## 2. Container Image

`Dockerfile` is a three-stage build on `node:22-bookworm-slim`:

1. **frontend-builder** — installs `frontend/` dependencies and runs `npm run build` (Vite).
2. **backend-builder** — installs workspace dependencies and compiles TypeScript via `npm --prefix backend run build`.
3. **runtime** — installs production dependencies, copies `backend/dist` and `frontend/dist`, creates `/app/data` and `/app/uploads`, exposes port 3001, and starts `node backend/dist/server.js`.

The server applies migrations and seeds baseline data on boot.

## 3. Required Environment Variables

Set these in the Render dashboard (Render also injects `PORT`).

| Variable | Example | Notes |
|---|---|---|
| `NODE_ENV` | `production` | Set in `render.yaml`. |
| `PORT` | `3001` | Set in `render.yaml`; Render forwards to this port. |
| `AUTH_MODE` | `access` | Set to `access` in production (`dev` is rejected when `NODE_ENV=production`). |
| `CF_ACCESS_TEAM_DOMAIN` | `studio.cloudflareaccess.com` | `sync: false` in `render.yaml`; your Cloudflare Zero Trust team domain. |
| `CF_ACCESS_AUD` | `<aud-tag>` | `sync: false` in `render.yaml`; Application Audience (AUD) tag from Cloudflare Access. |
| `INITIAL_OWNER_EMAIL` | `owner@example.com` | `sync: false` in `render.yaml`; email seeded as the initial workspace owner. |
| `CLIENT_ORIGIN` | `https://your-service.onrender.com` | **Required in production** (`sync: false` in `render.yaml`). Allowed CORS & mutation Origin; server refuses to boot in production if unset. |
| `DATABASE_PATH` | `/app/data/cindermarch.db` | Must live on the mounted disk, or data is lost on redeploy. |
| `STUDIO_TIMEZONE` | `Africa/Cairo` | Timezone for deadline calculations and reminder policies. |
| `TEST_INGEST_API_KEY` | `<random secret>` | `sync: false` in `render.yaml`; set manually. Required for `POST /api/integrations/unity-test-report` — the endpoint returns `503` until a key is configured. |

Generate `TEST_INGEST_API_KEY` with `openssl rand -hex 32` and store it in Render's environment settings, never in the repository.

Optional: `UPLOAD_DIR` (defaults to `./uploads`), `MAX_FILE_SIZE_BYTES`, `UNITY_DEVOPS_TOKEN`.

## 4. Cloudflare Access Setup & Pre-Deploy Checklist

1. In **Cloudflare Zero Trust**, create your team name (this gives you `<team>.cloudflareaccess.com`).
2. Under **Settings -> Authentication -> Login methods**, enable **One-time PIN**.
3. Under **Access -> Applications**, add a **Self-hosted** application for your public hostname with an **Allow** policy listing the authorized team emails.
4. Add a **Bypass** policy **only** for the `/api/integrations/unity-test-report` path (that endpoint is authenticated via `x-api-key`).
5. Copy the **Application Audience (AUD) Tag** and your **team domain** into `CF_ACCESS_AUD` and `CF_ACCESS_TEAM_DOMAIN` in the Render dashboard.
6. Keep the Cloudflare Access Allow email list and the Hub's `users` table in sync — users whose email is not in `users` receive HTTP 403.

### Onboarding a teammate

Onboarding requires **both**:
1. Adding the teammate's email to the Cloudflare Access **Allow** policy for the Hub application.
2. Creating an **app invitation** for that exact email in the Hub (Team -> Invitations). On their first authenticated request, the Hub provisions their `users` row and workspace membership automatically from the pending invitation.

### Offboarding a teammate

1. Remove the teammate's email from the Cloudflare Access **Allow** policy.
2. Revoke their active sessions in **Cloudflare Zero Trust** (My Team -> Users -> Revoke active sessions).
3. **Suspend** their account inside the Hub (Administration -> Members -> Suspend) so their workspace membership is marked suspended in the database.

Pre-deploy checklist:

- [ ] **Set all environment variables** listed in section 3, including `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `INITIAL_OWNER_EMAIL`, and `TEST_INGEST_API_KEY` in the Render dashboard.
- [ ] **Confirm the persistent disk** is attached and mounted at `/app/data`, and that `DATABASE_PATH` points inside it.
- [ ] Set `CLIENT_ORIGIN` to the final public URL.
- [ ] Deploy and confirm `GET /health` returns a healthy response.
- [ ] Verify the dashboard loads through Cloudflare Access and authenticates your `INITIAL_OWNER_EMAIL` account.

## 5. Build and Run Locally

```bash
npm install
npm run build          # backend tsc + frontend vite build
npm test               # backend vitest suite
npm start              # runs backend/dist/server.js
```

Development servers:

```bash
npm run dev:backend    # http://localhost:3001
npm run dev:frontend   # http://localhost:5173
```

## 6. Backup and Recovery

SQLite runs in WAL mode. Take an atomic online backup with:

```bash
sqlite3 /app/data/cindermarch.db "VACUUM INTO '/app/data/backup-$(date +%Y%m%d).db';"
```

Copy the resulting file off the volume. To restore, stop the service, replace `cindermarch.db`, remove stale `-wal`/`-shm` files, and restart.

## 7. Security Notes

- Serve only over HTTPS. Render terminates TLS for the service domain, and Cloudflare Access authenticates users at the edge.
- Every API request (except `/health` and `/api/integrations/unity-test-report`) requires a valid `Cf-Access-Jwt-Assertion` token verified against Cloudflare's JWKS.
- No secrets are stored in the repository; all are supplied through the hosting environment.
- Mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) require `Origin === CLIENT_ORIGIN` and the `x-cindermarch-request: 1` header.
