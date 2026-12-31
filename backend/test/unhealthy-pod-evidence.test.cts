const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { investigate, UNHEALTHY_POD_EVIDENCE } = require('../src/services/failureInvestigator.ts');

// A stand-in kubectl: prints a pod list and writes down every other call.
function run(command, list, output = '    Reason:  OOMKilled') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-kubectl-'));
  try {
    fs.writeFileSync(path.join(dir, 'kubectl'), `#!/bin/sh\nif [ "$2" = pods ]; then cat <<'X'\n${list}\nX\nelse printf 'CALL'; for a in "$@"; do printf ' [%s]' "$a"; done; echo; cat <<'Y'\n${output}\nY\nfi\n`, { mode: 0o755 });
    return spawnSync('sh', ['-c', command], { env: { PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const LIST = 'kube-system coredns-1 1/1 Running 0 3d\nshop job-1 0/1 Completed 0 3d\nshop web-1 0/1 CrashLoopBackOff 5 (2m ago) 9m\nshop web-2 0/1 Pending 0 9m';

test('details are read from the first unhealthy pod only, and nothing is changed', () => {
  for (const command of UNHEALTHY_POD_EVIDENCE) {
    const out = run(command, LIST);
    assert.equal(out.status, 0, out.stderr);
    assert.doesNotMatch(out.stdout + out.stderr, /web-2|job-1|coredns/);
    assert.match(out.stdout, /OOMKilled/);
    assert.doesNotMatch(command, /kubectl (delete|apply|edit|patch|scale|rollout|exec|drain|cordon|create|replace|set)\b/);
  }
  assert.match(run(UNHEALTHY_POD_EVIDENCE[1], LIST).stdout, /\[logs\] \[-n\] \[shop\] \[web-1\]/);
  assert.match(run(UNHEALTHY_POD_EVIDENCE[3], LIST).stdout, /annotations\.deployment\\\.kubernetes\\\.io\/revision/);
});

test('a healthy cluster asks for nothing more', () => {
  for (const command of UNHEALTHY_POD_EVIDENCE) assert.equal(run(command, 'kube-system coredns-1 1/1 Running 0 3d').stdout, '');
});

test('a cached image is not "software already installed"', () => {
  assert.ok(typeof investigate === 'function');
  const key = (output) => investigate({ output, os: 'linux' }).key;
  assert.notEqual(key('Container image "web:1" already present on machine and can be accessed by the pod'), 'inst-software-already-installed');
  assert.equal(key('nginx is already present'), 'inst-software-already-installed');
});

test('credentials in application logs are masked on the host; the error stays readable', () => {
  const log = ['connect postgres://app:S3cr3tA@db:5432/x refused', 'DB_PASSWORD=S3cr3tB', '{"api_key":"S3cr3tC","error":"dial tcp: connection refused","upstream":"redis:6379"}', 'Authorization: Bearer S3cr3tDDDD.eee', 'token: S3cr3tE'].join('\n');
  const out = run(UNHEALTHY_POD_EVIDENCE[1], LIST, log).stdout;
  assert.doesNotMatch(out, /S3cr3t/, out);
  assert.match(out, /@db:5432\/x refused/);
  assert.match(out, /connection refused","upstream":"redis:6379"/);
});
