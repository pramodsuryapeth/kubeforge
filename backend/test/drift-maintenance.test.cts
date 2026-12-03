process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');

const test = require('node:test');
const assert = require('node:assert/strict');

const drift = require('../src/services/driftEngine.ts');

const baseline = {
  'cp-1': {
    ip: '10.0.0.10', role: 'control-plane', os: 'Ubuntu 22.04', kernel: '5.15.0',
    cpuCores: 4, ramGb: 8, diskFreeGb: 40, swapEnabled: false,
    containerRuntimeActive: true, dnsResolves: true, connection: 'Connected',
  },
  'wk-1': {
    ip: '10.0.0.11', role: 'worker', os: 'Ubuntu 22.04', kernel: '5.15.0',
    cpuCores: 4, ramGb: 8, diskFreeGb: 40, swapEnabled: false,
    containerRuntimeActive: true, dnsResolves: true, connection: 'Connected',
  },
};

test('snapshot normalisation keeps only coarse facts and hashing is order-independent', () => {
  const normalized = drift.normalizeSnapshot({
    'cp-1': { ...baseline['cp-1'], secret: 'do-not-store', log: ['command output'], nested: { a: 1 } },
  });
  assert.ok(normalized['cp-1']);
  assert.equal(normalized['cp-1'].ip, '10.0.0.10');
  assert.equal('secret' in normalized['cp-1'], false);
  assert.equal('log' in normalized['cp-1'], false);
  assert.equal('nested' in normalized['cp-1'], false);
  assert.equal(normalized['cp-1'].connection, 'Connected');

  const a = { b: 2, a: 1 };
  const b = { a: 1, b: 2 };
  assert.equal(drift.signatureSnapshot(a), drift.signatureSnapshot(b));
  assert.notEqual(drift.signatureSnapshot({ a: 1 }), drift.signatureSnapshot({ a: 2 }));
});

test('diff reports fact changes, unreachable hosts, added and removed hosts with severities', () => {
  const current = JSON.parse(JSON.stringify(baseline));
  current['cp-1'].cpuCores = 2;
  current['cp-1'].os = 'Ubuntu 24.04';
  current['cp-1'].diskFreeGb = 30;
  current['wk-1'].connection = 'Failed';
  current['wk-2'] = { ip: '10.0.0.12', role: 'worker', connection: 'Connected' };

  const changes = drift.diffSnapshots(baseline, current);
  const byField = Object.fromEntries(changes.map((c) => [`${c.host}:${c.field || c.kind}`, c]));

  assert.equal(byField['cp-1:cpuCores'].severity, 'high');
  assert.equal(byField['cp-1:cpuCores'].from, 4);
  assert.equal(byField['cp-1:cpuCores'].to, 2);
  assert.equal(byField['cp-1:os'].severity, 'low');
  assert.equal(byField['cp-1:diskFreeGb'].severity, 'high');
  assert.equal(byField['wk-1:connection'].kind, 'host_unreachable');
  assert.equal(byField['wk-1:connection'].severity, 'high');
  assert.equal(byField['wk-2:host'].kind, 'host_added');
  assert.equal(byField['wk-2:host'].severity, 'medium');
  // an unreachable host is reported once, not also as every field changing
  assert.equal(changes.filter((c) => c.host === 'wk-1').length, 1);
});

test('a removed host is high severity and baseline drift is reported honestly', () => {
  const current = JSON.parse(JSON.stringify(baseline));
  delete current['wk-1'];
  const changes = drift.diffSnapshots(baseline, current);
  const removed = changes.find((c) => c.kind === 'host_removed');
  assert.equal(removed.host, 'wk-1');
  assert.equal(removed.severity, 'high');

  const report = drift.buildDriftReport({ discovery: baseline }, current);
  assert.equal(report.status, 'drift');
  assert.equal(report.severity, 'high');
  assert.equal(report.summary.removed, 1);
  assert.equal(report.hostCount, 1);
});

test('first check establishes a baseline instead of reporting every host as new', () => {
  const report = drift.buildDriftReport({ discovery: {} }, baseline);
  assert.equal(report.status, 'baseline');
  assert.equal(report.severity, 'none');
  assert.equal(report.changes.length, 0);
  assert.equal(report.hostCount, 2);
  assert.ok(report.currentSignature);
  assert.equal(report.baselineSignature, '');
});

test('an unchanged snapshot is in sync with no changes', () => {
  const report = drift.buildDriftReport({ discovery: baseline }, JSON.parse(JSON.stringify(baseline)));
  assert.equal(report.status, 'in-sync');
  assert.equal(report.severity, 'none');
  assert.deepEqual(report.changes, []);
  assert.equal(report.baselineSignature, report.currentSignature);
});

test('maintenance risk is deterministic, cited and bounded', () => {
  const project = {
    status: 'Failed',
    discovery: {
      'cp-1': { ...baseline['cp-1'], diskFreeGb: 3, timeSynced: false },
      'wk-1': { ...baseline['wk-1'], connection: 'Failed' },
    },
    vms: [{ repairHistory: [{ outcome: 'failed' }, { outcome: 'rolled back' }] }],
    updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
  };
  const reports = [
    { status: 'drift', severity: 'high', summary: { changed: 2, removed: 0, unreachable: 1 } },
    { status: 'drift', severity: 'high', summary: { changed: 1, removed: 0, unreachable: 0 } },
  ];
  const prediction = drift.predictMaintenance(project, reports);
  assert.ok(prediction.riskScore >= 45 && prediction.riskScore <= 100);
  assert.ok(['high', 'critical'].includes(prediction.riskLevel));
  assert.ok(prediction.factors.some((f) => f.key === 'high-severity-drift'));
  assert.ok(prediction.factors.some((f) => f.key === 'unreachable-hosts'));
  assert.ok(prediction.factors.some((f) => f.key === 'repair-failures'));
  assert.ok(prediction.factors.every((f) => typeof f.evidence === 'string' && f.evidence.length > 0));
  for (let i = 1; i < prediction.factors.length; i += 1) {
    assert.ok(prediction.factors[i - 1].weight >= prediction.factors[i].weight);
  }
  assert.ok(prediction.recommendations.length > 0);
  const fixedNow = new Date('2026-01-01T00:00:00.000Z');
  assert.deepEqual(
    drift.predictMaintenance(project, reports, { now: fixedNow }),
    drift.predictMaintenance(project, reports, { now: fixedNow }),
  );
});

test('a quiet project scores low and never invents a failure', () => {
  const prediction = drift.predictMaintenance({ status: 'Ready', discovery: {}, vms: [] }, [
    { status: 'in-sync', severity: 'none', summary: { changed: 0, removed: 0, unreachable: 0 } },
  ]);
  assert.equal(prediction.riskLevel, 'low');
  assert.equal(prediction.riskScore, 0);
  assert.deepEqual(prediction.factors, []);
  assert.match(prediction.recommendations[0], /No maintenance action indicated/);
});
