const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const authService = { readSession: () => ({ id: 'u1', name: 'Alice', email: 'a@example.com' }) };
mock.module(pathToFileURL(path.resolve(__dirname, '../src/services/authService.ts')).href, { defaultExport: authService, namedExports: authService });

const { requireAuth } = require('../src/middleware/auth.ts');

test('requireAuth attaches the verified session user and calls next', () => {
  const req = { headers: {} };
  const res = { status() { throw new Error('should not reject a verified session'); }, json() { throw new Error('should not reject a verified session'); } };
  let next = 0;
  requireAuth(req, res, () => { next += 1; });
  assert.equal(next, 1);
  assert.deepEqual(req.user, { id: 'u1', name: 'Alice', email: 'a@example.com' });
});
