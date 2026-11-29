/**
 * Regression: shared Linux uninstall helpers must not abort callers under `set -e`.
 * Run: node test/linux-uninstall.test.cts
 */
const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');

const common = path.join(__dirname, '..', 'scripts', 'linux', 'UninstallCommon.sh');
const source = `
set -Eeuo pipefail
source '${common}'
kf_remove_instance_ports
echo reached
`;

const noConfig = spawnSync('bash', ['-c', source], { encoding: 'utf8' });
assert.strictEqual(noConfig.status, 0, `helper aborted with no config: ${noConfig.stderr}`);
assert.match(noConfig.stdout, /reached/);

// A config with no recorded ports must behave the same way.
const configPath = '/tmp/kf-linux-uninstall-no-ports.json';
require('fs').writeFileSync(configPath, '{"software":{"install":true}}');
const noPorts = spawnSync('bash', ['-c', `set -Eeuo pipefail
KF_CONFIG='${configPath}'
source '${common}'
kf_remove_instance_ports
echo reached`], { encoding: 'utf8' });
assert.strictEqual(noPorts.status, 0, `helper aborted with no ports: ${noPorts.stderr}`);
assert.match(noPorts.stdout, /reached/);

console.log('ok: Linux uninstall helpers complete when no firewall ports are recorded');
