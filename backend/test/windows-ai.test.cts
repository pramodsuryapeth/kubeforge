const test = require('node:test');
const assert = require('node:assert/strict');
const { investigate } = require('../src/services/failureInvestigator.ts');
const { isAllowlistedDynamicCommand } = require('../src/services/dynamicAiGuard.ts');

const win = (software, output) => investigate({
  os: 'windows', software, key: `install-${software}`, description: `${software} install script failed`, output,
});

test('Windows install errors map to Windows playbooks with Windows evidence', () => {
  const cases = [
    ['tomcat', 'Java is not installed. Install a compatible JDK and rerun.', 'win-tomcat-java-missing'],
    ['nginx', 'TCP port 80 is already in use by PID 4.', 'inst-port-in-use'],
    ['iis', 'Required Windows command is unavailable: Install-WindowsFeature', 'win-iis-feature-missing'],
    ['docker', 'error during connect: open //./pipe/docker_engine: The system cannot find the file specified.', 'win-docker-engine-not-running'],
    ['docker', 'Docker installer returned exit code 3010.', 'win-reboot-pending'],
    ['tomcat', 'New-NetFirewallRule : Access is denied.', 'win-not-elevated'],
    ['mysql', 'Insufficient free storage on C:. Required estimate plus 20% headroom: 1 bytes.', 'win-disk-space-low'],
  ];
  for (const [software, output, key] of cases) {
    const result = win(software, output);
    assert.equal(result.key, key, output);
    assert.ok(result.evidenceCommands.length > 0, `evidence for ${key}`);
  }
});

test('Windows playbooks never claim a Linux failure', () => {
  const result = investigate({ os: 'linux', software: 'tomcat', key: 'install-tomcat', output: 'ERROR: Java is not installed. Install a compatible JDK and rerun.' });
  assert.ok(!String(result.key).startsWith('win-'), result.key);
});

test('Windows fix allow-list: known services and features only, additive forms only', () => {
  for (const command of [
    'Start-Service W3SVC', 'Restart-Service -Name Tomcat-web1',
    'Set-Service -Name postgresql-x64-16 -StartupType Automatic',
    'Install-WindowsFeature -Name Web-Server -IncludeManagementTools',
    'Enable-WindowsOptionalFeature -Online -FeatureName IIS-WebServerRole -All -NoRestart',
  ]) assert.equal(isAllowlistedDynamicCommand(command, 'windows'), true, command);
  for (const command of [
    'Stop-Service W3SVC', 'Start-Service WinDefend', 'Set-Service -Name W3SVC -StartupType Disabled',
    'Install-WindowsFeature Hyper-V', 'Start-Service W3SVC; Stop-Computer',
  ]) assert.equal(isAllowlistedDynamicCommand(command, 'windows'), false, command);
});
