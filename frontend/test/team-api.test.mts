import test from 'node:test';
import assert from 'node:assert/strict';

import { api } from '../src/api/client.ts';

// Mock global fetch to capture request details
type Captured = { url: string; method?: string; body?: string | null; headers?: Record<string, string> };
let lastReq: Captured | null = null;

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, opts: any = {}) => {
  lastReq = { url: String(url), method: opts.method || 'GET', body: opts.body ?? null, headers: opts.headers || {} };
  return {
    ok: true, status: 200,
    json: async () => ({ ok: true }),
    text: async () => '',
  } as Response;
}) as typeof fetch;

test.after(() => { globalThis.fetch = originalFetch; });

function reset() { lastReq = null; }
function req(): Captured { assert.ok(lastReq); return lastReq!; }

// ---- Registration & login & Google ----

test('registration maps to POST /api/auth/register with name/email/password only', async () => {
  reset();
  await api.register('Alice', 'alice@x.com', 'correct horse');
  const r = req();
  assert.equal(r.url, '/api/auth/register'); assert.equal(r.method, 'POST');
  const body = JSON.parse(r.body || '{}');
  assert.deepEqual(body, { name: 'Alice', email: 'alice@x.com', password: 'correct horse' });
  // no injection fields
  assert.equal('platformRole' in body, false); assert.equal('role' in body, false); assert.equal('tenantId' in body, false);
});

test('login maps to POST /api/auth/login', async () => {
  reset();
  await api.login('alice@x.com', 'pw');
  const r = req(); assert.equal(r.url, '/api/auth/login'); assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(r.body || '{}'), { email: 'alice@x.com', password: 'pw' });
});

test('Google sign-in maps to POST /api/auth/google', async () => {
  reset();
  await api.googleSignIn('credential-value', 'optional-password');
  const r = req(); assert.equal(r.url, '/api/auth/google'); assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(r.body || '{}'), { credential: 'credential-value', password: 'optional-password' });
});

test('registerCompany maps to POST /api/auth/register-company', async () => {
  reset();
  await api.registerCompany('Alice', 'alice@x.com', 'correct horse', 'Acme Co');
  const r = req(); assert.equal(r.url, '/api/auth/register-company'); assert.equal(r.method, 'POST');
  const body = JSON.parse(r.body || '{}');
  assert.deepEqual(body, { name: 'Alice', email: 'alice@x.com', password: 'correct horse', companyName: 'Acme Co' });
  assert.equal('platformRole' in body, false); assert.equal('role' in body, false); assert.equal('tenantId' in body, false);
});

test('accept invitation maps to POST /api/auth/accept-invitation', async () => {
  reset();
  await api.acceptInvitation('secure-token', 'New User', 'correct horse');
  const r = req(); assert.equal(r.url, '/api/auth/accept-invitation'); assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(r.body || '{}'), { token: 'secure-token', name: 'New User', password: 'correct horse' });
});

// ---- Team ----

test('teamMembers maps to GET /api/team/members', async () => { reset(); await api.teamMembers(); assert.equal(req().url, '/api/team/members'); assert.equal(req().method, 'GET'); });
test('listTeamInvitations maps to GET /api/team/invitations', async () => { reset(); await api.listTeamInvitations(); assert.equal(req().url, '/api/team/invitations'); });

test('inviteTeamMember maps to POST /api/team/invitations with email+role', async () => {
  reset(); await api.inviteTeamMember('x@x.com', 'operator'); const r = req();
  assert.equal(r.url, '/api/team/invitations'); assert.equal(r.method, 'POST');
  assert.deepEqual(JSON.parse(r.body || '{}'), { email: 'x@x.com', role: 'operator' });
});

test('revokeTeamInvitation maps to POST /api/team/invitations/:id/revoke', async () => { reset(); await api.revokeTeamInvitation('inv1'); assert.equal(req().url, '/api/team/invitations/inv1/revoke'); assert.equal(req().method, 'POST'); });
test('resendTeamInvitation maps to POST /api/team/invitations/:id/resend', async () => { reset(); await api.resendTeamInvitation('inv1'); assert.equal(req().url, '/api/team/invitations/inv1/resend'); assert.equal(req().method, 'POST'); });
test('updateTeamMemberRole maps to PATCH /api/team/members/:id with role', async () => { reset(); await api.updateTeamMemberRole('u1', 'approver'); const r = req(); assert.equal(r.url, '/api/team/members/u1'); assert.equal(r.method, 'PATCH'); assert.deepEqual(JSON.parse(r.body || '{}'), { role: 'approver' }); });
test('deactivateTeamMember maps to DELETE /api/team/members/:id', async () => { reset(); await api.deactivateTeamMember('u1'); assert.equal(req().url, '/api/team/members/u1'); assert.equal(req().method, 'DELETE'); });
test('reactivateTeamMember maps to POST /api/team/members/:id/active', async () => { reset(); await api.reactivateTeamMember('u1'); assert.equal(req().url, '/api/team/members/u1/active'); assert.equal(req().method, 'POST'); });

// ---- Organization ----
test('organizationInfo maps to GET /api/team/organization', async () => { reset(); await api.organizationInfo(); assert.equal(req().url, '/api/team/organization'); });
test('updateOrganization maps to PATCH /api/team/organization', async () => { reset(); await api.updateOrganization({ name: 'X' }); assert.equal(req().url, '/api/team/organization'); assert.equal(req().method, 'PATCH'); });
test('memberships maps to GET /api/team/memberships', async () => { reset(); await api.memberships(); assert.equal(req().url, '/api/team/memberships'); });
test('switchTenant maps to POST /api/team/switch with tenantId', async () => { reset(); await api.switchTenant('t1'); const r = req(); assert.equal(r.url, '/api/team/switch'); assert.equal(r.method, 'POST'); assert.deepEqual(JSON.parse(r.body || '{}'), { tenantId: 't1' }); });

// ---- no /api/api duplication ----
test('no api client method duplicates /api prefix', async () => {
  reset(); await api.teamMembers(); assert.ok(!req().url.includes('/api/api'));
});