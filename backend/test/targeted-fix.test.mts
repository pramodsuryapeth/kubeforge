import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';

// Probe/verify outputs keyed by a substring of the command.
let hostOutputs: Record<string, string> = {};
let diagnoseImpl: any = async () => ({});
const ran: string[] = [];
const aiClientPath = new URL('../src/services/aiClient.ts', import.meta.url).href;
const evidencePath = new URL('../src/services/evidenceEngine.ts', import.meta.url).href;
const collect = async ({ commands }: any) => commands.map((command: string) => {
  const key = Object.keys(hostOutputs).find((k) => command.includes(k));
  return { command, stdout: key ? hostOutputs[key] : '', stderr: '', exit_code: 0 };
});
const ai = {
  diagnose: async (...args: any[]) => diagnoseImpl(...args),
  reportOutcome: async () => true,
  reportExperience: async () => true,
  suggestProbes: async () => [],
};
mock.module(aiClientPath, { defaultExport: ai, namedExports: ai });
mock.module(evidencePath, {
  defaultExport: { collectDynamicEvidence: collect, collectEvidence: async () => [] },
  namedExports: { collectDynamicEvidence: collect, collectEvidence: async () => [] },
});
const harness = await import('../src/services/repairHarness.ts');

const project = { vms: [{ name: 'vm1', os: 'linux', ip: '10.0.0.5' }], discovery: {}, autoApproveRisky: false };
const cdrom = (overrides = {}) => ({
  root_cause: 'apt lists a stale cdrom source',
  explanation: 'matched',
  confidence: 0.9,
  risk_level: 'medium',
  matched_id: 'inst-apt-cdrom-source',
  matched_ids: ['inst-apt-cdrom-source'],
  investigate: [
    { id: 'list', description: 'cdrom lines', command: 'PROBE_LIST', parse: 'file_line', require_group: 'cdrom' },
    { id: 'deb822', description: 'cdrom stanzas', command: 'PROBE_DEB822', parse: 'file_line', require_group: 'cdrom' },
  ],
  target_paths: ['^/etc/apt/sources\\.list$', '^/etc/apt/sources\\.list\\.d/[A-Za-z0-9._-]+\\.(list|sources)$'],
  remediation_plan: [
    { action: 'disable', description: 'comment line', for_each: 'list', command: "sed -i '{{line}}s|^|# off: |' {{file}}", rollback: null },
    { action: 'refresh', description: 'refresh', command: 'apt-get update', rollback: null },
  ],
  verify: [{ description: 'no cdrom left', command: 'VERIFY_NONE', expect: 'no_output' }],
  ...overrides,
});
const applyFix = async (d: any) => d.remediation_plan.map((s: any) => { ran.push(s.command); return { command: s.command, success: true, exitCode: 0 }; });

test('the fix is rendered for the file and line the investigation found on this VM', async () => {
  ran.length = 0;
  hostOutputs = { PROBE_LIST: '/etc/apt/sources.list.d/media.list:3:deb cdrom:[Ubuntu]/ jammy main\n', VERIFY_NONE: '' };
  diagnoseImpl = async () => cdrom();
  const result = await harness.prepareFix({ project, vmName: 'vm1', issue: { key: 'x', description: 'apt failed' }, autoApproveRisky: true, applyFix });
  assert.equal(result.status, 'applied', result.reason);
  assert.deepEqual(ran, ["sed -i '3s|^|# off: |' '/etc/apt/sources.list.d/media.list'", 'apt-get update']);
  assert.match(result.diagnosis.targeted.summary, /media\.list:3/);
});

test('nothing runs when the investigation does not confirm the cause', async () => {
  ran.length = 0;
  hostOutputs = {};
  diagnoseImpl = async () => cdrom();
  const result = await harness.prepareFix({ project, vmName: 'vm1', issue: { key: 'x', description: 'apt failed' }, autoApproveRisky: true, applyFix });
  assert.equal(result.status, 'not_confirmed');
  assert.deepEqual(ran, []);
});

test('a path outside target_paths is never written', async () => {
  ran.length = 0;
  hostOutputs = { PROBE_LIST: '/etc/passwd:1:root\n/etc/apt/../shadow:2:x\n' };
  diagnoseImpl = async () => cdrom();
  const result = await harness.prepareFix({ project, vmName: 'vm1', issue: { key: 'x', description: 'apt failed' }, autoApproveRisky: true, applyFix });
  assert.equal(result.status, 'not_confirmed');
  assert.deepEqual(ran, []);
});

test('exit code 0 is not success: failed success criteria mark the fix as failed', async () => {
  ran.length = 0;
  hostOutputs = { PROBE_LIST: '/etc/apt/sources.list:1:deb file:///cdrom jammy main\n', VERIFY_NONE: '/etc/apt/sources.list:1:deb file:///cdrom\n' };
  diagnoseImpl = async () => cdrom();
  const result = await harness.prepareFix({ project, vmName: 'vm1', issue: { key: 'x', description: 'apt failed' }, autoApproveRisky: true, applyFix });
  assert.equal(result.status, 'fix_failed');
  assert.match(result.reason, /Success criteria not met: no cdrom left/);
});

test('after an unconfirmed cause the loop does not divert to an uninvestigated fix', async () => {
  ran.length = 0;
  hostOutputs = {};
  let calls = 0;
  diagnoseImpl = async () => {
    calls += 1;
    return calls === 1 ? cdrom() : {
      root_cause: 'stale index', explanation: 'x', confidence: 0.9, risk_level: 'low', matched_id: 'inst-apt-stale-index',
      remediation_plan: [{ action: 'refresh', description: 'refresh', command: 'apt-get update' }],
    };
  };
  const result = await harness.runRepairLoop({
    project, vmName: 'vm1', issue: { key: 'x', description: 'apt failed' }, autoApproveRisky: true, applyFix,
    verify: async () => ({ success: true }),
  });
  assert.equal(result.status, 'manual_action');
  assert.match(result.reason, /will not switch to an uninvestigated fix/);
  assert.deepEqual(ran, []);
});
