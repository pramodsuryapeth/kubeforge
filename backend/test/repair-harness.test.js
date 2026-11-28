const test = require('node:test');
const assert = require('node:assert/strict');

// Stub the two I/O edges before loading the harness. The investigation,
// confidence/safety logic and loop control under test are all real.
let diagnoseImpl = async () => ({});
let outcomeCalls = [];
const aiClientPath = require.resolve('../src/services/aiClient');
require.cache[aiClientPath] = {
  id: aiClientPath,
  filename: aiClientPath,
  loaded: true,
  exports: {
    diagnose: async (...args) => diagnoseImpl(...args),
    reportOutcome: async (payload) => { outcomeCalls.push(payload); return true; },
  },
};
const evidencePath = require.resolve('../src/services/evidenceEngine');
require.cache[evidencePath] = {
  id: evidencePath,
  filename: evidencePath,
  loaded: true,
  exports: { collectDynamicEvidence: async () => [] },
};

const harness = require('../src/services/repairHarness');
const { investigate } = require('../src/services/failureInvestigator');

const project = { vms: [{ name: 'vm1', os: 'linux' }], discovery: {}, autoApproveRisky: false };

const diagnosis = (overrides = {}) => ({
  root_cause: 'Swap is enabled',
  explanation: 'Matched a known pattern',
  remediation_plan: [{ action: 'disable_swap', description: 'Disable swap', command: 'swapoff -a', rollback: 'swapon -a' }],
  confidence: 0.91,
  risk_level: 'low',
  matched_id: 'swap-enabled',
  matched_knowledge: ['Swap is enabled'],
  ...overrides,
});

const reset = (impl = async () => diagnosis()) => {
  diagnoseImpl = impl;
  outcomeCalls = [];
};

test('investigator maps a Windows DC error to its playbook and evidence commands', () => {
  const result = investigate({
    os: 'windows',
    description: 'Domain controller script failed',
    output: 'Import-Module ADDSDeployment: the specified module was not loaded',
    root: 'C:\\ProgramData\\KubeForge\\kerberos-dc',
  });
  assert.equal(result.key, 'kerberos-dc-ad-module-missing');
  assert.match(result.signatures[0], /ADDSDeployment/);
  assert.ok(result.evidenceCommands.some((c) => c.includes('AD-Domain-Services')));
  assert.ok(result.fingerprint);
});

test('investigator keeps a trusted Kubernetes check key instead of a generic match', () => {
  const result = investigate({
    trustedKey: true,
    issueKey: 'sysctl-ip-forward',
    description: 'forwarding check failed',
    output: 'free -h shows memory',
  });
  assert.equal(result.key, 'sysctl-ip-forward');
});

test('investigator maps distribution failures to RKE2/Kubespray playbooks', () => {
  const rke2Image = investigate({
    description: 'Setup failed on control plane',
    output: 'rke2-server.service: Failed with result exit-code. failed to pull image rancher/mirrored-coredns',
  });
  assert.equal(rke2Image.key, 'rke2-image-pull-failed');
  assert.ok(rke2Image.evidenceCommands.some((c) => c.includes('crictl images')));

  const rke2Service = investigate({
    description: 'Setup failed on control plane',
    output: 'rke2-server.service: Failed with result exit-code',
  });
  assert.equal(rke2Service.key, 'rke2-service-not-running');
  assert.ok(rke2Service.evidenceCommands.some((c) => c.includes('journalctl -u rke2-server')));

  const kubespray = investigate({
    description: 'Ansible run failed',
    output: 'fatal: [k8s-worker-01]: FAILED! => {"msg": "Permission denied (publickey)"}',
  });
  assert.equal(kubespray.key, 'kubespray-ssh-auth-failed');
});

test('harness sends signatures and the suggested key to KubeForge AI', async () => {
  let sent;
  reset(async (payload) => { sent = payload; return diagnosis(); });
  await harness.prepareFix({
    project,
    vmName: 'vm1',
    os: 'linux',
    issue: { issueKey: 'install-TestInstall.sh', description: 'install failed', output: 'ERROR: swap is enabled' },
    evidence: [],
    applyFix: async () => [{ command: 'swapoff -a', success: true, exitCode: 0 }],
  });
  assert.equal(sent.issue.key, 'swap-enabled');
  assert.equal(sent.suggestedIssueKey, 'swap-enabled');
  assert.ok(sent.signatures.some((s) => /swap is enabled/i.test(s)));
});

