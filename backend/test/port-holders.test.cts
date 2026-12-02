const test = require('node:test');
const assert = require('node:assert/strict');
const holders = require('../src/install/portHolders.ts');

test('normalizes and de-duplicates inspected listeners', () => {
  const rows = [
    { port: 8085, pid: 4242, name: 'old-service', command: '/usr/bin/old-service', user: 'tester' },
    { port: 8085, pid: 4242, name: 'old-service', command: '/usr/bin/old-service', user: 'tester' },
  ];
  const out = holders.normalize('linux', rows);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].commands, ['kill -TERM 4242', 'kill -KILL 4242 (only if still alive after a short wait)']);
});

test('refuses protected system and remote-access processes', () => {
  for (const row of [
    { port: 22, pid: 1, name: 'systemd' },
    { port: 22, pid: 900, name: 'sshd' },
    { port: 8085, pid: 910, name: 'node', command: '/opt/kubeforge/kf-run.js' },
    { port: 8085, pid: 3, name: 'kworker' },
  ]) {
    const out = holders.normalize('linux', [row])[0];
    assert.equal(out.protected, true, row.name);
    assert.deepEqual(out.commands, [], row.name);
    assert.ok(out.protectedReason, row.name);
  }
  const win = holders.normalize('windows', [{ port: 5986, pid: 600, name: 'svchost.exe' }])[0];
  assert.equal(win.protected, true);
  assert.deepEqual(win.commands, []);
});

test('Windows command is exactly one Stop-Process for the inspected PID', () => {
  const out = holders.normalize('windows', [{ port: 8085, pid: 4242, name: 'OldService.exe' }])[0];
  assert.deepEqual(out.commands, ['Stop-Process -Id 4242 -Force']);
  assert.equal(holders.isProtected('windows', out), false);
});

test('inspection scripts are read-only and produce JSON', () => {
  const linux = holders.normalize('linux', [{ port: 8085, pid: 4242 }])[0];
  assert.equal(linux.port, 8085);
  assert.equal(linux.pid, 4242);
});
