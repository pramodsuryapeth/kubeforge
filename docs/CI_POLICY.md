# CI and merge policy

## Required status check

The workflow `.github/workflows/pre-merge.yml` produces a single aggregate job named
**`CI green`**. It depends on every other job (backend tests/typecheck, frontend
tests/typecheck/build, AI-service tests, gitleaks, Trivy, and all three Docker builds)
and fails unless each required job succeeded.

Configure the repository so this check is mandatory before merge:

1. Go to **Settings → Branches → Branch protection rules** (or **Rulesets**) for `main`.
2. Enable **Require a pull request before merging** and require at least one approval.
3. Enable **Require status checks to pass before merging**.
4. Search for and select **`CI green`** as a required check.
5. Enable **Require branches to be up to date before merging**.
6. Optionally enable **Require signed commits** and **Block force pushes**.

Until this setting is applied in GitHub, the workflow reports the status but cannot
by itself block a merge. This file records the intended policy so it can be applied
consistently and reviewed alongside code changes.

## Dependency updates

- `.github/dependabot.yml` groups minor and patch updates into one PR per ecosystem.
- Major updates are ignored: they require a deliberate migration with a passing CI
  run (recent major bumps of TypeScript and Tailwind broke the build).
- Updating a lockfile without passing `CI green` is not acceptable; do not merge
  red Dependabot PRs with "override" commits.

## Local pre-merge check

```bash
cd backend && npm run check && npm run test:ci
cd frontend && npm run check && npm run test:ci
cd ai-service && bash scripts/coverage.sh
```

## Typecheck status

`npm run check` (`tsc -p tsconfig.json`, strict) is **required** in CI for both
backend and frontend and currently passes with **zero errors**. No `any`
suppressions (`as any`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`),
no weakened `tsconfig`, and no lowered coverage thresholds.

Required gates are:
`npm run check`, `check:test-syntax`, `npm run test:coverage`,
`npm run test:integration:ci`, `npm run test:ci`, `npm audit --audit-level=high`
(backend + frontend), `npm run build` (frontend), Python `coverage.sh`,
golden/challenge evals, `pip-audit`, gitleaks, Trivy, and Docker builds.
