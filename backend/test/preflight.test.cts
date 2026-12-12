/**
 * Linux preflight that runs before the real install script.
 * Run: node --experimental-strip-types --test test/preflight.test.cts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');
const preflight = require('../src/install/preflight.ts');
const inv = require('../src/services/failureInvestigator.ts');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'linux', 'Preflight.sh');

function runScript(args: string[], env: Record<string, string> = {}) {
  const x = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, KF_PF_SKIP_APT: '1', ...env } });
  assert.equal(x.status, 0, x.stderr);
  return preflight.parse(x.stdout);
}

test('plan: Tomcat checks port, port+1 and port+2 owned by its own unit, plus install-root storage', () => {
  const p = preflight.plan('tomcat', { install_root: '/opt', storage_mb: 512, instances: [{ name: 'main', port: 8081 }] });
  assert.deepEqual(p.ports.map((x: any) => x.port), [8081, 8082, 8083]);
  assert.ok(p.ports.every((x: any) => x.fieldKey === 'instances[0].port' && x.ownUnit === 'tomcat-main\\.service'));
  assert.deepEqual(p.storage, [{ path: '/opt', bytes: Math.ceil(512 * 1024 * 1024 * 1.2) }]);
});

test('plan: WildFly management port follows the offset; Harbor HTTPS only when enabled', () => {
  const w = preflight.plan('wildfly', { install_base: '/opt', storage_mb: 1, instances: [{ name: 'a', http_port: 8180 }] });
  assert.deepEqual(w.ports.map((x: any) => x.port), [8180, 10090]);
  const h = preflight.plan('harbor', { http_port: 80, https: false, https_port: 443, data_dir: '/data/harbor' });
  assert.deepEqual(h.ports.map((x: any) => x.port), [80]);
  assert.deepEqual(preflight.plan('harbor', { http_port: 80, https: true, https_port: 8443 }).ports.map((x: any) => x.port), [80, 8443]);
});

test('script: reports a busy port with its process, a free port, and low storage', async () => {
  const server = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const busy = (server.address() as any).port;
  try {
    const free = busy === 65000 ? 65001 : 65000;
    const { findings, done } = runScript(['--software', 'x', '--port', `${busy}:`, '--port', `${free}:`, '--storage', '/nonexistent/dir:1', '--storage', '/:999999999999999999']);
    assert.ok(done);
    const b = findings.find((f: any) => f.port === busy);
    assert.equal(b.status, 'busy');
    assert.equal(b.owned, false);
    assert.equal(findings.find((f: any) => f.port === free).status, 'free');
    const st = findings.filter((f: any) => f.check === 'storage');
    assert.equal(st[0].status, 'ok');
    assert.equal(st[0].probe, '/');
    assert.equal(st[1].status, 'low');
  } finally { server.close(); }
});

test('script: finds stale cdrom sources in .list and deb822 .sources files, ignores disabled ones', () => {
  if (!fs.existsSync('/usr/bin/apt-get') && !fs.existsSync('/bin/apt-get')) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-pf-apt-'));
  fs.mkdirSync(path.join(dir, 'sources.list.d'));
  fs.writeFileSync(path.join(dir, 'sources.list'), '# deb cdrom:[old]/ jammy main\ndeb cdrom:[Ubuntu 22.04]/ jammy main restricted\ndeb http://archive.ubuntu.com/ubuntu jammy main\n');
  fs.writeFileSync(path.join(dir, 'sources.list.d', 'iso.sources'), 'Types: deb\nURIs: file:/cdrom\nSuites: noble\n');
  const { findings } = runScript(['--software', 'x', '--lock-wait', '0'], { KF_PF_SKIP_APT: '0', KF_PF_APT_ETC: dir });
  const cd = findings.filter((f: any) => f.check === 'apt_cdrom');
  assert.equal(cd.length, 2);
  assert.match(cd[0].line, /^2:deb cdrom:/);
  assert.match(cd[1].line, /URIs: file:\/cdrom/);
});

test('evaluate: own-unit ports pass, foreign holders become port conflicts mapped to the form field', () => {
  const p = preflight.plan('tomcat', { install_root: '/opt', storage_mb: 1, instances: [{ name: 'main', port: 8081 }] });
  const ev = preflight.evaluate(p, [
    { check: 'port', port: 8081, status: 'busy', pid: 10, process: 'java', unit: 'tomcat-main.service', owned: true },
    { check: 'port', port: 8082, status: 'busy', pid: 11, process: 'python3', unit: 'demo.service', owned: false },
    { check: 'port', port: 8083, status: 'free' },
  ]);
  assert.equal(ev.portConflicts.length, 1);
  assert.equal(ev.portConflicts[0].port, 8082);
  assert.equal(ev.portConflicts[0].fieldKey, 'instances[0].port');
  assert.match(preflight.portMessage('Apache Tomcat', 'vm1', ev.portConflicts), /8082 .*python3 PID 11.*Nothing was installed yet/);
});

test('evaluate: host problems are phrased so the investigator picks the right repair playbook', () => {
  const p = preflight.plan('nginx', { storage_mb: 1, instances: [{ name: 'main', listen_port: 80 }] });
  const ev = preflight.evaluate(p, [
    { check: 'apt_cdrom', status: 'bad', file: '/etc/apt/sources.list', line: '3:deb cdrom:[Ubuntu]/ jammy main' },
    { check: 'dpkg_interrupted', status: 'bad', detail: 'half configured' },
    { check: 'apt_lock', status: 'bad', pid: 812, process: 'unattended-upgr', waited: 120 },
    { check: 'present', software: 'nginx', status: 'present', path: '/usr/sbin/nginx', owned: true },
    { check: 'storage', path: '/', probe: '/', required: 10, free: 5, status: 'low' },
  ]);
  const keys = ev.host.map((line: string) => inv.investigate({ key: 'install-NginxInstallation.sh', description: line, output: line }).key);
  assert.deepEqual(keys, ['inst-apt-cdrom-source', 'inst-dpkg-interrupted', 'inst-apt-dpkg-lock']);
  assert.equal(ev.foreign.length, 0, 'NGINX installed by an earlier KubeForge run is reused, not refused');
  assert.equal(ev.lowStorage.length, 1);
  assert.match(preflight.lowStorageMessage('NGINX', ev.lowStorage), /Nothing was installed/);
});

test('command quotes every argument and feeds the script on stdin', () => {
  const p = preflight.plan('nginx', { storage_mb: 1, instances: [{ name: 'main', listen_port: 8080 }] });
  assert.equal(preflight.command(p, 5), "bash -s -- '--software' 'nginx' '--lock-wait' '5' '--port' '8080:nginx-main\\.service' '--storage' '/:1258292'");
});

/* ------------------------------------------------------------- Windows */
test('Windows plan: Tomcat service owns port and shutdown port; NGINX owned by its runtime path; IIS by http.sys', () => {
  const t = preflight.plan('tomcat', { install_root: 'D:\\Apache', storage_mb: 100, instances: [{ name: 'main', port: 8081 }] }, 'windows');
  assert.equal(t.os, 'windows');
  assert.deepEqual(t.ports.map((x: any) => [x.port, x.ownUnit]), [[8081, 'Tomcat-main'], [8082, 'Tomcat-main']]);
  assert.deepEqual(t.storage, [{ path: 'D:\\Apache', bytes: Math.ceil(100 * 1024 * 1024 * 1.2) }]);
  const n = preflight.plan('nginx', { storage_mb: 1, instances: [{ name: 'site1', listen_port: 8085, web_root: 'C:\\sites\\site1' }] }, 'windows');
  assert.equal(n.ports[0].ownPath, 'C:\\ProgramData\\KubeForge\\nginx\\runtime\\');
  const i = preflight.plan('iis', { storage_mb: 1, site_path: 'C:\\inetpub\\wwwroot', instances: [{ name: 'Default-Web-Site', port: 80 }] }, 'windows');
  assert.equal(i.ports[0].ownHttpSys, true);
});

