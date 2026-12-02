/**
 * Runs the REAL backend routes (auth, projects, installs) with in-memory models and a fake SSH host, and serves the built
 * frontend (../frontend/dist), so the UI can be driven end to end in a browser without MongoDB or real VMs.
 *   cd frontend && npx vite build && cd ../backend && node test/ui-sandbox.cts     -> http://127.0.0.1:4173
 * A demo "Demo software" installer is added to the catalog (its script just prints and writes status files).
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = process.env.CREDENTIAL_ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');
const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');
const express = require('express');
const { Server, utils } = require('ssh2');
const { install } = require('./memoryModels.cts');

const scripts = '/tmp/kf-ui-scripts';
execSync(`rm -rf ${scripts} && mkdir -p ${scripts} && cp ${__dirname}/../scripts/linux/*.sh ${__dirname}/fixtures/TestInstall.sh ${scripts}/`);
process.env.KF_SCRIPT_DIR = scripts;
install();

const hostKey = utils.generateKeyPairSync('ed25519').private;
const env = { ...process.env, PATH: `${path.join(__dirname, 'fakebin')}:${process.env.PATH}` };
const ssh = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'testpw' ? ctx.accept() : ctx.reject()));
  const addr = (client._sock && client._sock.localAddress) || 'local';
  client.on('ready', () => client.on('session', (accept) => accept().on('exec', (ok, no, info) => {
    // every fake host (127.0.0.N) gets its own /opt/kubeforge through a private mount namespace, like separate machines
    const stream = ok(); const p = spawn('unshare', ['--mount', 'bash', '-c', 'mkdir -p "$1" /opt/kubeforge && mount --bind "$1" /opt/kubeforge && exec bash -c "$2"', '_', `/tmp/kfhosts/${addr}`, info.command], { env });
    stream.pipe(p.stdin).on('error', () => {}); p.stdout.on('data', (d) => stream.write(d)); p.stderr.on('data', (d) => stream.stderr.write(d));
    p.on('close', (c) => { stream.exit(c === null ? 1 : c); stream.end(); });
  })));
});

const catalog = require('../src/install/catalog.ts');
catalog.CATALOG.testsoft = {
  label: 'Demo software', description: 'A harmless stand-in installer used for the UI sandbox.', script: 'TestInstall.sh', configArg: 'positional',
  fields: [{ key: 'mode', label: 'Mode', type: 'select', required: true, default: 'ok', options: ['ok', 'transient', 'manual'] }, { key: 'password', label: 'Password', type: 'password', required: true, secret: true }],
  validate: () => [],
  build: (v) => ({ config: { testsoft: { mode: v.mode, password_env: 'KF_TEST_PASSWORD' } }, secrets: { KF_TEST_PASSWORD: v.password }, env: {}, ports: [{ port: 8085, label: 'Demo' }], accounts: [{ label: 'Demo account', username: 'svc', secretEnv: 'KF_TEST_PASSWORD' }], files: [], args: [], version: '1.0', instances: ['main'] }),
};

const { requireAuth } = require('../src/middleware/auth.ts');
const app = express();
app.use(express.json());
app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
app.use('/api/auth', require('../src/routes/auth.ts'));
app.use('/api/kerberos', require('../src/routes/kerberosPublic.ts'));
app.use('/api', requireAuth);
app.use('/api/projects', require('../src/routes/projects.ts'));
app.use('/api', require('../src/routes/install.ts'));
app.use('/api/vault/credentials', require('../src/routes/credentials.ts'));
app.use('/api', (req, res) => res.status(404).json({ error: 'No such route' }));
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line no-unused-vars
const dist = path.join(__dirname, '..', '..', 'frontend', 'dist');
app.use(express.static(dist));
app.get('*', (req, res) => res.sendFile(path.join(dist, 'index.html')));

ssh.listen(0, '0.0.0.0', () => {
  fs.writeFileSync('/tmp/kf-ui-ssh-port', String(ssh.address().port));
  app.listen(4173, '127.0.0.1', () => console.log(`UI sandbox on http://127.0.0.1:4173 (fake SSH host port ${ssh.address().port})`));
});
