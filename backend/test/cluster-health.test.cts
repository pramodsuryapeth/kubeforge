const test = require('node:test');
const assert = require('node:assert/strict');

const { parsePods, podHealthy } = require('../src/services/validationEngine.ts');

test('pod health reads the READY column, not just the word Running', () => {
  const rows = parsePods([
    'kube-system   rke2-coredns-66589bfc87-cp2l2        0/1   Running            0     49s',
    'kube-system   rke2-coredns-66589bfc87-x9x9x        1/1   Running            0     5m',
    'kube-system   helm-install-rke2-calico-nvcxc      0/1   Completed          2     2m',
    'calico-system calico-node-9wdvx                   1/1   Running            0     3m',
    'default       web-6d4b75cb6d-abcde                0/1   CrashLoopBackOff   7     10m',
    'default       api-1                               0/1   ContainerCreating  0     5s',
    'No resources found in kube-system namespace.',
  ].join('\n'), true);
  assert.equal(rows.length, 6);
  const healthy = Object.fromEntries(rows.map((r) => [r.name, podHealthy(r)]));
  assert.equal(healthy['rke2-coredns-66589bfc87-cp2l2'], false, '0/1 Running is not healthy');
  assert.equal(healthy['rke2-coredns-66589bfc87-x9x9x'], true);
  assert.equal(healthy['helm-install-rke2-calico-nvcxc'], true, 'finished jobs are healthy');
  assert.equal(healthy['web-6d4b75cb6d-abcde'], false);
  assert.equal(healthy['api-1'], false);
  assert.equal(rows.find((r) => r.name === 'web-6d4b75cb6d-abcde').restarts, 7);
});

test('namespaced output without the namespace column parses too', () => {
  const rows = parsePods('calico-node-9wdvx   1/1   Running   0   3m\ncalico-node-vw2c8   1/1   Running   1   3m', false);
  assert.deepEqual(rows.map((r) => [r.name, r.ready, r.total, r.status, r.restarts]), [
    ['calico-node-9wdvx', 1, 1, 'Running', 0],
    ['calico-node-vw2c8', 1, 1, 'Running', 1],
  ]);
});
