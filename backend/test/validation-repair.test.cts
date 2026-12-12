const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');

// Tests drive validation responses explicitly; no real settle wait unless a test asks for it.
process.env.VALIDATION_SETTLE_SECONDS = '0';
process.env.HEALTH_CONFIRM_SECONDS = '0';

// Stub every I/O edge; this test exercises the real setupOrchestrator control
// flow, especially the claim that a post-install validation failure enters the
// shared repair harness instead of ending as an opaque "Failed". ESM `.ts`
// modules require node:test module mocking; require.cache cannot replace them.
function stub(moduleName, exports) {
  const file = require.resolve(`../src/services/${moduleName}.ts`);
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  mock.module(pathToFileURL(file).href, {
    namedExports,
    defaultExport: exports.default ?? exports,
  });
}

const passing = [
  { key: 'control-plane-reachable', check: 'Control plane reachable', status: 'pass', detail: 'kubectl get nodes succeeded' },
  { key: 'node-readiness', check: 'Node readiness', status: 'pass', detail: '2/2 Ready' },
];
const failing = {
  key: 'node-readiness',
  vmName: 'cp',
  check: 'Node readiness',
  status: 'fail',
  detail: '0/2 Ready',
  evidenceCommand: 'kubectl get nodes -o wide 2>&1 || true',
};

let validationResponses = [];
let repairCall = null;
let provisionCalls = 0;
let applyCalls = 0;
const outcomes = [];
const remembered = [];
const caseBuilds = [];
const repairKeys = [];
let diffImpl = () => [];
let discoveryImpl = () => ({ connection: 'Connected' });

stub('validationEngine', {
  validateClusterHealth: async () => (validationResponses.length ? validationResponses.shift() : passing),
  kubeconfigPreamble: () => '',
});
stub('repairHarness', {
  runRepairLoop: async (options) => {
    repairCall = options;
    repairKeys.push(`${options.vmName}:${options.issue.key}`);
    const entries = await options.applyFix({ safety: 'SAFE' });
    const verification = await options.verify();
    return { status: verification.success ? 'success' : 'failed', entries, verification };
  },
  recordOutcome: async (diagnosis, success, details = {}) => {
    outcomes.push({ matchedId: diagnosis.matched_id, success, case: details.verifiedCase || null });
    return true;
  },
  buildVerifiedCase: (project, vmName, details) => {
    caseBuilds.push({ project, vmName, details });
    return {
      signature: 'cluster-node-not-ready',
      failure: '0/2 Ready',
      commands: ['fix-readiness.sh'],
      context: { os: 'linux', stage: 'validation' },
    };
  },
  rememberVerifiedFix: (project, vmName, payload) => {
    remembered.push({ project, vmName, payload });
    return true;
  },
});
stub('requirementEngine', { ensureDesiredState: () => {} });
stub('preflightEngine', { generateDiff: (...args) => diffImpl(...args) });
stub('evidenceEngine', { collectEvidence: async () => [], collectDynamicEvidence: async () => [] });
stub('discoveryEngine', { runDiscovery: async () => ({ data: discoveryImpl() }) });
stub('remediationEngine', { applyRemediation: async () => {
  applyCalls += 1;
  return [{ command: 'fix-readiness.sh', success: true, exitCode: 0 }];
} });
stub('provisioner', {
  provisionCluster: async () => { provisionCalls += 1; },
  uninstallCluster: async () => {},
  cleanupBeforeRetry: async () => {},
  ProvisionError: class ProvisionError extends Error {},
});
stub('kubernetesAdapters', require('../src/services/kubernetesAdapters.ts'));
stub('cryptoVault', { getCredential: async () => ({ authType: 'password', secret: 'testpw' }) });
stub('sshClient', { withConnection: async (vm, credential, fn) => fn({}), exec: async () => ({ code: 0, stdout: '', stderr: '' }) });

const { runSetup, approveAndResume, checkHealth } = require('../src/services/setupOrchestrator.ts');

function makeProject() {
  return {
    type: 'kubernetes',
    name: 'Cluster',
    status: 'Discovered',
    provisioningMethod: 'RKE2',
    cni: 'Calico',
    podCidr: '10.244.0.0/16',
    serviceCidr: '10.96.0.0/12',
    vms: [{ name: 'cp', role: 'Control Plane', ip: '10.0.0.1', credentialRef: 'c', repairHistory: [] }],
    discovery: { cp: { connection: 'Connected', ip: '10.0.0.1', role: 'Control Plane' } },
    desiredState: { checks: [], minCpuCores: 2, minRamGb: 2 },
    executionLog: [],
    issues: [],
    validation: [],
    pendingApproval: null,
  };
}

