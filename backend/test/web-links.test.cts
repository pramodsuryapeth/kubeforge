/**
 * Browser verification links for web software shown in the host drawer.
 * Run: node --experimental-strip-types --test test/web-links.test.cts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const catalog = require('../src/install/catalog.ts');

const vm = { ip: '10.0.0.5' };

test('Tomcat links include the welcome page and /manager/html when a manager user is set', () => {
  const built = catalog.CATALOG.tomcat.build({ version: '10.1.34', java_major: 17, install_root: '/opt', storage_mb: 512, manager_user: 'admin', manager_password: 'secret', instances: [{ name: 'main', port: 8081 }] });
  assert.equal(built.config.tomcat.manager.allow_remote, true, 'Manager is reachable from the browser by default');
  const links = catalog.webLinks('tomcat', { vm, ports: built.ports, web: built.web });
  assert.deepEqual(links.map((l: any) => l.url), ['http://10.0.0.5:8081/', 'http://10.0.0.5:8081/manager/html']);
});

test('Tomcat without a manager account gets no Manager link; remote off adds a note', () => {
  const none = catalog.webLinks('tomcat', { vm, ports: [{ port: 8081, label: 'Tomcat main' }], web: { manager: false } });
  assert.equal(none.length, 1);
  const local = catalog.webLinks('tomcat', { vm, ports: [{ port: 8081, label: 'Tomcat main' }], web: { manager: true, managerRemote: false } });
  assert.match(local[1].note, /limited to the VM/);
});

test('WildFly console link warns when management is bound to loopback', () => {
  const links = catalog.webLinks('wildfly', { vm, ports: [{ port: 8080, label: 'WildFly main HTTP' }, { port: 9990, label: 'WildFly main management' }] });
  assert.equal(links[0].url, 'http://10.0.0.5:8080/');
  assert.equal(links[1].url, 'http://10.0.0.5:9990/console');
  assert.match(links[1].note, /only from the VM/);
});

test('NGINX and Harbor links; non-web software has none', () => {
  assert.deepEqual(catalog.webLinks('nginx', { vm, ports: [{ port: 8085, label: 'NGINX site1' }] }).map((l: any) => l.url), ['http://10.0.0.5:8085/', 'http://10.0.0.5:8085/health']);
  assert.equal(catalog.webLinks('harbor', { vm, ports: [{ port: 80, label: 'Harbor HTTP' }, { port: 443, label: 'Harbor HTTPS' }] })[0].url, 'https://10.0.0.5:443/');
  assert.deepEqual(catalog.webLinks('postgresql', { vm, ports: [{ port: 5433, label: 'PostgreSQL main' }] }), []);
  assert.deepEqual(catalog.webLinks('tomcat', { ports: [{ port: 8081, label: 'Tomcat main' }] }), [], 'no VM address, no link');
});

test('host drawer rows carry links even for snapshots saved before links existed', () => {
  const hostStatus = require('../src/install/hostStatus.ts');
  const project = { vms: [{ name: 'vm1', ip: '10.0.0.9', os: 'linux' }], hostStatus: { vm1: { installations: [
    { software: 'tomcat', meta: { state: 'completed', ports: [{ port: 8081, label: 'Tomcat main' }], accounts: [{ label: 'Tomcat manager', username: 'admin' }] }, ports: [] },
  ] } } };
  const urls = hostStatus.row(project, 'vm1').installations[0].links.map((l: any) => l.url);
  assert.deepEqual(urls, ['http://10.0.0.9:8081/', 'http://10.0.0.9:8081/manager/html']);
  assert.equal(project.hostStatus.vm1.installations[0].links, undefined, 'stored snapshot is not mutated');
  assert.deepEqual(hostStatus.rows(project)[0].installations[0].links.map((l: any) => l.url), urls);
});
