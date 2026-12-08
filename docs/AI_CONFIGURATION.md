# AI configuration

This document describes how KubeForge resolves, stores, exposes and forwards AI
settings. It reflects the current implementation; nothing here requires editing
`.env` or restarting the process to change an ordinary AI toggle.

## 1. Resolution order

`resolveAiConfig(tenantId)` in `backend/src/services/platformSettings.ts` builds
the effective settings from five layers. Later layers win:

1. **Built-in defaults / legacy `.env` fallback** (`envDefaults()`).
2. **Platform defaults** — `PlatformSettings.ai` (key `platform`).
3. **Tenant overrides** — `TenantAiConfig.overrides` for the server-derived
   `tenantId`.
4. **Mandatory platform restrictions** — `PlatformSettings.mandatoryRestrictions`.
   Applied last, so a platform owner can always disable a feature or override a
   tenant choice with a platform-enforced value.

The response also reports a per-key `source`
(`env` | `platform` | `tenant` | `mandatory`). The current `version` is the
tenant override document version.

Values are sanitized, not trusted:

- Boolean keys accept `true`/`false` (and the strings `"true"`/`"false"`).
  Explicit `false` is preserved.
- Numeric caps must be finite, are clamped to `0..100000`, and explicit `0` is
  preserved.
- `localModel` must be a non-empty string (max 120 chars).
- Keys that are not in the allow-list are dropped. Infrastructure/secret values
  are never part of this schema.

## 2. Configurable keys

Non-secret, per-tenant/platform keys (`AI_OVERRIDE_KEYS`):

| Key | Type | Meaning |
| --- | --- | --- |
| `enabled` | bool | Requested AI master switch. Currently checks extra-probe gating; it is not yet a guaranteed kill-switch for every diagnosis call. |
| `dynamicInvestigationEnabled` | bool | Permit model-written read-only probes. Built-in read-only evidence can still run. |
| `dynamicApplyEnabled` | bool | Reversible, allow-listed fixes (still safety-gated) |
| `dynamicKbEnabled` | bool | Approval-gated learned knowledge |
| `highLevelReasoningEnabled` | bool | Hypothesis ranking + one extra read-only probe |
| `highLevelModelReviewEnabled` | bool | Model may only re-rank retrieved hypotheses / lower confidence |
| `localModelEnabled` | bool | Use the local Ollama-compatible model |
| `localModel` | string | Local model name |
| `localEmbeddingsEnabled` | bool | Semantic reranking / embeddings |
| `casesEnabled` | bool | Local verified-case learning |
| `maxCases` | number | Per-tenant case-store cap |
| `maxDynamicKbEntries` | number | Per-tenant dynamic-KB cap |
| `allowDynamicProbes` | bool | Permit model-suggested extra read-only probes; read-only fallback probes can still run |
| `allowModelReviewLowerConfidenceOnly` | bool | Safety-invariant key; model review can only prefer retrieved hypotheses / lower confidence, never write commands. It is accepted/stored, but there is no runtime switch that grants extra authority. |

Everything else stays in `.env` / a secret manager: `AI_SERVICE_URL`,
`AI_ADMIN_TOKEN`, `AI_TIMEOUT_MS`, `MONGODB_URI`, `JWT_SECRET`,
`CREDENTIAL_ENCRYPTION_KEY`, `LOCAL_MODEL_URL`, `CASES_PATH`,
`DYNAMIC_KB_PATH`, `OUTCOMES_PATH`, `KUBESPRAY_*`, `RKE2_*`, `KF_*`, and other
infrastructure/security values. Security allow-lists and safety thresholds
(`MIN_AUTO_CONFIDENCE`, probe/fix length limits, read-only command lists) are not
user-tunable by design.

## 3. Storage

MongoDB models:

- `PlatformSettings` (`key: 'platform'`)
  - `ai`: platform default layer
  - `mandatoryRestrictions`: owner-only restrictions
- `TenantAiConfig`
  - `tenantId` (unique, server-derived)
  - `overrides`: tenant layer
  - `version`: incremented on every write
  - `updatedBy`: session user id/email

