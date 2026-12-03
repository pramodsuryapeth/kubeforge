const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const User = require('../src/models/User.ts').default;
const Credential = require('../src/models/Credential.ts').default;
const ApiToken = require('../src/models/ApiToken.ts').default;
const Project = require('../src/models/Project.ts').default;
const Job = require('../src/models/Job.ts').default;
const AuditEvent = require('../src/models/AuditEvent.ts').default;
const Approval = require('../src/models/Approval.ts').default;
const DriftReport = require('../src/models/DriftReport.ts').default;
const WebhookEndpoint = require('../src/models/WebhookEndpoint.ts').default;

const { auditMiddleware, readOnlySafeWrites } = require('../src/middleware/audit.ts');
const { normalizeRoute, parseTraceparent, newTrace, traceparent, requestId, tracing, accessLogEntry } = require('../src/middleware/observability.ts');
const { requireAuth, hasRole, requireRole } = require('../src/middleware/auth.ts');

// ---------------- models: exercise schema validation + toJSON transforms ----------------

test('User toJSON strips passwordHash and __v; requires name/email/passwordHash', () => {
  const u = new User({ name: ' Ada ', email: 'Ada@Example.com', passwordHash: 'secret-hash' });
  assert.equal(u.validateSync(), undefined);
  const json = u.toJSON();
  assert.equal(json.name, 'Ada');
  assert.equal(json.email, 'ada@example.com');
  assert.equal('passwordHash' in json, false);
  assert.equal('__v' in json, false);
  const bad = new User({ name: '', email: 'x', passwordHash: 'y' });
  assert.ok(bad.validateSync() instanceof Error);
});

test('Credential toJSON removes secret + passphrase; transform handles ssh-key', () => {
  const c = new Credential({ ref: 'r', username: 'u', authType: 'ssh-key', secret: { ciphertext: 'x', iv: 'y', authTag: 'z' }, passphrase: { ciphertext: 'x', iv: 'y', authTag: 'z' } });
  assert.equal(c.validateSync(), undefined);
  const json = c.toJSON();
  assert.equal('secret' in json, false);
  assert.equal('passphrase' in json, false);
});

test('ApiToken toJSON removes tokenHash', () => {
  const t = new ApiToken({ owner: new mongoose.Types.ObjectId(), name: 'cli', tokenHash: 'h', scopes: ['*'] });
  const json = t.toJSON();
  assert.equal('tokenHash' in json, false);
});

test('Project toJSON namespaces nothing sensitive; strips dsrm + owner; normalizes credentialRef', () => {
  const p = new Project({
    owner: new mongoose.Types.ObjectId(), type: 'kerberos', name: 'k',
    kerberos: { domain_fqdn: 'corp.example.com', netbios_name: 'CORP', dsrm: 'enc' },
    kerberosSetup: { domain_fqdn: 'corp.example.com', dsrm: 'enc' },
    vms: [{ name: 'dc', ip: '10.0.0.1', credentialRef: 'abcdef0123456789abcdef01:ref', role: 'DC', os: 'windows' }],
  });
  assert.equal(p.validateSync(), undefined);
  const json = p.toJSON();
  assert.equal(json.kerberos.dsrm, undefined);
  assert.equal('dsrm' in json.kerberos, false);
  assert.equal(json.kerberosSetup.dsrmSaved, true);
  assert.equal('owner' in json, false);
  assert.equal(json.vms[0].credentialRef, 'ref');
});

test('Job/AuditEvent/Approval/DriftReport/WebhookEndpoint models construct + validate', () => {
  const owner = new mongoose.Types.ObjectId();
  assert.equal(new Job({ owner, project: new mongoose.Types.ObjectId(), type: 'setup' }).validateSync(), undefined);
  assert.equal(new AuditEvent({ action: 'a', result: 'ok', status: 200 }).validateSync(), undefined);
  assert.equal(new Approval({ owner, project: new mongoose.Types.ObjectId(), planDigest: 'd', phase: 'setup' }).validateSync(), undefined);
  assert.equal(new DriftReport({ owner, project: new mongoose.Types.ObjectId(), vmName: 'v', status: 'baseline' }).validateSync(), undefined);
  assert.equal(new WebhookEndpoint({ owner, name: 'hook', url: 'http://x', secret: 's' }).validateSync(), undefined);
});

