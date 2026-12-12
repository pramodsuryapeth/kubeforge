# AI service integration

The backend is the only client of the Python AI service. The browser never calls
the AI service directly. This document covers the contract, authentication,
configuration forwarding and failure behaviour.

## 1. Deployment topology

```text
browser ──HTTP──> frontend/nginx ──/api──> backend ──HTTP──> ai-service ──> Ollama (optional)
                                              │
                                              └──MongoDB
```

In `docker-compose.yml` only the web port is published. MongoDB, the backend and
the AI service stay on the private compose network.

## 2. Authentication

- The AI service's writable dynamic-knowledge endpoints require the
  `X-Admin-Token` header.
- The token is `AI_ADMIN_TOKEN`, a server-to-server secret shared by the backend
  and the AI service. It is never sent to the browser and is never part of the
  tenant/platform AI settings.
- Dynamic-KB endpoints compare the token with `hmac.compare_digest` and fail
  closed when `AI_ADMIN_TOKEN` is unset.

## 3. Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Status, knowledge version/count, AI config source |
| `POST` | `/diagnose` | Evidence-based diagnosis + remediation plan |
| `POST` | `/probe` | Suggest a read-only follow-up probe |
| `POST` | `/feedback` | Record a verified outcome for a known id |
| `POST` | `/cases` | Promote a verified fix into the local case store |
| `GET` | `/stats` | Knowledge/case/dynamic-KB counters |
| `GET` | `/knowledge` | Machine-readable knowledge-base index |
| `GET` | `/dynamic-kb?tenant_id=` | List approval-gated learned entries |
| `POST` | `/dynamic-kb/candidates` | Propose an entry (stored as candidate) |
| `POST` | `/dynamic-kb/{id}/approve` | Approve a candidate |
| `POST` | `/dynamic-kb/{id}/reject` | Reject a candidate/entry |
| `POST` | `/dynamic-kb/outcomes` | Report success/failure for an entry |

The `DiagnoseRequest`, `ProbeRequest`, `FeedbackRequest`, `VerifiedCaseRequest`
and dynamic-KB request models live in `ai-service/app/schemas.py`. Every string
and list field is length/count bounded; numeric fields are range-checked.

## 4. Configuration forwarding

The backend resolves the caller's effective AI settings and sends only
non-secret values:

```json
{
  "config": {
    "enabled": true,
    "dynamicInvestigationEnabled": true,
    "dynamicApplyEnabled": true,
    "dynamicKbEnabled": true,
    "highLevelReasoningEnabled": true,
    "highLevelModelReviewEnabled": false,
    "localModelEnabled": true,
    "localModel": "qwen2.5:3b-instruct",
    "localEmbeddingsEnabled": false,
    "casesEnabled": true,
    "maxCases": 250,
    "maxDynamicKbEntries": 200,
    "allowDynamicProbes": true,
    "allowModelReviewLowerConfidenceOnly": true
  },
  "tenant_id": "<server-derived tenant>"
}
```

- `config` is optional. Legacy requests that omit it keep the exact old body
  shape and the service uses environment defaults.
- `tenant_id` scopes the per-tenant case/dynamic-KB files.
- Secret-looking keys (`TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, `MONGODB`,
  `JWT`, `URL`, `KUBESPRAY`, `RKE2`, `PRIVATE`) are rejected by
  `runtime_config.sanitize`, even if they resemble an allowed key.
- The service caps forwarded config at 32 keys and numeric values at
  `0..100000`.

See [AI_CONFIGURATION.md](AI_CONFIGURATION.md) for the resolution order.

## 5. Request-scoped state

`app/runtime_config.py` stores the forwarded settings in a
`contextvars.ContextVar`, activated around each endpoint call. Accessors fall
back to the module-level environment values when no config is active. The
context is reset in a `finally` block, so nothing leaks between requests and
concurrent tenants cannot observe each other's settings.

Per-tenant learned stores:

- cases: `tenant-<safe>-<basename>` (configured by `CASES_PATH`)
- dynamic KB: `tenant-<safe>-<basename>` (configured by `DYNAMIC_KB_PATH`)

Without a tenant, the original shared path is used.

## 6. Failure behaviour

- Local model calls are best-effort. If Ollama is unavailable, the service falls
  back to deterministic retrieval; diagnosis remains available.
- `AI_TIMEOUT_MS` in the backend bounds each call. A timeout or connection error
  is surfaced to the caller as an AI-unavailable result; the pipeline does not
  crash.
- The backend clips evidence/command output before sending. The AI service also
  enforces `AI_MAX_REQUEST_BYTES` (default `1048576`) and returns `413` for a
  larger body.
- Unknown ids in `/feedback` and `/cases` are ignored rather than polluting the
  local stores.

## 7. Security notes

- CORS on the AI service is empty by default (`AI_CORS_ORIGINS`). It is a
  server-to-server service; no wildcard origin is allowed.
- The AI service stores sanitised cases only: signatures, context and commands,
  never stdout, credentials or secrets.
- Dynamic knowledge is executable only after approval and is re-validated
  against the command allow-list and destructive-command checks at approval and
  again at apply time.

## 8. Environment

Required for a full deployment: `AI_SERVICE_URL`, `AI_TIMEOUT_MS`,
`AI_ADMIN_TOKEN`, `LOCAL_MODEL_URL` (when using Ollama), `CASES_PATH`,
`DYNAMIC_KB_PATH`, `OUTCOMES_PATH`. Worker/model and store paths are
infrastructure values; tenant/platform toggles are resolved by the backend and
forwarded. See `.env.example`.

## 9. Tests

- `ai-service/tests/` — unit/module tests for diagnosis, retrieval, local model
  fallback, cases, dynamic KB, resource limits and request-scoped config.
- `backend/test/tenant-ai-forwarding.test.cts` — exact forwarding shape,
  tenant scoping, legacy body compatibility and secret rejection.
- `backend/test/ai-engine.test.cts`, `dynamic-ai.test.cts`,
  `dynamic-knowledge.test.cts` — backend AI integration behaviour.

## 10. Writing knowledge entries

Entries live in `ai-service/kb/v1/*.json` (one file per area, e.g. `monitoring.json` for Prometheus, Grafana and Redis) and are validated at load time by `app/kb_loader.py`.

- **Keywords are error signatures.** Copy the exact text the script or service prints (`promtool rejected the generated configuration`), not a description of it. Matching is case-insensitive substring matching.
- **Placeholders for values that change.** A keyword may contain `<n>` (digits), `<port>`, `<ip>`, `<path>` and `<word>` (`[a-z0-9_.@-]+`). Example: `lock db directory: open <path>: permission denied`. Keywords without a placeholder stay literal.
- **Tag the software.** Set `software` to the catalog id (`prometheus`, `grafana`, `redis`, ...). Software-tagged entries are only offered for that product, and win a near-tie (within 0.02) against a generic entry.
- **Use rare words in titles, causes and descriptions.** Ranking weights every word by how rare it is across the whole knowledge base, and this text counts too, not only keywords. Common words such as "install", "download" or "gateway" shift the ranking of unrelated entries. Run `npm run test:ai` (golden + challenge sets) after every change.
- **Evidence.** List read-only `evidence_commands` that show the cause (usually the service journal). An auto-apply needs the matched signature to appear in host evidence, not only in the failure text.
- **Pair with an investigator playbook** in `backend/src/services/failureInvestigator.ts` when the installer's last line does not name the cause, so the right log is collected.
