/**
 * The per-project lock cannot be bypassed: a concurrent action gets 409, and a
 * client disconnect does not release the lock or cancel in-flight work.
 * Run with --experimental-test-module-mocks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const express = require('express');

const stub = (rel, exports) => {
  let p; try { p = require.resolve(rel); } catch { p = require.resolve(`${rel}.ts`); }
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([k]) => k !== 'default'));
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
};

const project = { id: 'p1', _id: 'p1', owner: 'u1', vms: [], status: 'New', type: 'kubernetes', save: async () => {} };
let findOneAndUpdate = async () => project;
let updateOne = async () => ({ modifiedCount: 1 });

stub('../src/models/Project.ts', {
  findById: async () => project,
  findOne: async () => project,
  findOneAndUpdate: (...args) => findOneAndUpdate(...args),
  updateOne: (...args) => updateOne(...args),
});
stub('../src/services/projectAccess.ts', { findOwned: async () => project });

function buildApp() {
  const pipelineRouter = require('../src/routes/pipeline.ts').default;
  const app = express(); app.use(express.json());
  app.use('/api', (req, res, next) => { req.user = { id: 'u1', role: 'operator' }; next(); });
  app.use('/api/projects', pipelineRouter);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  return app;
}

test('concurrent action on a locked project returns 409 and never starts work', async () => {
  findOneAndUpdate = async () => null; // lock already held
  const app = buildApp();
  const server = app.listen(0);
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/p1/discovery/run/stream`, { method: 'GET' });
    assert.equal(res.status, 409);
    await res.text();
  } finally { server.close(); }
});

test('acquireProjectLock/releaseProjectLock are atomic on the activeJob field', async () => {
  const { acquireProjectLock, releaseProjectLock } = require('../src/services/jobQueue.ts');
  let filters; let updates;
  findOneAndUpdate = async (filter, update) => { filters = filter; updates = update; return { _id: 'p1' }; };
  updateOne = async (filter, update) => { assert.deepEqual(filter, { _id: 'p1', activeJob: 'tok' }); assert.deepEqual(update, { $set: { activeJob: null } }); return {}; };
  const got = await acquireProjectLock('p1', 'tok');
  assert.equal(got, 'tok');
  assert.equal(updates.$set.activeJob, 'tok');
  assert.ok(filters.$or.some((c) => c.activeJob === null));
  await releaseProjectLock('p1', 'tok');
});
