// Prometheus and Grafana: catalog entries, secrets handling, preflight plans,
// web links, investigator playbooks and the scripts on disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const catalog = require('../src/install/catalog.ts');
const preflight = require('../src/install/preflight.ts');
const { investigate } = require('../src/services/failureInvestigator.ts');

const SCRIPTS = path.join(__dirname, '..', 'scripts');

test('Prometheus and Grafana exist for Linux and Windows with install and uninstall scripts on disk', () => {
  const pub = catalog.publicCatalog();
  for (const id of ['prometheus', 'grafana']) {
    const entry = pub.find((c) => c.id === id);
    assert.ok(entry, id);
    assert.deepEqual(entry.os, ['linux', 'windows']);
    for (const os of ['linux', 'windows']) {
      const dir = path.join(SCRIPTS, os);
      assert.ok(fs.existsSync(path.join(dir, catalog.resolve(id, os).script)), `${id} ${os} installer`);
      assert.ok(fs.existsSync(path.join(dir, catalog.uninstallScript(id, os))), `${id} ${os} uninstaller`);
    }
  }
});

test('Prometheus scrape targets: plain lines go to "nodes", named jobs merge, bad entries are rejected', () => {
  const values = catalog.normalize('prometheus', { targets: '10.0.0.5:9100\n10.0.0.6:9100\nwindows = 10.0.0.7:9182, 10.0.0.8:9182\n# comment\nwindows = 10.0.0.7:9182' });
  const built = catalog.resolve('prometheus').build(values);
  assert.deepEqual(built.config.targets, [
    { job: 'nodes', targets: ['10.0.0.5:9100', '10.0.0.6:9100'] },
    { job: 'windows', targets: ['10.0.0.7:9182', '10.0.0.8:9182'] },
  ]);
  assert.equal(built.config.port, 9090);
  assert.equal(built.config.remote_access, false);
  assert.deepEqual(built.ports, [{ port: 9090, label: 'Prometheus web UI' }]);
  assert.throws(() => catalog.normalize('prometheus', { targets: 'not a target' }), (err) => err.details.some((d) => /host:port/.test(d)));
  assert.throws(() => catalog.normalize('prometheus', { targets: 'prometheus = a:1' }), (err) => err.details.some((d) => /job name/.test(d)));
  assert.throws(() => catalog.normalize('prometheus', { retention: '15 days' }), (err) => err.details.some((d) => /Keep data/.test(d)));
  // An empty target list is valid: Prometheus then scrapes only itself.
  assert.deepEqual(catalog.resolve('prometheus').build(catalog.normalize('prometheus', {})).config.targets, []);
});

test('Prometheus on Windows wraps the config, uses a Windows data path and the -ConfigPath argument', () => {
  const values = catalog.normalize('prometheus', { targets: 'h:9182' }, 'windows');
  const built = catalog.resolve('prometheus', 'windows').build(values);
  assert.equal(built.config.prometheus.data_dir, 'C:\\ProgramData\\KubeForge\\prometheus\\data');
  assert.deepEqual(built.winArgs, ['-ConfigPath', '@cfg']);
  assert.throws(() => catalog.normalize('prometheus', { data_dir: '/var/lib/x' }, 'windows'), (err) => err.details.some((d) => /Windows path/.test(d)));
});

