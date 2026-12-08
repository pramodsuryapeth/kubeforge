# Security

This document describes the security controls in the shipped code and the
operational steps they depend on. It is not a guarantee: review the deployment
against your own threat model before exposing it publicly.

## 1. Authentication and sessions

- Sessions are signed JWTs stored in the `kf_session` cookie.
- The cookie is `HttpOnly; SameSite=Strict; Path=/`. Set `COOKIE_SECURE=true`
  when served over HTTPS.
- `JWT_SECRET` is **required** and must be a unique random value of at least 32
  characters. Weak placeholders (`change-me`, `your-...`, `secret`, `jwt`,
  `token`, ...) are rejected when a session is signed or read, so sign-in fails
  until it is set correctly. The JWT key is not derived from the
  credential-encryption key: one key must not protect both sessions and vault
  values.
- Passwords are hashed with `scrypt` (random per-user salt) and compared in
  constant time.
- Login throttling allows at most 8 attempts per IP+email per 10 minutes; the
  global auth route limiter allows 60 requests/minute.
- Registration can be disabled with `ALLOW_REGISTRATION=false`.
- Google sign-in verifies the Google-issued ID token. A Google account can only
  link to an existing local account after that account's password is verified;
  email alone never auto-links. Workspace domain allow-listing is available via
  `GOOGLE_ALLOWED_HD`.

## 2. Tenant isolation

See [MULTI_TENANT_ARCHITECTURE.md](MULTI_TENANT_ARCHITECTURE.md). In short:

- The tenant is derived from the session, never trusted from the request.
- Supplied tenant ids are checked against the session; mismatches are `403`.
- Tenant-writable routes re-check membership in MongoDB.
- Projects and credentials are scoped to the owning user in every query.
- AI config and learned data are isolated per tenant.

## 3. Authorization (RBAC)

Roles: `viewer`, `operator`, `approver`, `reviewer`, `admin`.

- Read-only routes allow any authenticated known role.
- All non-GET API routes require `operator`+ (`readOnlySafeWrites`), with
  route-specific role checks where narrower/wider access is intended.
- Settings writes: `operator`+ for tenant overrides, `admin` only for platform
  defaults and mandatory restrictions.
- Knowledge review requires an explicitly configured reviewer
  (`KNOWLEDGE_ADMIN_EMAILS` / `KNOWLEDGE_REVIEWER_ROLES`) or `admin`. When no
  reviewer is configured, approvals are refused rather than open.
- Unknown roles fail closed. The UI role is advisory; the server re-checks every
  request.

## 4. Secrets and cryptography

- Vault credentials and install configs are encrypted with AES-256-GCM
  (`aes-256-gcm`) using a random 12-byte IV and an authentication tag.
- Envelope format records `keyId`, `algorithm` and `version` for rotation.
  Legacy blobs without a key id use `k1`.
- Install scripts use a separate OpenSSL-compatible AES-256-CBC path only where
  interoperability with the host script requires it.
- `CREDENTIAL_ENCRYPTION_KEY` is required (64 hex characters = 32 bytes).
  Losing it makes stored credentials permanently undecryptable.
- Key rotation is supported through `CREDENTIAL_ENCRYPTION_KEYS`,
  `CREDENTIAL_ACTIVE_KEY_ID` and the `keys:status` / `keys:rotate` scripts.
  Keep old keys in the ring until `staleValues=0`.
- Never commit `.env`. Required secrets: `CREDENTIAL_ENCRYPTION_KEY`,
  `JWT_SECRET`, and `AI_ADMIN_TOKEN` (backend ↔ AI service).
- Secret scan (gitleaks) and Trivy vulnerability scan run in CI.

## 5. Network and request hardening

- JSON bodies are capped at `2mb`; the AI service caps bodies at
  `AI_MAX_REQUEST_BYTES` (default 1 MiB) and returns `413`.
- Global security headers: `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `Cross-Origin-Resource-Policy: same-site`, restrictive `Permissions-Policy`,
  and HSTS when the request is HTTPS.
- CORS is disabled by default (`CORS_ORIGIN` unset). The UI is same-origin.
- Global write limiter: 120 mutations/minute per user/IP. Auth routes have their
  own limiter.
- HTTP request timeout is 120 s and header timeout 65 s; long SSE responses are
  not cut off.
- `x-powered-by` is disabled; `trust proxy` is enabled so rate limiting and
  HSTS see the real client/protocol behind nginx.
- SSE pipelines use a project lock so two conflicting actions cannot run at the
  same time.

## 6. Remote host security

- SSH host-key verification is configurable; pin fingerprints where possible
  (`sshHostKeyFingerprint`, `sshHostKeyPolicy`).
- WinRM uses HTTPS with certificate verification on by default. Pinning
  (`winrmCertFingerprint`) never disables normal verification; it adds an exact
  SHA-256 fingerprint check. Custom CAs are supported via `winrmCaPath`.
  `verifyTls=false` is an explicit opt-out for self-signed hosts.
- Generated scripts and commands are validated by the safety engine and the
  dynamic-AI allow-list before execution. Learned dynamic commands require human
  approval and are re-validated at apply time.
- The backend clips evidence and command output before sending it to the AI
  service. Cases store signatures/context/commands only, never stdout,
  credentials or secrets.
- The local model endpoint is infrastructure-only. `LOCAL_MODEL_URL` /
  `LOCAL_EMBEDDINGS_URL` are validated: only `http`/`https`, no embedded
  credentials, cloud instance-metadata endpoints blocked; tenant requests cannot
  inject a URL. Private-network model hosts remain supported.

## 7. Data handling

- AI infrastructure secrets (`AI_ADMIN_TOKEN`, `MONGODB_URI`, `JWT_SECRET`,
  credential keys, URLs, Kubespray/RKE2 values) are never part of tenant or
  platform AI settings and are never forwarded to the AI service.
- Tenant/platform AI overrides are validated against an allow-list. Secret-looking
  keys are dropped/rejected in both the backend and the Python service.
- Audit records are append-only and admin-readable.

## 8. Dependency and supply-chain checks

- `npm audit --audit-level=high` for backend and frontend.
- `pip-audit` for the AI service.
- gitleaks secret scan and Trivy HIGH/CRITICAL filesystem scan in CI.
- Dependabot grouping is configured in `.github/dependabot.yml`.
- The vendored WinRM client is checked in with its dependency tree pinned.

## 9. Operational checklist

1. Generate `CREDENTIAL_ENCRYPTION_KEY` and a separate `JWT_SECRET`.
2. Set `AI_ADMIN_TOKEN` to a random value shared by backend and AI service.
3. Serve over HTTPS and set `COOKIE_SECURE=true`.
4. Set `CORS_ORIGIN` only if a cross-origin browser client is genuinely needed.
5. Set `ALLOW_REGISTRATION=false` once accounts exist.
6. Assign roles server-side; do not expose admin to untrusted users.
7. Keep MongoDB, backend and AI service on a private network; publish only the
   web port.
8. Back up MongoDB and the AI service data volume; back up the key ring before
   rotating.
9. Run the pre-merge checks and dependency scans before deploying.

## 10. Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Contact the
maintainers privately with reproduction steps and the affected version. Do not
include live credentials or customer data in the report.

## 11. Known limits

- The rate limiter is in-process and assumes a single backend instance, matching
  the shipped compose deployment.
- There is no self-service tenant/user administration UI; membership and roles
  are managed through the database/admin tooling.
- Project records are owner-scoped; org-wide project sharing is not implemented.
