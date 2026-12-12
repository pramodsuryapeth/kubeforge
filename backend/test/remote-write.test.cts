const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { makeRemote } = require('../src/install/remote.ts');

/**
 * Minimal ssh2-like connection. The `sudo -n` probe reports whether a password is
 * required; every sudo payload call is captured so the test can inspect the
 * exact stdin that would be sent to the remote shell.
 */
function fakeConnection({ needsPassword }) {
  const probes = { count: 0 };
  const writes = [];
  return {
    probes,
    writes,
    exec(command, cb) {
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.end = (data) => {
        const stdin = String(data ?? '');
        if (command.includes("sudo -n -p ''")) {
          probes.count += 1;
          setImmediate(() => {
            if (needsPassword) stream.stderr.emit('data', Buffer.from('sudo: a password is required\n'));
            stream.emit('close', needsPassword ? 1 : 0);
          });
        } else {
          writes.push({ command, stdin });
          setImmediate(() => stream.emit('close', 0));
        }
      };
      cb(null, stream);
      return stream;
    },
  };
}

const PASSWORD = 's3cret-p@ss';
const CREDENTIAL = { authType: 'password', secret: PASSWORD };
const CONTENT = '#!/bin/sh\necho hello\n';
const EXPECTED_B64 = `${Buffer.from(CONTENT, 'utf8').toString('base64').replace(/(.{76})/g, '$1\n')}\n`;

test('writeFile omits the password line when sudo does not prompt (cached/NOPASSWD)', async () => {
  const conn = fakeConnection({ needsPassword: false });
  const remote = makeRemote(conn, CREDENTIAL);

  await remote.writeFile('/opt/kubeforge/tomcat/script/run.sh', CONTENT, '0700');

  assert.equal(conn.probes.count, 1);
  assert.equal(conn.writes.length, 1);
  assert.equal(conn.writes[0].stdin, EXPECTED_B64);
  assert.ok(!conn.writes[0].stdin.includes(PASSWORD), 'password must not be part of the payload');
});

test('writeFile keeps the password line when sudo prompts', async () => {
  const conn = fakeConnection({ needsPassword: true });
  const remote = makeRemote(conn, CREDENTIAL);

  await remote.writeFile('/opt/kubeforge/tomcat/script/run.sh', CONTENT, '0700');

  assert.equal(conn.probes.count, 1);
  assert.equal(conn.writes.length, 1);
  const { stdin } = conn.writes[0];
  assert.ok(stdin.startsWith(`${PASSWORD}\n`), 'sudo must receive the password first');
  const payload = stdin.slice(PASSWORD.length + 1);
  assert.equal(payload, EXPECTED_B64);
  assert.equal(Buffer.from(payload, 'base64').toString('utf8'), CONTENT);
});

test('sh without a payload does not probe for sudo', async () => {
  const conn = fakeConnection({ needsPassword: false });
  const remote = makeRemote(conn, CREDENTIAL);

  await remote.sh('id -un');

  assert.equal(conn.probes.count, 0);
  assert.equal(conn.writes.length, 1);
});
