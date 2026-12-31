/** Waiting for a VM restart: proof of restart, readiness, power-off and automatic resume. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { waitForReboot, runDcThroughReboots, hasRestarted } = require('../src/services/rebootWaiter.ts');

const vm = { name: 'dc01', ip: '127.0.0.1', port: 5986, os: 'windows' };

/** Simulated VM on a fake clock: `timeline(t)` gives its state at t seconds. */
function world(timeline: any) {
  let t = 0;
  const updates: string[] = [];
  return {
    updates,
    get t() { return t; },
    opts: {
      now: () => t * 1000,
      sleep: async (ms: number) => { t += ms / 1000; },
      portOpen: async () => timeline(t).open,
      run: async (_vm: any, command: string) => {
        const s = timeline(t);
        if (s.loginError) throw new Error(s.loginError);
        return /Get-Service/.test(command) ? (s.ready ? 'ready\r\n' : 'starting\r\n') : `${s.uptime}\r\n`;
      },
      onUpdate: (m: string) => { updates.push(m); },
    },
  };
}
const rebootAt = (down: number, up: number, ready = up) => (t: number) => {
  if (t < down) return { open: true, uptime: 5000 + t, ready: true };
  if (t < up) return { open: false };
  return { open: true, uptime: t - up + 5, ready: t >= ready };
};

test('a VM that still answers before going down is not mistaken for a restarted one', async () => {
  const w = world(rebootAt(60, 180));
  const r = await waitForReboot(vm, { before: { uptime: 5000, at: 0 }, ...w.opts });
  assert.equal(r.state, 'back');
  assert.ok(r.seconds >= 180, `returned after ${r.seconds}s, before the restart`);
  assert.ok(w.updates.some((m) => /still running/.test(m)));
  assert.ok(w.updates.some((m) => /down or restarting/.test(m)));
});

test('a restart too fast to be seen as an outage is still detected', async () => {
  const w = world((t: number) => ({ open: true, uptime: t < 12 ? 5000 + t : t - 12 + 3 }));
  assert.equal((await waitForReboot(vm, { before: { uptime: 5000, at: 0 }, ...w.opts })).state, 'back');
});

test('waits for services after the login works', async () => {
  const w = world(rebootAt(10, 60, 240));
  const r = await waitForReboot(vm, { before: { uptime: 5000, at: 0 }, ready: 'Get-Service NTDS', ...w.opts });
  assert.equal(r.state, 'back');
  assert.ok(r.seconds >= 240);
});

test('a powered-off VM times out and tells the user to check the power', async () => {
  const w = world(() => ({ open: false }));
  const r = await waitForReboot(vm, { before: { uptime: 5000, at: 0 }, timeoutMs: 600000, ...w.opts });
  assert.equal(r.state, 'timeout');
  assert.match(r.message, /port 5986 is not answering.*powered on/);
  assert.ok(w.updates.length <= 11, 'progress lines are rate limited');
});

test('login errors while booting are retried, and the last one is reported', async () => {
  const w = world(() => ({ open: true, loginError: 'Access is denied' }));
  const r = await waitForReboot(vm, { before: null, timeoutMs: 60000, ...w.opts });
  assert.equal(r.state, 'timeout');
  assert.match(r.message, /login failed: Access is denied/);
});

test('stops early when the VM never restarts', async () => {
  const w = world((t: number) => ({ open: true, uptime: 5000 + t }));
  const r = await waitForReboot(vm, { before: { uptime: 5000, at: 0 }, noRebootMs: 120000, ...w.opts });
  assert.equal(r.state, 'not_rebooted');
  assert.ok(r.seconds < 200);
});

test('without a first uptime, down-then-up counts as a restart', async () => {
  const w = world(rebootAt(20, 60));
  assert.equal((await waitForReboot(vm, { before: null, ...w.opts })).state, 'back');
});

test('normal running time is never read as a restart', () => {
  assert.equal(hasRestarted({ uptime: 100, at: 0 }, { uptime: 160, at: 60000 }), false);
  assert.equal(hasRestarted({ uptime: 100, at: 0 }, { uptime: 150, at: 600000 }), true);
});

test('DC setup runs again on its own after the restart', async () => {
  const w = world(rebootAt(30, 200, 300));
  const calls: number[] = [];
  const seen: string[] = [];
  const r = await runDcThroughReboots(vm, async () => {
    calls.push(w.t);
    return calls.length === 1 ? { state: 'waiting_for_reboot', message: 'rebooting' } : { state: 'completed', message: 'done' };
  }, { onWaiting: () => { seen.push('waiting'); }, onResume: () => { seen.push('resume'); } }, w.opts);
  assert.equal(r.state, 'completed');
  assert.equal(calls.length, 2);
  assert.ok((calls[1] as number) >= 300, 'second run waits for the AD services');
  assert.deepEqual(seen, ['waiting', 'resume']);
});

test('DC setup stops waiting when the DC stays off, and never loops forever', async () => {
  const off = world((t: number) => (t < 1 ? { open: true, uptime: 5000 } : { open: false }));
  const r = await runDcThroughReboots(vm, async () => ({ state: 'waiting_for_reboot', message: 'x' }), {}, { ...off.opts, timeoutMs: 60000 });
  assert.equal(r.state, 'waiting_for_reboot');
  assert.match(r.message, /powered on/);

  let n = 0; let boot = 0; let t = 0;
  const loop = await runDcThroughReboots(vm, async () => { n += 1; boot = t; return { state: 'waiting_for_reboot', message: 'again' }; }, {}, {
    now: () => t * 1000, sleep: async (ms: number) => { t += ms / 1000; }, portOpen: async () => true,
    run: async (_v: any, c: string) => { t += 40; return /Get-Service/.test(c) ? 'ready' : String(t - boot); },
  });
  assert.equal(loop.message, 'again');
  assert.equal(n, 3);
});

test('real TCP probe: closed port is down, open port goes on to the login', async () => {
  const server = net.createServer((s: any) => s.end());
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
  const port = server.address().port;
  let logins = 0;
  const run = async () => { logins += 1; return '1'; };
  const target = { ...vm, port };
  assert.equal((await waitForReboot(target, { before: { uptime: 9000, at: 0 }, run, pollMs: 5, timeoutMs: 2000 })).state, 'back');
  await new Promise((resolve) => { server.close(resolve); });
  logins = 0;
  assert.equal((await waitForReboot(target, { before: null, run, pollMs: 5, timeoutMs: 50 })).state, 'timeout');
  assert.equal(logins, 0, 'no login attempts while the port is closed');
});
