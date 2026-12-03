process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');

const test = require('node:test');
const assert = require('node:assert/strict');
const { encrypt } = require('../src/services/cryptoVault.ts');

const approvals = require('../src/services/approvals.ts');
const webhooks = require('../src/services/webhooks.ts');
const { preflightReport } = require('../src/services/preflightReport.ts');

function matches(doc, query) {
  for (const [key, expected] of Object.entries(query || {})) {
    if (key === '$or') {
      if (!expected.some((clause) => matches(doc, clause))) return false;
      continue;
    }
    if (expected && typeof expected === 'object' && !Array.isArray(expected)) {
      if ('$lt' in expected && !(new Date(doc[key]).getTime() < new Date(expected.$lt).getTime())) return false;
      if ('$ne' in expected && String(doc[key]) === String(expected.$ne)) return false;
      continue;
    }
    if (String(doc[key]) !== String(expected)) return false;
  }
  return true;
}

function cursor(docs) {
  return { sort() { return this; }, limit() { return this; }, lean: async () => docs };
}

function fakeApprovalModel() {
  const state = { docs: [] };
  return {
    state,
    async create(data) {
      const doc = { ...data, _id: `a${state.docs.length + 1}`, status: data.status || 'pending' };
      state.docs.push(doc);
      return doc;
    },
    findOne(query) {
      return { lean: async () => state.docs.find((d) => matches(d, query)) || null };
    },
    find(query) {
      return cursor(state.docs.filter((d) => matches(d, query)));
    },
    async findOneAndUpdate(query, update) {
      const doc = state.docs.find((d) => matches(d, query));
      if (!doc) return null;
      Object.assign(doc, update.$set || {});
      return doc;
    },
    async updateMany(query, update) {
      const hits = state.docs.filter((d) => matches(d, query));
      for (const doc of hits) Object.assign(doc, update.$set || {});
      return { modifiedCount: hits.length };
    },
  };
}

const pendingPlan = {
  phase: 'preflight',
  safety: 'RISKY',
  safetyReason: 'Disabling swap and loading modules',
  issue: { key: 'swap-enabled', label: 'Swap disabled', vmName: 'cp-1', severity: 'medium' },
  remediation_plan: [
    { command: 'swapoff -a', description: 'Disable swap now' },
    { command: "sed -i '/ swap / s/^/#/' /etc/fstab", description: 'Persist' },
  ],
};

test('approval plan digest is stable, command-sensitive and ignores volatile fields', () => {
  const a = approvals.planDigest(pendingPlan);
  const b = approvals.planDigest({ ...pendingPlan, reason: 'different reason', requestedAt: new Date(), logs: ['x'] });
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
  const changed = approvals.planDigest({ ...pendingPlan, remediation_plan: [{ command: 'rm -rf /', description: 'x' }] });
  assert.notEqual(a, changed);
  assert.notEqual(a, approvals.planDigest({ ...pendingPlan, phase: 'validation' }));
});

test('describePending bounds and classifies without exposing raw output', () => {
  const details = approvals.describePending({
    ...pendingPlan,
    issue: { ...pendingPlan.issue, output: 'secret shell output', severity: 'high' },
  });
  assert.equal(details.phase, 'preflight');
  assert.equal(details.host, 'cp-1');
  assert.equal(details.risk, 'high');
  assert.equal(details.planSteps, 2);
  assert.equal('output' in details, false);
  assert.equal(JSON.stringify(details).includes('secret shell output'), false);
  assert.equal(approvals.describePending({ ...pendingPlan, safety: 'BLOCKED' }).risk, 'high');
});

