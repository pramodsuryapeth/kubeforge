/**
 * Regression tests for the shared Linux uninstall helpers and wrappers.
 * Run: node --experimental-strip-types --test test/linux-uninstall.test.cts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = path.join(__dirname, '..', 'scripts', 'linux');
const common = path.join(dir, 'UninstallCommon.sh');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kf-uninstall-'));

function sh(body: string, env: Record<string, string> = {}) {
  return spawnSync('bash', ['-c', `set -Eeuo pipefail\nsource '${common}'\n${body}`], {
    encoding: 'utf8', env: { ...process.env, ...env },
  });
}

test('helpers do not abort callers under set -e when no ports are recorded', () => {
  const noConfig = sh('kf_remove_instance_ports\necho reached');
  assert.equal(noConfig.status, 0, noConfig.stderr);
  assert.match(noConfig.stdout, /reached/);

  const d = tmp();
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, '{"software":{"install":true}}');
  const noPorts = sh(`KF_CONFIG='${cfg}'\nkf_remove_instance_ports\necho reached`);
  assert.equal(noPorts.status, 0, noPorts.stderr);
  assert.match(noPorts.stdout, /reached/);
});

test('config is read with python3, not jq (the installers never install jq)', () => {
  const d = tmp();
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, JSON.stringify({
    postgresql: { version: 16, instances: [{ name: 'a', data_directory: '/x/a' }, { name: 'b', data_directory: '/x/b' }] },
    tomcat: { install_root: '' },
  }));
  // PATH without jq: the helpers must still answer.
  const r = sh(`KF_CONFIG='${cfg}'
kf_query 'postgresql.instances[].data_directory'
echo "major=$(kf_json postgresql.version)"
echo "root=$(kf_json tomcat.install_root /opt)"
echo "missing=$(kf_json nope.nothing fallback)"`, { PATH: `/usr/bin:/bin` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\/x\/a\n\/x\/b\n/);
  assert.match(r.stdout, /major=16/);
  assert.match(r.stdout, /root=\/opt/, 'empty string falls back to the default');
  assert.match(r.stdout, /missing=fallback/);
});

test('firewall rules are recognised in every installer audit format', () => {
  const records: Array<[string, string, string]> = [
    ['nginx', 'a.jsonl', '{"timestamp":"t","event":"firewall_rule_added","detail":"ufw:8085/tcp"}'],
    ['postgresql', 'audit.json', '[{"step":"firewall_main","status":"COMPLETED","details":"Opened TCP 8085 in active UFW."}]'],
    ['tomcat', 'audit-1.jsonl', '{"time": "t", "step": "firewall", "result": "success", "detail": "port=8085 remote=true"}'],
    ['wildfly', 'audit-1.jsonl', '{"time": "t", "step": "firewall", "result": "success", "detail": "http_port=8085"}'],
    ['harbor', 'install.log', '[2026-12-09 10:00:00] Added UFW rule: 8085/tcp'],
    ['harbor-nft', 'install.log', '[2026-12-09 10:00:00] Added nftables-compatible INPUT accept rule for TCP 8085'],
  ];
  for (const [name, file, line] of records) {
    const d = tmp();
    fs.writeFileSync(path.join(d, file), `${line}\n`);
    const yes = sh(`KF_AUDIT_DIRS=('${d}')\nkf_firewall_evidence 8085 && echo yes || echo no`);
    assert.equal(yes.stdout.trim(), 'yes', `${name}: ${yes.stderr}`);
    // A different port that shares a prefix is not evidence.
    const no = sh(`KF_AUDIT_DIRS=('${d}')\nkf_firewall_evidence 808 && echo yes || echo no`);
    assert.equal(no.stdout.trim(), 'no', `${name}: port 808 must not match 8085`);
  }
  // Tomcat's "firewall skipped" record is not evidence of an added rule.
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.jsonl'), '{"step": "firewall", "result": "skipped", "detail": "remote_disabled"}\n');
  assert.equal(sh(`KF_AUDIT_DIRS=('${d}')\nkf_firewall_evidence 8080 && echo yes || echo no`).stdout.trim(), 'no');
});

test('paths are removed for real, protected roots are refused without aborting', () => {
  const d = tmp();
  const target = path.join(d, 'apache-tomcat-10.1.34');
  fs.mkdirSync(path.join(target, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(target, 'bin', 'catalina.sh'), '');
  const r = sh(`kf_remove_paths '${target}' /opt /var/lib relative/path
echo "warnings=$KF_WARNINGS"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(target), false);
  assert.match(r.stdout, /Refused to delete protected path: \/opt/);
  assert.match(r.stdout, /warnings=3/);
});

test('configured symlinks are removed only while they point at the configured source', () => {
  const d = tmp();
  const src = path.join(d, 'src'); fs.mkdirSync(src);
  const mine = path.join(d, 'mine'); fs.symlinkSync(src, mine);
  const foreign = path.join(d, 'foreign'); fs.symlinkSync('/etc', foreign);
  const gone = path.join(d, 'gone-src');
  const dangling = path.join(d, 'dangling'); fs.symlinkSync(gone, dangling);
  const cfg = path.join(d, 'c.json');
  fs.writeFileSync(cfg, JSON.stringify({ instances: [
    { symlink: { source_path: src, link_path: mine } },
    { symlink: { source_path: src, link_path: foreign } },
    { symlink: { source_path: gone, link_path: dangling } },
  ] }));
  const r = sh(`KF_CONFIG='${cfg}'\nkf_remove_symlinks 'instances[].symlink'`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(mine), false);
  assert.equal(fs.lstatSync(foreign).isSymbolicLink(), true, 'foreign link kept');
  assert.throws(() => fs.lstatSync(dangling), 'dangling link to the configured source removed');
});

test('processes still running from a removed location are stopped', async () => {
  const base = path.join(tmp(), 'tc-app1');
  const child = spawn('python3', ['-c', 'import time; time.sleep(60)', `-Dcatalina.base=${base}`], { stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const r = sh(`kf_kill_using '${base}'`);
  assert.equal(r.status, 0, r.stderr);
  const code = await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode) return resolve(child.signalCode || child.exitCode);
    child.on('exit', (c: any, s: any) => resolve(s || c));
    setTimeout(() => resolve('still-running'), 5000);
  });
  assert.notEqual(code, 'still-running');
  assert.match(r.stdout, /Stopping leftover process/);
});

test('package lists include only installed packages and never mysql-common', () => {
  const r = sh(`kf_installed_packages remove mysql-server 'mysql-server-*' mysql-client 'mysql-client-*'`,
    { KF_FAKE_INSTALLED: 'mysql-server-8.0 mysql-server-core-8.0 mysql-common libmysqlclient21' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split('\n'), ['mysql-server-8.0', 'mysql-server-core-8.0']);
});

// End-to-end dry runs: each wrapper must plan to remove what its installer
// checks for, so a re-install does not stop with "already installed".
function dryRun(script: string, args: string[], env: Record<string, string> = {}) {
  const units = tmp();
  for (const [file, body] of Object.entries(JSON.parse(env.UNITS || '{}'))) fs.writeFileSync(path.join(units, file), String(body));
  return spawnSync('bash', [path.join(dir, script), ...args, '--yes'], {
    encoding: 'utf8',
    env: { ...process.env, KF_DRY_RUN: '1', KF_SYSTEMD_DIR: units, KF_UNINSTALL_LOG_DIR: tmp(), ...env },
  });
}

test('NGINX uninstall purges the nginx package the installer refuses to run over', () => {
  const r = dryRun('NginxUninstall.sh', [''], { KF_FAKE_INSTALLED: 'nginx nginx-common nginx-core' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /apt-get .*purge nginx nginx-common nginx-core|purge.*nginx/);
  assert.match(r.stdout, /rm -rf -- \/var\/lib\/nginx-automation/);
});

test('Tomcat uninstall removes the shared binaries and instances found in units without a config', () => {
  const r = dryRun('TomcatUninstall.sh', [''], { UNITS: JSON.stringify({
    'tomcat-app1.service': '[Service]\nEnvironment=CATALINA_HOME=/opt/apache-tomcat-10.1.34\nEnvironment=CATALINA_BASE=/opt/tomcat-instances/app1\n',
  }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /stop\/disable\/remove unit tomcat-app1\.service/);
  assert.match(r.stdout, /rm -rf -- \/opt\/apache-tomcat-10\.1\.34/);
  assert.match(r.stdout, /rm -rf -- \/opt\/tomcat-instances\/app1/);
});

test('WildFly uninstall removes the WildFly home and the base dir from ExecStart', () => {
  const r = dryRun('WildFlyUninstall.sh', [''], { UNITS: JSON.stringify({
    'wildfly-w1.service': '[Service]\nEnvironment="JBOSS_HOME=/opt/wildfly-35.0.1.Final"\nExecStart=/opt/wildfly-35.0.1.Final/bin/standalone.sh -Djboss.server.base.dir=/opt/wildfly-instances/w1 -b=0.0.0.0\n',
  }) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /rm -rf -- \/opt\/wildfly-35\.0\.1\.Final/);
  assert.match(r.stdout, /rm -rf -- \/opt\/wildfly-instances\/w1/);
});

test('PostgreSQL uninstall removes the server packages for the major in use', () => {
  const r = dryRun('PostgreSQLUninstall.sh', [''], {
    KF_FAKE_INSTALLED: 'postgresql-16 postgresql-client-16 postgresql-common postgresql-client-common',
    UNITS: JSON.stringify({ 'postgresql-main.service': '[Service]\nExecStart=/usr/lib/postgresql/16/bin/pg_ctl -D /var/lib/postgresql/kf-main -l x start\n' }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /remove postgresql-16 postgresql-client-16/);
  assert.doesNotMatch(r.stdout, /rm -rf -- \/var\/lib\/postgresql\/kf-main/, 'data kept without --purge-data');
});

test('MySQL uninstall removes the server so mysqld is gone', () => {
  const r = dryRun('MySQLUninstall.sh', [''], { KF_FAKE_INSTALLED: 'mysql-server-8.0 mysql-server-core-8.0 mysql-common' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /remove mysql-server-8\.0 mysql-server-core-8\.0/);
  assert.doesNotMatch(r.stdout, /mysql-common/);
});

test('runner falls back to the plaintext config instead of aborting the uninstall', () => {
  const { runnerScript } = require('../src/install/wrapper.ts');
  const optional = runnerScript('tomcat', { script: 'TomcatUninstall.sh', configArg: 'positional', noStatus: true, decryptOptional: true }, ['--yes']);
  assert.match(optional, /using the plaintext worker-config\.json/);
  assert.doesNotMatch(optional, /exit 91/);
  const strict = runnerScript('tomcat', { script: 'TomcatInstallation.sh', configArg: 'positional' }, []);
  assert.match(strict, /exit 91/, 'installs still require the encrypted config');
  const syntax = spawnSync('bash', ['-n'], { input: optional, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
