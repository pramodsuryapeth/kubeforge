/**
 * Regression: a Windows "port already in use" error must be investigated as a
 * port conflict, with Windows-appropriate evidence — never as a script that
 * failed to start (which previously led to a wrong "unblock script" fix).
 * Run: node test/failure-investigator.test.cts
 */
const assert = require('assert');
const { investigate } = require('../src/services/failureInvestigator.ts');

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

// The scripts print this line in every healthy run; it is not a disk problem.
const healthyStorage = '[t] Backend/planning storage estimate: 268435456 bytes; required with 20% headroom: 322122548; available: 278123155456.';
const unrelated = investigate({ ...issue, os: 'linux', description: 'NGINX install script failed with exit code 1: Failed to connect to bus: Host is down', output: `${healthyStorage}\nFailed to connect to bus: Host is down` });
assert.notStrictEqual(unrelated.key, 'inst-insufficient-disk', JSON.stringify(unrelated));
const reallyFull = investigate({ ...issue, os: 'linux', description: 'ERROR: Insufficient storage: estimate plus 20% headroom is required.', output: healthyStorage });
assert.strictEqual(reallyFull.key, 'inst-insufficient-disk', JSON.stringify(reallyFull));
console.log('ok: a healthy storage estimate is not a disk failure');

const linux = investigate({
  ...issue,
  description: 'ERROR: bind() failed: address already in use',
  output: 'ERROR: address already in use',
  os: 'linux',
});
assert.strictEqual(linux.key, 'inst-port-in-use');
assert(linux.evidenceCommands.some((c) => /ss -ltnp/.test(c)), JSON.stringify(linux.evidenceCommands));
console.log('ok: Linux port conflict still uses ss -ltnp evidence');

// An explicit "already installed" stop is not a port conflict. AI must be told
// the software is already present, not sent down a port/takeover path.
const installed = investigate({
  ...issue,
  os: 'windows',
  description: 'ERROR: KF_ALREADY_INSTALLED: NGINX is already installed/present on this VM. KubeForge stopped.',
  output: 'nginx_already_installed info C:\\Program Files\\nginx\\nginx.exe',
});
assert.strictEqual(installed.key, 'inst-software-already-installed', JSON.stringify(installed));
assert(installed.evidenceCommands.some((c) => /Get-Command/.test(c)), JSON.stringify(installed.evidenceCommands));
assert(!installed.evidenceCommands.some((c) => /Get-NetTCPConnection/.test(c)), 'existing install must not be probed as a port conflict');
console.log('ok: already-installed stop keeps its own playbook and evidence');

// A benign "already exists; reusing it" line must not mask a real port failure.
// WildFly logs this when its home directory was reused from a previous run; the
// script then fails because the port is held. The root cause is the port, not
// "software already installed".
const wildfly = investigate({
  key: 'install-WildFlyInstallation.sh',
  description: 'WildFly install script failed with exit code 1: [ERROR] HTTP port 8081 is already in use by another process.',
  output: [
    '[INFO] WildFly 35.0.1.Final already exists; reusing it.',
    '[ERROR] HTTP port 8081 is already in use by another process.',
  ].join('\n'),
  root: '/opt/kubeforge/wildfly',
  task: 'KubeForge-wildfly',
  software: 'wildfly',
  os: 'linux',
});
assert.strictEqual(wildfly.key, 'inst-port-in-use', JSON.stringify(wildfly));
assert(wildfly.evidenceCommands.some((c) => /ss -ltnp/.test(c)), JSON.stringify(wildfly.evidenceCommands));
console.log('ok: benign already-exists log does not hide a port conflict');

// Preflight issues carry the canonical key as `key` (not `issueKey`). A trusted
// check must keep that key and use its playbook evidence instead of falling
// back to generic probes.
const preflight = investigate({
  trustedKey: true,
  key: 'swap-enabled',
  label: 'Swap is enabled',
  description: 'Swap is enabled — check failed on node1',
  output: 'Filename Type Size Used Priority',
});
assert.strictEqual(preflight.key, 'swap-enabled', JSON.stringify(preflight));
assert(preflight.evidenceCommands.some((c) => /swapon --show/.test(c)), JSON.stringify(preflight.evidenceCommands));
console.log('ok: trusted preflight key works with the key field used by generateDiff');

