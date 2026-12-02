const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const auth = require('../src/services/authService.ts');

function withJwtSecret(value, fn) {
  const previous = process.env.JWT_SECRET;
  try {
    if (value === null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = value;
    return fn();
  } finally {
    if (previous === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previous;
  }
}

test('placeholder or short JWT secrets are rejected', () => {
  for (const value of [
    'your-long-random-secret-value',
    'change-me',
    'secret',
    'short',
    'replace-me-with-a-real-secret',
  ]) {
    withJwtSecret(value, () => {
      assert.throws(() => auth.signSession({ id: 'u1' }), /JWT_SECRET must be a unique random value/, value);
    });
  }
});

test('a generated JWT secret signs and verifies a session cookie', () => {
  const generated = crypto.randomBytes(48).toString('base64url');
  withJwtSecret(generated, () => {
    const token = auth.signSession({ id: 'u1', name: 'Test', email: 'test@example.com' });
    const req = { headers: { cookie: `${auth.COOKIE}=${encodeURIComponent(token)}` } };
    assert.deepEqual(auth.readSession(req), { id: 'u1', name: 'Test', email: 'test@example.com' });
  });
});

test('an empty JWT_SECRET derives a stable key from the master key', () => {
  const previousMaster = process.env.CREDENTIAL_ENCRYPTION_KEY;
  process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  try {
    withJwtSecret(null, () => {
      const first = auth.signSession({ id: 'u1' });
      const second = auth.signSession({ id: 'u1' });
      assert.equal(first.slice(0, first.lastIndexOf('.')), second.slice(0, second.lastIndexOf('.')));
      const req = { headers: { cookie: `${auth.COOKIE}=${encodeURIComponent(first)}` } };
      assert.equal(auth.readSession(req).id, 'u1');
    });
  } finally {
    if (previousMaster === undefined) delete process.env.CREDENTIAL_ENCRYPTION_KEY;
    else process.env.CREDENTIAL_ENCRYPTION_KEY = previousMaster;
  }
});
