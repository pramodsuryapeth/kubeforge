/**
 * Cache + fast-read regression test for host installation details.
 * Run: node test/host-cache.test.cts
 */
process.env.KF_HOST_SNAPSHOT_PARALLEL = '2';
const assert = require('assert');

const detailCache = require('../src/install/detailCache.ts');
const installerPath = require.resolve('../src/install/installer.ts');
let snapshotCalls = 0;
let active = 0;
let maxActive = 0;

require.cache[installerPath] = {
  id: installerPath,
  filename: installerPath,
  loaded: true,
  exports: {
    snapshot: async () => {
      snapshotCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 20));
      active -= 1;
      return { installations: [{ software: 'docker', meta: { state: 'completed' }, ports: [], uninstallable: true }], details: { docker: { config: { docker: true } } } };
    },
    overview: async () => [],
    details: async () => null,
  },
};
const hostStatus = require('../src/install/hostStatus.ts');

(async () => {
  detailCache.clear();
  const key = detailCache.keyFor('p1', 'vm1', 'docker', false);
  detailCache.set(key, { config: { docker: { install: true } } });
  assert.deepStrictEqual(detailCache.get(key), { config: { docker: { install: true } } });
  // Revealed passwords are cached under a different key and can be invalidated alone.
  assert.strictEqual(detailCache.get(detailCache.keyFor('p1', 'vm1', 'docker', true)), null);
  detailCache.invalidate('p1', 'vm1', 'docker');
  assert.strictEqual(detailCache.get(key), null);
  console.log('ok: installation detail cache separates reveal and invalidates by host/software');

  const project = {
    id: 'p-cache',
    vms: [{ name: 'h1', ip: '10.0.0.1' }, { name: 'h2', ip: '10.0.0.2' }],
    hostStatus: {},
    markModified() {},
  };
  const results = {
    h1: { vmName: 'h1', result: 'Connected' },
    h2: { vmName: 'h2', result: 'Connected' },
  };

  await hostStatus.snapshot(project, { results });
  assert.strictEqual(snapshotCalls, 2, 'one bulk session per host');
  assert.strictEqual(maxActive, 2, 'hosts are read in parallel');
  assert.deepStrictEqual(hostStatus.details(project, 'h1', 'docker'), { config: { docker: true } });
  assert.strictEqual(hostStatus.row(project, 'h2').reachable, true);
  const firstCheck = project.hostStatus.h1.checkedAt;
  console.log('ok: Check Connection uses one bulk read per host, in parallel');

  await hostStatus.snapshot(project, { results, fresh: false });
  assert.strictEqual(snapshotCalls, 2, 'recent snapshot is reused without contacting hosts');
  assert.strictEqual(project.hostStatus.h1.checkedAt, firstCheck);
  console.log('ok: cached check reuses a recent snapshot and opens no host session');

  await hostStatus.snapshot(project, { results, fresh: true });
  assert.strictEqual(snapshotCalls, 4, 'explicit live check still refreshes every host');
  console.log('ok: explicit live refresh still reads every host');
})().catch((err) => { console.error(err); process.exit(1); });
