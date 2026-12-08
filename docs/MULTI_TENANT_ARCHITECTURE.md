# Multi-tenant architecture

KubeForge is a single deployment that serves multiple tenants. This document
describes where tenant identity comes from, what is isolated, and the deliberate
boundaries of the current implementation.

## 1. Tenant identity

- The tenant is derived from the authenticated session by
  `getTenantId(req)` in `backend/src/services/tenant.ts`.
- Precedence: `user.tenantId` → `user.organizationId` → `user.id`.
  The last fallback keeps existing single-user deployments working: each user
  acts as their own tenant.
- A `tenantId` in the request body, query string or a header is **never trusted**.
  `assertTenantScope(req, supplied)` rejects a mismatch with `403`.
- `requireTenantMembership(req, tenantId)` re-checks the tenant against the user
  record in MongoDB before tenant-writable operations. The requested tenant must
  already match the server-derived tenant. When the user id is queryable, a
  failed/absent database read currently falls back to token-derived membership;
  it does **not** use another tenant, but it is not a strict fail-closed DB check
  (see Known limits).

## 2. Isolation boundaries

| Resource | Isolation |
| --- | --- |
| AI settings (`TenantAiConfig`) | Per server-derived `tenantId`; unique index |
| Dynamic knowledge + cases | Forwarded `tenant_id`; Python stores per-tenant files |
| Projects and hosts | Existing ownership model: every query is scoped to `owner: req.user.id`, so another user's project is indistinguishable from a missing one |
| Credentials (Vault) | Owned per user; encrypted at rest |
| Knowledge review | Role/email allow-list plus membership checks |

Project records carry an optional `tenantId` field for future org-wide sharing,
but project access today is still owner-scoped. This is intentional and
backward compatible: a user in a tenant cannot see another user's project, and
adding org-wide project sharing would be a separate behavioural change.

## 3. Roles

Known roles, enforced server-side by `hasRole`/`requireRole`:

- `viewer` — read-only
- `operator` — write/install operations and tenant AI edits
- `approver` — operator capabilities plus approvals
- `reviewer` — knowledge review
- `admin` — everything, including platform AI defaults and mandatory restrictions

Safety properties:

- Unknown roles fail closed.
- `admin` always passes, but every route still checks the authenticated request;
  the UI role is advisory only.
- New accounts default to `viewer` with no explicit `tenantId`, so they resolve
  to their own user id as a tenant. Roles/tenant membership are assigned
  server-side (database/admin tooling), never accepted from a request.

## 4. AI configuration layers

`resolveAiConfig(tenantId)` applies, in order:

1. legacy `.env`/built-in defaults
2. platform defaults (`PlatformSettings.ai`)
3. tenant overrides (`TenantAiConfig.overrides`)
4. mandatory platform restrictions (`PlatformSettings.mandatoryRestrictions`)

Mandatory restrictions are applied last; for keys they contain they overwrite lower
layers, e.g. `enabled: false` disables a feature or `maxCases: 10` fixes the
effective cap. See [AI_CONFIGURATION.md](AI_CONFIGURATION.md) for keys, API and
sanitisation rules.

## 5. Request-scoped configuration in the AI service

The backend forwards `{ config, tenant_id }` with AI requests. The Python service
installs the config in a `contextvars.ContextVar` for the duration of the request
(`ai-service/app/runtime_config.py`). Concurrent requests from different tenants
therefore cannot read each other's settings.

When no request config is present (health checks, scripts, tests, self-hosted
mode) the service falls back to the legacy environment variables. This preserves
existing behavior without a second configuration system.

## 6. Tenant-scoped learned data

`cases.py` and `dynamic_kb.py` write to per-tenant files:

```text
tenant-<safe>-cases.json
tenant-<safe>-dynamic_kb.json
```

`safe` is the tenant id restricted to `[A-Za-z0-9_.-]` and truncated. The original
shared path is used only when no tenant is active. This prevents one tenant from
retrieving another tenant's learned fixes while keeping the single-tenant
deployment layout unchanged.

## 7. API surface

Tenant-sensitive routes:

- `GET/PUT/DELETE /api/settings/ai` — authenticated tenant only
- `PUT /api/settings/ai/platform` — `admin` only
- Knowledge routes — tenant-scoped calls to the AI service
- Project/host/credential routes — owner-scoped queries

Every write route re-checks authorization on the server; frontend hints
(`canEditTenant`, `canEditPlatform`) only control rendering.

## 8. Tests

- `backend/test/phase-a-tenant.test.cts` — resolver and sanitisation
- `backend/test/phase-a-tenant.integration.test.cts` — tenant setting
  isolation, reset, platform layer replacement, mandatory precedence, no secrets
- `backend/test/tenant-ai-forwarding.test.cts` — forwarding and tenant scoping
- `backend/test/middleware-rbac.test.cts`, `rbac-matrix.test.cts` — role matrix
- `backend/test/middleware-auth.test.cts`, `middleware-auth-session.test.cts` —
  session and tenant-scope checks
- `ai-service/tests/` — request-scoped config and per-tenant stores

## 9. Known limits

- Project sharing across users in the same tenant is not implemented; projects
  remain owner-scoped.
- Tenant management (creating tenants, moving users between tenants) is done
  through the database/admin tooling, not a self-service UI.
- The in-process rate limiter and AI config resolution assume a single backend
  instance, matching the shipped compose deployment.
- **DB verification on tenant-writable routes currently falls back to
  token-derived membership on MongoDB read errors; it does not fail closed.**
  The original production requirement says DB verification failures must not
  silently become authorization success; this remains a hardening gap.
