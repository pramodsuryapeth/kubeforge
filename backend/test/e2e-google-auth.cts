/**
 * Sign in with Google, over HTTP, with the official google-auth-library mocked
 * (no network / real Google keys). Run: npm run test:google-auth
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');
process.env.JWT_SECRET = require('crypto').randomBytes(48).toString('base64url');
process.env.GOOGLE_CLIENT_ID = 'test-client.apps.googleusercontent.com';
delete process.env.GOOGLE_ALLOWED_HD;

const assert = require('assert');
const express = require('express');
const { mock } = require('node:test');
const { install } = require('./memoryModels.cts');

// The service imports Google's client by default export; replace it before the
// auth route (and therefore the service) is loaded.
let profile: any = {
  sub: 'g-new-1', email: 'newuser@gmail.com', email_verified: true,
  name: 'New Google User', picture: 'https://example.com/avatar.png', hd: 'gmail.com',
};
class FakeOAuth2Client {
  async verifyIdToken({ idToken, audience }: any) {
    if (idToken !== 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') throw new Error('invalid ID token');
    if (audience !== process.env.GOOGLE_CLIENT_ID) throw new Error('wrong audience');
    return { getPayload: () => ({ ...profile }) };
  }
}
mock.module('google-auth-library', {
  defaultExport: { OAuth2Client: FakeOAuth2Client },
  namedExports: { OAuth2Client: FakeOAuth2Client },
});

const db = install();
const authRouter = require('../src/routes/auth.ts').default;
const { requireAuth } = require('../src/middleware/auth.ts');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api', requireAuth);
app.use((err: any, req: any, res: any, next: any) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line no-unused-vars

function client(base: string) {
  let cookie = '';
  const call = async (method: string, path: string, body?: any) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: set };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: any) => call('POST', p, b || {}) };
}

(async () => {
  const server = await new Promise<any>((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const anon = client(base);

  // config advertises the public client ID so the UI can render the button
  let r = await anon.get('/auth/config');
  assert.strictEqual(r.body.googleEnabled, true);
  assert.strictEqual(r.body.googleClientId, process.env.GOOGLE_CLIENT_ID);

  // a token that fails the official verification is never accepted
  r = await anon.post('/auth/google', { credential: 'bad-token' });
  assert.strictEqual(r.status, 401, JSON.stringify(r.body));
  assert.strictEqual(r.body.code, 'GOOGLE_INVALID_CREDENTIAL');
  assert.strictEqual(db.users.docs.length, 0);

  // first sign-in creates a passwordless account and sets the normal session cookie
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert(/HttpOnly/.test(r.setCookie) && /SameSite=Strict/.test(r.setCookie), r.setCookie);
  assert.strictEqual(r.body.user.email, 'newuser@gmail.com');
  const created = db.users.docs[0];
  assert.strictEqual(created.googleSub, 'g-new-1');
  assert.strictEqual(created.passwordHash, null);
  assert.strictEqual(created.emailVerified, true);
  assert.strictEqual((await anon.get('/auth/me')).status, 200);
  console.log('ok: verified Google ID token creates a passwordless account + session');

  // returning users are found by immutable Google sub, not by email
  profile = { ...profile, name: 'Renamed Google User' };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.user.id, created.id);
  assert.strictEqual(db.users.docs.length, 1);
  console.log('ok: returning Google user is matched by sub, no duplicate account');

  // an existing password account is never auto-linked by email alone
  await anon.post('/auth/register', { name: 'Alice', email: 'alice@example.com', password: 'correct horse battery' });
  const alice = db.users.docs.find((u: any) => u.email === 'alice@example.com');
  profile = { ...profile, sub: 'g-alice', email: 'alice@example.com', hd: '' };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 409, JSON.stringify(r.body));
  assert.strictEqual(r.body.code, 'LINK_REQUIRED');
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', password: 'wrong password' });
  assert.strictEqual(r.status, 409, JSON.stringify(r.body));
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', password: 'correct horse battery' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(r.body.linked, true);
  assert.strictEqual(alice.googleSub, 'g-alice');
  console.log('ok: existing email requires password to link; wrong password rejected');

  // Workspace domain restriction uses the hd claim
  process.env.GOOGLE_ALLOWED_HD = 'corp.example.com';
  profile = { ...profile, sub: 'g-wrong-domain', email: 'someone@gmail.com', hd: 'gmail.com' };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 403, JSON.stringify(r.body));
  assert.strictEqual(r.body.code, 'GOOGLE_DOMAIN_NOT_ALLOWED');
  profile = { ...profile, sub: 'g-corp', email: 'someone@corp.example.com', hd: 'corp.example.com' };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  delete process.env.GOOGLE_ALLOWED_HD;
  console.log('ok: GOOGLE_ALLOWED_HD checks the hd claim');

  // unverified emails are rejected
  profile = { ...profile, sub: 'g-unverified', email: 'nobody@example.com', email_verified: false, hd: '' };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 403, JSON.stringify(r.body));
  assert.strictEqual(r.body.code, 'GOOGLE_EMAIL_UNVERIFIED');
  console.log('ok: unverified Google emails are rejected');

  // registration switch and configuration are honoured for brand-new accounts
  process.env.ALLOW_REGISTRATION = 'false';
  profile = { ...profile, sub: 'g-closed', email: 'closed@gmail.com', email_verified: true };
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 403, JSON.stringify(r.body));
  delete process.env.ALLOW_REGISTRATION;
  process.env.GOOGLE_CLIENT_ID = '';
  r = await anon.get('/auth/config');
  assert.strictEqual(r.body.googleEnabled, false);
  r = await anon.post('/auth/google', { credential: 'good-google-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.strictEqual(r.status, 404);
  assert.strictEqual(r.body.code, 'GOOGLE_NOT_CONFIGURED');
  console.log('ok: ALLOW_REGISTRATION and empty client ID are honoured');

  server.close();
  console.log('\nGOOGLE AUTH TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('\nGOOGLE AUTH TEST FAILED:', e); process.exit(1); });
