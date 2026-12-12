const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const provisioner = require('../src/services/provisioner.ts');
const { CNI_MATRIX, PROVISIONING_METHODS, CNI_OPTIONS } = require('../src/services/kubernetesAdapters.ts');

const project = (overrides = {}) => ({
  name: 'Cluster',
  provisioningMethod: 'RKE2',
  cni: 'Canal',
  podCidr: '10.244.0.0/16',
  serviceCidr: '10.96.0.0/12',
  ...overrides,
});

const vms = [
  { name: 'cp', ip: '10.0.0.10', username: 'cloudhedge', role: 'Control Plane', credentialRef: 'ssh-cred', port: 22 },
  { name: 'w1', ip: '10.0.0.11', username: 'cloudhedge', role: 'Worker', credentialRef: 'ssh-cred', port: 2222 },
];

test('shared host preparation and DNS derivation stay deterministic', () => {
  assert.deepEqual(provisioner.COMMON_PREP.map((s) => s.command), [
    'swapoff -a',
    "sed -i '/ swap / s/^/#/' /etc/fstab",
    'modprobe overlay',
    'modprobe br_netfilter',
    'sysctl -w net.ipv4.ip_forward=1',
    'sysctl -w net.bridge.bridge-nf-call-iptables=1',
  ]);
  assert.equal(provisioner.deriveClusterDNS('10.96.0.0/12'), '10.96.0.10');
  assert.equal(provisioner.deriveClusterDNS('172.20.0.0/16'), '172.20.0.10');
});

test('each adapter exposes the full install lifecycle', () => {
  for (const method of PROVISIONING_METHODS) {
    const adapter = provisioner.getAdapter(method);
    assert.ok(adapter, `${method} adapter exists`);
    for (const fn of ['provision', 'uninstall', 'cleanupBeforeRetry', 'validateConfig', 'repairIssueKey', 'repairTarget']) {
      assert.equal(typeof adapter[fn], 'function', `${method}.${fn}`);
    }
    assert.ok(Array.isArray(adapter.kubeconfigPaths), `${method} kubeconfig paths`);
    assert.equal(adapter.cniMap, CNI_MATRIX[method]);
  }
});

test('RKE2 config honours every CNI without a silent fallback', () => {
  for (const [cni, support] of Object.entries(CNI_MATRIX.RKE2)) {
    const config = provisioner.buildRke2ServerConfig(project({ cni }));
    assert.match(config, new RegExp(`^cni: ${support.value}$`, 'm'));
  }
  assert.match(provisioner.buildRke2ServerConfig(project({ cni: 'Flannel' })), /cluster-cidr: 10\.244\.0\.0\/16/);
  assert.match(provisioner.buildRke2ServerConfig(project({ cni: 'Weave' })), /cluster-dns: 10\.96\.0\.10/);
  assert.match(provisioner.buildRke2NodeConfig('10.0.0.10', 'token'), /server: https:\/\/10\.0\.0\.10:9345/);
});

test('kubeadm CNI command plans are explicit for every supported plugin', () => {
  const calico = provisioner.buildKubeadmCniCommands(project({ cni: 'Calico' }));
  assert.ok(calico.some((s) => /tigera-operator/.test(s.command)));
  assert.ok(!calico.some((s) => /VXLAN/.test(s.command)));

  const canal = provisioner.buildKubeadmCniCommands(project({ cni: 'Canal' }));
  assert.ok(canal.some((s) => /VXLANCrossSubnet/.test(s.command)));

  const cilium = provisioner.buildKubeadmCniCommands(project({ cni: 'Cilium' }));
  assert.ok(cilium.some((s) => /cilium install.*10\.244\.0\.0\/16/.test(s.command)));

  const flannel = provisioner.buildKubeadmCniCommands(project({ cni: 'Flannel' }));
  assert.ok(flannel.some((s) => /kube-flannel\.yml/.test(s.command)));

  const weave = provisioner.buildKubeadmCniCommands(project({ cni: 'Weave' }));
  assert.ok(weave.some((s) => /IPALLOC_RANGE=10\.244\.0\.0\/16/.test(s.command)));

  assert.equal(provisioner.buildKubeadmCniCommands(project({ cni: 'Unknown' })), null);
});

