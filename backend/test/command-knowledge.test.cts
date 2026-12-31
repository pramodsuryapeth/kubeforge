const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AI_SERVICE_URL = 'http://ai.test';
const express = require('express');
const router = require('../src/routes/knowledge.ts').default;
const realFetch = global.fetch;

async function ask(path, body, answer) {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { role: 'viewer' }; next(); });
  app.use('/k', router);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  global.fetch = async (url, options) => { calls.push({ url: String(url), body: JSON.parse(options.body) }); return answer; };
  try {
    const res = await realFetch(`http://127.0.0.1:${server.address().port}/k${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json(), calls };
  } finally { global.fetch = realFetch; server.close(); }
}
const ok = (data) => ({ ok: true, json: async () => data, text: async () => '' });

test('a viewer can search and explain; the question goes only to our own AI service', async () => {
  const found = await ask('/commands/search', { query: 'free disk space', system: 'linux' }, ok({ commands: [{ name: 'df' }] }));
  assert.equal(found.status, 200);
  assert.equal(found.body.commands[0].name, 'df');
  assert.deepEqual(found.calls.map((c) => c.url), ['http://ai.test/commands/search']);
  const explained = await ask('/commands/explain', { command: 'df -h' }, ok({ effect: 'read', steps: [], problems: [] }));
  assert.equal(explained.body.effect, 'read');
});

test('bad input never reaches the AI service, and an AI failure is reported', async () => {
  for (const [path, body] of [['/commands/search', { query: 'x' }], ['/commands/search', { query: 'disk', system: 'mac' }], ['/commands/explain', { command: ' ' }], ['/commands/explain', { command: 'x'.repeat(4001) }]]) {
    const res = await ask(path, body, ok({}));
    assert.equal(res.status, 400);
    assert.equal(res.calls.length, 0);
  }
  assert.equal((await ask('/commands/search', { query: 'disk' }, { ok: false, status: 500, text: async () => 'x' })).status, 502);
});
