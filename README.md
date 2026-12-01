# CINDERMARCH ENGINE HUB
### Terminal 6 Development Management Platform

Internal engineering platform built for **Cindermarch Studio** to manage the development, verification gates, and code revisions of *Terminal 6*, a psychological horror game set around an abandoned train station.

---

## 1. Quick Start (Run Locally)

### Prerequisites
- Node.js 22+ (tested on Node 24.22.0)
- npm 10+

### Launching the Application
From the repository root (`d:\Dashboard`):

```bash
# 1. Install dependencies
npm install

# 2. Run backend API server (runs on port 3001)
npm run dev:backend

# 3. In another terminal, run frontend dashboard (runs on port 5173)
npm run dev:frontend
```

Once started, open your browser and navigate to:
**`http://localhost:5173`**

---

## 2. Authentication

The Hub uses **Cloudflare Access** (with One-time PIN) for authentication in production:

- Cloudflare Access authenticates users at the edge and attaches a signed `Cf-Access-Jwt-Assertion` JWT to every request.
- The backend verifies the RS256 JWT signature, `iss`, `aud`, `exp`, and `email` claim against your team's Cloudflare Access JWKS (`https://<team-domain>/cdn-cgi/access/certs`).
- Access is granted only if the verified email matches a registered row in the `users` table (case-insensitive) with an active workspace membership.
- **Local development:** Set `AUTH_MODE=dev` and pass `x-dev-user-email` (or set `DEV_USER_EMAIL`) to authenticate as a seeded dev user (`lead`, `yehia`, `joe` are seeded only when `AUTH_MODE=dev`). `AUTH_MODE=dev` is rejected when `NODE_ENV=production`.
- **Environment variables:**
  - `AUTH_MODE` — `access` (default) or `dev`
  - `CF_ACCESS_TEAM_DOMAIN` — your Cloudflare Access team domain (e.g. `studio.cloudflareaccess.com`)
  - `CF_ACCESS_AUD` — Application Audience (AUD) tag from Cloudflare Access
  - `INITIAL_OWNER_EMAIL` — email used to seed the initial workspace owner on first boot

### Local development login

No sign-in step is needed locally:

```bash
nvm use 22
npm run dev:backend
# in a second terminal
npm run dev:frontend
```

Open **`http://localhost:5173`** and you are signed in as the dev owner (`owner@example.test`, effective roles include `owner`). On boot in `NODE_ENV=development` with `AUTH_MODE=dev`, the backend ensures that account exists as an active, unsuspended `workspace_members` owner of `ws_cindermarch`. Existing workspace owners are never reassigned.

A **Dev user** select sits in the bottom-left corner of the UI in dev builds. Pick `lead@example.test`, `yehia@example.test`, `joe@example.test` or **Other…** to enter any email, and the page reloads as that user. The choice is stored in `localStorage` and sent as `x-dev-user-email`; with no choice stored, the backend's `DEV_USER_EMAIL` applies. Production builds strip both the select and the header.

If the backend warns that the super-admin cap was reached, the local database already has three owner/super_admin accounts. Delete `backend/data/cindermarch.db` (or point `DATABASE_PATH` at a new file) and restart for a fresh local database.

---

## 3. Core Architecture & Verification Workflows

### The 6 Mandatory Completion Gates
Under Cindermarch engineering standards, a task cannot simply be selected as "Verified Complete" from a dropdown. Backend business logic enforces:

1. **Acceptance Criteria Gate:** All required acceptance criteria must be satisfied in persistent storage.
2. **UVCS Changeset Gate:** At least one relevant Unity Version Control (Plastic SCM) changeset must be linked, unless the task has an authorized and documented exemption.
3. **Independent Peer Review Gate:** Work must be approved by an independent studio reviewer. **Self-approval is strictly rejected by the backend.**
4. **Evidence Artifact Gate:** Tangible evidence (screenshots, gameplay clips, profiler logs) must be attached.
5. **Test Report Gate:** A passing Unity Test Framework or build report must exist for the task or tested revision, unless explicitly exempt.
6. **Dependency Gate:** All prerequisite blocking tasks must be `Verified Complete`.

If any gate fails when attempting completion, the backend returns HTTP 422 with a structured report of all unmet requirements.

---

## 4. Application Navigation & Pages

1. **Overview:** Real-time calculated dashboard statistics (Total open tasks, in progress, awaiting review, blocked, verified complete, developer workload, deadlines, and recent activity).
2. **Tasks:** List and Kanban views with status filters, priority filters, owner filters, search, and detail drawer.
3. **Team:** Directory of Engine Lead, Yehia, and Joe, showing assigned workloads, pending review queues, and role configurations.
4. **Activity:** Immutable, chronological audit log capturing every task update, review decision, and test run.
5. **Reviews:** Dedicated peer review queue with 9-item review checklist and decision submissions.
6. **Test Reports:** Unity Test Framework and build validation outcomes, distinguishing manual entries from automated CI webhooks.
7. **Evidence:** Gallery and download portal for visual captures, profiler logs, and external artifact links.
8. **Integrations:** Status and diagnostic tools for Unity Version Control, automated UTF test webhook ingestion, and future Unity Editor C# extension. Notifications and reminders are delivered in-app only.
9. **Settings:** Studio completion gate policy configuration, system health diagnostics, and safe database reseed tools.

---

## 5. Automated Tests

Run backend unit and integration tests:

```bash
# Run backend tests (145 tests across 16 files)
npm --prefix backend test
```

Test suite covers:
- Completion gate enforcement (all 6 gates and exemption rules)
- Self-approval prevention on review submissions and completion
- Sequential unique task ID generation (`T6-ENG-001`, `T6-ENG-002`, etc.)
- Cloudflare Access JWT verification, Origin checks, and rate limiting
- Evidence upload validation and executable file blocking
- Persistent deadline reminder scheduling (24h, 2h, due_now, daily overdue alerts)
- Automatic reminder cancellation when tasks become `Verified Complete`

---

## 6. External Integrations Status

- **Unity Version Control (UVCS):** Operating in **Manual Mode**. Changeset IDs (`cs:1042`, etc.) are recorded and linked manually to tasks with honest labeling. Automated sync requires `UNITY_DEVOPS_TOKEN` or local `cm` CLI.
- **Unity Test Framework Ingestion:** Ready for live report ingestion via `POST /api/integrations/unity-test-report`. The endpoint requires an API key in the `x-api-key` header. The expected key is read from the `TEST_INGEST_API_KEY` environment variable first, then from the `unity_test_runner` integration configuration (`apiToken` in `integration_configs`). It is not committed to this repository; the endpoint returns `503` until a key is configured.
- **Unity C# Editor Extension:** Architecture planned for post-MVP integration.