test('requestApproval is idempotent and lists/decides with owner scoping', async () => {
  const model = fakeApprovalModel();
  const now = new Date('2026-01-01T00:00:00.000Z');
  const first = await approvals.requestApproval({ owner: 'u1', projectId: 'p1', pending: pendingPlan, model, now });
  const again = await approvals.requestApproval({ owner: 'u1', projectId: 'p1', pending: pendingPlan, model, now: new Date('2026-01-02T00:00:00.000Z') });
  assert.equal(String(first._id), String(again._id));
  assert.equal(model.state.docs.length, 1);
  assert.equal(first.risk, 'medium');
  assert.ok(new Date(first.expiresAt).getTime() > now.getTime());
  assert.equal(first.status, 'pending');
  assert.equal(first.planDigest, approvals.planDigest(pendingPlan));

  await approvals.requestApproval({ owner: 'u1', projectId: 'p1', pending: { ...pendingPlan, phase: 'validation' }, model, now });
  assert.equal(model.state.docs.length, 2);

  const list = await approvals.listApprovals({ owner: 'u1', projectId: 'p1', status: 'pending', model });
  assert.equal(list.length, 2);

  const denied = await approvals.decideApproval({ id: first._id, owner: 'u2', decision: 'approve', model, audit: false });
  assert.equal(denied, null);

  const approved = await approvals.decideApproval({
    id: first._id, owner: 'u1', projectId: 'p1', decision: 'approve', model, audit: false,
    actor: { id: 'u1', name: 'A', role: 'approver' }, reason: 'looks safe',
  });
  assert.equal(approved.status, 'approved');
  assert.equal(approved.decidedBy.role, 'approver');
  assert.equal(approved.reason, 'looks safe');

  assert.equal(await approvals.decideApproval({ id: first._id, owner: 'u1', decision: 'reject', model, audit: false }), null);
});

test('expired approvals are terminal and never auto-approve', async () => {
  const model = fakeApprovalModel();
  const now = new Date('2026-01-01T00:00:00.000Z');
  const doc = await approvals.requestApproval({ owner: 'u1', projectId: 'p1', pending: pendingPlan, model, now });
  const later = new Date(now.getTime() + 1000 * 60 * 60 * 24 * 365);
  assert.equal(await approvals.expireApprovals({ owner: 'u1', projectId: 'p1', now: later, model }), 1);
  assert.equal((await approvals.getApproval({ id: doc._id, owner: 'u1', model })).status, 'expired');
  assert.equal(await approvals.decideApproval({ id: doc._id, owner: 'u1', decision: 'approve', model, audit: false, now: later }), null);
});

test('webhook signatures are timestamp-bound, verifiable and reject replays', () => {
  const secret = 'whsec_test_secret_value';
  const timestamp = 1767225600;
  const body = '{"a":1}';
  const signature = webhooks.signatureFor(secret, timestamp, body);
  assert.match(signature, /^sha256=[a-f0-9]{64}$/);
  assert.equal(webhooks.verifySignature({ secret, timestamp, body, signature, now: timestamp * 1000 }), true);
  assert.equal(webhooks.verifySignature({ secret, timestamp, body: '{"a":2}', signature, now: timestamp * 1000 }), false);
  assert.equal(webhooks.verifySignature({ secret: 'other', timestamp, body, signature, now: timestamp * 1000 }), false);
  assert.equal(webhooks.verifySignature({ secret, timestamp, body, signature, now: timestamp * 1000 + 10 * 60 * 1000 }), false);
});

test('webhook URLs reject credential, non-http and metadata targets', () => {
  assert.equal(webhooks.validateWebhookUrl('https://hooks.example.com/kf'), 'https://hooks.example.com/kf');
  assert.equal(webhooks.validateWebhookUrl('http://10.0.0.5:9000/hook'), 'http://10.0.0.5:9000/hook');
  assert.throws(() => webhooks.validateWebhookUrl('ftp://example.com/hook'), /http or https/);
  assert.throws(() => webhooks.validateWebhookUrl('https://user:pass@example.com/hook'), /must not contain credentials/);
  assert.throws(() => webhooks.validateWebhookUrl('http://169.254.169.254/latest/meta-data'), /cloud metadata/);
  assert.throws(() => webhooks.validateWebhookUrl('not a url'), /absolute http/);
});

test('webhook payloads are bounded and free of secret-looking fields', () => {
  const clean = webhooks.sanitizePayload({
    project: 'p1', password: 'hunter2', nested: { token: 'abc', keep: 'x'.repeat(5000) },
    list: Array.from({ length: 100 }, (_, i) => i),
  });
  assert.equal('password' in clean, false);
  assert.equal('token' in clean.nested, false);
  assert.equal(clean.nested.keep.length, 2000);
  assert.equal(clean.list.length, 50);
  assert.equal(webhooks.matchesEvent(['approval.*'], 'approval.requested'), true);
  assert.equal(webhooks.matchesEvent(['*'], 'drift.detected'), true);
  assert.equal(webhooks.matchesEvent(['job.failed'], 'drift.detected'), false);
  assert.throws(() => webhooks.validateEvents(['shell.exec']), /Unsupported webhook event/);
});

