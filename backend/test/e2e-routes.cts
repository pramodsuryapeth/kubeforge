/**
 * HTTP-level test of the install + Kerberos routes (stub Project model, fake SSH server, real AI service not needed).
 * Run:  node test/e2e-routes.cts
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');
// real Docker script (only uploaded + decrypted-config checked, never executed) + a harmless stand-in for the Kerberos worker script
const tmpScripts = '/tmp/kf-route-scripts';
// Quote paths: the workspace directory may contain spaces or parentheses.
const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
require('child_process').execSync(`rm -rf ${shellQuote(tmpScripts)} && mkdir -p ${shellQuote(tmpScripts)} && cp ${shellQuote(`${__dirname}/../scripts/linux/DockerInstallation.sh`)} ${shellQuote(`${__dirname}/fixtures/KerberosWorker.sh`)} ${shellQuote(`${__dirname}/fixtures/DockerUninstall.sh`)} ${shellQuote(tmpScripts)}/`);
process.env.KF_SCRIPT_DIR = tmpScripts;
const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const { spawn, execSync } = require('child_process');
const express = require('express');
const { Server, utils } = require('ssh2');

const stub = (rel, exports) => {
  let p;
  try { p = require.resolve(rel); } catch { p = require.resolve(`${rel}.ts`); }
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  // ESM `.ts` modules require node:test module mocking; require.cache cannot replace them.
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
};
stub('../src/services/cryptoVault.ts', { getCredential: async () => ({ username: 'tester', authType: 'password', secret: 'testpw', passphrase: null }) });
const projects = {};
stub('../src/models/Project.ts', {
  findById: async (id) => projects[id] || null,
  findOne: async (q) => (projects[q._id] && String(projects[q._id].owner) === String(q.owner) ? projects[q._id] : null),
});

const hostKey = utils.generateKeyPairSync('ed25519').private;
const env = { ...process.env, PATH: `${path.join(__dirname, 'fakebin')}:${process.env.PATH}` };
const ssh = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'testpw' ? ctx.accept() : ctx.reject()));
  client.on('ready', () => client.on('session', (accept) => accept().on('exec', (ok, no, info) => {
    const stream = ok(); const p = spawn('bash', ['-c', info.command], { env });
    stream.pipe(p.stdin).on('error', () => {}); p.stdout.on('data', (d) => stream.write(d)); p.stderr.on('data', (d) => stream.stderr.write(d));
    p.on('close', (c) => { stream.exit(c === null ? 1 : c); stream.end(); });
  })));
});

const kerberos = require('../src/install/kerberos.ts');
const store = require('../src/install/store.ts');
const { withVm } = require('../src/install/remote.ts');
const { derivePassphrase, encrypt } = require('../src/install/crypto.ts');
const pipelineRouter = require('../src/routes/pipeline.ts').default;
const router = require('../src/routes/install.ts').default;
const publicRouter = require('../src/routes/kerberosPublic.ts').default;
const app = express(); app.use(express.json());
app.use('/api/kerberos', publicRouter); // token-protected, no session (as in server.js)
app.use('/api', (req, res, next) => { req.user = { id: 'u1', role: 'operator' }; next(); }); // stands in for requireAuth + RBAC
app.use('/api/projects', pipelineRouter);
app.use('/api', router);
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line no-unused-vars

async function sse(url) {
  const res = await fetch(url); const text = await res.text();
  return text.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  execSync('rm -rf /opt/kubeforge/docker /opt/kubeforge/kerberos /opt/kubeforge/nginx');
  await new Promise((r) => ssh.listen(0, '127.0.0.1', r));
  const sshPort = ssh.address().port;
  const web = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${web.address().port}/api`;
  const vm = (name, ip, os, role) => ({ name, ip, port: sshPort, credentialRef: 'c', os, role });
  // Kerberos details were captured at project creation; the wizard should be able to reuse them
  // without the user retyping the domain, DSRM password or backend URL.
  const savedDsrm = encrypt('Passw0rd!Passw0rd', derivePassphrase('kerberos-dsrm:p1')).toString('base64');
  const project = {
    id: 'p1', owner: 'u1', autoApproveRisky: false, kerberos: null,
    kerberosSetup: { domain_fqdn: 'corp.example.com', netbios_name: 'CORP', baseUrl: 'http://10.0.0.5:5000', dsrm: savedDsrm },
    vms: [vm('dc01', '10.9.9.1', 'windows', 'DC'), vm('w1', '127.0.0.1', 'linux', 'Worker')],
    markModified() {}, async save() {},
  };
  projects.p1 = project;
  // A separate SSH-reachable project for the Software/Kerberos connection step tests.
  const project2 = {
    id: 'p2', owner: 'u1', type: 'software', status: 'Pending', vms: [vm('a', '127.0.0.1', 'linux'), vm('b', '127.0.0.1', 'linux')],
    markModified() {}, async save() {},
  };
  projects.p2 = project2;
  // Kerberos setup guard test: roles exist, but setup must refuse to run before discovery.
  const project3 = {
    id: 'p3', owner: 'u1', type: 'kerberos', status: 'Draft',
    vms: [vm('dcx', '127.0.0.1', 'windows', 'DC'), vm('wx', '127.0.0.1', 'linux', 'Worker')],
    kerberosSetup: { domain_fqdn: 'corp.example.com', netbios_name: 'CORP', baseUrl: 'http://10.0.0.5:5000' },
    markModified() {}, async save() {},
  };
  projects.p3 = project3;

  // Ticked hosts: only the named host is checked; the last result for other hosts survives.
  let cev = await sse(`${base}/projects/p2/connection/check/stream?hosts=a`);
  assert(cev.at(-1).type === 'done', JSON.stringify(cev));
  assert.deepStrictEqual(Object.keys(cev.at(-1).project.connection), ['a']);
  assert(cev.some((e) => e.type === 'log' && e.entry.host.startsWith('a ')));
  assert(!cev.some((e) => e.type === 'log' && e.entry.host.startsWith('b ')));
  cev = await sse(`${base}/projects/p2/connection/check/stream?hosts=b`);
  assert.deepStrictEqual(Object.keys(cev.at(-1).project.connection).sort(), ['a', 'b']);
  // No hosts ticked: all hosts are checked.
  cev = await sse(`${base}/projects/p2/connection/check/stream`);
  assert(cev.at(-1).type === 'done', JSON.stringify(cev));
  assert.deepStrictEqual(Object.keys(cev.at(-1).project.connection).sort(), ['a', 'b']);
  assert(Object.values(cev.at(-1).project.connection).every((c) => c.result === 'Connected'));
  console.log('ok: connection check supports ticked hosts and all hosts');

  // A partial re-check of one healthy host must not clear an earlier failure on another host.
  project2.status = 'Failed';
  project2.connection.a = { vmName: 'a', ip: '127.0.0.1', result: 'Failed', reason: 'earlier check failed' };
  cev = await sse(`${base}/projects/p2/connection/check/stream?hosts=b`);
  assert.strictEqual(cev.at(-1).project.status, 'Failed', JSON.stringify(cev));
  assert.strictEqual(cev.at(-1).project.connection.a.result, 'Failed');
  project2.connection.a = { vmName: 'a', ip: '127.0.0.1', result: 'Connected' };
  project2.status = 'Connected';
  console.log('ok: a healthy partial check cannot hide an earlier failed host');

  // Kerberos discovery: OS-aware inspection feeds the same Discover step used by Kubernetes.
  const dev = await sse(`${base}/projects/p2/kerberos/discovery/run/stream`);
  assert(dev.at(-1).type === 'done', JSON.stringify(dev));
  const discovery = dev.at(-1).project.discovery;
  assert(Object.values(discovery).every((d) => d.connection === 'Connected'), JSON.stringify(discovery));
  assert(discovery.a.osLabel && discovery.b.osLabel);
  console.log('ok: Kerberos discovery inspects hosts and stores per-host results');

  const sev = await sse(`${base}/projects/p3/kerberos/setup/start/stream`);
  assert(sev.at(-1).type === 'error', JSON.stringify(sev));
  assert(/Run Discover/.test(sev.at(-1).message), JSON.stringify(sev));
  console.log('ok: Kerberos Start Setup requires discovery first');

  // catalog
  const cat = await (await fetch(`${base}/install/catalog`)).json();
  assert.deepStrictEqual(cat.software.map((s) => s.id).sort(), ['docker', 'harbor', 'iis', 'kerberos', 'mysql', 'nginx', 'postgresql', 'tomcat', 'wildfly']);
  assert(cat.software.every((s) => Array.isArray(s.fields)) && !JSON.stringify(cat).includes('build'));
  console.log('ok: catalog served (9 entries, no server code leaked)');

  // validation errors come back as 400 + details
  let r = await fetch(`${base}/projects/p1/vms/w1/installations/tomcat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { version: 'abc', instances: [{ name: 'a', port: 80 }], manager_user: 'x' } }) });
  let body = await r.json();
  assert.strictEqual(r.status, 400); assert(body.details.length >= 2, JSON.stringify(body));
  console.log('ok: invalid Tomcat form rejected:', body.details.join(' | '));

  // unknown VM -> 404
  r = await fetch(`${base}/projects/p1/vms/nope/installations/docker`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { storage_mb: 100 } }) });
  assert.strictEqual(r.status, 404);

  // prepare a real catalog entry (Docker) -> files land on the "VM", encrypted
  r = await fetch(`${base}/projects/p1/vms/w1/installations/docker`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: { storage_mb: 100 } }) });
  assert.strictEqual(r.status, 201);
  assert(execSync('ls /opt/kubeforge/docker /opt/kubeforge/docker/config').toString().includes('worker-config.json.enc'));
  console.log('ok: Docker prepared; encrypted config on the host');

  // The detail record is saved immediately after prepare — no Check Connection needed.
  const preparedDetail = await (await fetch(`${base}/projects/p1/vms/w1/installations/docker`)).json();
  assert(preparedDetail.config && preparedDetail.config.docker.install === true, JSON.stringify(preparedDetail));
  console.log('ok: prepare saves the host detail record immediately');

  // After a KubeForge update the VM may still hold an older installer. sync-script
  // re-uploads the current backend copy without touching values, ports or state.
  const syncRes = await fetch(`${base}/projects/p1/vms/w1/installations/docker/sync-script`, { method: 'POST' });
  const synced = await syncRes.json();
  assert.strictEqual(syncRes.status, 200, JSON.stringify(synced));
  assert.strictEqual(synced.script, 'DockerInstallation.sh');
  assert(/^[0-9a-f]{64}$/.test(synced.scriptSha256), JSON.stringify(synced));
  assert.strictEqual(synced.updated, false, 'prepare had just uploaded the same script');
  const afterSync = await (await fetch(`${base}/projects/p1/vms/w1/installations/docker`)).json();
  assert.strictEqual(afterSync.meta.scriptOutdated, false, JSON.stringify(afterSync.meta));
  assert.strictEqual(afterSync.meta.scriptSha256, synced.scriptSha256);
  console.log('ok: sync-script re-uploads the current installer and clears the stale flag');

  // An older uploaded hash is reported as outdated so the card offers the button.
  const metaFile = '/opt/kubeforge/docker/meta.json';
  const metaJson = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  metaJson.scriptSha256 = '0'.repeat(64);
  fs.writeFileSync(metaFile, JSON.stringify(metaJson));
  const stale = await (await fetch(`${base}/projects/p1/vms/w1/installations/docker?reveal=1`)).json();
  assert.strictEqual(stale.meta.scriptOutdated, true, JSON.stringify(stale.meta));
  fs.writeFileSync(metaFile, JSON.stringify(metaJson, null, 2));
  console.log('ok: an older script hash on the VM is flagged as outdated');

  // Projects saved by an older code version can have the card but no detail record.
  delete project.hostStatus.w1.details.docker;
  const healed = await (await fetch(`${base}/projects/p1/vms/w1/installations/docker`)).json();
  assert(healed.config && healed.config.docker.install === true, JSON.stringify(healed));
  assert(project.hostStatus.w1.details.docker, 'legacy snapshot should be healed');
  console.log('ok: a legacy snapshot heals its missing detail on first open');

  // Check Connection is the only trigger that reads the host; it saves the snapshot on the project.
  const cev1 = await sse(`${base}/projects/p1/connection/check/stream?hosts=w1`);
  assert(cev1.at(-1).type === 'done' && cev1.at(-1).project.hostStatus.w1.installations.some((i) => i.software === 'docker'), JSON.stringify(cev1));
  assert.strictEqual(cev1.at(-1).project.hostStatus.w1.reachable, true);
  console.log('ok: Check Connection saved the host snapshot on the project');

  // Cached check is an opt-in fast path: no host session, same saved snapshot.
  const cevCached = await sse(`${base}/projects/p1/connection/check/stream?hosts=w1&cached=1`);
  assert(cevCached.at(-1).type === 'done' && cevCached.at(-1).project.hostStatus.w1.installations.some((i) => i.software === 'docker'), JSON.stringify(cevCached));
  assert(cevCached.some((e) => e.type === 'log' && /CACHED/.test(e.entry.output)), JSON.stringify(cevCached));
  assert(!cevCached.some((e) => e.type === 'log' && e.entry.command === 'SSH connection test'), JSON.stringify(cevCached));
  console.log('ok: cached Check Connection reuses a recent snapshot without opening a session');

  // A stale snapshot is no longer cacheable: it must be rechecked live instead of
  // reporting old connection data while still opening a session behind the scenes.
  project.hostStatus.w1.checkedAt = new Date(Date.now() - 120000).toISOString();
  const cevStale = await sse(`${base}/projects/p1/connection/check/stream?hosts=w1&cached=1`);
  assert(cevStale.at(-1).type === 'done', JSON.stringify(cevStale));
  assert(cevStale.some((e) => e.type === 'log' && e.entry.command === 'SSH connection test'), JSON.stringify(cevStale));
  assert.strictEqual(cevStale.at(-1).project.connection.w1.result, 'Connected');
  console.log('ok: a stale snapshot is rechecked live on a cached request');

  // details now come from the saved snapshot, not from a fresh host call
  const det = await (await fetch(`${base}/projects/p1/vms/w1/installations/docker`)).json();
  assert.deepStrictEqual(det.config, { docker: { install: true, storage_required_bytes: 100 * 1024 * 1024, symlink: { enabled: false, source_path: '', link_path: '' } } });
  console.log('ok: saved host details include the decrypted config');

  // overview reads that saved snapshot — no host contact
  const ov = await (await fetch(`${base}/projects/p1/installations`)).json();
  assert(ov.find((x) => x.vm === 'w1').installations.some((i) => i.software === 'docker' && i.meta.state === 'prepared'));
  console.log('ok: overview lists prepared install per VM');

  // The same host in a Kubernetes project must not expose software installation details.
  projects.p4 = {
    id: 'p4', owner: 'u1', type: 'kubernetes', status: 'Draft', vms: [vm('w1', '127.0.0.1', 'linux')],
    markModified() {}, async save() {},
  };
  const kov = await (await fetch(`${base}/projects/p4/vms/w1/installations`)).json();
  assert.deepStrictEqual(kov.installations, []);
  let kev = await sse(`${base}/projects/p4/vms/w1/installations/docker/uninstall`);
  assert(kev.some((e) => e.type === 'error' && /kubernetes project/.test(e.message)), JSON.stringify(kev));
  console.log('ok: a shared host shows no software installs in a Kubernetes project');

  // Uninstall is refused until this exact software has completed on this host.
  let uev = await sse(`${base}/projects/p1/vms/w1/installations/docker/uninstall`);
  assert(uev.some((e) => e.type === 'error' && /completed/.test(e.message)), JSON.stringify(uev));
  console.log('ok: uninstall refused for a prepared (not completed) install');

  // A failed uninstall must leave the card in place with a retry action, not hide it.
  const metaPath = '/opt/kubeforge/docker/meta.json';
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, state: 'completed' }, null, 2));
  fs.writeFileSync('/tmp/kf-route-uninstall-fail-once', '1');
  uev = await sse(`${base}/projects/p1/vms/w1/installations/docker/uninstall`);
  assert(uev.at(-1).type === 'done' && uev.at(-1).result.state === 'failed', JSON.stringify(uev));
  assert(/Uninstall failed/.test(uev.at(-1).result.message), JSON.stringify(uev.at(-1)));
  const afterFail = await (await fetch(`${base}/projects/p1/vms/w1/installations`)).json();
  const retryCard = afterFail.installations.find((i) => i.software === 'docker');
  assert(retryCard && retryCard.meta.state === 'completed' && retryCard.meta.uninstallFailed === true, JSON.stringify(retryCard));
  assert(fs.existsSync(metaPath), 'failed uninstall kept the install record on the host');
  console.log('ok: failed uninstall keeps the card and marks it for retry');

  // A completed Docker install can be uninstalled with its matching script, even though
  // the uninstaller deletes its own state directory while the runner is still active.
  fs.rmSync('/tmp/kf-route-uninstall-marker', { force: true });
  // Leave the state in place from the script's point of view: the backend must delete
  // only this software's scripts and JSON state after a successful uninstall.
  fs.writeFileSync('/tmp/kf-route-uninstall-keep-state', '1');
  uev = await sse(`${base}/projects/p1/vms/w1/installations/docker/uninstall`);
  assert(uev.at(-1).type === 'done' && uev.at(-1).result.state === 'uninstalled', JSON.stringify(uev));
  assert(fs.readFileSync('/tmp/kf-route-uninstall-marker', 'utf8').includes('uninstall config:'));
  // A successful uninstall removes every trace of that software — even though the
  // test fixture deliberately left its state behind for the backend to clean up.
  assert(!fs.existsSync('/opt/kubeforge/docker/script/DockerInstallation.sh'), 'install script removed');
  assert(!fs.existsSync('/opt/kubeforge/docker/script/DockerUninstall.sh'), 'uninstall script removed');
  assert(!fs.existsSync('/opt/kubeforge/docker/config'), 'config JSON removed');
  assert(!fs.existsSync(metaPath), 'meta.json removed');
  assert(!fs.existsSync('/opt/kubeforge/docker'), 'software state root removed');
  fs.rmSync('/tmp/kf-route-uninstall-keep-state', { force: true });
  // A live Check Connection must not resurrect the card from the kept meta.json.
  await sse(`${base}/projects/p1/connection/check/stream?hosts=w1`);
  const afterSuccess = await (await fetch(`${base}/projects/p1/vms/w1/installations`)).json();
  assert(!afterSuccess.installations.some((i) => i.software === 'docker'), 'uninstalled record stays hidden');
  console.log('ok: uninstall removes all traces, and the card stays gone after Check Connection');

  // ---- Kerberos
  // Role selection must drive the DC dropdown: a Worker host cannot be the DC.
  r = await fetch(`${base}/projects/p1/kerberos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dcVm: 'w1', workers: ['dc01'] }) });
  body = await r.json();
  assert.strictEqual(r.status, 400, JSON.stringify(body));
  assert(body.details.some((d) => d.includes('DC role')) && body.details.some((d) => d.includes('Worker role')), JSON.stringify(body));
  console.log('ok: Kerberos rejects a non-DC domain controller and non-Worker workers');

  // Domain, NetBIOS, DSRM password and backend URL come from the creation-time setup.
  r = await fetch(`${base}/projects/p1/kerberos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dcVm: 'dc01', workers: ['w1'] }) });
  body = await r.json();
  assert.strictEqual(r.status, 201, JSON.stringify(body)); assert(!('dsrm' in body));
  assert(body.endpoints.config.endsWith('/api/kerberos/config?project=p1'));
  console.log('ok: Kerberos prepared from saved setup, endpoints =', body.endpoints.config, '|', body.endpoints.ready);
  const tok = kerberos.tokenFor('p1');

  assert.strictEqual((await fetch(`${base}/kerberos/config?project=p1`)).status, 401);
  assert.strictEqual((await fetch(`${base}/kerberos/config?project=p1`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.strictEqual((await fetch(`${base}/kerberos/config?project=nope`, { headers: { Authorization: `Bearer ${tok}` } })).status, 401);
  const cfg = await (await fetch(`${base}/kerberos/config?project=p1`, { headers: { Authorization: `Bearer ${tok}` } })).json();
  assert(cfg.domain_fqdn === 'corp.example.com' && cfg.netbios_name === 'CORP' && cfg.dsrm_password === 'Passw0rd!Passw0rd');
  assert(cfg.workers[0].ip === '127.0.0.1' && cfg.workers[0].os === 'linux' && cfg.workers[0].destination === '/opt/kubeforge/kerberos/config/worker-config.enc');
  assert(Buffer.from(cfg.config_package, 'base64').subarray(0, 8).toString() === 'Salted__');
  console.log('ok: DC config endpoint: token enforced, shape matches kerberos-dc-setup.ps1 (domain_fqdn, netbios_name, workers[], config_package)');

  // DC "copies" the package to the worker, then signals ready
  execSync(`mkdir -p /opt/kubeforge/kerberos/config && printf '%s' '${cfg.config_package}' | base64 -d > /opt/kubeforge/kerberos/config/worker-config.enc`);
  r = await fetch(`${base}/kerberos/worker-ready?project=p1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify({ 'dc info file transfer host': '127.0.0.1' }) });
  assert.strictEqual(r.status, 202);
  assert.strictEqual((await fetch(`${base}/kerberos/worker-ready?project=p1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify({ 'dc info file transfer host': '6.6.6.6' }) })).status, 404);
  let state = '';
  for (let i = 0; i < 30 && state !== 'completed'; i++) {
    await sleep(500);
    const row = await (await fetch(`${base}/projects/p1/vms/w1/installations`)).json();
    state = (row.installations.find((x) => x.software === 'kerberos') || {}).meta?.state || '';
  }
  assert.strictEqual(state, 'completed');
  // The DC-triggered run saved a real detail record, not just a state patch.
  const wdSaved = await (await fetch(`${base}/projects/p1/vms/w1/installations/kerberos`)).json();
  assert(wdSaved.status && wdSaved.history.some((h) => h.type === 'completed'), JSON.stringify(wdSaved));
  console.log('ok: worker run saved the detail record in the snapshot');
  // reveal=1 is the explicit live read; ordinary details stay on the saved snapshot.
  const wd = await (await fetch(`${base}/projects/p1/vms/w1/installations/kerberos?reveal=1`)).json();
  assert(wd.status && wd.status.status === 'READY_FOR_BACKEND_EXECUTION' && wd.history.some((h) => h.type === 'completed'));
  console.log('ok: worker-ready signal -> backend connected to the worker VM and ran the worker script (state=completed, status.json read back)');

  // External manual cases are confirmed through a route, never by running a
  // browser-supplied command. The confirmation must clear the saved prompt.
  const externalPrompt = {
    id: 'insufficient-cpu', title: 'External change required', matchedId: 'insufficient-cpu',
    reason: 'Resize the VM to meet the minimum vCPU requirement', inspection: ['ip route 2>/dev/null || true'],
    commands: [], external: true, destructive: false,
  };
  await withVm(project2.vms[0], async (r) => store.writeMeta(r, 'docker', {
    software: 'docker', label: 'Docker', os: 'linux', state: 'failed',
    manualPrompt: externalPrompt, portPrompt: null, pendingFix: null, accounts: [], ports: [],
  }));
  const ackUrl = `${base}/projects/p2/vms/a/installations/docker/ack-manual`;
  const notConfirmed = await fetch(ackUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: false }) });
  assert.strictEqual(notConfirmed.status, 400);
  const acked = await fetch(ackUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmed: true }) });
  const ackText = await acked.text();
  assert.strictEqual(acked.status, 200, ackText);
  const ackedMeta = JSON.parse(ackText);
  assert.strictEqual(ackedMeta.state, 'prepared');
  assert.strictEqual(ackedMeta.manualPrompt, null);
  const savedRow = await (await fetch(`${base}/projects/p2/vms/a/installations`)).json();
  const savedDocker = savedRow.installations.find((i) => i.software === 'docker');
  assert.strictEqual(savedDocker.meta.state, 'prepared');
  assert.strictEqual(savedDocker.meta.manualPrompt, null);
  console.log('ok: ack-manual requires explicit confirmation and clears the saved external prompt');

  // SSE route end-to-end on a fixture-free path: re-run docker's route must stream and end with exactly one terminal event
  const ev = await sse(`${base}/projects/p1/vms/w1/installations/kerberos/run`);
  assert(ev.filter((e) => e.type === 'done' || e.type === 'error').length === 1 && ev.at(-1).type === 'done');
  console.log('ok: SSE run route streams and ends with a single done event');

  execSync('rm -rf /opt/kubeforge/docker /opt/kubeforge/kerberos');
  ssh.close(); web.close();
  console.log('\nROUTE TESTS PASSED'); process.exit(0);
})().catch((e) => { console.error('\nROUTE TEST FAILED:', e); process.exit(1); });
