const test = require('node:test');
const assert = require('node:assert/strict');

const projectService = require('../src/services/projectService.ts');
const adapters = require('../src/services/kubernetesAdapters.ts');
const { buildDesiredState, ensureDesiredState } = require('../src/services/requirementEngine.ts');
const { generateDiff } = require('../src/services/preflightEngine.ts');
const { getAdapter } = require('../src/services/provisioner.ts');

const PROJECT = (method, cni) => ({
  type: 'kubernetes',
  name: 'Cluster',
  kubernetesVersion: 'v1.34.1',
  provisioningMethod: method,
  cni,
  podCidr: '10.244.0.0/16',
  serviceCidr: '10.96.0.0/12',
  vms: [{ name: 'cp', ip: '10.0.0.10', credentialRef: 'ssh-cred', role: 'Control Plane' }],
});

test('all 15 method x CNI combinations validate and expose an explicit mode', () => {
  for (const method of adapters.PROVISIONING_METHODS) {
    for (const cni of adapters.CNI_OPTIONS) {
      // existing projects keep their method, including the retired Kubespray
      assert.deepEqual(projectService.validateProjectConfig(PROJECT(method, cni), { existingMethod: method }), [], `${method} + ${cni} should validate`);
      assert.deepEqual(adapters.validateDistribution(PROJECT(method, cni)), [], `${method} + ${cni} adapter should validate`);
      const support = adapters.cniSupport(method, cni);
      assert.ok(support, `${method} + ${cni} has an explicit CNI path`);
      assert.ok(support.mode && support.value !== undefined);
      const query = adapters.cniHealthQuery({ provisioningMethod: method, cni });
      assert.match(query, /^-[a-z]+ .* get pods -l /);
    }
  }
});

test('invalid methods, CNIs and method-specific combinations are rejected', () => {
  assert.ok(projectService.validateProjectConfig(PROJECT('K3s', 'Calico')).some((e) => /Provisioning method/.test(e)));
  assert.ok(projectService.validateProjectConfig(PROJECT('RKE2', 'Unknown')).some((e) => /CNI must be/.test(e)));
  delete adapters.CNI_MATRIX.RKE2.Canal;
  try {
    assert.ok(adapters.validateDistribution(PROJECT('RKE2', 'Canal')).some((e) => /not supported/.test(e)));
  } finally {
    adapters.CNI_MATRIX.RKE2.Canal = { mode: 'builtin', value: 'canal' };
  }
});

test('desiredState rebuilds when the distribution or CNI changes', () => {
  const project = PROJECT('RKE2', 'Calico');
  ensureDesiredState(project);
  const first = project.desiredState;
  assert.equal(first.provisioningMethod, 'RKE2');
  assert.equal(first.cniMode, 'builtin');
  assert.ok(!first.checks.includes('kubespray-python-missing'));

  project.cni = 'Weave';
  ensureDesiredState(project);
  assert.notEqual(project.desiredState, first, 'a new CNI must produce a new desired state');
  assert.equal(project.desiredState.cniMode, 'manifest');
  assert.equal(project.desiredState.cniValue, 'none');

  project.provisioningMethod = 'Kubespray';
  ensureDesiredState(project);
  assert.equal(project.desiredState.provisioningMethod, 'Kubespray');
  assert.ok(project.desiredState.checks.includes('kubespray-python-missing'));
  assert.ok(project.desiredState.discoveryFacts.includes('python3Available'));

  const before = project.desiredState;
  ensureDesiredState(project);
  assert.equal(project.desiredState, before, 'an unchanged config must not churn desired state');
});

test('preflight only runs checks required by the selected distribution', () => {
  const discovery = {
    cp: {
      connection: 'Connected',
      ip: '10.0.0.10',
      role: 'Control Plane',
      cpuCores: 2,
      ramGb: 4,
      swapEnabled: false,
      kernelModules: { br_netfilter: true, overlay: true },
      sysctl: { 'net.bridge.bridge-nf-call-iptables': 1, 'net.ipv4.ip_forward': 1 },
      dnsResolves: true,
      existingK8sLeftovers: false,
      timeSynced: true,
      python3Available: false,
    },
  };
  const rke2 = buildDesiredState(PROJECT('RKE2', 'Calico'));
  assert.equal(generateDiff(discovery, rke2).filter((i) => i.key === 'kubespray-python-missing').length, 0);
  const kubespray = buildDesiredState(PROJECT('Kubespray', 'Calico'));
  assert.equal(generateDiff(discovery, kubespray).filter((i) => i.key === 'kubespray-python-missing').length, 1);
});

test('post-install validation failures map to canonical harness keys', () => {
  const base = { method: 'RKE2', cni: 'Calico' };
  assert.equal(adapters.validationIssueKey({ ...base, key: 'control-plane-reachable' }), 'cluster-control-plane-unreachable');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'kubeconfig-selected' }), 'cluster-kubeconfig-missing');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'distribution-service' }), 'cluster-service-not-running');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'node-readiness' }), 'cluster-node-not-ready');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'coredns' }), 'cluster-coredns-not-ready');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'pod-health' }), 'cluster-pod-not-healthy');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'service-networking' }), 'cluster-service-networking-failed');
  assert.equal(adapters.validationIssueKey({ ...base, key: 'other' }), 'cluster-validation-failed');
  assert.equal(
    adapters.validationIssueKey({ method: 'kubeadm', cni: 'Flannel', key: 'cni-health', detail: 'weave pods not found in kube-system' }),
    'kubeadm-cni-install-failed',
  );
  assert.equal(
    adapters.validationIssueKey({ method: 'Kubespray', cni: 'Weave', key: 'cni-health', detail: 'cni crashloop' }),
    'kubespray-cni-deploy-failed',
  );
});

test('repair target maps controller failures to a real host', () => {
  const vms = PROJECT('Kubespray', 'Calico').vms;
  const target = adapters.repairTarget({
    method: 'Kubespray',
    err: { vm: { name: 'kubespray-runner' } },
    vms,
  });
  assert.equal(target.name, 'cp');

  const named = adapters.repairTarget({ method: 'RKE2', err: { vm: { name: 'cp' } }, vms });
  assert.equal(named.name, 'cp');
  assert.equal(getAdapter('RKE2').repairTarget({ name: 'cp' }, vms).name, 'cp');
});