test('Windows spec is base64 JSON the script can read without quoting problems', () => {
  const p = preflight.plan('postgresql', { storage_mb: 10, instances: [{ name: 'main', port: 5432, data_directory: "C:\\PG's data" }] }, 'windows');
  const spec = JSON.parse(Buffer.from(preflight.windowsSpec(p), 'base64').toString('utf8'));
  assert.equal(spec.software, 'postgresql');
  assert.deepEqual(spec.ports, [{ port: 5432, ownService: 'postgresql.*', ownPath: '', ownHttpSys: false }]);
  assert.equal(spec.storage[0].path, "C:\\PG's data");
  assert.equal(spec.waitSeconds, 40);
});

test('Windows run uploads Preflight.ps1 and runs it as a script block; findings classify reboot and MSI busy', async () => {
  const uploads: string[] = []; let ran = '';
  const driver = {
    scriptDir: () => path.join(__dirname, '..', 'scripts', 'windows'),
    root: (id: string) => `C:\\ProgramData\\KubeForge\\${id}`,
    putFile: async (_r: any, _id: string, rel: string, content: string) => { uploads.push(rel); assert.match(content, /KF_PF_DONE/); },
  };
  const r = { ps: async (cmd: string) => { ran = cmd; return { code: 0, stdout: [
    'KF_PF {"check":"port","port":5432,"status":"busy","pid":2200,"process":"postgres","unit":"postgresql-x64-16","owned":true}',
    'KF_PF {"check":"reboot_pending","status":"bad","detail":"Windows Update"}',
    'KF_PF {"check":"msi_busy","status":"bad","detail":"msiexec PID 4412","waited":40}',
    'KF_PF_DONE', ''].join('\r\n') }; } };
  const p = preflight.plan('postgresql', { storage_mb: 1, instances: [{ name: 'main', port: 5432, data_directory: 'C:\\PostgreSQL\\kf-main' }] }, 'windows');
  const res = await preflight.run(driver, r, p, { id: 'postgresql' });
  assert.deepEqual(uploads, ['script/Preflight.ps1']);
  assert.match(ran, /^& \(\[scriptblock\]::Create\(\[IO\.File\]::ReadAllText\('C:\\ProgramData\\KubeForge\\postgresql\\script\\Preflight\.ps1'\)\)\) -SpecB64 '/);
  assert.equal(res.ok, true);
  assert.equal(res.portConflicts.length, 0, 'own PostgreSQL service on a re-run is not a conflict');
  assert.equal(res.rebootPending, 'Windows Update');
  assert.equal(inv.investigate({ key: 'install-PostgreSQLInstallation.ps1', description: res.host[0], output: res.host[0] }).key, 'win-msi-installer-busy');
});
