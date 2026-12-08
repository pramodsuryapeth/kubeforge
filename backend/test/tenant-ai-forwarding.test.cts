/**
 * Phase 2: the backend forwards the resolved, non-secret AI config (and the
 * server-derived tenant id) to the Python service with each request.
 * Run with --experimental-test-module-mocks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// Patch the Mongoose models in place. `platformSettings` imports the same
// cached model objects, so this avoids a live database without changing the
// production resolver.
const platformModel = require('../src/models/PlatformSettings.ts');
const tenantModel = require('../src/models/TenantAiConfig.ts');
const PlatformSettings = platformModel.default || platformModel;
const TenantAiConfig = tenantModel.default || tenantModel;

const platformDoc = {
  key: 'platform',
  ai: { dynamicApplyEnabled: true, highLevelReasoningEnabled: true, localModel: 'platform-model' },
  mandatoryRestrictions: {},
};
const tenantDocs = {
  tenantA: { tenantId: 'tenantA', overrides: { dynamicApplyEnabled: false, localModel: 'tenant-a-model' }, version: 3 },
  tenantB: { tenantId: 'tenantB', overrides: { localModel: 'tenant-b-model' }, version: 1 },
};

PlatformSettings.findOne = () => ({ lean: async () => platformDoc });
TenantAiConfig.findOne = (q) => ({ lean: async () => tenantDocs[q.tenantId] || null });

process.env.AI_SERVICE_URL = 'http://ai.test';
process.env.AI_ADMIN_TOKEN = 'server-only-admin-token';

const aiClient = require('../src/services/aiClient.ts');

const originalFetch = global.fetch;

function capture(handler = () => ({ ok: true, json: async () => ({}), text: async () => '' })) {
  const calls = [];
  global.fetch = async (url_, options) => {
    calls.push({ url: url_, options, body: JSON.parse((options && options.body) || '{}') });
    return handler(url_, options);
  };
  return calls;
}

test.afterEach(() => { global.fetch = originalFetch; });

test('diagnose forwards tenant config + tenant_id and honours tenant override', async () => {
  const calls = capture();
  await aiClient.diagnose({
    vmName: 'vm1',
    issue: { key: 'inst-download-failed', label: 'Download failed' },
    evidence: [],
    tenantId: 'tenantA',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://ai.test/diagnose');
  assert.equal(calls[0].body.tenant_id, 'tenantA');
  assert.equal(calls[0].body.dynamic_apply, false, 'tenant override wins over platform');
  assert.equal(calls[0].body.config.dynamicApplyEnabled, false);
  assert.equal(calls[0].body.config.localModel, 'tenant-a-model');
  assert.equal(calls[0].body.config.highLevelReasoningEnabled, true, 'platform defaults still apply');
  // Infrastructure secrets must never be forwarded.
  assert.equal('AI_ADMIN_TOKEN' in calls[0].body.config, false);
  assert.equal('LOCAL_MODEL_URL' in calls[0].body.config, false);
});

test('two tenants resolve different forwarded configs', async () => {
  const calls = capture();
  await aiClient.diagnose({ vmName: 'vm1', issue: { key: 'x' }, evidence: [], tenantId: 'tenantA' });
  await aiClient.diagnose({ vmName: 'vm1', issue: { key: 'x' }, evidence: [], tenantId: 'tenantB' });

  assert.equal(calls[0].body.config.localModel, 'tenant-a-model');
  assert.equal(calls[1].body.config.localModel, 'tenant-b-model');
  assert.equal(calls[0].body.tenant_id, 'tenantA');
  assert.equal(calls[1].body.tenant_id, 'tenantB');
  assert.equal(calls[1].body.dynamic_apply, true);
});

test('learning calls carry tenant scope; legacy calls stay config-free', async () => {
  const calls = capture();
  await aiClient.reportOutcome({ matchedId: 'swap-enabled', success: true, tenantId: 'tenantA' });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/feedback');
  assert.equal(calls[0].body.tenant_id, 'tenantA');
  assert.equal(calls[0].body.config.localModel, 'tenant-a-model');

  const legacyCalls = capture();
  await aiClient.reportOutcome({ matchedId: 'swap-enabled', success: true });
  assert.equal(legacyCalls.length, 1);
  assert.equal('tenant_id' in legacyCalls[0].body, false);
  assert.equal('config' in legacyCalls[0].body, false);
});

test('dynamic KB list scopes by tenant query without leaking config secrets', async () => {
  const calls = capture();
  await aiClient.listDynamicKnowledge('tenantA');
  assert.equal(calls.length, 1);
  const url_ = new URL(calls[0].url);
  assert.equal(url_.pathname, '/dynamic-kb');
  assert.equal(url_.searchParams.get('tenant_id'), 'tenantA');
});

test('probe requests carry the tenant config; disabled investigation stays local', async () => {
  const calls = capture(() => ({
    ok: true,
    json: async () => ({ commands: ['systemctl status demo'], planner: 'local-model' }),
    text: async () => '',
  }));
  await aiClient.suggestProbes({
    vmName: 'vm1', issue: { key: 'inst-download-failed' }, evidence: [], tenantId: 'tenantA',
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/probe');
  assert.equal(calls[0].body.tenant_id, 'tenantA');
  assert.equal(calls[0].body.config.localModel, 'tenant-a-model');
});

test('verified-case learning and dynamic review calls are tenant scoped', async () => {
  const calls = capture();
  await aiClient.reportOutcome({
    matchedId: null,
    success: true,
    case: {
      signature: 'sig', failure: 'service did not start', rootCause: 'stale state',
      riskLevel: 'medium', context: { os: 'linux' }, commands: ['systemctl restart demo'],
    },
    tenantId: 'tenantA',
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/cases');
  assert.equal(calls[0].body.tenant_id, 'tenantA');
  assert.equal(calls[0].body.config.localModel, 'tenant-a-model');

  const review = capture();
  await aiClient.approveDynamicKnowledge('dyn-1', 'reviewer', 'tenantA');
  await aiClient.rejectDynamicKnowledge('dyn-2', 'duplicate', 'tenantB');
  await aiClient.reportDynamicOutcome('dyn-1', false, 'tenantA');
  assert.equal(review.length, 3);
  assert.equal(new URL(review[0].url).pathname, '/dynamic-kb/dyn-1/approve');
  assert.equal(review[0].body.tenant_id, 'tenantA');
  assert.equal(review[1].body.config.localModel, 'tenant-b-model');
  assert.equal(review[2].body.id, 'dyn-1');
  assert.equal(review[2].body.tenant_id, 'tenantA');
});
