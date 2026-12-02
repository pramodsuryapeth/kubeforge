/**
 * Cache + fast-read regression test for host installation details.
 * Run: node --experimental-strip-types --experimental-test-module-mocks --test test/host-cache.test.cts
 */
process.env.KF_HOST_SNAPSHOT_PARALLEL = '2';
const assert = require('assert');
const test = require('node:test');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const installerPath = pathToFileURL(path.resolve(__dirname, '../src/install/installer.ts')).href;
let snapshotCalls = 0;
let active = 0;
let maxActive = 0;

const installer = {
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
};

// ESM `.ts` modules cannot be stubbed through require.cache.
mock.module(installerPath, { defaultExport: installer, namedExports: installer });

const detailCache = require('../src/install/detailCache.ts');
const hostStatus = require('../src/install/hostStatus.ts').default;

test('cache separates reveal, invalidates, uses one parallel bulk session per host, and caches recent snapshots', async () => {
  snapshotCalls = 0;
  active = 0;
  maxActive = 0;

  detailCache.clear();
  const key = detailCache.keyFor('p1', 'vm1', 'docker', false);
  detailCache.set(key, { config: { docker: { install: true } } });
  assert.deepStrictEqual(detailCache.get(key), { config: { docker: { install: true } } });
  // Revealed passwords are cached under a different key and can be invalidated alone.
  assert.strictEqual(detailCache.get(detailCache.keyFor('p1', 'vm1', 'docker', true)), null);
  detailCache.invalidate('p1', 'vm1', 'docker');
  assert.strictEqual(detailCache.get(key), null);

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

  await hostStatus.snapshot(project, { results, fresh: false });
  assert.strictEqual(snapshotCalls, 2, 'recent snapshot is reused without contacting hosts');
  assert.strictEqual(project.hostStatus.h1.checkedAt, firstCheck);

  await hostStatus.snapshot(project, { results, fresh: true });
  assert.strictEqual(snapshotCalls, 4, 'explicit live check still refreshes every host');
});
