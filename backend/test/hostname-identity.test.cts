const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');

function stub(moduleName, exports) {
  const file = require.resolve(`../src/services/${moduleName}.ts`);
  mock.module(pathToFileURL(file).href, { namedExports: exports, defaultExport: exports });
}

const ran = [];
stub('cryptoVault', { getCredential: async () => ({ authType: 'password', secret: 'pw' }) });
stub('sshClient', {
  withConnection: async (vm, _c, fn) => fn({ vm }),
  exec: async (conn, command) => {
    ran.push(`${conn.vm.name}: ${command}`);
    const name = /hostnamectl set-hostname (\S+)/.exec(command);
    return { code: 0, stdout: name ? `${name[1]}\n` : '', stderr: '' };
  },
  shellSingleQuote: (s) => `'${s}'`,
});

const project = () => ({
  vms: [
    { name: 'master-01', ip: '192.168.1.59', role: 'Control Plane', credentialRef: 'c' },
    { name: 'worker-01', ip: '192.168.1.72', role: 'Worker', credentialRef: 'c' },
  ],
  discovery: {
    'master-01': { connection: 'Connected', hostname: 'pramod' },
    'worker-01': { connection: 'Connected', hostname: 'pramod' },
  },
  executionLog: [],
});

test('discovery facts reveal cloned VMs that share a hostname', async () => {
  const { hostnameReport, describeReport } = await import('../src/services/hostnameIdentity.ts');
  const report = hostnameReport(project());
  assert.equal(report.ok, false);
  assert.deepEqual(report.duplicates, [{ hostname: 'pramod', vms: ['master-01', 'worker-01'] }]);
  assert.deepEqual(report.suggestions, { 'master-01': 'master-01', 'worker-01': 'worker-01' });
  assert.match(describeReport(report), /master-01 and worker-01 all use the hostname "pramod"/);
  const p = project();
  p.discovery['worker-01'].hostname = 'localhost';
  assert.equal(hostnameReport(p).invalid[0].vm, 'worker-01');
});

test('user-chosen hostnames are validated, applied and logged with a rollback', async () => {
  const { applyHostnames, hostnameProblem } = await import('../src/services/hostnameIdentity.ts');
  assert.equal(hostnameProblem('worker_01'), 'may use only a-z, 0-9 and "-", up to 63 characters, not starting or ending with "-"');
  assert.equal(hostnameProblem('Worker'), 'must be lowercase');

  await assert.rejects(applyHostnames(project(), { 'worker-01': 'pramod' }), /would be used by both master-01 and worker-01/);
  await assert.rejects(applyHostnames(project(), { 'worker-01': 'bad name' }), /may use only/);
  assert.equal(ran.length, 0, 'nothing runs when the names are invalid');

  const p = project();
  const { results, report } = await applyHostnames(p, { 'master-01': 'k8s-master-01', 'worker-01': 'k8s-worker-01' });
  assert.deepEqual(results.map((r) => [r.vm, r.from, r.to, r.ok]), [
    ['master-01', 'pramod', 'k8s-master-01', true],
    ['worker-01', 'pramod', 'k8s-worker-01', true],
  ]);
  assert.equal(report.ok, true);
  assert.equal(p.executionLog.length, 2);
  assert.match(p.executionLog[0].rollbackCommand, /hostnamectl set-hostname pramod/);
  assert.match(ran[0], /preserve_hostname: true/);
  assert.match(ran[0], /127\.0\.1\.1 k8s-master-01/);
});

test('install failures route to the playbook for their real cause', async () => {
  const { repairIssueKey } = await import('../src/services/kubernetesAdapters.ts');
  const key = (method, output, command = '') => repairIssueKey({ method, output, command });
  assert.equal(key('kubeadm', 'E: Unable to locate package kubelet', 'apt-get install -y containerd kubelet kubeadm kubectl'), 'kubernetes-apt-repo-missing');
  assert.equal(key('kubeadm', '[ERROR Port-6443]: Port 6443 is in use'), 'kubeadm-already-initialized');
  assert.equal(key('kubeadm', "[kubelet-check] It seems like the kubelet isn't running or healthy."), 'kubeadm-kubelet-not-healthy');
  assert.equal(key('kubeadm', '[ERROR CRI]: container runtime is not running'), 'container-runtime-not-running');
  assert.equal(key('Kubespray', 'fatal: [w1]: FAILED! => {"msg": "Missing sudo password"} calico'), 'kubespray-become-password-missing');
  assert.equal(key('Kubespray', 'TASK [download : Download_file | Download item] urlopen error calico'), 'kubespray-download-failed');
  assert.equal(key('Kubespray', 'TASK [etcd : Configure | Wait for etcd cluster to be healthy]'), 'kubespray-etcd-unhealthy');
  assert.equal(key('RKE2', 'node password rejected, duplicate hostname or contents of /etc/rancher/node/password may not match server'), 'duplicate-node-name');
});
