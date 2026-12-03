const test = require('node:test');
const assert = require('node:assert/strict');

const tokens = require('../src/services/apiTokens.ts');

test('scope defaults are role-bound and cannot escalate', () => {
  const viewer = tokens.normalizeScopes(undefined, 'viewer');
  assert.ok(viewer.includes('projects:read'));
  assert.ok(!viewer.includes('projects:write'));
  assert.ok(!viewer.includes('audit:read'));

  const operator = tokens.normalizeScopes(undefined, 'operator');
  assert.ok(operator.includes('jobs:write'));
  assert.ok(!operator.includes('keys:read'));
  assert.ok(!operator.includes('tokens:write'));

  const admin = tokens.normalizeScopes(undefined, 'admin');
  assert.ok(admin.includes('audit:read'));
  assert.ok(admin.includes('keys:read'));
  assert.ok(admin.includes('tokens:write'));

  assert.throws(() => tokens.normalizeScopes(['keys:read'], 'operator'), /cannot grant/);
  assert.throws(() => tokens.normalizeScopes(['*'], 'operator'), /Only admin/);
  assert.throws(() => tokens.normalizeScopes(['nope:read'], 'viewer'), /Unknown scope/);
  assert.deepEqual(tokens.normalizeScopes(['jobs:read', 'jobs:read'], 'viewer'), ['jobs:read']);
});

test('request scopes map resources and methods; wildcards stay bounded to a resource', () => {
  assert.equal(tokens.scopeForRequest('GET', '/api/jobs?x=1'), 'jobs:read');
  assert.equal(tokens.scopeForRequest('POST', '/api/jobs'), 'jobs:write');
  assert.equal(tokens.scopeForRequest('DELETE', '/api/tokens/1'), 'tokens:write');
  assert.equal(tokens.scopeForRequest('GET', '/api/vault/credentials'), 'vault:read');
  assert.equal(tokens.scopeForRequest('GET', '/api/'), 'unknown:read');

  assert.equal(tokens.tokenAllows(['jobs:read'], 'jobs:read'), true);
  assert.equal(tokens.tokenAllows(['jobs:read'], 'jobs:write'), false);
  assert.equal(tokens.tokenAllows(['jobs:*'], 'jobs:write'), true);
  assert.equal(tokens.tokenAllows(['jobs:*'], 'projects:write'), false);
  assert.equal(tokens.tokenAllows(['*'], 'keys:read'), true);
  assert.equal(tokens.tokenAllows(['viewer'], 'jobs:read'), false);
});

function fakeModel() {
  const state = { docs: [] };
  return {
    state,
    async create(data) {
      const doc = { ...data, _id: `t${state.docs.length + 1}`, revokedAt: null, toJSON() { return { ...this }; } };
      state.docs.push(doc);
      return doc;
    },
    findOne(query) {
      const doc = state.docs.find((d) => d.tokenHash === query.tokenHash && (!('revokedAt' in query) || d.revokedAt === query.revokedAt)) || null;
      return { lean: async () => doc };
    },
    async updateOne() { return { acknowledged: true }; },
    find() {
      return { sort() { return this; }, async limit() { return state.docs; } };
    },
    async findOneAndUpdate(query, update) {
      const doc = state.docs.find((d) => String(d._id) === String(query._id)
        && (query.owner === undefined || String(d.owner) === String(query.owner))
        && d.revokedAt === null);
      if (!doc) return null;
      Object.assign(doc, update.$set);
      return doc;
    },
  };
}

test('create returns a plaintext token once while storing only its hash', async () => {
  const model = fakeModel();
  const created = await tokens.createApiToken({ owner: 'u1', name: 'CI', role: 'operator' }, model);
  assert.match(created.token, /^kf_[A-Za-z0-9_-]{20,}$/);
  assert.equal(created.record.tokenHash, undefined);
  assert.equal(model.state.docs[0].tokenHash, tokens.hashToken(created.token));
  assert.notEqual(model.state.docs[0].tokenHash, created.token);
  assert.deepEqual(created.record.scopes, tokens.normalizeScopes(undefined, 'operator'));
  assert.ok(new Date(created.record.expiresAt).getTime() > Date.now());
});

test('create rejects bad names, roles, expiries and escalation', async () => {
  const model = fakeModel();
  await assert.rejects(() => tokens.createApiToken({ owner: 'u1', name: '', role: 'operator' }, model), /name is required/);
  await assert.rejects(() => tokens.createApiToken({ owner: 'u1', name: 'x', role: 'root' }, model), /role must be/);
  await assert.rejects(() => tokens.createApiToken({ owner: 'u1', name: 'x', role: 'operator', expiresInDays: 0 }, model), /expiresInDays/);
  await assert.rejects(() => tokens.createApiToken({ owner: 'u1', name: 'x', role: 'viewer', scopes: ['jobs:write'] }, model), /cannot grant/);
});

test('verify accepts a live token, rejects malformed/expired/revoked ones', async () => {
  const model = fakeModel();
  const created = await tokens.createApiToken({ owner: 'u1', name: 'CI', role: 'operator' }, model);
  const user = await tokens.verifyApiToken(created.token, { model });
  assert.equal(user.id, 'u1');
  assert.equal(user.owner, 'u1');
  assert.equal(user.role, 'operator');
  assert.equal(user.viaToken, true);

  assert.equal(await tokens.verifyApiToken('not-a-token', { model }), null);
  assert.equal(await tokens.verifyApiToken('kf_short', { model }), null);

  model.state.docs[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.equal(await tokens.verifyApiToken(created.token, { model }), null);

  model.state.docs[0].expiresAt = new Date(Date.now() + 100000).toISOString();
  model.state.docs[0].revokedAt = new Date().toISOString();
  assert.equal(await tokens.verifyApiToken(created.token, { model }), null);
});

test('revoke is owner-scoped and one-way', async () => {
  const model = fakeModel();
  const created = await tokens.createApiToken({ owner: 'u1', name: 'CI', role: 'operator' }, model);
  assert.equal(await tokens.revokeApiToken(created.record._id, 'u2', { model }), null);
  const revoked = await tokens.revokeApiToken(created.record._id, 'u1', { model, actor: 'u1' });
  assert.ok(revoked.revokedAt);
  assert.equal(await tokens.revokeApiToken(created.record._id, 'u1', { model }), null);
  assert.equal(await tokens.verifyApiToken(created.token, { model }), null);
});
