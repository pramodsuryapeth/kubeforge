/**
 * HTTP-level test for project creation and the three-dot host/project edit routes.
 * Run: node test/e2e-projects.cts
 */
process.env.CREDENTIAL_ENCRYPTION_KEY = require('crypto').randomBytes(32).toString('hex');

const assert = require('assert');
const express = require('express');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');
const { derivePassphrase, decrypt } = require('../src/install/crypto.ts');

const stub = (rel, exports) => {
  let p;
  try { p = require.resolve(rel); } catch { p = require.resolve(`${rel}.ts`); }
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  // ESM `.ts` modules require node:test module mocking; require.cache cannot replace them.
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
};
const userId = 'a'.repeat(24); // matches the 24-hex prefix stripped from credential refs in JSON
stub('../src/services/cryptoVault', {
  internalRef: (id, ref) => `${id}:${ref}`,
  credentialExists: async () => true,
});

const projects = {};
let seq = 0;
class FakeProject {
  constructor(data) {
    Object.assign(this, data);
    this.id = String(++seq);
    this._id = this.id;
  }
  markModified() {}
  async save() { projects[this.id] = this; return this; }
  toJSON() {
    const ret = { ...this };
    if (ret.kerberos) { const { dsrm, ...rest } = ret.kerberos; ret.kerberos = rest; } // eslint-disable-line no-unused-vars
    if (ret.kerberosSetup) {
      const { dsrm, ...rest } = ret.kerberosSetup; // eslint-disable-line no-unused-vars
      ret.kerberosSetup = { ...rest, dsrmSaved: Boolean(dsrm) };
    }
    ret.vms = (ret.vms || []).map((v) => ({ ...v, credentialRef: String(v.credentialRef).replace(/^[a-f0-9]{24}:/, '') }));
    delete ret.owner; delete ret._id; delete ret.save; delete ret.markModified; delete ret.toJSON;
    return ret;
  }
}
stub('../src/models/Project', {
  findOne: async (q) => {
    const p = projects[String(q._id)];
    return p && String(p.owner) === String(q.owner) ? p : null;
  },
  find: async () => Object.values(projects),
  create: async (data) => { const doc = new FakeProject(data); projects[doc.id] = doc; return doc; },
  deleteOne: async (q) => { delete projects[String(q._id)]; },
});

const router = require('../src/routes/projects.ts').default;
const app = express();
app.use(express.json());
app.use('/api', (req, res, next) => { req.user = { id: userId }; next(); });
app.use('/api/projects', router);
app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message, details: err.details })); // eslint-disable-line no-unused-vars