test('delivery signs the body, targets matching endpoints and records failure', async () => {
  const calls = [];
  const updates = [];
  const endpoints = [
    { _id: 'w1', url: 'https://hooks.example.com/one', secret: encrypt('whsec_one'), events: ['*'], enabled: true },
    { _id: 'w2', url: 'https://hooks.example.com/two', secret: encrypt('whsec_two'), events: ['job.failed'], enabled: true },
  ];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { status: url.includes('/two') ? 500 : 204 };
  };
  const model = { async updateOne(id, update) { updates.push({ id, update }); } };
  const now = new Date('2026-01-01T00:00:00.000Z');
  const results = await webhooks.deliverEvent('approval.requested', {
    approvalId: 'a1', projectId: 'p1', secret: 'should-not-leak', summary: 'Swap fix',
  }, { endpoints, fetchImpl, model, now });

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/one$/);
  const headers = calls[0].options.headers;
  assert.equal(headers['X-KubeForge-Event'], 'approval.requested');
  assert.match(headers['X-KubeForge-Signature'], /^sha256=[a-f0-9]{64}$/);
  assert.equal(webhooks.verifySignature({
    secret: 'whsec_one', timestamp: Number(headers['X-KubeForge-Timestamp']), body: calls[0].options.body, signature: headers['X-KubeForge-Signature'],
    now: now.getTime(),
  }), true);
  assert.equal(calls[0].options.body.includes('should-not-leak'), false);
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].status, 204);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].update.$set.lastDeliveryOk, true);
});

test('preflight go/no-go derives only from stored evidence', () => {
  const facts = {
    connection: 'Connected', swapEnabled: false,
    kernelModules: { br_netfilter: true, overlay: true },
    sysctl: { 'net.bridge.bridge-nf-call-iptables': 1, 'net.ipv4.ip_forward': 1 },
    dnsResolves: true, timeSynced: true, existingK8sLeftovers: false,
    containerRuntimeActive: true, cpuCores: 4, ramGb: 8, diskFreeGb: 50,
  };
  const base = {
    _id: 'p1', owner: 'u1', type: 'kubernetes', provisioningMethod: 'RKE2', cni: 'Calico',
    podCidr: '10.42.0.0/16', serviceCidr: '10.43.0.0/16', desiredState: null,
    vms: [
      { name: 'cp-1', ip: '10.0.0.10', credentialRef: 'u1:cp-1', role: 'Control Plane' },
      { name: 'wk-1', ip: '10.0.0.11', credentialRef: 'u1:wk-1', role: 'Worker' },
    ],
    discovery: { 'cp-1': { ...facts }, 'wk-1': { ...facts } },
  };

  const go = preflightReport(base);
  assert.equal(go.verdict, 'go');
  assert.equal(go.ready, true);
  assert.deepEqual(go.blockers, []);
  assert.deepEqual(go.warnings, []);
  assert.equal(go.derivedFrom, 'stored-discovery');
  assert.equal(go.hostContact, false);
  assert.deepEqual(go.hostSummary, { configured: 2, discovered: 2, connected: 2, failed: 0 });

  const repair = preflightReport({ ...base, discovery: { ...base.discovery, 'cp-1': { ...facts, swapEnabled: true } } });
  assert.equal(repair.verdict, 'needs-repair');
  assert.ok(repair.warnings.some((w) => w.key.includes('swap-enabled')));

  const blocked = preflightReport({ ...base, discovery: { ...base.discovery, 'cp-1': { ...facts, kernelModules: {} } } });
  assert.equal(blocked.verdict, 'no-go');
  assert.ok(blocked.blockers.some((b) => b.key.includes('missing-br-netfilter')));

  const unreachable = preflightReport({ ...base, discovery: { ...base.discovery, 'wk-1': { connection: 'Failed' } } });
  assert.equal(unreachable.verdict, 'no-go');
  assert.ok(unreachable.blockers.some((b) => b.key === 'unreachable:wk-1'));

  const missing = preflightReport({ ...base, discovery: {} });
  assert.equal(missing.verdict, 'no-go');
  assert.ok(missing.blockers.some((b) => b.key === 'no-discovery'));

  const busy = preflightReport({ ...base, activeJob: 'j1' });
  assert.equal(busy.verdict, 'no-go');
  assert.ok(busy.blockers.some((b) => b.key === 'active-job'));
});