// A VM installed from an ISO keeps a `deb cdrom:` source after the media is
// detached. The visible "Release file" text must not be diagnosed as clock
// skew: the investigator has to read the configured apt sources so the dead
// repository entry — the root cause — is found before any refresh is tried.
const cdrom = investigate({
  description: 'apt-get update failed: File not found - /cdrom/dists/jammy/Release (2: No such file or directory)',
  output: "E: Failed to fetch cdrom://Ubuntu/dists/jammy/Release File not found - /cdrom/dists/jammy/Release (2: No such file or directory)\nE: The repository 'cdrom://Ubuntu jammy Release' does not have a Release file.",
  os: 'linux',
  software: 'containerd',
});
assert.strictEqual(cdrom.key, 'inst-apt-cdrom-source', JSON.stringify(cdrom));
assert(cdrom.evidenceCommands.some((c) => /cdrom:|file:.*cdrom/.test(c)), JSON.stringify(cdrom.evidenceCommands));
assert(cdrom.evidenceCommands.some((c) => /sources\.list/.test(c)), JSON.stringify(cdrom.evidenceCommands));
console.log('ok: stale cdrom source is investigated from sources.list, not treated as clock skew');

// Ubuntu also reports the same root cause as "repository 'cdrom://...' does
// not have a Release file" without printing the /cdrom/dists/ path.
const cdromRepository = investigate({
  description: "E: The repository 'cdrom://Ubuntu 22.04.4 LTS _Jammy Jellyfish_ - Release amd64 (20240220) jammy Release' does not have a Release file.",
  os: 'linux',
});
assert.strictEqual(cdromRepository.key, 'inst-apt-cdrom-source', JSON.stringify(cdromRepository));
console.log('ok: cdrom:// repository errors map to the same root cause');

// apt also prints the mounted ISO as file:/cdrom, and 24.04-style hosts keep
// the same dead source as a deb822 `URIs: file:/cdrom` stanza.
const fileCdrom = investigate({
  description: "E: The repository 'file:/cdrom jammy Release' no longer has a Release file.",
  os: 'linux',
});
assert.strictEqual(fileCdrom.key, 'inst-apt-cdrom-source', JSON.stringify(fileCdrom));
console.log('ok: file:/cdrom repository errors map to the same root cause');

// Tightening the cdrom match must not steal the genuine clock-skew case.
const clockSkew = investigate({ description: 'Release file is not valid yet (invalid for another 3h)', os: 'linux' });
assert.notStrictEqual(clockSkew.key, 'inst-apt-cdrom-source', JSON.stringify(clockSkew));
console.log('ok: clock-skew release errors still map to the time playbook');

// Exit 141 is SIGPIPE from an early-exit pipeline under `set -o pipefail`.
// The failing line mentions apt-cache, but the root cause is the script, so it
// must not be investigated as an apt/download problem.
const sigpipeLine = `2026-12-09T04:00:35Z [ERROR] Command failed: candidate="$(apt-cache policy "$package" | awk '/Candidate:/ {print $2;exit}')" (exit 141)`;
const sigpipe = investigate({
  key: 'install-PostgreSQLInstallation.sh',
  description: `PostgreSQL install script failed with exit code 141: ${sigpipeLine}`,
  output: sigpipeLine,
  software: 'postgresql',
  os: 'linux',
});
assert.strictEqual(sigpipe.key, 'inst-script-sigpipe-exit-141', JSON.stringify(sigpipe));
assert(sigpipe.evidenceCommands.some((c) => /pipefail/.test(c)), JSON.stringify(sigpipe.evidenceCommands));
console.log('ok: exit 141 under pipefail is investigated as SIGPIPE, not a download failure');

// A Tomcat Manager login failure is an instance configuration problem, not an
// apt/cdrom one (a generic learned case used to steer it to the cdrom fix).
const tomcatManager = investigate({
  key: 'install-TomcatInstallation.sh',
  description: 'Apache Tomcat install script failed with exit code 1: [ERROR] Tomcat Manager rejected the configured username/password on port 8081.',
  output: '[2026-12-09T05:03:58+00:00] [ERROR] Tomcat Manager rejected the configured username/password on port 8081.',
  software: 'tomcat',
  os: 'linux',
});
assert.strictEqual(tomcatManager.key, 'inst-tomcat-manager-access', JSON.stringify(tomcatManager));
assert(!tomcatManager.evidenceCommands.some((c) => /sources\.list/.test(c)), 'must not probe apt sources');
console.log('ok: Tomcat Manager 401 is investigated as a Tomcat configuration problem');

// A Windows host must never receive Linux commands as evidence, whichever playbook matches.
for (const [description, expected] of [
  ['Insufficient free storage (required estimate plus 20% headroom).', /Get-PSDrive/],
  ['Tomcat download failed: checksum mismatch', /Get-PSDrive/],
  ['initdb: error: could not create directory', /postgresql/],
  ['container runtime is not running', /PSVersionTable/],
]) {
  const { evidenceCommands } = investigate({ description, os: 'windows' });
  assert(evidenceCommands.some((c) => expected.test(c)), `${description}: ${evidenceCommands}`);
  assert(!evidenceCommands.some((c) => /\|\||\/dev\/null|^(df|du|date|cat|ls|getent|systemctl) /.test(c)), `${description}: ${evidenceCommands}`);
}
console.log('ok: Windows hosts only get PowerShell evidence');
