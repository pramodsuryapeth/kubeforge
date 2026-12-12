// Cloud VMs (AWS / Azure), the new catalog products and multi-product install plans.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || 'c'.repeat(64);

const discovery = require('../src/services/discoveryEngine.ts');
const adapters = require('../src/services/provisioningAdapters.ts');
const provisioner = require('../src/services/provisioner.ts');
const { connectionHint } = require('../src/services/connectionEngine.ts');
const catalog = require('../src/install/catalog.ts');
const preflight = require('../src/install/preflight.ts');
const installer = require('../src/install/installer.ts').default;
const hostStatus = require('../src/install/hostStatus.ts').default;
const batch = require('../src/services/softwareBatch.ts');

const SCRIPTS = path.join(__dirname, '..', 'scripts');

/* ------------------------------------------------------------ cloud discovery */
test('cloud provider is read from DMI strings', () => {
  assert.equal(discovery.detectCloud('Amazon EC2 t3.medium Amazon EC2 '), 'aws');
  assert.equal(discovery.detectCloud('Microsoft Corporation Virtual Machine Microsoft Corporation 7783-7084-3265-9085-8269-3286-77 '), 'azure');
  assert.equal(discovery.detectCloud('Google Google Compute Engine'), 'gcp');
  assert.equal(discovery.detectCloud('VMware, Inc. VMware Virtual Platform'), '');
  assert.equal(discovery.detectCloud(''), '');
});

test('a public IP that is not on any interface is NAT: the private address is used between nodes', () => {
  const nat = discovery.addressFacts('3.120.10.5', '172.31.5.10 10.42.0.1 ', '172.31.5.10');
  assert.equal(nat.natDetected, true);
  assert.equal(nat.privateIp, '172.31.5.10');
  const direct = discovery.addressFacts('10.0.0.11', '10.0.0.11 ', '10.0.0.11');
  assert.equal(direct.natDetected, false);
  assert.equal(direct.privateIp, '10.0.0.11');
  // No interface data (old discovery / command missing) never claims NAT.
  assert.equal(discovery.addressFacts('3.1.1.1', '', '').natDetected, false);
});

/* ------------------------------------------------------------ cluster addressing */
const cloudProject = (overrides = {}) => ({
  name: 'aws', provisioningMethod: 'RKE2', cni: 'Canal', podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12',
  vms: [
    { name: 'cp', ip: '3.120.10.5', role: 'Control Plane', username: 'ubuntu', port: 22 },
    { name: 'w1', ip: '3.120.10.6', role: 'Worker', username: 'ubuntu', port: 22, privateIp: '172.31.5.11' },
  ],
  discovery: { cp: { natDetected: true, privateIp: '172.31.5.10' }, w1: { natDetected: true, privateIp: '172.31.5.99' } },
  ...overrides,
});

test('clusterIp prefers the manual private IP, then the discovered one, then the connect IP', () => {
  const p = cloudProject();
  assert.equal(adapters.clusterIp(p, p.vms[0]), '172.31.5.10');
  assert.equal(adapters.clusterIp(p, p.vms[1]), '172.31.5.11', 'a manual private IP wins over discovery');
  const onPrem = { discovery: { a: { natDetected: false, privateIp: '10.0.0.5' } } };
  assert.equal(adapters.clusterIp(onPrem, { name: 'a', ip: '10.0.0.5' }), '10.0.0.5');
  assert.equal(adapters.clusterIp({}, { name: 'x', ip: '10.0.0.9' }), '10.0.0.9');
});

test('RKE2 adds the public control-plane IP to tls-san only on cloud VMs', () => {
  assert.match(adapters.buildRke2ServerConfig(cloudProject()), /tls-san:\n {2}- 3\.120\.10\.5\n/);
  const onPrem = cloudProject({ vms: [{ name: 'cp', ip: '10.0.0.10', role: 'Control Plane' }], discovery: {} });
  assert.doesNotMatch(adapters.buildRke2ServerConfig(onPrem), /tls-san/);
});

