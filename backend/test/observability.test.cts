const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const metrics = require('../src/services/metrics.ts');
const obs = require('../src/middleware/observability.ts');

function fakeRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.setHeader = (key, value) => { res.headers[key] = value; };
  return res;
}

test('metrics validate names, bound labels and render Prometheus text', () => {
  metrics.resetMetrics();
  metrics.increment('http_requests_total', { method: 'GET', route: '/api/jobs', status: '200' });
  metrics.increment('http_requests_total', { method: 'GET', route: '/api/jobs', status: '200' });
  metrics.gauge('worker_queue_depth', 3, { queue: 'default' });
  metrics.observe('work_seconds', 0.12, { kind: 'setup' });
  const text = metrics.renderPrometheus();
  assert.match(text, /# TYPE http_requests_total counter/);
  assert.match(text, /http_requests_total\{method="GET",route="\/api\/jobs",status="200"\} 2/);
  assert.match(text, /worker_queue_depth\{queue="default"\} 3/);
  assert.match(text, /work_seconds_bucket\{kind="setup",le="0.25"\} 1/);
  assert.match(text, /work_seconds_count\{kind="setup"\} 1/);
  assert.throws(() => metrics.increment('bad name'), /Invalid metric name/);
  assert.throws(() => metrics.gauge('http_requests_total', 1), /already a counter/);

  metrics.increment('bounded_total', { note: 'x'.repeat(500) });
  assert.match(metrics.renderPrometheus(), new RegExp(`bounded_total\\{note="${'x'.repeat(100)}"\\}`));
});

test('traceparent parsing rejects all-zero and malformed values', () => {
  const ok = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  assert.deepEqual(obs.parseTraceparent(ok), {
    version: '00', traceId: '4bf92f3577b34da6a3ce929d0e0e4736', parentSpanId: '00f067aa0ba902b7', flags: '01',
  });
  assert.equal(obs.parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01'), null);
  assert.equal(obs.parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01'), null);
  assert.equal(obs.parseTraceparent('garbage'), null);
  assert.equal(obs.parseTraceparent(''), null);

  const fresh = obs.newTrace(ok);
  assert.equal(fresh.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(fresh.parentSpanId, '00f067aa0ba902b7');
  assert.match(fresh.spanId, /^[a-f0-9]{16}$/);
  assert.match(obs.traceparent(fresh), /^00-[a-f0-9]{32}-[a-f0-9]{16}-01$/);
});

test('route normalization keeps cardinality bounded', () => {
  assert.equal(obs.normalizeRoute({ originalUrl: '/api/jobs/64b7f0c2e4b0a1d2c3e4f5a6/stream' }), '/api/jobs/:id/stream');
  assert.equal(obs.normalizeRoute({ originalUrl: '/api/jobs/act_123/cancel' }), '/api/jobs/:id/cancel');
  assert.equal(obs.normalizeRoute({ originalUrl: '/api/projects?token=secret' }), '/api/projects');
  assert.equal(obs.normalizeRoute({ baseUrl: '/api/jobs', route: { path: '/:id' }, originalUrl: '/api/jobs/abc' }), '/api/jobs/:id');
});

test('request id and trace headers are set, access log is JSON and redacted', () => {
  const req = { headers: { 'x-request-id': 'req-123', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }, method: 'GET', originalUrl: '/api/jobs?token=supersecret', user: { id: 'u1', role: 'operator' } };
  const res = fakeRes();
  let next = 0;
  obs.requestId(req, res, () => { next += 1; });
  obs.tracing(req, res, () => { next += 1; });
  assert.equal(req.id, 'req-123');
  assert.equal(res.headers['X-Request-Id'], 'req-123');
  assert.equal(req.trace.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.match(res.headers.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[a-f0-9]{16}-01$/);
  assert.equal(next, 2);

  const entry = obs.accessLogEntry(req, { statusCode: 200 }, 12.3456);
  assert.equal(entry.msg, 'http_request');
  assert.equal(entry.path, '/api/jobs');
  assert.equal(entry.traceId, req.trace.traceId);
  assert.equal(entry.userId, 'u1');
  assert.equal(entry.status, 200);
  assert.equal(entry.durationMs, 12.346);
  assert.ok(!JSON.stringify(entry).includes('supersecret'));

  const bad = { headers: { 'x-request-id': 'x'.repeat(200) }, method: 'GET', originalUrl: '/' };
  const res2 = fakeRes();
  obs.requestId(bad, res2, () => {});
  assert.match(bad.id, /^[a-f0-9-]{36}$/);
});

test('access logger writes one JSON line and metrics record the request', () => {
  metrics.resetMetrics();
  const req = { id: 'r1', headers: {}, method: 'POST', originalUrl: '/api/jobs', originalUrlWithoutQuery: '/api/jobs', user: { id: 'u1', role: 'operator' }, route: { path: '/' }, baseUrl: '/api/jobs', trace: { traceId: 't', spanId: 's' } };
  const res = fakeRes();
  res.statusCode = 202;
  const writes = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    obs.accessLogger(req, res, () => {});
    obs.httpMetrics(req, res, () => {});
    res.emit('finish');
  } finally {
    process.stdout.write = original;
  }
  assert.equal(writes.length, 1);
  const line = JSON.parse(writes[0]);
  assert.equal(line.msg, 'http_request');
  assert.equal(line.status, 202);
  assert.equal(line.requestId, 'r1');
  assert.match(metrics.renderPrometheus(), /http_requests_total\{method="POST",route="\/api\/jobs",status="202"\} 1/);
  assert.match(metrics.renderPrometheus(), /http_request_duration_seconds_count\{method="POST",route="\/api\/jobs"\} 1/);
});