async function call(path, method = 'GET', body) {
  const res = await fetch(`http://127.0.0.1:${port}/api/projects${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, data: text ? JSON.parse(text) : null };
}

let port;
const hosts = () => [
  { name: 'dc01', ip: '10.0.0.11', credentialRef: 'win-cred', os: 'windows', role: 'DC' },
  { name: 'w1', ip: '10.0.0.12', credentialRef: 'ssh-cred', os: 'linux', role: 'Worker' },
];
const kerberosSetup = {
  domain_fqdn: 'corp.example.com', netbios_name: 'CORP',
  dsrm_password: 'Passw0rd!Passw0rd', backend_url: 'http://10.0.0.5:5000',
};

(async () => {
  const web = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  port = web.address().port;

  // Kerberos project: AI dropdown + host roles + creation-time setup are all persisted.
  let r = await call('/', 'POST', { type: 'kerberos', name: 'Corp AD', aiModel: 'KubeForge AI', vms: hosts(), kerberosSetup });
  assert.strictEqual(r.status, 201, JSON.stringify(r.data));
  const id = r.data.id;
  assert.strictEqual(r.data.aiModel, 'KubeForge AI');
  assert.deepStrictEqual(r.data.vms.map((v) => [v.name, v.role, v.os]), [['dc01', 'DC', 'windows'], ['w1', 'Worker', 'linux']]);
  assert.strictEqual(r.data.kerberosSetup.domain_fqdn, 'corp.example.com');
  assert.strictEqual(r.data.kerberosSetup.dsrmSaved, true);
  assert(!('dsrm' in r.data.kerberosSetup), 'encrypted DSRM must not be sent to the browser');
  const dsrm = decrypt(Buffer.from(projects[id].kerberosSetup.dsrm, 'base64'), derivePassphrase(`kerberos-dsrm:${id}`));
  assert.strictEqual(dsrm, kerberosSetup.dsrm_password);
  console.log('ok: Kerberos project stores the AI choice, DC/Worker roles and an encrypted DSRM password');

  r = await call(`/${id}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.kerberosSetup.dsrmSaved, true);
  console.log('ok: project JSON exposes setup metadata but never the DSRM ciphertext');

  // Three-dot "Update host" and "Delete host" on a Kerberos project.
  // The saved Check Connection snapshot must follow the host, and disappear with it.
  projects[id].hostStatus = {
    dc01: { vm: 'dc01', ip: '10.0.0.11', reachable: true, installations: [], details: {} },
    w1: { vm: 'w1', ip: '10.0.0.12', reachable: true, installations: [], details: {} },
  };
  r = await call(`/${id}/vms/w1`, 'PUT', { name: 'worker-02', ip: '10.0.0.13', role: 'Worker', credentialRef: 'ssh-cred' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert(r.data.vms.some((v) => v.name === 'worker-02' && v.ip === '10.0.0.13'));
  assert(projects[id].hostStatus['worker-02'], 'renamed host keeps its saved snapshot');
  assert(!projects[id].hostStatus.w1, 'old snapshot key is removed');
  r = await call(`/${id}/vms/worker-02`, 'DELETE');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.data.vms.map((v) => v.name), ['dc01']);
  assert(!projects[id].hostStatus['worker-02'], 'deleted host snapshot is removed');
  console.log('ok: host update and delete work and keep the saved snapshot in sync');

  // Three-dot "Edit project" and "Delete project" paths.
  r = await call(`/${id}`, 'PATCH', { name: 'Corp AD updated', description: 'Primary domain', aiModel: 'KubeForge AI' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.data.name, 'Corp AD updated');
  assert.strictEqual(r.data.description, 'Primary domain');
  console.log('ok: project update endpoint accepts the edit modal payload');

  // Creation validation still rejects bad Kerberos details and wrong host roles.
  r = await call('/', 'POST', {
    type: 'kerberos', name: 'Bad AD', vms: hosts(),
    kerberosSetup: { ...kerberosSetup, dsrm_password: 'short' },
  });
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => d.includes('at least 8 characters')));
  r = await call('/', 'POST', {
    type: 'kerberos', name: 'Bad role', kerberosSetup,
    vms: [{ ...hosts()[0], role: 'Control Plane' }],
  });
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => d.includes('role must be one of Worker, DC')));
  console.log('ok: invalid Kerberos setup and host roles are rejected');

  // Kubernetes nodes are editable through the same menu, but cannot lose their last control plane.
  const k8s = {
    type: 'kubernetes', name: 'Cluster', aiModel: 'KubeForge AI',
    kubernetesVersion: 'v1.34.1', provisioningMethod: 'RKE2', cni: 'Calico',
    podCidr: '10.244.0.0/16', serviceCidr: '10.96.0.0/12',
    vms: [
      { name: 'cp', ip: '10.0.1.1', credentialRef: 'ssh-cred', role: 'Control Plane' },
      { name: 'worker', ip: '10.0.1.2', credentialRef: 'ssh-cred', role: 'Worker' },
    ],
  };
  r = await call('/', 'POST', k8s);
  assert.strictEqual(r.status, 201, JSON.stringify(r.data));
  const k8sId = r.data.id;
  r = await call(`/${k8sId}/vms/cp`, 'PUT', { role: 'Worker' });
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => d.includes('Control Plane')));
  r = await call(`/${k8sId}/vms/worker`, 'PUT', { name: 'worker-2', ip: '10.0.1.3', role: 'Worker' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  r = await call(`/${k8sId}/vms/worker-2`, 'DELETE');
  assert.strictEqual(r.status, 200);
  r = await call(`/${k8sId}/vms/cp`, 'DELETE');
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => d.includes('Control Plane')));
  console.log('ok: Kubernetes host edit/delete works and keeps a control plane');

  // Editing the distribution/CNI rebuilds desired state instead of keeping a
  // stale repair plan from the old method.
  // Kubespray is retired: a project cannot be switched to it.
  r = await call(`/${k8sId}`, 'PATCH', { provisioningMethod: 'Kubespray', cni: 'Weave' });
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => /no longer offered/.test(d)));
  r = await call(`/${k8sId}`, 'PATCH', { provisioningMethod: 'kubeadm', cni: 'Weave' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.data));
  assert.strictEqual(r.data.provisioningMethod, 'kubeadm');
  assert.strictEqual(r.data.cni, 'Weave');
  assert.strictEqual(r.data.status, 'Draft');
  assert.match(r.data.desiredState.signature, /kubeadm/);
  r = await call(`/${k8sId}`, 'PATCH', { cni: 'NotACNI' });
  assert.strictEqual(r.status, 400);
  assert(r.data.details.some((d) => /CNI must be/.test(d)));
  console.log('ok: editing method/CNI rebuilds desiredState and rejects unsupported CNIs');

  web.close();
  console.log('\nPROJECT ROUTE TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('\nPROJECT ROUTE TEST FAILED:', e); process.exit(1); });