test('kubeadm advertises the private address and adds the public IP as a certificate SAN', () => {
  const p = cloudProject({ provisioningMethod: 'kubeadm' });
  const cmd = adapters.kubeadmInitCommand(p, p.vms[0]);
  assert.match(cmd, /--apiserver-advertise-address=172\.31\.5\.10/);
  assert.match(cmd, /--apiserver-cert-extra-sans=3\.120\.10\.5/);
  const plain = adapters.kubeadmInitCommand({ podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12', discovery: {} }, { name: 'cp', ip: '10.0.0.10' });
  assert.equal(plain, 'kubeadm init --pod-network-cidr=10.244.0.0/16 --service-cidr=10.96.0.0/12 --node-name=cp');
});

test('Kubespray connects to the public IP but uses private addresses inside the cluster', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-kubespray-'));
  try {
    const p = cloudProject({ provisioningMethod: 'Kubespray' });
    const inventory = fs.readFileSync(provisioner.writeKubesprayInventory(p, p.vms, dir), 'utf8');
    assert.match(inventory, /cp ansible_host=3\.120\.10\.5 ip=172\.31\.5\.10 access_ip=172\.31\.5\.10/);
    assert.match(inventory, /w1 ansible_host=3\.120\.10\.6 ip=172\.31\.5\.11 access_ip=172\.31\.5\.11/);
    const vars = fs.readFileSync(path.join(dir, 'inventory', 'kubeforge', 'group_vars', 'k8s_cluster', 'k8s-cluster.yml'), 'utf8');
    assert.match(vars, /supplementary_addresses_in_ssl_keys:\n {2}- 3\.120\.10\.5/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/* ------------------------------------------------------------ connection hints */
test('connection failures get a cloud-aware next step', () => {
  assert.match(connectionHint('connect ETIMEDOUT 3.1.1.1:22', { os: 'linux', port: 22 }), /security group.*NSG/s);
  assert.match(connectionHint('connect ECONNREFUSED 3.1.1.1:5986', { os: 'windows', port: 5986 }), /WinRM HTTPS listener/);
  assert.match(connectionHint('All configured authentication methods failed', { os: 'linux' }), /ec2-user.*azureuser/s);
  assert.match(connectionHint('401 Unauthorized', { os: 'windows' }), /Administrator/);
  assert.equal(connectionHint('something unexpected', { os: 'linux' }), '');
});

/* ------------------------------------------------------------ new catalog products */
test('Redis, Node Exporter and Windows Exporter are in the catalog with scripts and uninstallers on disk', () => {
  const ids = catalog.publicCatalog().map((c) => c.id);
  for (const id of ['redis', 'node-exporter', 'windows-exporter']) assert.ok(ids.includes(id), id);
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'linux', catalog.resolve('redis', 'linux').script)));
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'linux', catalog.resolve('node-exporter', 'linux').script)));
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'windows', catalog.resolve('windows-exporter', 'windows').script)));
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'linux', catalog.uninstallScript('redis', 'linux'))));
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'linux', catalog.uninstallScript('node-exporter', 'linux'))));
  assert.ok(fs.existsSync(path.join(SCRIPTS, 'windows', catalog.uninstallScript('windows-exporter', 'windows'))));
  assert.throws(() => catalog.resolve('windows-exporter', 'linux'), /only available on Windows/);
  assert.throws(() => catalog.resolve('redis', 'windows'), /not supported on Windows/);
});

test('Redis needs a password for remote instances and keeps the secret out of the config', () => {
  assert.throws(() => catalog.normalize('redis', { instances: [{ name: 'cache', port: 6380, remote_access: true }] }), (err) => err.details.some((d) => /password is required/.test(d)));
  const values = catalog.normalize('redis', { password: 'S3cret-pass-1234', instances: [{ name: 'cache', port: 6380, remote_access: true }] });
  const built = catalog.resolve('redis').build(values);
  assert.equal(built.config.password_env, 'KF_REDIS_PASSWORD');
  assert.equal(built.secrets.KF_REDIS_PASSWORD, 'S3cret-pass-1234');
  assert.doesNotMatch(JSON.stringify(built.config), /S3cret/);
  assert.deepEqual(built.ports, [{ port: 6380, label: 'Redis cache' }]);
  assert.equal(built.config.instances[0].remote_access, true);
});

test('exporter builds carry the port, link to /metrics and get a preflight port check', () => {
  const ne = catalog.resolve('node-exporter').build(catalog.normalize('node-exporter', { collectors_disable: 'wifi, nfs' }));
  assert.equal(ne.config.port, 9100);
  assert.deepEqual(ne.config.collectors_disable, ['wifi', 'nfs']);
  const we = catalog.resolve('windows-exporter', 'windows').build(catalog.normalize('windows-exporter', {}, 'windows'));
  assert.equal(we.config.windows_exporter.port, 9182);
  const links = catalog.webLinks('node-exporter', { vm: { ip: '10.0.0.5' }, ports: ne.ports });
  assert.equal(links[0].url, 'http://10.0.0.5:9100/metrics');
  const plan = preflight.plan('node-exporter', { port: 9100, storage_mb: 64 });
  assert.equal(plan.ports[0].port, 9100);
  assert.equal(plan.ports[0].ownUnit, 'node-exporter\\.service');
  const redisPlan = preflight.plan('redis', { storage_mb: 512, data_dir: '/var/lib/redis-instances', instances: [{ name: 'cache', port: 6380 }] });
  assert.equal(redisPlan.ports[0].ownUnit, 'redis-cache\\.service');
});

test('new Linux scripts parse with bash -n', () => {
  for (const f of ['RedisInstallation.sh', 'RedisUninstall.sh', 'NodeExporterInstallation.sh', 'NodeExporterUninstall.sh', 'DockerInstallation.sh', 'PostgreSQLInstallation.sh']) {
    execFileSync('bash', ['-n', path.join(SCRIPTS, 'linux', f)]);
  }
});

