const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const authMiddleware = require('../src/middleware/auth.ts');
const requireAuth = authMiddleware.requireAuth;
const auth = require('../src/services/authService.ts');

function invoke(req) {
  const calls = { status: null, body: null, next: 0, user: null };
  const res = {
    status(code) { calls.status = code; return { json(body) { calls.body = body; } }; },
    json(body) { calls.body = body; },
  };
  requireAuth(req, res, () => { calls.next += 1; calls.user = req.user; });
  return calls;
}

test('requireAuth rejects missing, malformed, and unknown sessions with 401', () => {
  assert.equal(invoke({ headers: {} }).status, 401);
  assert.equal(invoke({ headers: { cookie: `${auth.COOKIE}=not-a-jwt` } }).status, 401);
  assert.equal(invoke({ headers: { cookie: `other=value; ${auth.COOKIE}=invalid` } }).status, 401);
});

test('requireAuth accepts a valid session and attaches req.user', () => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  try {
    const token = auth.signSession({ id: 'u1', name: 'Alice', email: 'alice@example.com' });
    const calls = invoke({ headers: { cookie: `${auth.COOKIE}=${encodeURIComponent(token)}` } });
    assert.equal(calls.status, null); assert.equal(calls.next, 1);
    assert.deepEqual(calls.user, { id: 'u1', name: 'Alice', email: 'alice@example.com', role: 'viewer' });
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous;
  }
});
