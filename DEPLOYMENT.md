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
| `CLIENT_ORIGIN` | `https://your-service.onrender.com` | Allowed CORS origin. Must match the public URL exactly. |
| `DATABASE_PATH` | `/app/data/cindermarch.db` | Must live on the mounted disk, or data is lost on redeploy. |
| `STUDIO_TIMEZONE` | `Africa/Cairo` | Timezone for deadline calculations and reminder policies. |
| `TEST_INGEST_API_KEY` | `<random secret>` | `sync: false` in `render.yaml`; set manually. Required for `POST /api/integrations/unity-test-report` — the endpoint returns `503` until a key is configured. |

Generate `TEST_INGEST_API_KEY` with `openssl rand -hex 32` and store it in Render's environment settings, never in the repository.

Optional: `UPLOAD_DIR` (defaults to `./uploads`), `MAX_FILE_SIZE_BYTES`, `UNITY_DEVOPS_TOKEN`.

## 4. Pre-Deploy Checklist

- [ ] **Rotate seeded passwords.** The database is seeded with development accounts (`lead`, `yehia`, `joe`). Change every seeded password before exposing the service, or delete the demo accounts.
- [ ] **Set all environment variables** listed in section 3, including `TEST_INGEST_API_KEY` in the Render dashboard.
- [ ] **Confirm the persistent disk** is attached and mounted at `/app/data`, and that `DATABASE_PATH` points inside it.
- [ ] Set `CLIENT_ORIGIN` to the final public URL.
- [ ] Deploy and confirm `GET /health` returns a healthy response.
- [ ] Verify the dashboard loads and a login succeeds with a rotated password.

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

- Serve only over HTTPS. Render terminates TLS for the service domain.
- Session cookies are HTTP-only and CSRF-protected with a double-submit token.
- No secrets are stored in the repository; all are supplied through the hosting environment.
- The API rejects state-changing requests without a valid CSRF token.