/* ------------------------------------------------------------ install plans */
const planProject = () => ({
  id: 'p1', type: 'software',
  vms: [{ name: 'web-01', ip: '10.0.0.1', os: 'linux' }, { name: 'web-02', ip: '10.0.0.2', os: 'linux' }, { name: 'win-01', ip: '10.0.0.3', os: 'windows' }],
  save: async () => {},
});

test('a plan is validated before it runs: hosts, products per OS and settings', () => {
  const p = planProject();
  assert.deepEqual(batch.validatePlan(p, { hosts: ['web-01'], items: [{ software: 'docker', values: {} }, { software: 'nginx', values: {} }] }).errors, []);
  assert.ok(batch.validatePlan(p, { hosts: ['nope'], items: [{ software: 'docker' }] }).errors.some((e) => /not in this project/.test(e)));
  assert.ok(batch.validatePlan(p, { hosts: ['win-01'], items: [{ software: 'redis' }] }).errors.some((e) => /win-01 · redis/.test(e)));
  assert.ok(batch.validatePlan(p, { hosts: ['web-01'], items: [{ software: 'docker' }, { software: 'docker' }] }).errors.some((e) => /twice/.test(e)));
  assert.ok(batch.validatePlan({ ...p, type: 'kubernetes' }, { hosts: ['web-01'], items: [{ software: 'docker' }] }).errors.some((e) => /Software projects/.test(e)));
});

test('plan values are stored encrypted and open again inside the job', () => {
  const items = [{ software: 'redis', values: { password: 'S3cret-pass-1234', instances: [{ name: 'c', port: 6380 }] } }];
  const sealed = batch.sealPayload('p1', { hosts: ['web-01'], items });
  assert.doesNotMatch(JSON.stringify(sealed), /S3cret/);
  assert.deepEqual(sealed.products, ['redis']);
  assert.deepEqual(batch.openPayload('p1', sealed).items, items);
  assert.throws(() => batch.openPayload('other-project', sealed));
});

function stubInstaller(outcomes) {
  const calls = [];
  const saved = { prepare: installer.prepare, run: installer.run, details: installer.details, update: hostStatus.update };
  installer.prepare = async (_p, vm, id) => { calls.push(`prepare ${vm} ${id}`); return { state: 'prepared' }; };
  installer.run = async (_p, vm, id, emit) => {
    calls.push(`run ${vm} ${id}`);
    emit({ type: 'step', message: 'Preflight' });
    emit({ type: 'log', line: '[fix] ok (exit 0): systemctl restart x' });
    return outcomes[`${vm}::${id}`] || { state: 'completed', message: 'done' };
  };
  installer.details = async () => null;
  hostStatus.update = async () => {};
  return { calls, restore: () => { Object.assign(installer, { prepare: saved.prepare, run: saved.run, details: saved.details }); hostStatus.update = saved.update; } };
}

test('a plan runs products in order per host, checkpoints them and stops a host after a failure', async () => {
  const stub = stubInstaller({ 'web-02::docker': { state: 'failed', message: 'get.docker.com unreachable' } });
  const events = [];
  try {
    const sealed = batch.sealPayload('p1', { hosts: ['web-01', 'web-02'], items: [{ software: 'docker', values: {} }, { software: 'nginx', values: {} }] });
    const result = await batch.runPlan(planProject(), sealed, async (e) => { events.push(e); });
    assert.equal(result.ok, false);
    assert.equal(result.items['web-01::docker'].state, 'completed');
    assert.equal(result.items['web-01::nginx'].state, 'completed');
    assert.equal(result.items['web-02::docker'].state, 'failed');
    assert.equal(result.items['web-02::nginx'].state, 'skipped', 'later products wait for the failed one');
    assert.ok(stub.calls.indexOf('run web-01 docker') < stub.calls.indexOf('run web-01 nginx'), 'order is kept per host');
    assert.ok(!stub.calls.includes('run web-02 nginx'));
    const last = events.filter((e) => e.type === 'checkpoint').pop();
    assert.deepEqual(last.checkpoint.done.sort(), ['web-01::docker', 'web-01::nginx']);
    assert.ok(events.some((e) => e.type === 'log' && /\[fix\] ok/.test(e.line)), 'AI fix lines are forwarded');
  } finally { stub.restore(); }
});

test('a resumed plan skips finished items; continueOnFailure keeps going on the host', async () => {
  const stub = stubInstaller({ 'web-01::docker': { state: 'awaiting_approval', message: 'approve fix' } });
  try {
    const sealed = batch.sealPayload('p1', { hosts: ['web-01'], items: [{ software: 'docker', values: {} }, { software: 'nginx', values: {} }], continueOnFailure: true });
    const result = await batch.runPlan(planProject(), sealed, async () => {}, { done: [] });
    assert.equal(result.items['web-01::nginx'].state, 'completed');
    stub.calls.length = 0;
    const resumed = await batch.runPlan(planProject(), sealed, async () => {}, { done: ['web-01::nginx'] });
    assert.deepEqual(stub.calls, ['prepare web-01 docker', 'run web-01 docker']);
    assert.equal(resumed.items['web-01::nginx'].state, 'completed');
  } finally { stub.restore(); }
});