test('Grafana needs a real admin password and keeps it out of the config', () => {
  assert.throws(() => catalog.normalize('grafana', {}), (err) => err.details.some((d) => /admin password is required/i.test(d)));
  assert.throws(() => catalog.normalize('grafana', { admin_password: 'admin' }), (err) => err.details.length > 0);
  assert.throws(() => catalog.normalize('grafana', { admin_password: 'has"quote123' }), (err) => err.details.some((d) => /double quotes/.test(d)));
  assert.throws(() => catalog.normalize('grafana', { admin_password: 'Graf-Pass-1234', prometheus_url: 'ftp://x' }), (err) => err.details.some((d) => /Prometheus URL/.test(d)));
  const values = catalog.normalize('grafana', { admin_password: 'Graf-Pass-1234', prometheus_url: 'http://10.0.0.5:9090' });
  const built = catalog.resolve('grafana').build(values);
  assert.equal(built.config.admin_password_env, 'KF_GRAFANA_ADMIN_PASSWORD');
  assert.equal(built.secrets.KF_GRAFANA_ADMIN_PASSWORD, 'Graf-Pass-1234');
  assert.doesNotMatch(JSON.stringify(built.config), /Graf-Pass/);
  assert.deepEqual(built.accounts, [{ label: 'Grafana admin', username: 'admin', secretEnv: 'KF_GRAFANA_ADMIN_PASSWORD' }]);
  const win = catalog.resolve('grafana', 'windows').build(catalog.normalize('grafana', { admin_password: 'Graf-Pass-1234' }, 'windows'));
  assert.equal(win.config.grafana.version, '13.4.0');
  assert.doesNotMatch(JSON.stringify(win.config), /Graf-Pass/);
});

test('preflight owns the right units and paths, and web links point at the UIs', () => {
  const p = preflight.plan('prometheus', { port: 9090, storage_mb: 2048, data_dir: '/data/prom' });
  assert.equal(p.ports[0].ownUnit, 'prometheus\\.service');
  assert.equal(p.storage[0].path, '/data/prom');
  assert.equal(preflight.plan('grafana', { port: 3000, storage_mb: 512 }).ports[0].ownUnit, 'grafana-server\\.service');
  const wp = preflight.plan('prometheus', { port: 9090, storage_mb: 10 }, 'windows');
  assert.match(wp.ports[0].ownPath, /KubeForge\\prometheus\\runtime\\$/);
  assert.equal(preflight.plan('grafana', { port: 3000, storage_mb: 10 }, 'windows').ports[0].ownUnit, 'Grafana');

  const local = catalog.webLinks('prometheus', { vm: { ip: '10.0.0.5' }, ports: [{ port: 9090, label: 'Prometheus web UI' }], web: { remote: false } });
  assert.equal(local[0].url, 'http://10.0.0.5:9090/');
  assert.match(local[0].note, /127\.0\.0\.1 only/);
  assert.equal(local[1].url, 'http://10.0.0.5:9090/targets');
  const g = catalog.webLinks('grafana', { vm: { ip: '10.0.0.6' }, ports: [{ port: 3000, label: 'Grafana web UI' }] });
  assert.equal(g[0].url, 'http://10.0.0.6:3000/');
});

test('investigator collects the service journal for monitoring failures', () => {
  const prom = investigate({ description: 'ERROR: Prometheus did not become ready on port 9090', os: 'linux' });
  assert.equal(prom.key, 'inst-prometheus-not-ready');
  assert.ok(prom.evidenceCommands.some((c) => c.includes('journalctl -u prometheus.service')));
  assert.equal(investigate({ description: 'ERROR: Redis instance cache did not answer PING on port 6380', os: 'linux' }).key, 'inst-redis-not-answering');
  assert.equal(investigate({ description: 'ERROR: Could not set the Grafana admin password (HTTP 401).', os: 'linux' }).key, 'grafana-admin-password-not-set');
  const win = investigate({ description: 'ERROR: Grafana did not become healthy on port 3000', os: 'windows' });
  assert.ok(win.evidenceCommands.some((c) => c.includes('Get-Service -Name Grafana')));
  // A busy port is still a port problem, not a monitoring playbook.
  assert.equal(investigate({ description: 'KF_PORT_IN_USE: Port 9090 is already in use by another process.', os: 'linux' }).key, 'inst-port-in-use');
});

test('new Linux monitoring scripts parse with bash -n', () => {
  for (const f of ['PrometheusInstallation.sh', 'PrometheusUninstall.sh', 'GrafanaInstallation.sh', 'GrafanaUninstall.sh']) {
    execFileSync('bash', ['-n', path.join(SCRIPTS, 'linux', f)]);
  }
});