// ---------------- middleware: observability ----------------

test('normalizeRoute uses route template + collapses ids; strips query', () => {
  assert.equal(normalizeRoute({ route: { path: '/projects/:id' }, baseUrl: '/api' }), '/api/projects/:id');
  assert.equal(normalizeRoute({ url: '/api/projects/abcdef0123456789abcdef01/x?y=1' }), '/api/projects/:id/x');
  assert.equal(normalizeRoute({ url: '/api/x/123' }), '/api/x/:id');
  assert.equal(normalizeRoute({ url: '/' }), '/');
  assert.equal(normalizeRoute({ route: { path: '/a/' }, baseUrl: '' }), '/a');
});

test('parseTraceparent accepts valid, rejects zeros/bad', () => {
  const ok = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
  assert.deepEqual(parseTraceparent(ok), { version: '00', traceId: 'a'.repeat(32), parentSpanId: 'b'.repeat(16), flags: '01' });
  assert.equal(parseTraceparent(`00-${'0'.repeat(32)}-${'b'.repeat(16)}-01`), null);
  assert.equal(parseTraceparent(`00-${'a'.repeat(32)}-${'0'.repeat(16)}-01`), null);
  assert.equal(parseTraceparent('nonsense'), null);
  assert.equal(parseTraceparent(''), null);
});

