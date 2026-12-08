# Deployment

KubeForge ships as a web UI, a Node/Express backend, a Python AI service and
MongoDB. This document covers local development, the Docker Compose deployment
and the required configuration. It does not deploy anything for you.

## 1. Prerequisites

- Node.js 22.6+ (CI uses 24; the backend runs with `--experimental-strip-types`)
- Python 3.13 for the AI service
- MongoDB 7 (or a compatible managed instance)
- Docker + Docker Compose for the packaged deployment
- Optional: Ollama-compatible endpoint for the local model

## 2. Required secrets

Generate these locally; never commit `.env`.

```bash
openssl rand -hex 32      # CREDENTIAL_ENCRYPTION_KEY (64 hex chars)
openssl rand -base64 48   # JWT_SECRET (unique, >= 32 chars)
openssl rand -hex 24      # AI_ADMIN_TOKEN (backend <-> AI service)
```

- `CREDENTIAL_ENCRYPTION_KEY` encrypts vault credentials and install configs.
  Losing it makes stored data permanently undecryptable.
- `JWT_SECRET` signs sessions. It must be separate from the encryption key.
  Placeholder/weak values are rejected at startup.
- `AI_ADMIN_TOKEN` protects the AI service's dynamic-knowledge write endpoints.

## 3. Docker Compose (recommended)

```bash
cp .env.example .env
# edit .env: CREDENTIAL_ENCRYPTION_KEY, JWT_SECRET, AI_ADMIN_TOKEN
docker compose up -d --build
# open http://localhost:${KUBEFORGE_PORT:-8080}
```

What the compose stack does:

- `mongo` — MongoDB 7 with a persistent volume.
- `ai-service` — FastAPI service; data volume holds learned cases and dynamic KB.
- `ollama` / `ollama-init` — optional local model; pulls `LOCAL_MODEL` once.
- `kubespray-init` — one-shot job that clones a pinned Kubespray release into a
  named volume (`KUBESPRAY_VERSION`, default `v2.26.0`).
- `backend` — API, pipeline execution, SSH/WinRM, MongoDB and AI calls.
- `frontend` — nginx serving the built UI and proxying `/api` to the backend.

Only the web port is published. MongoDB, backend and AI service stay on the
private compose network. Back up `mongo-data` and `ai-data`.

## 4. Local development (no containers)

Backend:

```bash
cd backend
npm install
cp ../.env.example ../.env      # fill in the required values
npm start                       # :5000
```

Frontend (separate terminal):

```bash
cd frontend
npm install
npm run dev                     # http://localhost:5173
```

Set `MONGODB_URI`, `CREDENTIAL_ENCRYPTION_KEY`, `JWT_SECRET`, `AI_SERVICE_URL`
and, for Kerberos, `PUBLIC_BASE_URL` (an address reachable from the Windows DC).
The Vite dev server proxies `/api` to the backend.

AI service:

```bash
cd ai-service
python -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m uvicorn app.main:app --port 8000
```

## 5. Configuration reference

Infrastructure / secret values (environment only):

| Variable | Purpose |
| --- | --- |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Session signing key (required, unique, >= 32 chars) |
| `CREDENTIAL_ENCRYPTION_KEY` | Vault/install encryption key (required) |
| `CREDENTIAL_ENCRYPTION_KEYS` / `CREDENTIAL_ACTIVE_KEY_ID` | Optional key ring |
| `AI_SERVICE_URL` | Backend → AI service URL |
| `AI_TIMEOUT_MS` | Backend wait for the AI service |
| `AI_ADMIN_TOKEN` | Shared backend ↔ AI service secret |
| `LOCAL_MODEL_URL` | Ollama-compatible model endpoint |
| `CASES_PATH` / `DYNAMIC_KB_PATH` / `OUTCOMES_PATH` | AI service data files |
| `KUBESPRAY_PATH` / `KUBESPRAY_VERSION` / `RKE2_*` | Provisioning |
| `PUBLIC_BASE_URL` | Address the Kerberos DC uses to reach KubeForge |
| `CORS_ORIGIN` | Leave unset for the same-origin UI |
| `COOKIE_SECURE` | `true` when served over HTTPS |
| `ALLOW_REGISTRATION` | `false` to stop new sign-ups |
| `GOOGLE_CLIENT_ID` / `GOOGLE_ALLOWED_HD` | Optional Google sign-in |

Ordinary AI toggles (`DYNAMIC_*`, `HIGH_LEVEL_*`, `LOCAL_MODEL*`,
`LOCAL_EMBEDDINGS*`, `CASES_*`, `MAX_*`, `DYNAMIC_KB_*`) act as environment
defaults. They can be changed per tenant/platform in the Settings UI without a
restart. See [AI_CONFIGURATION.md](AI_CONFIGURATION.md).

## 6. Vercel services

`vercel.json` defines three container services (`frontend`, `backend`,
`ai-service`) and rewrites `/api/(.*)` to the backend. The frontend container
uses `frontend/nginx.vercel.conf` and does not require a `backend` hostname.

A `FUNCTION_INVOCATION_FAILED` / boot failure on Vercel almost always means a
required runtime value is missing or the database is unreachable. At minimum:

- `CREDENTIAL_ENCRYPTION_KEY` and `JWT_SECRET` must be set on the backend
  service. Sign-in fails without a valid `JWT_SECRET`, and encrypted data cannot
  be read without the matching encryption key.
- `MONGODB_URI` must point at a reachable MongoDB (Atlas or private).
- `AI_SERVICE_URL` and `AI_ADMIN_TOKEN` must be set if AI features are enabled;
  the AI service needs its own model/store configuration.
- The frontend service only needs the build; it proxies through Vercel rewrites.

Container-based Vercel services do not provide a persistent local filesystem or
a bundled MongoDB. Use managed MongoDB and persistent/AI-service storage, and
verify the deployment after configuring env vars. This repository does not
deploy to Vercel automatically as part of the test suite.

## 7. Post-deployment checks

1. `GET /api/health` returns `{"status":"ok"}`.
2. Open the UI, create an account, sign in.
3. Vault: add a credential; confirm it is encrypted at rest.
4. Create a project, add a host, run **Check Connection**.
5. Open `/settings`; confirm the effective AI config and source badges.
6. Confirm only the web port is publicly reachable.
7. Confirm `COOKIE_SECURE=true` and HTTPS/HSTS on the public origin.

## 8. Upgrades and backups

- Back up MongoDB and the AI service data volume before upgrading.
- Back up the key ring before rotating `CREDENTIAL_ENCRYPTION_KEY`. Keep old
  keys until `npm run keys:status` reports `staleValues=0`.
- `docker compose up -d --build` rebuilds and restarts the stack.
- Run the pre-merge checks (see [TESTING.md](TESTING.md)) before deploying.

## 9. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| Backend exits at startup | Missing MongoDB URI/key configuration; sign-in also fails without a valid `JWT_SECRET` |
| `FUNCTION_INVOCATION_FAILED` on Vercel | Missing env var or unreachable MongoDB |
| Login works but settings are read-only | Account role is `viewer`; assign `operator`/`admin` server-side |
| AI features unavailable | AI service down/timeout or `AI_SERVICE_URL` wrong; deterministic fallback should still diagnose |
| Install fails on a port conflict | Use the drawer's port choice; no process is stopped automatically |
| Kerberos DC cannot call back | `PUBLIC_BASE_URL` is not reachable from the DC |
