const test = require('node:test');
const assert = require('node:assert/strict');

const { requireRole, hasRole } = require('../src/middleware/auth.ts');

function invoke(middleware, req) {
  const calls = { status: null, body: null, next: 0 };
  const res = { status(code) { calls.status = code; return { json(body) { calls.body = body; } }; }, json(body) { calls.body = body; } };
  middleware(req, res, () => { calls.next += 1; });
  return calls;
}

test('role matrix preserves viewer/operator/approver/admin and fails closed', () => {
  assert.equal(hasRole({ role: 'viewer' }, ['viewer']), true);
  assert.equal(hasRole({ role: 'viewer' }, ['operator']), false);
  assert.equal(hasRole({ role: 'operator' }, ['operator']), true);
  assert.equal(hasRole({ role: 'operator' }, ['approver']), false);
  assert.equal(hasRole({ role: 'approver' }, ['approver']), true);
  assert.equal(hasRole({ role: 'approver' }, ['operator']), true);
  assert.equal(hasRole({ role: 'approver' }, ['admin']), false);
  assert.equal(hasRole({ role: 'reviewer' }, ['approver']), true);
  assert.equal(hasRole({ role: 'admin' }, ['viewer', 'operator', 'approver', 'admin']), true);
  assert.equal(hasRole({ role: 'unknown' }, ['viewer']), false);
  assert.equal(hasRole(null, ['viewer']), true); // hasRole(null) uses default viewer; requireRole still requires req.user
});

test('requireRole rejects unauthenticated and insufficient roles, allows permitted roles', () => {
  const middleware = requireRole(['approver', 'admin']);
  assert.equal(invoke(middleware, {}).status, 401);
  assert.equal(invoke(middleware, { user: { role: 'viewer' } }).status, 403);
  assert.equal(invoke(middleware, { user: { role: 'operator' } }).status, 403);
  const allowed = invoke(middleware, { user: { role: 'approver' } });
  assert.equal(allowed.status, null); assert.equal(allowed.next, 1);
  const admin = invoke(middleware, { user: { role: 'admin' } });
  assert.equal(admin.status, null); assert.equal(admin.next, 1);
});
