/**
 * Regression: a Windows "port already in use" error must be investigated as a
 * port conflict, with Windows-appropriate evidence — never as a script that
 * failed to start (which previously led to a wrong "unblock script" fix).
 * Run: node test/failure-investigator.test.js
 */
const assert = require('assert');
const { investigate } = require('../src/services/failureInvestigator');

const errorLine = 'ERROR: C:\\ProgramData\\KubeForge\\nginx\\script\\NginxInstallation.ps1 : TCP port 80 is already in use by PID 4.';
const issue = {
  key: 'install-NginxInstallation.ps1',
  description: `NGINX install script failed with exit code 1: ${errorLine}`,
  output: `run_started info\nnginx_download_skipped info 1.28.0\nrun_failed info ${errorLine}`,
  root: 'C:\\ProgramData\\KubeForge\\nginx',
  task: 'KubeForge-nginx',
  software: 'nginx',
};

const windows = investigate({ ...issue, os: 'windows' });
assert.strictEqual(windows.key, 'inst-port-in-use', JSON.stringify(windows));
assert(windows.signatures.some((s) => s.includes('already in use by PID')), JSON.stringify(windows.signatures));
assert(windows.evidenceCommands.some((c) => /Get-NetTCPConnection/.test(c)), JSON.stringify(windows.evidenceCommands));
assert(!windows.evidenceCommands.some((c) => /ss -ltnp/.test(c)), 'Linux ss probe must not run on Windows');
console.log('ok: Windows port conflict uses Get-NetTCPConnection evidence');

const linux = investigate({
  ...issue,
  description: 'ERROR: bind() failed: address already in use',
  output: 'ERROR: address already in use',
  os: 'linux',
});
assert.strictEqual(linux.key, 'inst-port-in-use');
assert(linux.evidenceCommands.some((c) => /ss -ltnp/.test(c)), JSON.stringify(linux.evidenceCommands));
console.log('ok: Linux port conflict still uses ss -ltnp evidence');
