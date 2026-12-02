/**
 * CI-safe integration tests: real Express routes + in-memory models + stubbed services.
 * No MongoDB, no real SSH/WinRM, no external AI service.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

const express = require('express') as typeof import('express');
const { install } = require('./memoryModels.cts') as { install: () => unknown };

function stub(rel: string, exports: Record<string, unknown>) {
  const p = require.resolve(rel);
  (require.cache as Record<string, NodeModule>)[p] = { id: p, filename: p, loaded: true, exports, children: [], paths: [], path: p, isPreloading: false, parent: null, require } as unknown as NodeModule;
}

async function startApp(): Promise<{ db: unknown; server: Server; base: string }> {
  process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('crypto').randomBytes(32).toString('hex');
  const db = install();
  delete require.cache[require.resolve('../src/services/authService.ts')];
  stub('../src/services/cryptoVault.ts', {
    getCredential: async (ref) => ({ ref, username: 'tester', authType: 'password', secret: 'secret' }),
    storeCredential: async (ref, data) => ({ ref, ...data }),
    listCredentialRefs: async () => ['lab'],
    getCredentialMeta: async () => null,
    updateCredential: async () => true,
    deleteCredential: async () => true,
    credentialExists: async () => true,
    isEncryptedRef: () => false,
    publicRef: (r) => String(r).replace(/^[a-f0-9]{24}:/, ''),
    internalRef: (ownerId, ref) => (ownerId ? `${ownerId}:${ref}` : ref),
    getKey: () => Buffer.alloc(32),
  });

  delete require.cache[require.resolve('../src/routes/auth.ts')];
  delete require.cache[require.resolve('../src/routes/projects.ts')];
  delete require.cache[require.resolve('../src/routes/credentials.ts')];
  delete require.cache[require.resolve('../src/routes/install.ts')];
  delete require.cache[require.resolve('../src/middleware/auth.ts')];

  const requireAuth = require('../src/middleware/auth.ts').requireAuth;
  const authRouter = require('../src/routes/auth.ts').default;
  const projectsRouter = require('../src/routes/projects.ts').default;
  const credentialsRouter = require('../src/routes/credentials.ts').default;
  const installRouter = require('../src/routes/install.ts').default;

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api', requireAuth);
  app.use('/api/projects', projectsRouter);
  app.use('/api/vault/credentials', credentialsRouter);
  app.use('/api', installRouter);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line

  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}/api`;
  return { db, server, base };
}

type ApiResponse = { status: number; body: any; cookie: string };

async function req(base: string, method: string, path: string, body?: unknown, cookie = ''): Promise<ApiResponse> {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cookie: set ? set.split(';')[0] : cookie };
}

test('API integration: auth, project, credential, install catalog', async () => {
  const { server, base } = await startApp();
  try {
    let r = await req(base, 'GET', '/projects');
    assert.equal(r.status, 401);

    r = await req(base, 'POST', '/auth/register', { name: 'Alice', email: 'alice@example.com', password: 'correct horse battery' });
    assert.equal(r.status, 201);
    const cookie = r.cookie;

    r = await req(base, 'POST', '/vault/credentials', { ref: 'lab', username: 'root', authType: 'password', secret: 'pw' }, cookie);
    assert.equal(r.status, 201, `status=${r.status} body=${JSON.stringify(r.body)}`);

    r = await req(base, 'POST', '/projects', { type: 'software', name: 'Demo', vms: [{ name: 'vm1', ip: '10.0.0.1', port: 22, credentialRef: 'lab', os: 'linux' }] }, cookie);
    assert.equal(r.status, 201, `status=${r.status} body=${JSON.stringify(r.body)}`);
    assert.equal(r.body.name, 'Demo');

    r = await req(base, 'GET', '/install/catalog', undefined, cookie);
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body.software));
    assert.ok(r.body.software.some((s: { id: string }) => s.id === 'docker'));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err?: Error) => (err ? reject(err) : resolve())));
  }
});
