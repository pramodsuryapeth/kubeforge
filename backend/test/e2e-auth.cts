/**
 * Accounts, ownership and project types, over HTTP, with in-memory models.   Run: node test/e2e-auth.cts
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');
// S4: sessions must not share the vault master key.
process.env.JWT_SECRET = require('crypto').randomBytes(48).toString('base64url');
const assert = require('assert');
const express = require('express');
const { install } = require('./memoryModels.cts');

const db = install();
const authRouter = require('../src/routes/auth.ts').default;
const { requireAuth } = require('../src/middleware/auth.ts');
const projectsRouter = require('../src/routes/projects.ts').default;
const credentialsRouter = require('../src/routes/credentials.ts').default;
const { publicRef, internalRef, getCredential } = require('../src/services/cryptoVault.ts');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use('/api', requireAuth);
app.use('/api/projects', projectsRouter);
app.use('/api/vault/credentials', credentialsRouter);
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line no-unused-vars

function client(base) {
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: set };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b || {}), put: (p, b) => call('PUT', p, b || {}), del: (p) => call('DELETE', p) };
}

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const anon = client(base); const alice = client(base); const bob = client(base);

  // --- sign up / in / out
  assert.strictEqual((await anon.get('/projects')).status, 401);
  let r = await alice.post('/auth/register', { name: 'Alice', email: 'Alice@Example.com', password: 'short' });
  assert.strictEqual(r.status, 400);
  r = await alice.post('/auth/register', { name: 'Alice', email: 'Alice@Example.com', password: 'correct horse battery' });
  assert.strictEqual(r.status, 201); assert(/HttpOnly/.test(r.setCookie) && /SameSite=Strict/.test(r.setCookie), r.setCookie);
  assert(!JSON.stringify(r.body).includes('passwordHash') && !JSON.stringify(db.users.docs[0].passwordHash).includes('correct horse'), 'no clear password anywhere');
  assert((await alice.post('/auth/register', { name: 'A2', email: 'alice@example.com', password: 'correct horse battery' })).status === 409);
  r = await alice.get('/auth/me'); assert(r.status === 200 && r.body.user.email === 'alice@example.com');
  await bob.post('/auth/register', { name: 'Bob', email: 'bob@example.com', password: 'another long password' });
  assert.strictEqual((await anon.post('/auth/login', { email: 'alice@example.com', password: 'wrong password!!' })).status, 401);
  assert.strictEqual((await anon.post('/auth/login', { email: 'nobody@example.com', password: 'wrong password!!' })).status, 401);
  r = await anon.post('/auth/login', { email: 'ALICE@example.com', password: 'correct horse battery' }); assert.strictEqual(r.status, 200);
  assert.strictEqual((await anon.get('/projects')).status, 200);
  await anon.post('/auth/logout'); assert.strictEqual((await anon.get('/projects')).status, 401);
  console.log('ok: register validation + duplicate, hashed password, httpOnly SameSite=Strict cookie, login/logout, 401 without session');

  // login throttling
  for (let i = 0; i < 9; i++) r = await client(base).post('/auth/login', { email: 'victim@example.com', password: 'guess number ' + i });
  assert.strictEqual(r.status, 429);
  console.log('ok: repeated bad logins are throttled (429)');

  // --- vault is per user
  assert.strictEqual((await alice.post('/vault/credentials', { ref: 'lab', username: 'root', authType: 'password', secret: 'pw' })).status, 201);
  assert.strictEqual((await alice.post('/vault/credentials', { ref: 'bad ref!', username: 'root', authType: 'password', secret: 'pw' })).status, 400);
  assert.deepStrictEqual((await alice.get('/vault/credentials')).body.credentials.map((c) => c.ref), ['lab']);
  assert.deepStrictEqual((await bob.get('/vault/credentials')).body.credentials, []);
  assert(db.creds.docs[0].ref.endsWith(':lab') && /^[a-f0-9]{24}:lab$/.test(db.creds.docs[0].ref) && publicRef(db.creds.docs[0].ref) === 'lab');
  console.log('ok: vault credentials are namespaced per user (stored as "<userId>:lab"), invisible to other users');

  // Windows Vault credentials carry an optional domain and are listed safely.
  r = await alice.post('/vault/credentials', { ref: 'ad-admin', username: 'Administrator', authType: 'windows-password', secret: 'pw', domain: 'CORP' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const winCred = (await alice.get('/vault/credentials')).body.credentials.find((c) => c.ref === 'ad-admin');
  assert(winCred && winCred.authType === 'windows-password' && winCred.domain === 'CORP' && winCred.secret === undefined);
  r = await alice.put('/vault/credentials/ad-admin', { username: 'Administrator2', authType: 'windows-password', secret: '' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  const editedWinCred = (await alice.get('/vault/credentials')).body.credentials.find((c) => c.ref === 'ad-admin');
  assert(editedWinCred.username === 'Administrator2' && editedWinCred.domain === 'CORP', 'editing a Windows credential keeps its domain');
  console.log('ok: Windows Vault credential stores a domain without echoing the secret');

  // Vault edit/delete: blank secret keeps the stored one, and another user cannot delete it.
  r = await alice.post('/vault/credentials', { ref: 'temp-cred', username: 'root', authType: 'password', secret: 'first' });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const tempInternal = db.creds.docs.find((d) => publicRef(d.ref) === 'temp-cred').ref;
  r = await alice.put('/vault/credentials/temp-cred', { username: 'admin', authType: 'password', secret: '' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(await getCredential(tempInternal).then((c) => c.secret), 'first');
  r = await alice.put('/vault/credentials/temp-cred', { username: 'admin', authType: 'password', secret: 'second' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.strictEqual(await getCredential(tempInternal).then((c) => c.secret), 'second');
  r = await alice.put('/vault/credentials/temp-cred', { username: 'admin', authType: 'ssh-key', secret: '' });
  assert.strictEqual(r.status, 400);
  assert.strictEqual((await bob.del('/vault/credentials/temp-cred')).status, 404);
  assert.strictEqual((await alice.del('/vault/credentials/temp-cred')).status, 204);
  assert.strictEqual((await alice.get('/vault/credentials')).body.credentials.some((c) => c.ref === 'temp-cred'), false);
  console.log('ok: Vault credentials can be edited and deleted, with blank secrets preserved');

  // --- project types
  r = await alice.post('/projects', { type: 'software', name: '  Web tier  ' }); assert.strictEqual(r.status, 201);
  const sw = r.body; assert(sw.type === 'software' && sw.name === 'Web tier' && sw.vms.length === 0);
  r = await alice.post('/projects', {
    type: 'kerberos', name: 'Corp AD',
    kerberosSetup: { domain_fqdn: 'corp.example.com', netbios_name: 'CORP', dsrm_password: 'Passw0rd!Passw0rd', backend_url: 'http://10.0.0.5:5000' },
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body)); const kr = r.body;
  const krStored = db.projects.docs.find((p) => p.id === kr.id);
  assert(kr.kerberosSetup.domain_fqdn === 'corp.example.com' && krStored.kerberosSetup.dsrm, 'Kerberos setup is saved with an encrypted DSRM password');
  assert.strictEqual((await alice.post('/projects', { type: 'software', name: '' })).status, 400);
  assert.strictEqual((await alice.post('/projects', { type: 'nonsense', name: 'x' })).status, 400);
  r = await alice.post('/projects', { type: 'kubernetes', name: 'k8s', kubernetesVersion: 'v1.30', provisioningMethod: 'kubeadm', cni: 'Calico', podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12', vms: [{ name: 'm1', ip: '10.0.0.1', credentialRef: 'lab', role: 'Control Plane' }, { name: 'w1', ip: '10.0.0.2', credentialRef: 'lab', role: 'Worker' }] });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert(db.projects.docs.find((p) => p.name === 'k8s').vms[0].credentialRef.endsWith(':lab'), 'VM keeps the namespaced credential ref');
  r = await alice.post('/projects', { type: 'kubernetes', name: 'k8s2', kubernetesVersion: 'v1.30', provisioningMethod: 'kubeadm', cni: 'Calico', podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12', vms: [{ name: 'm1', ip: '10.0.0.1', credentialRef: 'not-mine', role: 'Control Plane' }] });
  assert.strictEqual(r.status, 400); assert(/Vault credential not found/.test(r.body.details.join()));
  r = await alice.get('/projects'); assert.deepStrictEqual(r.body.stats.byType, { kubernetes: 1, kerberos: 1, software: 1 });
  assert.strictEqual((await bob.get('/projects')).body.projects.length, 0);
  console.log('ok: kubernetes / kerberos / software projects; Kerberos captures setup at creation; per-type counts');

  // Software/Kerberos hosts can be supplied at creation time, like Kubernetes nodes.
  r = await alice.post('/projects', {
    type: 'software', name: 'Created with hosts',
    vms: [
      { name: 'web-01', ip: '10.5.0.11', credentialRef: 'lab', os: 'linux' },
      { name: 'win-01', ip: '10.5.0.12', credentialRef: 'ad-admin', os: 'windows' },
    ],
  });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  assert.strictEqual(r.body.vms.length, 2);
  assert(r.body.vms.every((v) => /^[a-f0-9]{24}:/.test(v.credentialRef)), 'creation-time hosts keep namespaced credential refs');
  assert.strictEqual(r.body.vms[1].port, 5986);
  r = await alice.post('/projects', { type: 'software', name: 'Bad hosts at creation', vms: [{ name: 'bad name', ip: '999.1.1.1', credentialRef: 'lab' }] });
  assert.strictEqual(r.status, 400, JSON.stringify(r.body));
  console.log('ok: hosts supplied at Software project creation are validated and stored');

  // --- hosts (max 100, validation, credentials must be the caller's own)
  const host = (n, extra = {}) => ({ name: `h${n}`, ip: `10.1.${Math.floor(n / 250)}.${(n % 250) + 1}`, credentialRef: 'lab', ...extra });
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: [host(1), host(2, { os: 'windows' })] }); assert.strictEqual(r.status, 201, JSON.stringify(r.body));
  const stored = db.projects.docs.find((p) => p.id === sw.id).vms;
  assert(stored[1].os === 'windows' && stored[1].port === 5986 && stored[0].port === 22 && stored[0].role === 'Host');
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: [host(1)] }); assert.strictEqual(r.status, 400);
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: [{ name: 'bad name', ip: '999.1.1.1', credentialRef: 'lab' }] });
  assert(r.status === 400 && r.body.details.length >= 2, JSON.stringify(r.body));
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: Array.from({ length: 99 }, (_, i) => host(i + 10)) });
  assert.strictEqual(r.status, 400); assert(/at most 100/.test(r.body.details.join()));
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: Array.from({ length: 98 }, (_, i) => host(i + 10)) });
  assert.strictEqual(r.status, 201, JSON.stringify(r.body)); assert.strictEqual(r.body.vms.length, 100);
  r = await alice.post(`/projects/${sw.id}/vms`, { hosts: [host(500)] }); assert.strictEqual(r.status, 400);
  r = await bob.post(`/projects/${sw.id}/vms`, { hosts: [host(600)] }); assert.strictEqual(r.status, 404);
  r = await alice.post(`/projects/${kr.id}/vms`, { hosts: [host(700, { os: 'windows' })] }); assert.strictEqual(r.status, 201);
  const k8s = db.projects.docs.find((p) => p.name === 'k8s');
  assert.strictEqual((await alice.post(`/projects/${k8s.id}/vms`, { hosts: [host(800)] })).status, 400);
  assert.strictEqual((await alice.del(`/projects/${sw.id}/vms/h1`)).body.vms.length, 99);
  console.log('ok: bulk add up to 100 hosts, per-host validation, duplicates rejected, kubernetes nodes fixed, remove host');

  // bob cannot add a host with alice's credential
  const bp = (await bob.post('/projects', { type: 'software', name: 'Bobs' })).body;
  r = await bob.post(`/projects/${bp.id}/vms`, { hosts: [host(900)] });
  assert.strictEqual(r.status, 400); assert(/Vault credential not found: lab/.test(r.body.details.join()));
  console.log("ok: a user cannot attach another user's credential to a host");

  // --- isolation
  assert.strictEqual((await bob.get(`/projects/${sw.id}`)).status, 404);
  assert.strictEqual((await bob.del(`/projects/${sw.id}`)).status, 404);
  assert.strictEqual((await alice.get('/projects/not-an-id')).status, 404);
  assert.strictEqual((await alice.del(`/projects/${sw.id}`)).status, 204);
  assert.strictEqual((await alice.get(`/projects/${sw.id}`)).status, 404);
  console.log("ok: other users' projects are 404, owner can delete");

  server.close();
  console.log('\nAUTH + PROJECT TESTS PASSED'); process.exit(0);
})().catch((e) => { console.error('\nAUTH TEST FAILED:', e); process.exit(1); });
