/**
 * Phase 4: defensive HTTP middleware — write rate limits and security headers.
 * Pure unit tests (no database/server), so they run fast and deterministically.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { rateLimit, securityHeaders } = require('../src/middleware/security.ts');

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    setHeader(key, value) { this.headers[String(key).toLowerCase()] = value; },
  };
}

test('rateLimit blocks only after the configured budget and sets Retry-After', () => {
  const originalNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    const mw = rateLimit({ windowMs: 1000, max: 2, methods: ['POST'] });
    const req = { ip: '10.0.0.1', method: 'POST' };
    let nexts = 0;
    for (let i = 0; i < 2; i += 1) {
      const res = fakeRes();
      mw(req, res, () => { nexts += 1; });
      assert.equal(res.statusCode, 200, 'allowed requests pass through');
    }
    const blocked = fakeRes();
    mw(req, blocked, () => { throw new Error('should not pass'); });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.headers['retry-after'], '1');
    assert.match(blocked.body.error, /Too many/);

    // Reads are not counted by a write-only limiter.
    const read = fakeRes();
    mw({ ip: '10.0.0.1', method: 'GET' }, read, () => { nexts += 1; });
    assert.equal(read.statusCode, 200);

    // The window resets.
    now += 1001;
    const after = fakeRes();
    mw(req, after, () => { nexts += 1; });
    assert.equal(after.statusCode, 200);
    assert.equal(nexts, 4);
  } finally {
    Date.now = originalNow;
  }
});

test('rateLimit buckets by authenticated user, not shared IP', () => {
  const mw = rateLimit({ windowMs: 60_000, max: 1 });
  const alice = { ip: '10.0.0.9', user: { id: 'alice' }, method: 'POST' };
  const bob = { ip: '10.0.0.9', user: { id: 'bob' }, method: 'POST' };

  assert.equal(fakeRes().statusCode, 200);
  const a1 = fakeRes(); mw(alice, a1, () => {}); assert.equal(a1.statusCode, 200);
  const b1 = fakeRes(); mw(bob, b1, () => {}); assert.equal(b1.statusCode, 200); // bob has his own bucket
  const a2 = fakeRes(); mw(alice, a2, () => {}); assert.equal(a2.statusCode, 429);
});

test('securityHeaders sets a conservative baseline and HSTS only over HTTPS', () => {
  const plain = fakeRes();
  securityHeaders({ headers: {}, secure: false }, plain, () => {});
  assert.equal(plain.headers['x-content-type-options'], 'nosniff');
  assert.equal(plain.headers['x-frame-options'], 'DENY');
  assert.equal(plain.headers['referrer-policy'], 'no-referrer');
  assert.equal(plain.headers['permissions-policy'].includes('geolocation=()'), true);
  assert.equal('strict-transport-security' in plain.headers, false);

  const tls = fakeRes();
  securityHeaders({ headers: { 'x-forwarded-proto': 'https' }, secure: false }, tls, () => {});
  assert.match(tls.headers['strict-transport-security'], /max-age=15552000/);
});