test('newTrace + traceparent; requestId sanitizes; tracing sets headers', () => {
  const t = newTrace(undefined);
  assert.equal(typeof t.traceId, 'string');
  assert.equal(t.traceId.length, 32);
  assert.match(traceparent(t), /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const req = { headers: {} }; const headers = {};
  let called = false;
  requestId(req, { setHeader: (k, v) => { headers[k] = v; } }, () => { called = true; });
  assert.ok(called); assert.ok(headers['X-Request-Id']);
  const badReq = { headers: { 'x-request-id': 'bad id!' } }; const h2 = {};
  requestId(badReq, { setHeader: (k, v) => { h2[k] = v; } }, () => {});
  assert.notEqual(h2['X-Request-Id'], 'bad id!');
  const tr = { headers: {} }; const h3 = {};
  tracing(tr, { setHeader: (k, v) => { h3[k] = v; } }, () => {});
  assert.ok(h3.traceparent);
});

test('accessLogEntry redacts secrets in query + shape', () => {
  const e = accessLogEntry({ method: 'GET', originalUrl: '/x?token=abc&ok=1', headers: {}, params: {} }, { statusCode: 200 }, 12);
  assert.equal(e.status, 200);
  assert.equal(e.userId, null);
  assert.ok(!String(e.path).includes('abc'));
  const e2 = accessLogEntry({ method: 'POST', url: '/y', headers: {}, user: { id: 'u1', role: 'admin', viaToken: true } }, { statusCode: 500 }, 5);
  assert.equal(e2.userId, 'u1');
  assert.equal(e2.role, 'admin');
  assert.equal(e2.viaToken, true);
});

// ---------------- middleware: audit ----------------

test('auditMiddleware calls next and records on finish; readOnlySafeWrites', () => {
  let nextCalled = false; let finishCb = null; let roleCalled = false;
  const req = { method: 'GET', url: '/x', originalUrl: '/x', params: {}, headers: {} };
  const res = { statusCode: 200, on: (ev, cb) => { if (ev === 'finish') finishCb = cb; } };
  auditMiddleware(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  assert.equal(typeof finishCb, 'function');
  finishCb();
  // readOnlySafeWrites: safe read passes through without requiring role
  const guard = readOnlySafeWrites(['admin'], () => (_r, _s, n) => { roleCalled = true; n(); });
  let n1 = false; guard({ method: 'GET' }, {}, () => { n1 = true; });
  assert.ok(n1); assert.equal(roleCalled, false);
  guard({ method: 'POST' }, {}, () => {});
  assert.ok(roleCalled);
});

// ---------------- middleware: auth ----------------

test('hasRole role logic; requireRole rejects unknown; requireAuth 401', async () => {
  assert.ok(hasRole({ role: 'admin' }, ['viewer']));
  assert.ok(hasRole({ role: 'reviewer' }, ['approver']));
  assert.ok(hasRole({ role: 'approver' }, ['operator']));
  assert.ok(!hasRole({ role: 'viewer' }, ['admin']));
  assert.ok(!hasRole({ role: 'bogus' }, ['admin']));
  assert.ok(!hasRole(null, ['admin']));
  assert.ok(hasRole({}, ['viewer'])); // default viewer + viewer in roles
  const res = { statusCode: 0, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  let nextCalled = false;
  await requireRole(['admin'])({ user: { role: 'viewer' } }, res, () => { nextCalled = true; });
  assert.equal(res.statusCode, 403); assert.ok(!nextCalled);
  let next2 = false; const res2 = { status() { return this; }, json() { return this; } };
  await requireRole(['admin'])({ user: { role: 'admin' } }, res2, () => { next2 = true; });
  assert.ok(next2);
  // requireAuth with no credential -> 401
  const res3 = { statusCode: 0, status(c) { this.statusCode = c; return this; }, json(b) { return b; } };
  let n3 = false;
  await requireAuth({ headers: {} }, res3, () => { n3 = true; });
  assert.equal(res3.statusCode, 401); assert.ok(!n3);
});

const { accessLogger, httpMetrics, exportSpan } = require('../src/middleware/observability.ts');

test('accessLogger logs JSON on finish; httpMetrics records; exportSpan no-op without endpoint', async () => {
  const writes = [];
  const orig = process.stdout.write;
  process.stdout.write = (s) => { writes.push(String(s)); return true; };
  let finish = null;
  const req = { method: 'GET', url: '/x', originalUrl: '/x', headers: {}, params: {} };
  const res = { statusCode: 200, on: (ev, cb) => { if (ev === 'finish') finish = cb; } };
  let nextCalled = false;
  accessLogger(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled); assert.equal(typeof finish, 'function'); finish();
  process.stdout.write = orig;
  assert.ok(writes.some((w) => w.includes('"msg":"http_request"')));

  let finish2 = null; const res2 = { statusCode: 500, on: (ev, cb) => { if (ev === 'finish') finish2 = cb; } };
  let n2 = false; httpMetrics(req, res2, () => { n2 = true; }); assert.ok(n2); assert.equal(typeof finish2, 'function'); finish2();

  const savedEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const span = await exportSpan(req, res, 1);
  assert.equal(span, false);
  if (savedEndpoint !== undefined) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = savedEndpoint;
});

// ---------------- routes: metrics ----------------
test('metrics route returns JSON + prometheus for admin', () => {
  const metricsRouter = require('../src/routes/metrics.ts').default;
  // find the GET handler
  const layer = metricsRouter.stack.find((l) => l.route && l.route.path === '/' && l.route.methods.get);
  assert.ok(layer, 'GET / route registered');
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  // json format
  let body = null; let header = null;
  handler({ user: { role: 'admin' }, query: { format: 'json' } }, { json: (b) => { body = b; return this; }, setHeader: (k, v) => { header = v; }, send: (x) => { body = x; return this; } }, () => {});
  assert.ok(body && body.metrics && typeof body.metrics === 'object');
  // prometheus format
  let prom = null;
  handler({ user: { role: 'admin' }, query: {} }, { json: () => {}, setHeader: (k, v) => { header = v; }, send: (x) => { prom = x; return this; } }, () => {});
  assert.equal(typeof prom, 'string');
});
