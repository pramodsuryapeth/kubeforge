# Docker Hub + MongoDB Atlas deployment

Goal: 3 container images on **Docker Hub** + **MongoDB Atlas** (no MongoDB container) + inter-service
communication on one Docker network.

**Status (1.2.0):** images `kubeforge-backend`, `kubeforge-frontend`, `kubeforge-ai-service`
tags `1.2.0` and `latest` were built from `release/1.2.0-all-features` (commit `d64aa48`,
which includes the updated in-app guide) and **pushed to Docker Hub namespace
`pramodsuryapeth`**. The Vercel production deployment `kubeforge-eight.vercel.app` was
redeployed from the same working tree and verified (`/api/health` returns 200 and the
updated docs bundle is served).

## Images
- `<namespace>/kubeforge-backend`     ← `backend/Dockerfile`      (Node 24, EXPOSE 5000, listens `$PORT`)
- `<namespace>/kubeforge-frontend`    ← `frontend/Dockerfile`     (nginx, EXPOSE 80, proxies `/api`→`backend:5000`)
- `<namespace>/kubeforge-ai-service`  ← `ai-service/Dockerfile`   (Python 3.13, EXPOSE 8000, `/data` volume)

## MongoDB Atlas (no `mongo` service)
- Create Atlas cluster + DB user (readWrite on `kubeforge`).
- **Network Access:** allow your deploy host egress IP / VPC (or `0.0.0.0/0` for testing only).
- `MONGODB_URI=mongodb+srv://USER:PASS@CLUSTER.kubeforge/...?retryWrites=true&w=majority` ending `/kubeforge`.
- Original `docker-compose.yml` includes a `mongo` container; **`docker-compose.atlas.yml` does not.**

## Inter-service communication (one `kubeforge` network)
| From → to | URL | Set as |
|---|---|---|
| frontend → backend | `http://backend:5000` | `frontend/nginx.conf` `proxy_pass`; `/api` also Vercel/router-level |
| backend → ai-service | `http://ai-service:8000` | `AI_SERVICE_URL` |
| backend → ollama | `http://ollama:11434` | `LOCAL_MODEL_URL` (optional) |
| ai-service → ollama | `http://ollama:11434` | `LOCAL_MODEL_URL` / `LOCAL_EMBEDDINGS_URL` (optional) |
| backend ↔ ai-service admin | shared secret | `AI_ADMIN_TOKEN` (both) |
| backend → MongoDB Atlas | external | `MONGODB_URI` |
| DC → backend (Kerberos) | external URL | `PUBLIC_BASE_URL` |

Only `frontend` port `80`→`${KUBEFORGE_PORT:-8080}` is published; backend/ai-service stay on the private network. `COOKIE_SECURE=true` under HTTPS. Same-origin `/api` preferred (`CORS_ORIGIN` only if split-origin).

## Build & push to Docker Hub
```bash
# locally
docker login                       # Docker Hub username + access token
ns=yourdockerhub
docker build -t $ns/kubeforge-backend:latest    ./backend
docker build -t $ns/kubeforge-frontend:latest   ./frontend
docker build -t $ns/kubeforge-ai-service:latest ./ai-service
docker push $ns/kubeforge-backend:latest
docker push $ns/kubeforge-frontend:latest
docker push $ns/kubeforge-ai-service:latest
```
Or push via **`.github/workflows/docker-publish.yml`** (`docker/login-action` + `docker/build-push-action`, `docker/metadata-action`; `main`→`latest`+`sha`, `v*` tags→semver). Required **GitHub secrets:** `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`. Triggered on GitHub push / `workflow_dispatch` — i.e. only after you push to GitHub **and** approve; nothing is pushed by me.

## Run from Docker Hub (after images are pushed)
```bash
cp .env.example .env     # set MONGODB_URI (Atlas), CREDENTIAL_ENCRYPTION_KEY, JWT_SECRET, ...
KUBEFORGE_NAMESPACE=yourdockerhub KUBEFORGE_TAG=latest \
  docker compose -f docker-compose.hub.yml up -d
# or build locally without Docker Hub:
docker compose -f docker-compose.atlas.yml up -d --build
```

## Required env (minimum)
`MONGODB_URI` (Atlas), `CREDENTIAL_ENCRYPTION_KEY` (64 hex), `JWT_SECRET` (≥32, separate), `AI_SERVICE_URL`, `AI_ADMIN_TOKEN`, `PUBLIC_BASE_URL`, `COOKIE_SECURE=true`, `ALLOW_REGISTRATION`, `KUBEFORGE_PORT`, `KUBEFORGE_NAMESPACE`, `KUBEFORGE_TAG`, `KUBESPRAY_PATH`, `KUBESPRAY_VERSION`, `PYTHONPATH`, `PORT`, `NODE_ENV`, `GOOGLE_CLIENT_ID`, `GOOGLE_ALLOWED_HD`, `CORS_ORIGIN`, `CREDENTIAL_*`, `KNOWLEDGE_*`, `AI_*`, `LOCAL_MODEL*`, `LOCAL_EMBEDDINGS*`, `CASES_*`, `DYNAMIC_*`, `MAX_*`, `OUTCOMES_PATH`, `CASES_PATH`, `DYNAMIC_KB_PATH`, `KF_*`, `RKE2_*`. See `.env.example`, `backend/.env.example`. Not commit `.env`. `KUBEFORGE_PORT` maps host→`frontend:80`.

## Caveats
- **Images `1.2.0` and `latest` pushed** to `pramodsuryapeth/{kubeforge-backend,kubeforge-frontend,kubeforge-ai-service}`.
  Real provisioning still needs reachable VMs + outbound SSH/WinRM + `ansible`/Kubespray + Atlas network access.
- **Branch pushed.** `release/1.2.0-all-features` is on GitHub. Vercel production
  `kubeforge-eight.vercel.app` redeployed from the same tree; runtime health + root verified;
  **preview env has no vars** (use the production environment for `--prod`). Vercel container
  persistence caveats still apply.