No secrets are stored in either collection.

## 4. HTTP API

All routes require an authenticated session. Every write route re-derives the
tenant on the server and re-checks the role; a client-supplied `tenantId` is only
accepted when it matches the authenticated tenant.

| Method | Path | Role | Behaviour |
| --- | --- | --- | --- |
| `GET` | `/api/settings/ai` | any known role | Effective `ai`, `source`, `version`, raw layers, `envKeys`, `canEditTenant`, `canEditPlatform` |
| `PUT` | `/api/settings/ai` | `operator`+ | Replace the tenant override layer (`body.ai` or the body itself); omitted keys re-inherit |
| `DELETE` | `/api/settings/ai` | `operator`+ | Clear all tenant overrides |
| `PUT` | `/api/settings/ai/platform` | `admin` | Replace `defaults` (`$unset` keys that are absent); replace `mandatoryRestrictions` |

Responses use `settingsView()`: the resolved config is returned as `ai` (the
legacy field name); the internal `config` key is not exposed. All write routes
return the caller's freshly resolved view so the UI can refresh immediately.

## 5. Runtime forwarding (backend → Python)

`backend/src/services/aiClient.ts` resolves settings for the request tenant and
forwards only non-secret values:

```json
{ "config": { "...": "effective AI settings" }, "tenant_id": "<tenant>" }
```

- `diagnose` and `suggestProbes` send the resolved config on every call.
- Dynamic-KB and case routes send the scoped config too.
- Legacy calls made without a tenant keep the exact old, config-free request
  shape; the Python service falls back to environment variables.
- Secret-looking keys are never forwarded, and the Python service rejects them
  defensively.

## 6. Python request scope

`ai-service/app/runtime_config.py` installs a `ContextVar` per request. Accessors
(`value`, `tenant_id`, `public_status`) read the request snapshot when present
and the legacy environment globals otherwise. This keeps self-hosted and test
behaviour unchanged while preventing concurrent tenants from observing each
other's settings.

Per-tenant learned data is isolated by filename:

- cases: `tenant-<safe>-<basename>` under the configured cases directory
- dynamic KB: `tenant-<safe>-<basename>` under the configured dynamic-KB directory

`safe` is the tenant id reduced to `[A-Za-z0-9_.-]` and truncated. Without a
tenant, the original shared path is used.

## 7. Settings UI

`frontend/src/pages/Settings.tsx` (also reachable from the app shell) shows:

- a **Tenant** tab (operator+) and **Platform** tab (admin)
- per-key source badges (`mandatory`, `tenant`, `platform`, `env`, `default`)
- tri-state editors: **Inherit** (key omitted) / **On** / **Off**
- numeric cap editors and reset actions

Saving the tenant tab replaces the whole tenant override layer; saving the
platform tab replaces the whole platform layer and the whole
`mandatoryRestrictions` object. Because omitted keys are removed, "Inherit" is a
real reset rather than a hidden stale value.

## 8. Tests

Covered by backend tests:

- `backend/test/phase-a-tenant.test.cts` — resolver precedence, explicit
  false/zero, sanitisation.
- `backend/test/phase-a-tenant.integration.test.cts` — tenant reset, platform
  replace/`$unset`, mandatory wins, no secret leakage, response shape (`ai`).
- `backend/test/tenant-ai-forwarding.test.cts` — forwarding shape, legacy
  config-free payload, secret rejection.
- `backend/test/security-limits.test.cts` — auth/write rate limits and headers.

Python:

- `ai-service/tests/test_resource_limits.py` — config sanitizer caps, request
  body limit, Pydantic field/list caps.
- `ai-service/tests/test_runtime_config.py` (and related) — request-scoped
  resolution and env fallback.

## 9. Known limits

- Only the keys in section 2 are exposed. There is no external LLM provider
  configuration, vector database, token/temperature/top-p tuning, retry/batch
  tuning or per-tenant metering yet.
- `version` tracks tenant overrides only; platform-layer changes are reflected in
  the next read (there is no cross-process cache to invalidate).
- Learned stores are file-backed per tenant; they are not a database and do not
  provide cross-instance coordination.
