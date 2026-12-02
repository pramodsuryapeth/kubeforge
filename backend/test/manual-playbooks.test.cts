const test = require('node:test');
const assert = require('node:assert/strict');
const playbooks = require('../src/services/manualPlaybooks.ts');

test('already-installed stays terminal and never offers a repair command', () => {
  const p = playbooks.resolve({ matched_id: 'inst-software-already-installed', remediation_plan: [{ description: 'Use existing install' }] });
  assert.equal(p.terminal, true);
  assert.deepEqual(p.steps, []);
  assert.equal(p.skipPrompt, undefined);
});

test('port conflicts are left to the dedicated two-choice prompt', () => {
  for (const id of ['inst-port-in-use', 'nginx-port-conflict', 'harbor-port-conflict']) {
    const p = playbooks.resolve({ matched_id: id, remediation_plan: [{ description: 'change port' }] });
    assert.equal(p.port, true, id);
    assert.equal(p.skipPrompt, true, id);
    assert.deepEqual(p.steps, []);
  }
});

test('deterministic playbooks contain only fixed allow-listed commands', () => {
  const p = playbooks.resolve({
    matched_id: 'inst-mariadb-conflict',
    remediation_plan: [{ description: 'remove mariadb' }],
  }, { context: { software: '_MALICIOUS_; rm -rf /' }, os: 'linux' });
  assert.equal(p.destructive, true);
  assert.ok(p.steps.every((s) => typeof s.command === 'string'));
  assert.ok(p.steps.some((s) => s.command.includes('/var/backups/kubeforge/mariadb-')));
  assert.ok(p.steps.some((s) => /mariadb-server mariadb/.test(s.command)));
  assert.ok(!JSON.stringify(p.steps).includes('_MALICIOUS_'));
});

test('service playbooks only use known unit names', () => {
  const good = playbooks.resolve({
    matched_id: 'nginx-service-not-started',
    remediation_plan: [{ description: 'start nginx' }],
  }, { context: { software: 'nginx' }, os: 'linux' });
  assert.deepEqual(good.steps.map((s) => s.command), ['systemctl enable --now nginx']);

  const bad = playbooks.resolve({
    matched_id: 'nginx-service-not-started',
    remediation_plan: [{ description: 'start nginx' }],
  }, { context: { software: 'anything-else' }, os: 'linux' });
  assert.ok(!bad.steps.some((s) => s.command.includes('anything-else')));
});

test('CNI conflicts get a deterministic destructive playbook with a backup', () => {
  for (const id of ['rke2-cni-conflict', 'kubeadm-cni-install-failed', 'cluster-cni-not-ready']) {
    const p = playbooks.resolve({ matched_id: id, remediation_plan: [{ description: 'clean CNI config' }] }, { os: 'linux' });
    assert.equal(p.destructive, true, id);
    assert.equal(p.external, undefined, id);
    assert.equal(p.steps.length, 2, id);
    assert.match(p.steps[0].command, /\/var\/backups\/kubeforge\/cni/, id);
    assert.match(p.steps[1].command, /find \/etc\/cni\/net\.d .* -delete/, id);
    assert.ok(p.inspection[0].startsWith('ls -la /etc/cni/net.d'), id);
  }
});

test('external-only cases expose inspection but no client command', () => {
  const p = playbooks.resolve({
    matched_id: 'insufficient-cpu',
    remediation_plan: [{ description: 'Resize the VM to meet the minimum vCPU requirement' }],
  }, { context: { software: 'testsoft' }, os: 'linux' });
  assert.equal(p.external, true);
  assert.deepEqual(p.steps, []);
  assert.ok(p.inspection.every((c) => /^\S/.test(c)));
  assert.match(p.reason, /Resize the VM/);
});
