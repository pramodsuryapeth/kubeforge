/**
 * Phase A integration: real MongoDB (mongodb-memory-server). Two users/tenants.
 * No mocks for the model layer. Verifies resolution, isolation, legacy sessions, ownership.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'x'.repeat(48);
process.env.DYNAMIC_APPLY_ENABLED = 'true';
process.env.MAX_CASES = '250';

let ms;
let User, Project, PlatformSettings, TenantAiConfig, findOwned, resolveAiConfig, getTenantId, assertTenantScope, requireTenantMembership, readSession, signSession, hasRole;

test.before(async () => {
  ms = await MongoMemoryServer.create();
  await mongoose.connect(ms.getUri(), { dbName: 'kubeforge-test' });
  ({ default: User } = await import('../src/models/User.ts'));
  ({ default: Project } = await import('../src/models/Project.ts'));
  ({ default: PlatformSettings } = await import('../src/models/PlatformSettings.ts'));
  ({ default: TenantAiConfig } = await import('../src/models/TenantAiConfig.ts'));
  ({ findOwned } = await import('../src/services/projectAccess.ts'));
  ({ resolveAiConfig } = await import('../src/services/platformSettings.ts'));
  ({ getTenantId, assertTenantScope, requireTenantMembership } = await import('../src/services/tenant.ts'));
  ({ readSession, signSession, hasRole } = await import('../src/services/authService.ts'));
  ({ hasRole } = await import('../src/middleware/auth.ts'));
});

test.after(async () => { await mongoose.disconnect(); await ms.stop(); });

// ---------- backward compatibility: existing JWT sessions without tenantId ----------
test('existing JWT without tenantId still authenticates; role defaults preserved', async () => {
  const u = await User.create({ name: 'Legacy', email: 'legacy@x.com', passwordHash: 'h' });
  // legacy token: NO tenantId field, NO role
  const legacyToken = jwt.sign({ sub: String(u._id), name: u.name, email: u.email }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const req = { headers: { cookie: `kf_session=${encodeURIComponent(legacyToken)}` } };
  const session = readSession(req);
  assert.ok(session, 'legacy session verifies');
  assert.equal(session.id, String(u._id));
  assert.equal(session.tenantId ?? null, null);
  assert.equal(session.role, 'viewer'); // default unchanged

  // tenant resolution falls back to user id (no cross-user assignment)
  assert.equal(getTenantId({ user: session }), String(u._id));

  // role defaults do not grant admin; unknown roles fail closed
  assert.equal(hasRole(session, ['operator']), false);
  assert.equal(hasRole(session, ['admin']), false);
  assert.equal(hasRole({ role: 'mystery', id: 'x' }, ['viewer']), false);

  // signed session for a user WITH tenantId + explicit role round-trips
  const t = await User.create({ name: 'T', email: 't@x.com', tenantId: 'tenantA', role: 'operator' });
  const tok = signSession(t);
  const s = readSession({ headers: { cookie: `kf_session=${encodeURIComponent(tok)}` } });
  assert.equal(s.tenantId, 'tenantA');
  assert.equal(s.role, 'operator');
  assert.equal(hasRole(s, ['operator']), true);
  assert.equal(hasRole(s, ['admin']), false);
});

// ---------- Project.owner unchanged ----------
test('Project.owner ownership + tenantId fallback unchanged', async () => {
  const owner = await User.create({ name: 'O', email: 'o@x.com' });
  const other = await User.create({ name: 'X', email: 'x@x.com' });
  const proj = await Project.create({ owner: owner._id, name: 'p', provisioningMethod: 'RKE2', cni: 'Calico', vms: [] });
  // project gets no forced tenantId; owner still required; tenantId falls back
  assert.equal(String(proj.owner), String(owner._id));
  assert.equal(proj.tenantId, null);
  const found = await findOwned(String(proj._id), String(owner._id));
  assert.ok(found);
  assert.equal(await findOwned(String(proj._id), String(other._id)), null); // other user can't see it
  // per-user tenant fallback for owner
  assert.equal(getTenantId({ user: { id: String(owner._id) } }), String(owner._id));
});

// ---------- two tenants; independent config; complete priority; false/0 ----------
test('two tenants; complete priority; explicit false/0; no cross-tenant', async () => {
  await PlatformSettings.create({ key: 'platform', ai: { dynamicApplyEnabled: true, maxCases: 250, localModel: 'platform-model', highLevelReasoningEnabled: true }, mandatoryRestrictions: {} });
  const a = await User.create({ name: 'A', email: 'a@x.com', tenantId: 'tenantA' });
  const b = await User.create({ name: 'B', email: 'b@x.com', tenantId: 'tenantB' });

  // Tenant A overrides; Tenant B separate
  await TenantAiConfig.create({ tenantId: 'tenantA', overrides: { dynamicApplyEnabled: false, maxCases: 0, localModel: 'modelA', highLevelReasoningEnabled: false }, version: 1 });
  await TenantAiConfig.create({ tenantId: 'tenantB', overrides: { maxCases: 999, localModel: 'modelB' }, version: 1 });

  const A = await resolveAiConfig('tenantA');
  const B = await resolveAiConfig('tenantB');

  // explicit false + 0
  assert.equal(A.config.dynamicApplyEnabled, false);
  assert.equal(A.config.maxCases, 0);
  assert.equal(A.config.highLevelReasoningEnabled, false);
  assert.equal(A.source.dynamicApplyEnabled, 'tenant');
  assert.equal(A.config.localModel, 'modelA');
  // tenant B independent; platform defaults when not overridden
  assert.equal(B.config.dynamicApplyEnabled, true);
  assert.equal(B.config.maxCases, 999);
  assert.equal(B.config.localModel, 'modelB');
  assert.equal(B.source.localModel, 'tenant');
  // platform default when tenant doesn't override
  assert.equal(B.config.highLevelReasoningEnabled, true);
  assert.equal(B.source.highLevelReasoningEnabled, 'platform');
  // platform schema default applies (maxDynamicKbEntries=200); platform recorded source
  assert.equal(A.config.maxDynamicKbEntries, 200);
  assert.equal(A.source.maxDynamicKbEntries, 'platform');
  assert.equal(A.config.allowDynamicProbes, true);
  // cross-tenant: A cannot affect B
  assert.notEqual(A.config.localModel, B.config.localModel);

  // membership: A cannot access B
  await assert.rejects(() => requireTenantMembership({ user: { id: String(a._id), tenantId: 'tenantA' } }, 'tenantB'), /Cross-tenant/);
  await assert.doesNotReject(() => requireTenantMembership({ user: { id: String(a._id), tenantId: 'tenantA' } }, 'tenantA'));
  // spoofed frontend tenantId rejected
  assert.throws(() => assertTenantScope({ user: { id: String(a._id), tenantId: 'tenantA' } }, 'tenantB'), /Cross-tenant/);
  assert.equal(getTenantId({ user: { id: String(a._id), tenantId: 'tenantA' }, body: { tenantId: 'tenantB' }, query: { tenantId: 'tenantB' } }), 'tenantA');

  // mandatory platform restrictions win over tenant
  await PlatformSettings.updateOne({ key: 'platform' }, { $set: { mandatoryRestrictions: { dynamicApplyEnabled: false, maxCases: 10 } } });
  const A2 = await resolveAiConfig('tenantA');
  assert.equal(A2.config.dynamicApplyEnabled, false);
  assert.equal(A2.config.maxCases, 10);
  assert.equal(A2.source.dynamicApplyEnabled, 'mandatory');
  assert.equal(A2.source.maxCases, 'mandatory');
  const B2 = await resolveAiConfig('tenantB'); // B still can't be read by A; B unaffected by A's tenant
  assert.equal(B2.config.localModel, 'modelB');

  // missing/invalid tenantId
  assert.throws(() => getTenantId({ user: {} }), /tenant/i);
  await assert.rejects(() => requireTenantMembership({ user: { id: String(a._id), tenantId: 'tenantA' } }, ''), /Cross-tenant/);
  // invalid tenant simply has no tenant doc -> defaults; never reads another tenant's
  const none = await resolveAiConfig('no-such-tenant');
  assert.notEqual(none.config.localModel, 'modelA');
  assert.notEqual(none.config.localModel, 'modelB');

  // no infrastructure secrets persisted in TenantAiConfig
  const doc = await TenantAiConfig.findOne({ tenantId: 'tenantA' }).lean();
  const flat = JSON.stringify(doc);
  for (const secret of ['JWT_SECRET', 'CREDENTIAL_ENCRYPTION_KEY', 'AI_ADMIN_TOKEN', 'MONGODB_URI', 'passwordHash', 'secret']) assert.equal(flat.includes(secret), false, `no ${secret}`);

  // duplicate-prevention uniqueness on tenantId
  await assert.rejects(() => TenantAiConfig.create({ tenantId: 'tenantA', overrides: {} }), /E11000|duplicate/i);
});

// ---------- no cross-tenant leakage across concurrent requests ----------
test('concurrent requests across tenants are isolated', async () => {
  await PlatformSettings.updateOne({ key: 'platform' }, { $set: { mandatoryRestrictions: {} } });
  const results = await Promise.all(['tenantA', 'tenantB'].map(async (t) => {
    const r = await resolveAiConfig(t);
    return { tenant: r.tenantId, model: r.config.localModel };
  }));
  const a = results.find((r) => r.tenant === 'tenantA');
  const b = results.find((r) => r.tenant === 'tenantB');
  assert.equal(a.model, 'modelA');
  assert.equal(b.model, 'modelB');
  assert.notEqual(a.model, b.model);
});

// ---------- settings API auth + no secrets + model toJSON ----------
test('settings API enforces auth/tenant; no secrets; model toJSON', async () => {
  const express = (await import('express')).default;
  const settingsRouter = (await import('../src/routes/settings.ts')).default;
  const { readOnlySafeWrites } = await import('../src/middleware/audit.ts');
  const { requireRole, requireAuth } = await import('../src/middleware/auth.ts');

  const a = await User.create({ name: 'A', email: 'iso-a@x.com', tenantId: 'isoA', role: 'operator' });
  const b = await User.create({ name: 'B', email: 'iso-b@x.com', tenantId: 'isoB', role: 'operator' });
  await TenantAiConfig.create({ tenantId: 'isoA', overrides: { localModel: 'modelA' } });

  const app = express(); app.use(express.json());
  // real signed session cookie -> requireAuth verifies it
  const cookie = `kf_session=${encodeURIComponent(signSession(a))}`;
  app.use('/api', requireAuth, readOnlySafeWrites(['operator','approver','reviewer','admin'], requireRole));
  app.use('/api/settings', settingsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    // GET effective; spoofed tenantId rejected
    let res = await fetch(`${base}/api/settings/ai`, { headers: { 'content-type': 'application/json', cookie } });
    assert.equal(res.status, 200); const got = await res.json();
    assert.equal(got.tenantId, 'isoA'); assert.equal(got.ai.localModel, 'modelA');
    assert.equal(JSON.stringify(got).includes('AI_ADMIN_TOKEN'), false); assert.equal(JSON.stringify(got).includes('JWT_SECRET'), false);
    res = await fetch(`${base}/api/settings/ai?tenantId=isoB`, { headers: { cookie } });
    assert.equal(res.status, 403); // cannot read another tenant
    // PUT writes own tenant only; infra secrets in body are ignored
    res = await fetch(`${base}/api/settings/ai`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ maxCases: 0, dynamicApplyEnabled: false, JWT_SECRET: 'evil', AI_ADMIN_TOKEN: 'evil' }) });
    assert.equal(res.status, 200); const put = await res.json(); assert.equal(put.tenantId, 'isoA'); assert.equal(put.ai.maxCases, 0); assert.equal(put.ai.dynamicApplyEnabled, false);
    assert.equal(JSON.stringify(put).includes('evil'), false); assert.equal(JSON.stringify(put).includes('JWT_SECRET'), false); assert.equal(JSON.stringify(put).includes('AI_ADMIN_TOKEN'), false);
    // spoofed frontend tenantId on write is rejected
    res = await fetch(`${base}/api/settings/ai`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ maxCases: 5, tenantId: 'isoB' }) });
    assert.equal(res.status, 403);
    const bDoc = await TenantAiConfig.findOne({ tenantId: 'isoB' }).lean(); assert.equal(bDoc, null); // B untouched
    // platform-only admin endpoint: operator (non-admin) cannot modify platform
    res = await fetch(`${base}/api/settings/ai/platform`, { method: 'PUT', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ mandatoryRestrictions: {} }) });
    assert.equal(res.status, 403);
  } finally { server.close(); }

  // model toJSON drops internal fields / has no secrets
  const tDoc = await TenantAiConfig.findOne({ tenantId: 'isoA' }); const tj = tDoc.toJSON();
  assert.equal('__v' in tj, false); assert.equal(JSON.stringify(tj).includes('JWT_SECRET'), false);
  const uDoc = await User.findById(a._id); const uj = uDoc.toJSON(); assert.equal('passwordHash' in uj, false);
});

// ---------- settings UI layers: overrides vs platform vs mandatory + reset ----------
test('settings detail exposes layers; tenant reset and admin platform replace work', async () => {
  const express = (await import('express')).default;
  const settingsRouter = (await import('../src/routes/settings.ts')).default;
  const { requireAuth } = await import('../src/middleware/auth.ts');

  const admin = await User.create({ name: 'Admin', email: 'settings-admin@x.com', tenantId: 'settingsTenant', role: 'admin', platformRole: 'platform_owner' });
  await TenantAiConfig.create({ tenantId: 'settingsTenant', overrides: { localModel: 'tenant-model', maxCases: 3 }, version: 1 });

  const app = express(); app.use(express.json());
  const cookie = `kf_session=${encodeURIComponent(signSession(admin))}`;
  app.use('/api', requireAuth);
  app.use('/api/settings', settingsRouter);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'content-type': 'application/json', cookie };

    let res = await fetch(`${base}/api/settings/ai`, { headers });
    assert.equal(res.status, 200);
    const got = await res.json();
    assert.equal(got.ai.localModel, 'tenant-model');
    assert.equal(got.source.localModel, 'tenant');
    assert.equal(got.tenantOverrides.localModel, 'tenant-model');
    assert.equal(got.platformDefaults.localModel, 'platform-model');
    assert.equal(got.canEditTenant, true);
    assert.equal(got.canEditPlatform, true);
    assert.equal(JSON.stringify(got).includes('AI_ADMIN_TOKEN'), false);

    // Reset clears only this tenant's overrides -> inherits platform again.
    res = await fetch(`${base}/api/settings/ai`, { method: 'DELETE', headers });
    assert.equal(res.status, 200);
    const reset = await res.json();
    assert.deepEqual(reset.tenantOverrides, {});
    assert.equal(reset.ai.localModel, 'platform-model');
    assert.equal(reset.source.localModel, 'platform');
    const persisted = await TenantAiConfig.findOne({ tenantId: 'settingsTenant' }).lean();
    assert.deepEqual(persisted.overrides, {});

    // Admin platform replace: absent keys fall back, mandatory restrictions win last.
    res = await fetch(`${base}/api/settings/ai/platform`, {
      method: 'PUT', headers,
      body: JSON.stringify({ defaults: { maxCases: 77 }, mandatoryRestrictions: { maxDynamicKbEntries: 9 } }),
    });
    assert.equal(res.status, 200);
    const platform = await res.json();
    assert.equal(platform.platformDefaults.maxCases, 77);
    assert.equal(platform.platformDefaults.localModel, undefined, 'absent platform default inherits env again');
    assert.equal(platform.ai.maxCases, 77);
    assert.equal(platform.ai.maxDynamicKbEntries, 9);
    assert.equal(platform.source.maxDynamicKbEntries, 'mandatory');

    // The replace is persisted and visible on a fresh GET.
    res = await fetch(`${base}/api/settings/ai`, { headers });
    const fresh = await res.json();
    assert.equal(fresh.platformDefaults.maxCases, 77);
    assert.equal(fresh.platformDefaults.localModel, undefined);
  } finally { server.close(); }
});
