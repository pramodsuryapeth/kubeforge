/**
 * Extension-point/unit tests for KB-adjacent deterministic modules.
 * Ensures new playbook IDs and failure signatures remain deterministic and safe.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { investigate } = require('../src/services/failureInvestigator.ts');
const { resolve } = require('../src/services/manualPlaybooks.ts');

test('failureInvestigator maps observed signatures to expected playbook keys', () => {
  const rke2 = investigate({ description: 'rke2-server.service failed to start', output: 'failed to start rke2-server', os: 'linux' });
  assert.equal(rke2.key, 'rke2-service-not-running');

  const dl = investigate({ description: 'curl: (28) Operation timed out', output: 'Failed to download https://get.rke2.io', os: 'linux' });
  assert.ok(['install-script-download-transient-failure', 'inst-download-failed', 'dns-resolution-failure', null].includes(dl.key));
  assert.ok(dl.signatures.some((s) => /get.rke2.io|timed out/i.test(s)));

  const win = investigate({ description: 'Windows install script was downloaded but failed to execute', output: 'Install task ended without reporting a result', os: 'windows' });
  assert.equal(win.key, 'win-script-downloaded-not-executed');
});

test('manualPlaybooks resolve deterministic actions for known IDs', () => {
  const rke2 = resolve({ matched_id: 'rke2-service-not-running', remediation_plan: [{ description: 'restart rke2' }] }, { os: 'linux' });
  assert.equal(rke2.id, 'rke2-service-not-running');
  assert.ok(rke2.steps.some((s) => /systemctl restart rke2-server rke2-agent/.test(s.command)));

  const unknown = resolve({ matched_id: 'totally-unknown-id', remediation_plan: [] }, { os: 'linux' });
  assert.equal(unknown.external, true);
  assert.equal(unknown.steps.length, 0);
});
