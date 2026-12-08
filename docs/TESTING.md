# Testing

This document lists the test commands, what they cover and the exact gates used
before merging. All commands below are safe to run locally; none push or deploy.

## 1. Required gates

### Backend (`backend/`)

```bash
npm run check                 # full source tsc, strict, must be 0 errors
npm run check:test-syntax     # test tree tsc
npm run test:unit             # node:test unit/module tests
npm run test:integration:ci   # CI-safe integration (in-memory DB / fake servers)
npm run test:coverage         # c8 --all with global + per-file floors
npm audit --audit-level=high  # fails on high/critical advisories
```

`npm run test:ci` runs `check:test-syntax + test:unit + test:integration:ci`.

### Frontend (`frontend/`)

```bash
npm run check                 # full source tsc, strict, must be 0 errors
npm run check:test-syntax     # test tree tsc
npm run test:unit             # node:test module tests
npm run test:coverage         # Node coverage floors (95% lines/functions/branches)
npm run build                 # production Vite build
npm audit --audit-level=high
```

`npm run test:ci` runs `check:test-syntax + test:unit + build`.

> `npm run build` does not type-check. `npm run check` is the real strict
> TypeScript gate.

### AI service (`ai-service/`)

```bash
.venv/bin/python -m unittest discover -s tests -t .   # full unit/module suite
bash scripts/coverage.sh                              # coverage gate
pip-audit -r requirements.txt -r requirements-dev.txt
python scripts/evaluate_golden_set.py                 # golden-set floor
python scripts/evaluate_challenge_set.py              # held-out safety/regression floor
python scripts/benchmark_latency.py --iterations 5 --warmup 1
```

CI uses Python 3.13 and installs `requirements-dev.txt`.

## 2. What the suites cover

### Backend

- **Auth/session**: registration, login throttling, scrypt hashing, JWT
  validation, cookie flags, weak-secret rejection
  (`e2e-auth.cts`, `e2e-google-auth.cts`, `auth-jwt.test.cts`,
  `middleware-auth*.test.cts`).
- **RBAC**: role matrix, admin-only routes, viewer read-only enforcement
  (`middleware-rbac.test.cts`, `rbac-matrix.test.cts`).
- **Tenant isolation and AI config**: resolver precedence, explicit
  false/zero, sanitisation, tenant reset, platform-layer replacement, mandatory
  restrictions, no secret leakage, response shape (`phase-a-tenant*.test.cts`).
- **AI forwarding**: exact payload shape, tenant scoping, legacy config-free
  body, secret rejection (`tenant-ai-forwarding.test.cts`).
- **Security/resource limits**: auth and write rate limiting, security headers,
  body caps (`security-limits.test.cts`).
- **Pipeline/install**: project lifecycle, Kerberos steps, install/uninstall,
  port conflicts, SSE streams and project locks (`e2e-*.cts`,
  `pipeline-lock.test.cts`, `port-holders.test.cts`).
- **Crypto/keys**: AES-256-GCM envelope, legacy interop, key rotation
  (`install-crypto.test.cts`, `key-management.test.cts`).
- **Safety/repair**: evidence/remediation/validation engines, safety policy,
  repair harness, dynamic-AI allow-list (`*-engine.test.cts`,
  `repair-harness.test.mts`, `harness-resilience.test.cts`).

### Frontend

- Type/option module tests for provisioning methods and CNI choices
  (`frontend/test/*.test.mts`), plus the production build.
- Strict TypeScript (`npm run check`) covers the whole `src` tree.

### AI service

- Diagnosis/retrieval, knowledge base, local-model fallback, reasoning, cases,
  dynamic KB, outcomes, request-scoped runtime config, resource limits and
  schema caps (`ai-service/tests/`).

## 3. Current verified results

At the time of writing (local, no push/deploy):

- Backend `npm run check`: 0 errors.
- Backend `npm run check:test-syntax`: 0 errors.
- Backend `npm run test:unit`: 138 passed.
- Backend `npm run test:integration:ci`: passed.
- Backend `npm run test:coverage`: all floors met.
- Backend `npm audit --audit-level=high`: no high/critical (4 moderate,
  dev-only `c8`/`glob`/`minimatch` chain).
- Frontend `npm run check`: 0 errors.
- Frontend `npm run test:ci` and `npm run build`: passed (2216 modules).
- Frontend `npm audit`: 0 vulnerabilities.
- AI service: 104 tests passed.

These numbers are a snapshot; re-run the commands for the current tree.

## 4. CI (pre-merge)

`.github/workflows/pre-merge.yml` runs:

- backend: test syntax, coverage, integration, npm audit;
- frontend: test syntax, coverage, production build, npm audit;
- AI service: pip-audit, coverage, golden set, challenge set, latency
  benchmark;
- gitleaks secret scan and Trivy HIGH/CRITICAL filesystem scan;
- Docker builds for backend, frontend and AI service (no push);
- a single `CI green` required status check.

## 5. Live/integration tests excluded from CI

These need real infrastructure and are run manually:

```bash
cd backend
npm run test:install       # real hosts / install flow
npm run test:windows       # real WinRM host
npm run test:live:ai       # real AI service
npm run test:live:sandbox  # Docker/VM sandbox
```

They require real MongoDB, SSH/WinRM hosts, `pwsh`, Docker/VM infrastructure,
`AI_SERVICE_URL`, `AI_ADMIN_TOKEN`, `CREDENTIAL_ENCRYPTION_KEY`, `JWT_SECRET`,
`MONGODB_URI` and, for Kerberos, `PUBLIC_BASE_URL`.

## 6. Coverage policy

- Backend uses c8 `--all`, so unloaded `src/**` counts as 0. Global and
  per-directory/file floors are enforced by
  `backend/scripts/check-coverage-floors.mts`. Thresholds are not lowered to make
  a change pass.
- Frontend tests use Node `--test-coverage-*`; `test/**` is excluded. Coverage is
  meaningful only for modules the tests import.
- AI service coverage is enforced by `ai-service/scripts/coverage.sh`.

## 7. Adding tests

- Backend: add `test/<name>.test.cts` (or `.test.mts`) and keep it CI-safe
  (in-memory MongoDB, fake servers, injected transports). Do not weaken or skip
  existing tests.
- Frontend: add `test/<name>.test.mts` for pure modules; UI changes should still
  pass `npm run check` and `npm run build`.
- AI service: add `tests/test_<name>.py` using `unittest`, with no external
  services. Use `runtime_config` helpers for tenant-scoped behaviour.
- Tenant/AI changes must cover: explicit false/zero, env fallback, tenant
  isolation, platform/mandatory precedence and no secret leakage.

## 8. Interpreting failures

- `npm run check` failures are real type errors; fix the types rather than
  disabling strictness or adding suppressions.
- Coverage-floor failures mean code was added without tests (or branches were
  not exercised).
- `npm audit --audit-level=high` fails only on high/critical; moderate dev-only
  findings are reported but do not fail the gate.
- A Vercel boot failure is not a test failure; see
  [DEPLOYMENT.md](DEPLOYMENT.md#6-vercel-services).
