'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runner = require('../src/services/kubesprayRunner.ts').default;
const provisioner = require('../src/services/provisioningAdapters.ts').default || require('../src/services/provisioningAdapters.ts');
const adapters = require('../src/services/kubernetesAdapters.ts').default || require('../src/services/kubernetesAdapters.ts');

const OUTPUT = [
  'PLAY [Prepare nodes] ***',
  'TASK [kubernetes/preinstall : Install packages requirements] ***',
  'fatal: [worker-01]: FAILED! => {"changed": false, "msg": "E: Could not get lock /var/lib/dpkg/lock-frontend"}',
  'TASK [optional thing] ***',
  'fatal: [master-01]: FAILED! => {"msg": "tolerated"}',
  '...ignoring',
  'TASK [etcd : Wait] ***',
  'fatal: [master-01]: UNREACHABLE! => {"changed": false, "msg": "Failed to connect to the host via ssh: Connection timed out", "unreachable": true}',
  'PLAY RECAP ***',
].join('\n');

test('Ansible failures are parsed per host and task; ignored failures are skipped', () => {
  const failures = runner.parseAnsibleFailures(OUTPUT);
  assert.equal(failures.length, 2);
  assert.deepEqual(failures[0], {
    host: 'worker-01', task: 'kubernetes/preinstall : Install packages requirements', kind: 'failed',
    message: 'E: Could not get lock /var/lib/dpkg/lock-frontend',
  });
  assert.equal(failures[1].kind, 'unreachable');
  assert.equal(failures[1].task, 'etcd : Wait');
});

test('failure text names the host and task and routes to the right fix', () => {
  const result = { code: 2, timedOut: false, output: OUTPUT, failures: runner.parseAnsibleFailures(OUTPUT), recap: 'PLAY RECAP ***' };
  const text = runner.describeAnsibleFailure(result, 'cluster.yml');
  assert.match(text, /^FAILED on worker-01 during task "kubernetes\/preinstall : Install packages requirements"/);
  const key = adapters.repairIssueKey({ method: 'Kubespray', step: 'ansible task', output: text });
  assert.equal(key, 'kubespray-apt-lock-held');
  assert.equal(adapters.repairIssueKey({ method: 'Kubespray', step: 'x', output: 'host unreachable over SSH before cluster.yml on w1' }), 'kubespray-ansible-ssh-timeout');
  assert.equal(adapters.repairIssueKey({ method: 'Kubespray', step: 'x', output: 'sudo (become) failed before cluster.yml on w1' }), 'kubespray-become-password-missing');
});

test('secrets are redacted from anything that is logged', () => {
  assert.equal(runner.redact('login with hunter22 ok; hunter22', ['hunter22']), 'login with ******** ok; ********');
  assert.equal(runner.redact('ab', ['a']), 'ab'); // too short to redact safely
});

test('Kubespray repairs target the host that failed, controller failures the control plane', () => {
  const vms = [{ name: 'cp', role: 'Control Plane' }, { name: 'w1', role: 'Worker' }];
  assert.equal(adapters.repairTarget({ method: 'Kubespray', err: { vm: { name: 'w1' } }, vms }).name, 'w1');
  assert.equal(adapters.repairTarget({ method: 'Kubespray', err: { vm: { name: 'kubespray-runner' } }, vms }).name, 'cp');
});

test('Kubespray inventory holds no secrets and group_vars add the safety settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-ks-'));
  try {
    const project = { cni: 'Calico', podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12', vms: [] };
    const vms = [{ name: 'cp', ip: '10.0.0.10', role: 'Control Plane', username: 'cloudhedge', credentialRef: 'cred-1' }];
    const inv = fs.readFileSync(provisioner.writeKubesprayInventory(project, vms, dir), 'utf8');
    assert.doesNotMatch(inv, /ansible_password|become_password|private_key/);
    assert.match(inv, /ansible_python_interpreter=\/usr\/bin\/python3/);
    const gv = fs.readFileSync(path.join(dir, 'inventory', 'kubeforge', 'group_vars', 'k8s_cluster', 'k8s-cluster.yml'), 'utf8');
    for (const line of [/^download_retries: 8$/m, /^unsafe_show_logs: false$/m, /^override_system_hostname: true$/m]) assert.match(gv, line);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Kubespray rejects VM names that cannot be node hostnames', () => {
  const errors = provisioner.getAdapter('Kubespray').validateConfig({ cni: 'Calico', vms: [{ name: 'Master_01' }, { name: 'worker-01' }] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Master_01/);
});

test('only network failures count as "host unreachable"; auth and command errors do not', () => {
  const ssh = require('../src/services/sshClient.ts').default;
  assert.equal(ssh.isTransientSshError(new Error('Timed out while waiting for handshake')), true);
  assert.equal(ssh.isTransientSshError({ code: 'ECONNRESET', message: 'read ECONNRESET' }), true);
  assert.equal(ssh.isTransientSshError(new Error('All configured authentication methods failed')), false);
  assert.equal(ssh.isTransientSshError(new Error('SSH host key mismatch for 10.0.0.1')), false);

  const harness = require('../src/services/repairHarness.ts').default;
  const unreachable = { entries: [{ success: true, stderr: '' }, { success: false, stderr: 'Timed out while waiting for handshake' }] };
  assert.match(harness.transportFailure(unreachable), /handshake/);
  assert.equal(harness.transportFailure({ entries: [{ success: false, stderr: 'modprobe: FATAL: Module br_netfilter not found' }] }), '');
});

test('a fix that never reached the host is not recorded as a failed fix', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/services/repairHarness.ts'), 'utf8');
  const guard = src.indexOf("prepared.status === 'fix_failed' && transportFailure(prepared)) {");
  const record = src.indexOf('await recordOutcome(prepared.diagnosis, false');
  assert.ok(guard > 0 && guard < record, 'transport failures return before recordOutcome(false)');
});

test('Kubespray is retired for new projects but existing Kubespray projects stay valid', () => {
  const ps = require('../src/services/projectService.ts').default || require('../src/services/projectService.ts');
  const base = { name: 'p', kubernetesVersion: 'v1.30', cni: 'Calico', podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12' };
  assert.ok(ps.validateProjectConfig({ ...base, provisioningMethod: 'Kubespray' }).some((e) => /no longer offered/.test(e)));
  assert.deepEqual(ps.validateProjectConfig({ ...base, provisioningMethod: 'Kubespray' }, { existingMethod: 'Kubespray' }), []);
  assert.ok(ps.validateProjectConfig({ ...base, provisioningMethod: 'Kubespray' }, { existingMethod: 'RKE2' }).some((e) => /no longer offered/.test(e)));
  assert.deepEqual(ps.validateProjectConfig({ ...base, provisioningMethod: 'kubeadm' }), []);
});
