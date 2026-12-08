/**
 * Secure invitation link fallback + tenant scoping.
 * Real in-memory MongoDB; SMTP intentionally unconfigured; no external email.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const express = require('express');

process.env.JWT_SECRET = 'x'.repeat(48);
process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

for (const key of [
  'SMTP_HOST', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM',
  'MAIL_SERVER', 'MAIL_USERNAME', 'MAIL_PASSWORD', 'MAIL_FROM',
]) delete process.env[key];
process.env.PUBLIC_BASE_URL = 'https://kubeforge.example.com';

let ms;
let User, Tenant, TenantMembership, Invitation;
let teamRouter, authRouter;
let server;
let base;
let currentUser;

function sha256(value) { return crypto.createHash('sha256').update(value).digest('hex'); }

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, body: json };
}

async function createUser(email, tenantId, membershipRole = 'viewer') {
  const user = await User.create({ name: email.split('@')[0], email, passwordHash: null, tenantId, role: 'viewer' });
  if (tenantId && membershipRole) await TenantMembership.create({ tenantId, userId: user._id, role: membershipRole, status: 'active' });
  return user;
}

async function createTenant(name, createdBy) {
  return Tenant.create({ name, slug: `${name.toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`, createdBy: createdBy._id });
}

function tokenFromLink(link) {
  return new URL(link, 'https://kubeforge.example.com').searchParams.get('token');
}

test.before(async () => {
  ms = await MongoMemoryServer.create();
  await mongoose.connect(ms.getUri(), { dbName: 'invitation-copy-link-test' });
  ({ default: User } = await import('../src/models/User.ts'));
  ({ default: Tenant } = await import('../src/models/Tenant.ts'));
  ({ default: TenantMembership } = await import('../src/models/TenantMembership.ts'));
  ({ default: Invitation } = await import('../src/models/Invitation.ts'));
  ({ default: teamRouter } = await import('../src/routes/team.ts'));
  ({ default: authRouter } = await import('../src/routes/auth.ts'));

  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.user = currentUser; next(); });
  app.use('/api/auth', authRouter);
  app.use('/api/team', teamRouter);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => { if (server) server.close(); await mongoose.disconnect(); if (ms) await ms.stop(); });

test('Tenant Admin receives one-time secure acceptLink + DB stores only hash; pending list hides token', async () => {
  const sys = await User.create({ name: 'system', email: `sys-${crypto.randomBytes(4).toString('hex')}@x.com` });
  const tenant = await createTenant('CopyCo', sys);
  const admin = await createUser('copy-admin@x.com', tenant.id, 'admin');
  currentUser = { id: admin.id, name: admin.name, email: admin.email, role: 'admin', tenantId: tenant.id };

  const created = await api('POST', '/api/team/invitations', { email: 'recipient@x.com', role: 'operator' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.emailSent, false); // no SMTP in test
  assert.equal(created.body.emailConfigured, false);
  assert.ok(created.body.acceptLink);

  const link = created.body.acceptLink;
  const rawToken = tokenFromLink(link);
  assert.ok(rawToken);
  assert.ok(link.startsWith('https://kubeforge.example.com/accept-invitation?token='));
  assert.equal(created.body.token, undefined);
  assert.equal(created.body.rawToken, undefined);
  assert.equal(created.body.tokenHash, undefined);

  const stored = await Invitation.findOne({ tenantId: tenant.id, email: 'recipient@x.com' }).lean();
  assert.ok(stored);
  assert.equal(stored.tokenHash, sha256(rawToken));
  assert.notEqual(stored.tokenHash, rawToken);
  assert.equal(JSON.stringify(stored).includes(rawToken), false); // raw token isn't persisted

  const listed = await api('GET', '/api/team/invitations');
  assert.equal(listed.status, 200);
  assert.equal(JSON.stringify(listed.body).includes(rawToken), false);
  assert.equal(JSON.stringify(listed.body).includes(stored.tokenHash), false);
});

test('Resend rotates token + returns new acceptLink; old link invalidated; correct tenant', async () => {
  const sys = await User.create({ name: 'system', email: `sys-${crypto.randomBytes(4).toString('hex')}@x.com` });
  const tenant = await createTenant('RenewCo', sys);
  const admin = await createUser('renew-admin@x.com', tenant.id, 'admin');
  currentUser = { id: admin.id, name: admin.name, email: admin.email, role: 'admin', tenantId: tenant.id };

  const created = await api('POST', '/api/team/invitations', { email: 'renew-recipient@x.com', role: 'viewer' });
  assert.equal(created.status, 201);
  const oldToken = tokenFromLink(created.body.acceptLink);
  const invitationId = created.body.invitation.id;
  const oldHash = sha256(oldToken);

  const resent = await api('POST', `/api/team/invitations/${invitationId}/resend`);
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.ok(resent.body.acceptLink);
  const newToken = tokenFromLink(resent.body.acceptLink);
  assert.ok(newToken);
  assert.notEqual(newToken, oldToken);

  const stored = await Invitation.findById(invitationId).lean();
  assert.equal(stored.tokenHash, sha256(newToken));
  assert.notEqual(stored.tokenHash, oldHash);
  assert.equal(stored.revokedAt, null);
  assert.ok(stored.expiresAt > new Date());
});

test('Revoke + Resend + invalid IDs cannot cross tenant boundary', async () => {
  const sys = await User.create({ name: 'system', email: `sys-${crypto.randomBytes(4).toString('hex')}@x.com` });
  const tenantA = await createTenant('ScopeA', sys);
  const tenantB = await createTenant('ScopeB', sys);
  const adminA = await createUser('scope-a@x.com', tenantA.id, 'admin');
  const adminB = await createUser('scope-b@x.com', tenantB.id, 'admin');

  currentUser = { id: adminA.id, name: adminA.name, email: adminA.email, role: 'admin', tenantId: tenantA.id };
  const created = await api('POST', '/api/team/invitations', { email: 'scope-recipient@x.com', role: 'viewer' });
  assert.equal(created.status, 201);
  const invitationId = created.body.invitation.id;
  const original = await Invitation.findById(invitationId).lean();

  currentUser = { id: adminB.id, name: adminB.name, email: adminB.email, role: 'admin', tenantId: tenantB.id };
  assert.equal((await api('POST', `/api/team/invitations/${invitationId}/revoke`)).status, 404);
  assert.equal((await api('POST', `/api/team/invitations/${invitationId}/resend`)).status, 404);
  assert.equal((await api('POST', '/api/team/invitations/not-a-valid-id/revoke')).status, 404);
  assert.equal((await api('POST', '/api/team/invitations/not-a-valid-id/resend')).status, 404);

  const unchanged = await Invitation.findById(invitationId).lean();
  assert.equal(unchanged.tokenHash, original.tokenHash);
  assert.equal(unchanged.revokedAt, original.revokedAt);
  assert.equal(unchanged.expiresAt.toISOString(), original.expiresAt.toISOString());
});

test('returned secure link can be accepted once by intended recipient; correct role + tenant + membership', async () => {
  const sys = await User.create({ name: 'system', email: `sys-${crypto.randomBytes(4).toString('hex')}@x.com` });
  const tenant = await createTenant('AcceptCo', sys);
  const admin = await createUser('accept-admin@x.com', tenant.id, 'admin');
  currentUser = { id: admin.id, name: admin.name, email: admin.email, role: 'admin', tenantId: tenant.id };

  const created = await api('POST', '/api/team/invitations', { email: 'new-recipient@x.com', role: 'approver' });
  assert.equal(created.status, 201);
  const rawToken = tokenFromLink(created.body.acceptLink);
  assert.ok(rawToken);

  const accepted = await api('POST', '/api/auth/accept-invitation', {
    token: rawToken,
    name: 'New Recipient',
    password: 'correct horse battery',
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.tenant.role, 'approver');
  assert.equal(accepted.body.tenant.id, tenant.id);

  const recipient = await User.findOne({ email: 'new-recipient@x.com' }).lean();
  const membership = await TenantMembership.findOne({ tenantId: tenant.id, userId: recipient._id }).lean();
  assert.equal(membership.role, 'approver');
  assert.equal(membership.status, 'active');
  assert.equal(String(recipient.tenantId), tenant.id);

  const reused = await api('POST', '/api/auth/accept-invitation', { token: rawToken });
  assert.equal(reused.status, 400);
});