test('Kubespray inventory carries roles, SSH details and the exact CNI value', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kubeforge-inventory-'));
  try {
    for (const [cni, support] of Object.entries(CNI_MATRIX.Kubespray)) {
      const inventoryPath = provisioner.writeKubesprayInventory(project({ cni }), vms, dir);
      const inventory = fs.readFileSync(inventoryPath, 'utf8');
      const groupVars = fs.readFileSync(path.join(dir, 'inventory', 'kubeforge', 'group_vars', 'k8s_cluster', 'k8s-cluster.yml'), 'utf8');
      assert.match(inventory, /\[kube_control_plane\]/);
      assert.match(inventory, /cp ansible_host=10\.0\.0\.10.*ansible_user=cloudhedge.*ansible_port=22/);
      assert.match(inventory, /w1 ansible_host=10\.0\.0\.11.*ansible_port=2222/);
      assert.match(groupVars, new RegExp(`^kube_network_plugin: ${support.value}$`, 'm'));
      assert.match(groupVars, /^kube_pods_subnet: 10\.244\.0\.0\/16$/m);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Kubespray reports a missing checkout through the provisioning log, not the SSH runner', async () => {
  const previous = process.env.KUBESPRAY_PATH;
  delete process.env.KUBESPRAY_PATH;
  const logs = [];
  const forbiddenRunOn = async () => { throw new Error('Kubespray must not use the SSH runner'); };
  try {
    await assert.rejects(
      provisioner.getAdapter('Kubespray').provision(
        project({ provisioningMethod: 'Kubespray', cni: 'Calico' }), vms, forbiddenRunOn,
        (entry) => logs.push(entry),
      ),
      (err) => err.name === 'ProvisionError'
        && /check KUBESPRAY_PATH/.test(err.message)
        && /KUBESPRAY_PATH is not set/.test(err.result.stderr),
    );
    assert.ok(logs.some((entry) => /KUBESPRAY_PATH is not set/.test(entry.output)));
  } finally {
    if (previous === undefined) delete process.env.KUBESPRAY_PATH;
    else process.env.KUBESPRAY_PATH = previous;
  }
});

test('Kubespray runs a real ansible-playbook with the generated inventory', async (t) => {
  let ansibleAvailable = true;
  try {
    execFileSync('ansible-playbook', ['--version'], { stdio: 'ignore' });
  } catch {
    ansibleAvailable = false;
  }
  if (!ansibleAvailable) return t.skip('ansible-playbook is not installed on this host');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kubeforge-kubespray-run-'));
  const playbook = [
    '- hosts: localhost',
    '  connection: local',
    '  gather_facts: false',
    '  tasks:',
    '    - name: generated inventory has the project roles and hosts',
    '      assert:',
    '        that:',
    "          - \"'cp' in groups['kube_control_plane']\"",
    "          - \"'w1' in groups['kube_node']\"",
    "          - \"hostvars['cp']['ansible_host'] == '10.0.0.10'\"",
    '    - name: record that this playbook actually ran',
    '      copy:',
    '        content: ok',
    '        dest: "{{ playbook_dir }}/playbook-ran"',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'cluster.yml'), playbook);
  fs.writeFileSync(path.join(dir, 'reset.yml'), playbook);

  // No real VMs here: stub only credential/host-key preparation and the SSH
  // ping; the playbook itself still runs through the real ansible-playbook.
  const runner = require('../src/services/kubesprayRunner.ts').default;
  const secrets = path.join(dir, 'secrets.yml');
  fs.writeFileSync(secrets, 'all:\n  hosts: {}\n');
  t.mock.method(runner, 'prepareAnsible', async () => ({ dir, env: {}, secretsInventory: secrets, secrets: [], cleanup: () => {} }));
  const realRun = runner.runAnsible;
  t.mock.method(runner, 'runAnsible', (binary, args, ctx, opts) => (binary === 'ansible'
    ? Promise.resolve({ code: 0, timedOut: false, output: '', failures: [], recap: '' })
    : realRun(binary, args, ctx, opts)));

  const previous = process.env.KUBESPRAY_PATH;
  process.env.KUBESPRAY_PATH = dir;
  try {
    const adapter = provisioner.getAdapter('Kubespray');
    const kproj = project({ provisioningMethod: 'Kubespray', cni: 'Calico' });
    const logs = [];
    const forbiddenRunOn = async () => { throw new Error('Kubespray must not use the SSH runner'); };

    await adapter.provision(kproj, vms, forbiddenRunOn, (entry) => logs.push(entry));
    assert.ok(fs.existsSync(path.join(dir, 'playbook-ran')), 'ansible-playbook executed');
    const inventory = fs.readFileSync(path.join(dir, 'inventory', 'kubeforge', 'hosts.ini'), 'utf8');
    assert.match(inventory, /\[kube_control_plane\]/);
    const groupVars = fs.readFileSync(path.join(dir, 'inventory', 'kubeforge', 'group_vars', 'k8s_cluster', 'k8s-cluster.yml'), 'utf8');
    assert.match(groupVars, /^kube_network_plugin: calico$/m);
    assert.ok(logs.some((entry) => /Generated inventory/.test(entry.command)));
    assert.ok(logs.some((entry) => /ansible-playbook/.test(entry.command)));

    fs.rmSync(path.join(dir, 'playbook-ran'), { force: true });
    await adapter.uninstall(kproj, { vms, onLog: (entry) => logs.push(entry) });
    assert.ok(fs.existsSync(path.join(dir, 'playbook-ran')), 'reset playbook executed');
  } finally {
    if (previous === undefined) delete process.env.KUBESPRAY_PATH;
    else process.env.KUBESPRAY_PATH = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unsupported values never fall back to another method or CNI', () => {
  assert.equal(provisioner.mapCniForRke2('Unknown'), null);
  assert.equal(provisioner.mapCniForKubespray('Unknown'), null);
  assert.throws(() => provisioner.buildRke2ServerConfig(project({ cni: 'Unknown' })), /Unsupported RKE2 CNI/);
  for (const method of PROVISIONING_METHODS) {
    for (const cni of CNI_OPTIONS) {
      assert.equal(typeof provisioner.getAdapter(method).cniMap[cni], 'object', `${method} + ${cni}`);
    }
  }
});
