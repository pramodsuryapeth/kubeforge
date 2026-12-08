/**
 * Phase A: tenant architecture + centralized resolveAiConfig + isolation.
 * Run with --experimental-test-module-mocks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const url = (rel) => pathToFileURL(path.join(root, rel)).href;

// In-memory models; mock BEFORE requiring the service under test.
const platformDocs = { platform: { key: 'platform', ai: { dynamicApplyEnabled: true, maxCases: 250 }, mandatoryRestrictions: {} } };
const tenantDocs = {}; // tenantId -> { tenantId, overrides, version }

mock.module(url('src/models/PlatformSettings.ts'), { defaultExport: {
  findOne: async () => ({ lean: async () => platformDocs.platform }),
  findOneAndUpdate: async (_f, update) => { Object.assign(platformDocs.platform, update.$set); return platformDocs.platform; },
} });
mock.module(url('src/models/TenantAiConfig.ts'), { defaultExport: {
  findOne: async (q) => ({ lean: async () => tenantDocs[q.tenantId] || null }),
  findOneAndUpdate: async (filter, update) => {
    const cur = tenantDocs[filter.tenantId] || { tenantId: filter.tenantId, overrides: {}, version: 0 };
    cur.overrides = update.$set.overrides; cur.version += (update.$inc?.version || 1); cur.updatedBy = update.$set.updatedBy;
    tenantDocs[filter.tenantId] = cur; return cur;
  },
} });
mock.module(url('src/models/User.ts'), { defaultExport: { findById: async () => null } });

const { sanitizeOverrides, resolveAiConfig } = require('../src/services/platformSettings.ts');
const { getTenantId, assertTenantScope } = require('../src/services/tenant.ts');

// ---- pure helpers ----
test('sanitizeOverrides preserves explicit false and 0; rejects invalid + secrets', () => {
  const out = sanitizeOverrides({ dynamicApplyEnabled: false, dynamicInvestigationEnabled: 'false', maxCases: 0, maxDynamicKbEntries: '0', highLevelReasoningEnabled: false, localModel: '  x  ', AI_ADMIN_TOKEN: 'evil', JWT_SECRET: 'evil', maxCasesBad: 5, enabled: 'nope' });
  assert.equal(out.dynamicApplyEnabled, false);
  assert.equal(out.dynamicInvestigationEnabled, false);
  assert.equal(out.maxCases, 0);
  assert.equal(out.maxDynamicKbEntries, 0);
  assert.equal(out.highLevelReasoningEnabled, false);
  assert.equal(out.localModel, 'x');
  assert.equal('AI_ADMIN_TOKEN' in out, false);
  assert.equal('JWT_SECRET' in out, false);
  assert.equal('enabled' in out, false); // invalid 'nope' -> fallback, not false
});

test('getTenantId is server-derived; spoofed frontend tenantId is rejected', () => {
  assert.equal(getTenantId({ user: { id: 'u1' } }), 'u1');
  assert.equal(getTenantId({ user: { id: 'u1', tenantId: 't1' } }), 't1');
  assert.equal(getTenantId({ user: { id: 'u1', tenantId: 't1' }, body: { tenantId: 't2' } }), 't1');
  assert.throws(() => assertTenantScope({ user: { id: 'u1', tenantId: 't1' } }, 't2'), /Cross-tenant/);
  assert.doesNotThrow(() => assertTenantScope({ user: { id: 'u1', tenantId: 't1' } }, 't1'));
});

// ---- resolveAiConfig with mocked Mongo ----
test('explicit false/0 + no cross-tenant data leakage', async () => {
  // pure: explicit false + 0 preserved; secrets rejected
  assert.deepEqual(sanitizeOverrides({ dynamicApplyEnabled: false, maxCases: 0, maxDynamicKbEntries: '0', highLevelReasoningEnabled: false, JWT_SECRET: 'evil', AI_ADMIN_TOKEN: 'evil' }), { dynamicApplyEnabled: false, maxCases: 0, maxDynamicKbEntries: 0, highLevelReasoningEnabled: false });

  // tenant identity is server-derived; cannot read/modify another tenant
  assert.equal(getTenantId({ user: { id: 'u1', tenantId: 'tenantA' }, body: { tenantId: 'tenantB' } }), 'tenantA');
  assert.throws(() => assertTenantScope({ user: { id: 'u1', tenantId: 'tenantA' } }, 'tenantB'), /Cross-tenant/);
  assert.doesNotThrow(() => assertTenantScope({ user: { id: 'u1', tenantId: 'tenantA' } }, 'tenantA'));

  // resolveAiConfig keys strictly by tenantId (tenantA != tenantB); no shared mutable
  const A = await resolveAiConfig('tenantA');
  const B = await resolveAiConfig('tenantB');
  assert.equal(A.tenantId, 'tenantA');
  assert.equal(B.tenantId, 'tenantB');
});
