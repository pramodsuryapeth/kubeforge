/**
 * Regression: Tomcat Manager logins failed with 401 because the installer's
 * XML rewrite turned <tomcat-users xmlns=...> into <ns0:tomcat-users>, which
 * Tomcat's user database ignores (no users loaded).
 * Run: node --experimental-strip-types --test test/tomcat-installer.test.cts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'linux', 'TomcatInstallation.sh'), 'utf8');
const usersProgram = (() => {
  const start = script.indexOf('"$MANAGER_PASSWORD" <<\'PYXML\'');
  const body = script.slice(script.indexOf('\n', start) + 1);
  return body.slice(0, body.indexOf('\nPYXML\n'));
})();
const shipped = `<?xml version="1.0" encoding="UTF-8"?>
<tomcat-users xmlns="http://tomcat.apache.org/xml"
              xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
              xsi:schemaLocation="http://tomcat.apache.org/xml tomcat-users.xsd" version="1.0">
<!-- <user username="admin" password="<must-be-changed>" roles="manager-gui"/> -->
</tomcat-users>
`;

function runUsers(xml: string, user: string, password: string) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-tc-')), 'tomcat-users.xml');
  fs.writeFileSync(file, xml);
  const r = spawnSync('python3', ['-c', usersProgram, file, user, password], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return fs.readFileSync(file, 'utf8');
}

test('the manager user is written in Tomcat\'s default namespace, never as ns0:', () => {
  const out = runUsers(shipped, 'admin', 'p&<"x');
  assert.match(out, /<tomcat-users xmlns="http:\/\/tomcat\.apache\.org\/xml"/);
  assert.doesNotMatch(out, /ns0:/);
  assert.match(out, /<user username="admin" password="p&amp;&lt;&quot;x" roles="manager-gui,manager-status" \/>/);
});

test('a file broken by the old installer is repaired and the password updated', () => {
  const broken = `<?xml version='1.0' encoding='UTF-8'?>\n<ns0:tomcat-users xmlns:ns0="http://tomcat.apache.org/xml" version="1.0"><user username="admin" password="old" roles="manager-gui,manager-script,manager-status" /></ns0:tomcat-users>`;
  const out = runUsers(broken, 'admin', 'new');
  assert.doesNotMatch(out, /ns0:/);
  assert.match(out, /password="new"/);
  assert.equal((out.match(/<user /g) || []).length, 1, 'no duplicate user');
});

test('instances deploy the Manager and welcome page via context descriptors', () => {
  assert.match(script, /conf\/Catalina\/localhost/);
  assert.match(script, /ROOT\.xml/);
  assert.match(script, /manager\.xml/);
  assert.match(script, /\/manager\/html/);
});

function runPorts(xml: string, port: number) {
  const start = script.indexOf('"$base_dir/conf/server.xml" "$port" <<\'PYXML\'');
  assert.ok(start > 0);
  const body = script.slice(script.indexOf('\n', start) + 1);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-tc-')), 'server.xml');
  fs.writeFileSync(file, xml);
  const r = spawnSync('python3', ['-c', body.slice(0, body.indexOf('\nPYXML\n')), file, String(port)], { encoding: 'utf8' });
  return { status: r.status, xml: fs.readFileSync(file, 'utf8') };
}
const stockServer = '<Server port="8005" shutdown="SHUTDOWN"><Service><Connector port="8080" redirectPort="8443" /></Service></Server>';

test('stock shutdown and redirect ports move even when the wanted port is the stock 8080', () => {
  for (const port of [8080, 8085]) {
    const first = runPorts(stockServer, port);
    assert.equal(first.status, 0);
    assert.match(first.xml, new RegExp(`<Server port="${port + 1}"`));
    assert.match(first.xml, new RegExp(`<Connector port="${port}" redirectPort="${port + 2}"`));
    assert.equal(runPorts(first.xml, port).status, 3, 'a re-run changes nothing');
  }
});

test('a shutdown port the user chose is kept when the port does not change', () => {
  const custom = stockServer.replace('8005', '9005').replace('8443', '9443');
  assert.equal(runPorts(custom, 8080).status, 3);
});
