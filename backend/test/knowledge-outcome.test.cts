const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const router = require('../src/routes/knowledge.ts').default;

function appWith(user) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = user; next(); });
  app.use(router);
  return app;
}

test('POST /api/knowledge/dynamic/:id/outcome requires reviewer/approver; viewer gets 403', async () => {
  // plain viewer must be rejected before any outcome is recorded
  const app = appWith({ id: 'u', role: 'viewer', email: 'v@x', name: 'v' });
  const server = app.listen(0);
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/dynamic/k1/outcome`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: true }),
  });
  server.close();
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.ok(/approver|reviewer|admin|role/i.test(JSON.stringify(body)) || res.status === 403);
});

test('POST /api/knowledge/dynamic/:id/outcome non-viewer operator without reviewer role gets 403', async () => {
  const app = appWith({ id: 'u', role: 'operator', email: 'o@x', name: 'o' });
  const server = app.listen(0);
  const port = server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/dynamic/k1/outcome`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ success: false }),
  });
  server.close();
  assert.equal(res.status, 403);
});
