/**
 * Runs the real investigate -> targeted fix -> verify procedures from
 * ai-service/kb/v1 against sandboxed "VMs": each scenario gets its own fake
 * /etc and stub binaries (swapon, sysctl, systemctl, ...) that keep state.
 * Proves the same entry adapts to different hosts instead of running blind.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

let root = '';
const sim = (command: string) => command.split('/etc/').join(`${root}/etc/`).split('/var/backups/').join(`${root}/var/backups/`);
const sh = (command: string) => {
  try {
    const stdout = execFileSync('bash', ['-c', sim(command)], { encoding: 'utf8', env: { ...process.env, PATH: `${root}/bin:${process.env.PATH}`, STATE: `${root}/state` } });
    return { stdout: stdout.split(root).join(''), exit_code: 0 };
  } catch (err: any) {
    return { stdout: String(err.stdout || '').split(root).join(''), exit_code: err.status ?? 1 };
  }
};
const collect = async ({ commands }: any) => commands.map((command: string) => ({ command, stderr: '', ...sh(command) }));
const evidencePath = new URL('../src/services/evidenceEngine.ts', import.meta.url).href;
mock.module(evidencePath, {
  defaultExport: { collectDynamicEvidence: collect, collectEvidence: async () => [] },
  namedExports: { collectDynamicEvidence: collect, collectEvidence: async () => [] },
});
const tf = (await import('../src/services/targetedFix.ts')).default;

const kbDir = new URL('../../ai-service/kb/v1/', import.meta.url).pathname;
const procedures = Object.fromEntries(JSON.parse(fs.readFileSync(path.join(kbDir, 'procedures/core.json'), 'utf8')).procedures.map((p: any) => [p.id, p]));
procedures['inst-apt-cdrom-source'] = JSON.parse(fs.readFileSync(path.join(kbDir, 'entries.json'), 'utf8')).entries.find((e: any) => e.id === 'inst-apt-cdrom-source');

const STUBS: Record<string, string> = {
  swapon: 'if [ "$1" = "-a" ]; then exit 0; fi; cat "$STATE/swaps" 2>/dev/null',
  swapoff: 'grep -vxF "$1" "$STATE/swaps" > "$STATE/swaps.new"; mv "$STATE/swaps.new" "$STATE/swaps"',
  sysctl: 'k="$2"; if [ "$1" = "-n" ]; then f="$STATE/sysctl.$k"; [ -f "$f" ] && cat "$f" || exit 255; else echo "${k#*=}" > "$STATE/sysctl.${k%%=*}"; fi',
  modprobe: 'echo "$1" >> "$STATE/modules"',
  systemctl: 'case "$1" in list-units) cat "$STATE/units" 2>/dev/null;; list-unit-files) [ -f "$STATE/unit.$2" ] && echo "$2 enabled enabled";; is-active) [ -f "$STATE/active.$3" ] || [ -f "$STATE/active.$2" ];; restart) touch "$STATE/active.$2"; echo "$2" >> "$STATE/restarted";; *) echo "$*" >> "$STATE/systemctl.log";; esac; exit $?',
  timedatectl: 'case "$1" in show) cat "$STATE/ntp";; set-ntp) echo yes > "$STATE/ntp";; esac',
  containerd: 'printf "version = 2\\n[plugins.\\"io.containerd.grpc.v1.cri\\".containerd.runtimes.runc.options]\\n  SystemdCgroup = false\\n"',
};

function vm(files: Record<string, string>, state: Record<string, string> = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-vm-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  fs.mkdirSync(path.join(root, 'bin'));
  fs.mkdirSync(path.join(root, 'state'));
  for (const [name, body] of Object.entries(STUBS)) fs.writeFileSync(path.join(root, 'bin', name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  for (const [name, body] of Object.entries(state)) fs.writeFileSync(path.join(root, 'state', name), body);
}
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

async function runProcedure(id: string, osName = 'linux') {
  const p = procedures[id];
  const diagnosis = { matched_id: id, investigate: p.investigate, target_paths: p.target_paths || [], verify: p.verify, remediation_plan: p.remediation };
  const found = await tf.investigate({ project: {}, vmName: 'vm', os: osName, diagnosis });
  if (!found.confirmed) return { confirmed: false, found };
  const steps = tf.renderPlan(diagnosis, found.facts, { stamp: '20261210120000', os: osName });
  for (const step of steps) assert.equal(sh(step.command).exit_code, 0, `step failed: ${step.command}`);
  const verdict = await tf.verify({ project: {}, vmName: 'vm', os: osName, diagnosis });
  return { confirmed: true, found, steps, verdict };
}

test('swap: tab-separated fstab line and a zram unit are both found and disabled', async () => {
  vm({ 'etc/fstab': 'UUID=1 / ext4 defaults 0 1\n/swap.img\tnone\tswap\tsw\t0\t0\n# /old.swap none swap sw 0 0\n' },
    { swaps: '/swap.img\n/dev/zram0\n', units: 'dev-zram0.swap loaded active active swap\n' });
  const r: any = await runProcedure('swap-enabled');
  assert.ok(r.confirmed);
  assert.ok(r.steps.some((s: any) => s.command === "swapoff '/swap.img'"));
  assert.ok(r.steps.some((s: any) => s.command === "systemctl mask --now 'dev-zram0.swap'"));
  assert.match(read('etc/fstab'), /# disabled by KubeForge \(kubernetes needs swap off\): \/swap\.img\tnone\tswap/);
  assert.match(read('etc/fstab'), /\n# \/old\.swap none swap/); // already-commented line untouched
  assert.equal(r.verdict.ok, true, JSON.stringify(r.verdict.results.map((x: any) => [x.description, x.ok])));
});

test('ip_forward: the /etc/sysctl.conf override that wins at boot is found and disabled', async () => {
  vm({ 'etc/sysctl.conf': '# kernel\nkernel.panic=10\nnet.ipv4.ip_forward=0\n', 'etc/sysctl.d/10-hardening.conf': 'net.ipv4.ip_forward = 0\n' },
    { 'sysctl.net.ipv4.ip_forward': '0\n' });
  const r: any = await runProcedure('sysctl-ip-forward');
  assert.ok(r.confirmed);
  assert.match(read('etc/sysctl.conf'), /# disabled by KubeForge.*: net\.ipv4\.ip_forward=0/);
  assert.match(read('etc/sysctl.d/10-hardening.conf'), /^# disabled by KubeForge/);
  assert.match(read('etc/sysctl.d/99-zz-kubeforge-ip-forward.conf'), /net\.ipv4\.ip_forward = 1/);
  assert.equal(r.verdict.ok, true);
});

test('ip_forward already on: not confirmed, nothing runs', async () => {
  vm({ 'etc/sysctl.conf': '' }, { 'sysctl.net.ipv4.ip_forward': '1\n' });
  const r: any = await runProcedure('sysctl-ip-forward');
  assert.equal(r.confirmed, false);
  assert.equal(fs.existsSync(path.join(root, 'etc/sysctl.d/99-zz-kubeforge-ip-forward.conf')), false);
});

test('bridge-nf-call: module not loaded yet ("missing") is confirmed and fixed', async () => {
  vm({ 'etc/sysctl.conf': '' });
  const r: any = await runProcedure('sysctl-bridge-nf-call-iptables');
  assert.ok(r.confirmed);
  assert.match(read('state/modules'), /br_netfilter/);
  assert.equal(r.verdict.ok, true);
});

test('time sync uses the service this VM has (timesyncd), not a hard-coded chrony', async () => {
  vm({}, { ntp: 'no\n', 'unit.systemd-timesyncd.service': '' });
  const r: any = await runProcedure('time-sync-drift');
  assert.ok(r.confirmed);
  assert.ok(r.steps.some((s: any) => s.command.includes("systemctl restart 'systemd-timesyncd'")));
  assert.equal(r.verdict.ok, true);
});

test('containerd: only the SystemdCgroup line flips; registry mirrors survive', async () => {
  const config = 'version = 2\n[plugins."io.containerd.grpc.v1.cri".registry.mirrors."docker.io"]\n  endpoint = ["https://mirror.local"]\n[plugins."io.containerd.grpc.v1.cri".containerd.runtimes.runc.options]\n  SystemdCgroup = false\n';
  vm({ 'etc/containerd/config.toml': config });
  const r: any = await runProcedure('containerd-cgroup-driver-mismatch');
  assert.ok(r.confirmed);
  assert.equal(read('etc/containerd/config.toml'), config.replace('SystemdCgroup = false', 'SystemdCgroup = true'));
  assert.equal(r.verdict.ok, true);
});

test('containerd: no config yet -> the default one is generated with systemd cgroups', async () => {
  vm({});
  const r: any = await runProcedure('containerd-cgroup-driver-mismatch');
  assert.ok(r.confirmed);
  assert.match(read('etc/containerd/config.toml'), /SystemdCgroup = true/);
  assert.equal(r.verdict.ok, true);
});
