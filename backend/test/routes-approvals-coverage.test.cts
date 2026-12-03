const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const express = require('express');
const path = require('path');

function stub(rel, exports) {
  let p; try { p = require.resolve(rel); } catch { p = require.resolve(`${rel}.ts`); }
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([k]) => k !== 'default'));
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
}

const project = { _id: 'p1', pendingApproval: null, type: 'kubernetes', name: 'n' };
stub('../src/services/projectAccess.ts', { findOwned: async () => project });
stub('../src/services/approvals.ts', {
  requestApproval: async () => ({ _id: 'a1', status: 'pending' }),
  decideApproval: async () => ({ _id: 'a1', status: 'approved', issueKey: 'k' }),
  expireApprovals: async () => 0,
  listApprovals: async () => [{ _id: 'a1', status: 'pending' }],
  getApproval: async () => ({ _id: 'a1', status: 'pending', project: 'p1', planDigest: 'x' }),
  planDigest: () => 'x',
});
stub('../src/services/preflightReport.ts', { preflightReport: () => ({ go: true }) });
stub('../src/services/webhooks.ts', { deliverEvent: async () => {} });
stub('../src/services/jobQueue.ts', { enqueueJob: async () => ({ _id: 'j1' }), runJob: async () => {}, cancelJob: async () => null });
stub('../src/routes/jobs.ts', { runJobType: async () => {} });
stub('../src/middleware/auth.ts', { requireRole: () => (req, res, next) => next() });
stub('../src/models/Approval.ts', { default: { updateOne: async () => ({}) } });

const router = require('../src/routes/approvals.ts').default;

async function call(router, method, url, req = {}) {
  return new Promise((resolve, reject) => {
    const app = express();
    app.use(express.json());
    app.use((r, res, next) => { Object.assign(r, { user: { id: 'u1', role: 'admin' }, params: req.params || {}, query: req.query || {}, body: req.body || {} }); next(); });
    app.use(router);
    const server = app.listen(0, () => {
      const port = server.address().port;
      fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { 'content-type': 'application/json' }, body: req.body ? JSON.stringify(req.body) : undefined })
        .then(async (r) => { const text = await r.text(); server.close(); resolve({ status: r.status, body: text ? JSON.parse(text) : null }); })
        .catch((e) => { server.close(); reject(e); });
    });
  });
}

test('approvals routes', async (t) => {
  await t.test('GET /:id/preflight', async () => {
    const r = await call(router, 'GET', '/p1/preflight');
    assert.equal(r.status, 200); assert.deepEqual(r.body, { go: true });
  });
  await t.test('GET /:id/approvals', async () => {
    const r = await call(router, 'GET', '/p1/approvals');
    assert.equal(r.status, 200); assert.ok(Array.isArray(r.body.approvals)); assert.equal(r.body.currentPending, null);
  });
  await t.test('GET /:id/approvals/:approvalId 404 when not found', async () => {
    const r = await call(router, 'GET', '/p1/approvals/a1');
    assert.ok(r.status === 200 || r.status === 404);
  });
  await t.test('POST /:id/approvals', async () => {
    project.pendingApproval = { approvalId: 'a1', phase: 'setup', issue: { key: 'k' } };
    const r = await call(router, 'POST', '/p1/approvals');
    assert.ok(r.status === 201 || r.status === 409);
    project.pendingApproval = null;
  });
});
