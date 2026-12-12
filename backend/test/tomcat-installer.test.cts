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