test('setup validation failures and approved fixes both use the harness', async () => {
  // --- Automatic path: failed health check -> harness -> verified success.
  validationResponses = [[failing, ...passing], passing];
  repairCall = null;
  const project = makeProject();

  const result = await runSetup(project);

  assert.equal(result.status, 'Ready');
  assert.equal(validationResponses.length, 0, 'both the first check and the verification ran');
  assert.ok(repairCall, 'the shared repair loop ran');
  assert.equal(repairCall.stage, 'validation');
  assert.equal(repairCall.vmName, 'cp');
  assert.equal(repairCall.issue.key, 'cluster-node-not-ready');
  assert.match(repairCall.issue.description, /Node readiness failed/);
  assert.match(repairCall.evidence[0].command, /kubectl get nodes/);
  assert.equal(project.status, 'Ready');

  // --- Approval path: fix was risky, user approved, only revalidation runs.
  validationResponses = [passing];
  provisionCalls = 0;
  applyCalls = 0;
  outcomes.length = 0;
  remembered.length = 0;
  caseBuilds.length = 0;
  project.status = 'Awaiting Approval';
  project.pendingApproval = {
    phase: 'validation',
    issue: { vmName: 'cp', key: 'cluster-node-not-ready', output: '0/2 Ready' },
    matched_id: 'cluster-node-not-ready',
    root_cause: 'kubelet is not ready',
    confidence: 0.91,
    remediation_plan: [{ action: 'manual_review', description: 'Fix kubelet', command: 'fix-readiness.sh' }],
  };

  const approved = await approveAndResume(project);

  assert.equal(approved.status, 'Ready');
  assert.equal(provisionCalls, 0, 'an already installed cluster must not be provisioned again');
  assert.equal(applyCalls, 1);
  assert.deepEqual(outcomes.map(({ matchedId, success }) => ({ matchedId, success })), [
    { matchedId: 'cluster-node-not-ready', success: true },
  ]);
  assert.equal(outcomes[0].case.commands[0], 'fix-readiness.sh');
  assert.equal(caseBuilds.length, 1);
  assert.equal(caseBuilds[0].vmName, 'cp');
  assert.equal(remembered.length, 1);
  assert.equal(remembered[0].vmName, 'cp');
  assert.equal(remembered[0].payload.entries[0].command, 'fix-readiness.sh');
  assert.equal(remembered[0].payload.verification.success, true);
});

test('preflight skips a check that an earlier fix already cleared', async () => {
  // RKE2 run 2026-12-12: loading br_netfilter also set
  // net.bridge.bridge-nf-call-iptables=1, but the bridge check from the stale
  // issue list was still sent to the AI, which proposed an unrelated fix.
  const project = makeProject();
  project.discovery.cp = { connection: 'Connected', brNetfilter: false, bridge: 0 };
  diffImpl = (discovery) => {
    const d = discovery.cp || {};
    const issues = [];
    if (!d.brNetfilter) issues.push({ vmName: 'cp', key: 'missing-br-netfilter', label: 'br_netfilter loaded' });
    if (d.bridge !== 1) issues.push({ vmName: 'cp', key: 'sysctl-bridge-nf-call-iptables', label: 'bridge-nf-call-iptables = 1' });
    return issues;
  };
  // The br_netfilter fix makes both checks pass on the next discovery.
  discoveryImpl = () => ({ connection: 'Connected', brNetfilter: true, bridge: 1 });
  repairKeys.length = 0;
  validationResponses = [passing];

  const result = await runSetup(project);

  assert.deepEqual(repairKeys, ['cp:missing-br-netfilter'], 'only the check that was still failing went to the AI');
  assert.equal(result.status, 'Ready');
  diffImpl = () => [];
  discoveryImpl = () => ({ connection: 'Connected' });
});

test('validation waits for a freshly started cluster to settle before repairing', async () => {
  // RKE2 run 2026-12-12: validation ran 30s after the agent started and failed
  // "0/2 Ready, CoreDNS Pending" on a cluster that was healthy minutes later.
  process.env.VALIDATION_SETTLE_SECONDS = '5';
  process.env.VALIDATION_POLL_SECONDS = '1';
  try {
    const project = makeProject();
    validationResponses = [[failing, ...passing], passing];
    repairKeys.length = 0;
    const events = [];
    const result = await runSetup(project, (event) => events.push(event));
    assert.equal(result.status, 'Ready');
    assert.deepEqual(repairKeys, [], 'a cluster that settles on its own is not sent to the AI');
    assert.ok(events.some((e) => e.type === 'log' && /Waiting for the cluster to settle/.test(e.entry.output)));
  } finally {
    process.env.VALIDATION_SETTLE_SECONDS = '0';
    delete process.env.VALIDATION_POLL_SECONDS;
  }
});

test('re-running setup on a provisioned cluster resumes at validation', async () => {
  const project = makeProject();
  validationResponses = [passing];
  await runSetup(project); // provisions once and records the plan
  assert.ok(project.provisionedSignature);
  provisionCalls = 0;
  validationResponses = [passing];
  const events = [];
  const result = await runSetup(project, (event) => events.push(event));
  assert.equal(provisionCalls, 0, 'RKE2 is not reinstalled');
  assert.equal(result.status, 'Ready');
  assert.ok(events.some((e) => e.type === 'log' && /skipping to validation/.test(e.entry.output)));
  project.cni = 'Canal'; // a changed plan provisions again
  validationResponses = [passing];
  await runSetup(project);
  assert.equal(provisionCalls, 1);
});

test('health check on a running cluster sends a persistent failure to the AI and records the result', async () => {
  const project = makeProject();
  validationResponses = [passing];
  await runSetup(project);
  assert.equal(project.status, 'Ready');
  const firstCheck = project.healthCheckedAt;
  assert.ok(firstCheck);

  // Later a pod breaks: the health check confirms it, the harness repairs it, re-validation passes.
  validationResponses = [[failing, ...passing], passing];
  repairKeys.length = 0;
  const events = [];
  await checkHealth(project, (event) => events.push(event));
  assert.deepEqual(repairKeys, ['cp:cluster-node-not-ready']);
  assert.equal(project.status, 'Ready');
  assert.ok(events.some((e) => e.type === 'log' && /^Cluster healthy/.test(e.entry.output)));

  // Not provisioned yet: nothing to check.
  await assert.rejects(checkHealth(makeProject()), /not provisioned/);
});
