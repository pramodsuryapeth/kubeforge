const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');

// After an approved fix, provisioning must continue from the step that failed,
// not reinstall RKE2 from step 1. SSH and the vault are stubbed; the real
// provisioningAdapters control flow runs.
function stub(moduleName, exports) {
  const file = require.resolve(`../src/services/${moduleName}.ts`);
  mock.module(pathToFileURL(file).href, { namedExports: exports, defaultExport: exports });
}

const ran = [];
let failAgentStart = true;

stub('cryptoVault', { getCredential: async () => ({ authType: 'key', secret: 'test-key' }) });
stub('sshClient', {
  withConnection: async (vm, _credential, fn) => fn({ vm }),
  exec: async (conn, command) => {
    ran.push(`${conn.vm.name}: ${command.replace(/\n/g, ' ; ')}`);
    if (command === 'cat /var/lib/rancher/rke2/server/node-token') return { stdout: 'K10token\n', stderr: '', code: 0 };
    if (command === 'kubeadm token create --print-join-command') return { stdout: 'kubeadm join 10.0.0.10:6443 --token abc --discovery-token-ca-cert-hash sha256:x\n', stderr: '', code: 0 };
    if (command === 'systemctl enable --now rke2-agent' && failAgentStart) {
      return { stdout: '', stderr: 'Job for rke2-agent.service failed', code: 1 };
    }
    return { stdout: '', stderr: '', code: 0 };
  },
  shellSingleQuote: (s) => `'${String(s).replace(/'/g, "'\\''")}'`,
});

const project = {
  name: 'Cluster',
  provisioningMethod: 'RKE2',
  cni: 'Calico',
  podCidr: '10.244.0.0/16',
  serviceCidr: '10.96.0.0/12',
  discovery: {},
};
const vms = [
  { name: 'cp', ip: '10.0.0.10', username: 'root', role: 'Control Plane', credentialRef: 'c' },
  { name: 'w1', ip: '10.0.0.11', username: 'root', role: 'Worker', credentialRef: 'c' },
];

test('provisioning resumes from the failed step after a fix', async () => {
  const { provisionCluster, ProvisionError } = await import('../src/services/provisioningAdapters.ts');
  const checkpoint = { signature: 'plan', done: [] };

  await assert.rejects(provisionCluster({ ...project, vms }, { vms, checkpoint }), ProvisionError);
  const firstRun = ran.splice(0);
  assert.ok(firstRun.some((line) => line.startsWith('cp: ') && line.includes('rke2-install.sh')), 'server installed on first run');
  assert.equal(firstRun[firstRun.length - 1], 'w1: systemctl enable --now rke2-agent');
  assert.ok(checkpoint.done.length > 0);
  assert.ok(!checkpoint.done.some((id) => id.startsWith('w1|Start RKE2 agent')), 'failed step is not marked done');

  failAgentStart = false; // the approved fix worked
  const logs = [];
  await provisionCluster({ ...project, vms }, { vms, checkpoint, onLog: (entry) => logs.push(entry) });
  const resumed = ran.splice(0);
  assert.deepEqual(resumed, [
    'cp: cat /var/lib/rancher/rke2/server/node-token', // output is needed for the join config: always re-read
    'w1: systemctl enable --now rke2-agent',
  ]);
  assert.ok(logs.some((entry) => /Resuming: \d+ step\(s\) already completed/.test(entry.output)));
  assert.ok(logs.some((entry) => String(entry.output).startsWith('[SKIP]')));
});

test('without a checkpoint provisioning runs every step (unchanged behaviour)', async () => {
  const { provisionCluster } = await import('../src/services/provisioningAdapters.ts');
  failAgentStart = false;
  await provisionCluster({ ...project, vms }, { vms });
  const all = ran.splice(0);
  assert.ok(all.some((line) => line === 'cp: swapoff -a'));
  assert.ok(all.some((line) => line.includes('rke2-install.sh')));
  assert.equal(all[all.length - 1], 'w1: systemctl enable --now rke2-agent');
});

test('each RKE2 node gets its project VM name, even when the VMs share a hostname', async () => {
  const { provisionCluster, rke2NodeName } = await import('../src/services/provisioningAdapters.ts');
  failAgentStart = false;
  await provisionCluster({ ...project, vms }, { vms });
  const configs = ran.splice(0).filter((line) => line.includes('/etc/rancher/rke2/config.yaml'));
  assert.ok(configs.some((line) => line.startsWith('cp: ') && line.includes('node-name: cp')));
  assert.ok(configs.some((line) => line.startsWith('w1: ') && line.includes('node-name: w1')));
  assert.equal(rke2NodeName({ name: 'Worker_01 ' }), 'worker-01');
});

test('the cluster join token never reaches the execution log', async () => {
  const { provisionCluster } = await import('../src/services/provisioningAdapters.ts');
  failAgentStart = false;
  const logs = [];
  await provisionCluster({ ...project, vms }, { vms, onLog: (entry) => logs.push(entry) });
  ran.splice(0);
  const tokenLog = logs.find((entry) => entry.command === 'Retrieve cluster join token');
  assert.equal(tokenLog.output, '[OK] (secret value hidden)');
  assert.ok(!JSON.stringify(logs).includes('K10token'));
});

test('RKE2 Calico health is checked where the Tigera operator runs it', async () => {
  const { cniHealthQuery, cniNamespace } = await import('../src/services/kubernetesAdapters.ts');
  assert.equal(cniNamespace('RKE2', 'Calico'), 'calico-system');
  assert.equal(cniHealthQuery({ provisioningMethod: 'RKE2', cni: 'Calico' }), '-n calico-system get pods -l k8s-app=calico-node --no-headers');
  assert.equal(cniNamespace('RKE2', 'Canal'), 'kube-system');
});

test('kubeadm adds the pkgs.k8s.io repository, configures containerd and names every node', async () => {
  const { provisionCluster } = await import('../src/services/provisioningAdapters.ts');
  ran.splice(0);
  const kubeadm = { ...project, provisioningMethod: 'kubeadm', kubernetesVersion: '1.30', vms };
  await provisionCluster(kubeadm, { vms });
  const all = ran.splice(0);
  const cp = all.filter((line) => line.startsWith('cp: '));
  const repo = cp.findIndex((line) => line.includes('pkgs.k8s.io/core:/stable:/v1.30/deb/ /'));
  const install = cp.findIndex((line) => line.includes('apt-get install -y -qq containerd kubelet kubeadm kubectl'));
  assert.ok(repo >= 0 && install > repo, 'repository is added before the packages are installed');
  assert.ok(cp.some((line) => line.includes('SystemdCgroup = true')));
  assert.ok(cp.some((line) => line.includes('--node-name=cp')));
  assert.ok(all.some((line) => line.startsWith('w1: ') && line.includes('--node-name=w1')));
});
