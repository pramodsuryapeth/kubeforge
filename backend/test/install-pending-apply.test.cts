/**
 * A run that stops between writing a config and restarting the service must not
 * be reported as done by the next run, which sees identical files.
 * Run: node --experimental-strip-types --test test/install-pending-apply.test.cts
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = path.join(__dirname, '..', 'scripts', 'linux');
const names = ['Nginx', 'Redis', 'MySQL', 'PostgreSQL', 'Prometheus', 'Grafana', 'NodeExporter', 'Tomcat', 'WildFly'];

function stale(name: string, startedSecondsAgo: number, reload = 'no') {
  const text = fs.readFileSync(path.join(dir, `${name}Installation.sh`), 'utf8');
  const fn = /^stale_service\(\)\{[\s\S]*?^\}/m.exec(text)?.[0];
  assert.ok(fn, `${name} has stale_service`);
  assert.ok((text.match(/stale_service /g) || []).length >= 1, `${name} uses it`);
  const conf = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-stale-')), 'app.conf');
  fs.writeFileSync(conf, 'x');
  const started = Math.floor(Date.now() / 1000) - startedSecondsAgo;
  const program = `set -Eeuo pipefail
sudo_run(){ "$@"; }
systemctl(){ case "$*" in *NeedDaemonReload*) echo NeedDaemonReload=${reload};; *ActiveEnter*) echo "ActiveEnterTimestamp=$(date -d @${started})";; *) :;; esac; }
${fn}
if stale_service app.service "${conf}" /does/not/exist; then echo stale; else echo current; fi`;
  const r = spawnSync('bash', ['-c', program], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

for (const name of names) {
  test(`${name}: files newer than the running service are applied on the next run`, () => {
    assert.equal(stale(name, 600), 'stale');
    assert.equal(stale(name, -600), 'current');
    assert.equal(stale(name, -600, 'yes'), 'stale');
  });
}

test('Harbor keeps a pending mark from the write until compose has applied it', () => {
  const text = fs.readFileSync(path.join(dir, 'HarborInstallation.sh'), 'utf8');
  const body = text.slice(text.indexOf('manage_kubeforge_harbor()'));
  const at = (s: string) => { const i = body.indexOf(s); assert.ok(i > 0, s); return i; };
  assert.ok(at(': > "$dir/$KF_PENDING"') < at('install -m 600 "$rendered"'));
  assert.ok(at('./prepare ||') < at('rm -f -- "$KF_PENDING"'));
  assert.ok(at('[[ ! -e "$dir/$KF_PENDING" ]] || changed=true') < at('./prepare ||'));
});

test('preflight sees the ports of a KubeForge Harbor as its own, and of any other container as foreign', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-pf-'));
  const sh = (file: string, text: string) => fs.writeFileSync(path.join(tmp, file), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  sh('ss', `echo 'LISTEN 0 4096 0.0.0.0:80 0.0.0.0:* users:(("docker-proxy",pid=1,fd=4))'`);
  sh('docker', `echo "${tmp}/harbor"`);
  fs.mkdirSync(path.join(tmp, 'harbor'));
  const check = () => {
    const r = spawnSync('bash', [path.join(dir, 'Preflight.sh'), '--port', '80:kubeforge-harbor'], { encoding: 'utf8', env: { ...process.env, PATH: `${tmp}:${process.env.PATH}`, KF_PF_SKIP_APT: '1' } });
    const line = r.stdout.split('\n').find((l: string) => l.includes('"check":"port"')) || '';
    assert.ok(line, r.stdout + r.stderr);
    return JSON.parse(line.slice(line.indexOf('{'))).owned;
  };
  assert.equal(check(), false);
  fs.writeFileSync(path.join(tmp, 'harbor', '.kubeforge-managed'), '2.11.0\n');
  assert.equal(check(), true);
});