test('harness pauses a weak diagnosis without applying anything', async () => {
  reset(async () => diagnosis({ confidence: 0.4, risk_level: 'medium' }));
  let applied = 0;
  const result = await harness.prepareFix({
    project,
    vmName: 'vm1',
    issue: { description: 'swap disabled' },
    applyFix: async () => { applied += 1; return []; },
  });
  assert.equal(result.status, 'awaiting_approval');
  assert.equal(applied, 0);
});

test('harness reports a positive outcome only after verification succeeds', async () => {
  reset();
  const historyProject = { vms: [{ name: 'vm1', os: 'linux' }], discovery: {}, autoApproveRisky: false };
  let verifies = 0;
  const result = await harness.runRepairLoop({
    project: historyProject,
    vmName: 'vm1',
    issue: { trustedKey: true, issueKey: 'swap-enabled', description: 'swap enabled' },
    maxAttempts: 2,
    applyFix: async () => [{ command: 'swapoff -a', success: true, exitCode: 0 }],
    verify: async () => { verifies += 1; return { success: verifies === 2 }; },
  });
  assert.equal(result.status, 'success');
  assert.equal(verifies, 2);
  assert.deepEqual(outcomeCalls.map(({ matchedId, success }) => ({ matchedId, success })), [
    { matchedId: 'swap-enabled', success: false },
    { matchedId: 'swap-enabled', success: true },
  ]);
  assert.equal(outcomeCalls[0].case, null);
  const promotedCase = outcomeCalls[1].case;
  assert.equal(promotedCase.riskLevel, 'low');
  assert.deepEqual(promotedCase.commands, ['swapoff -a']);
  assert.ok(!JSON.stringify(promotedCase).includes('SECRET'));
  const history = historyProject.vms[0].repairHistory;
  assert.equal(history.length, 1);
  assert.equal(history[0].matchedId, 'swap-enabled');
  assert.deepEqual(history[0].commands, [{ command: 'swapoff -a', exitCode: 0 }]);
  assert.equal(history[0].verified, true);
});

test('per-VM repair history stays bounded and stores no command output', () => {
  const bounded = { vms: [{ name: 'vm1', repairHistory: [] }] };
  for (let i = 0; i < 9; i += 1) {
    harness.rememberVerifiedFix(bounded, 'vm1', {
      issue: { description: `failure ${i}` },
      diagnosis: { matched_id: `pattern-${i}`, root_cause: `cause ${i}` },
      entries: [{ command: `fix-${i}`.repeat(80), success: true, exitCode: 0, stdout: 'SECRET OUTPUT' }],
    });
  }
  assert.equal(bounded.vms[0].repairHistory.length, harness.MAX_VM_REPAIR_HISTORY);
  assert.ok(bounded.vms[0].repairHistory.at(-1).commands[0].command.length <= 240);
  assert.ok(!JSON.stringify(bounded.vms[0].repairHistory).includes('SECRET OUTPUT'));
});

test('harness does not report an outcome for an expected reboot pause', async () => {
  reset();
  const result = await harness.runRepairLoop({
    project,
    vmName: 'vm1',
    issue: { description: 'promoting this server as a new forest' },
    applyFix: async () => [{ command: 'Install-WindowsFeature AD-Domain-Services', success: true, exitCode: 0 }],
    verify: async () => ({ success: false, terminal: true, message: 'DC is rebooting' }),
  });
  assert.equal(result.status, 'terminal');
  assert.deepEqual(outcomeCalls, []);
});

test('harness stops after an identical fix failure instead of retrying forever', async () => {
  reset();
  let applied = 0;
  const result = await harness.runRepairLoop({
    project,
    vmName: 'vm1',
    issue: { trustedKey: true, issueKey: 'swap-enabled', description: 'swap enabled', output: 'ERROR: permission denied' },
    maxAttempts: 4,
    applyFix: async () => {
      applied += 1;
      return [{ command: 'swapoff -a', stderr: 'ERROR: permission denied', exitCode: 1, success: false }];
    },
  });
  assert.equal(result.status, 'failed');
  assert.equal(applied, 2);
  assert.deepEqual(outcomeCalls.map(({ matchedId, success }) => ({ matchedId, success })), [
    { matchedId: 'swap-enabled', success: false },
    { matchedId: 'swap-enabled', success: false },
  ]);
});
