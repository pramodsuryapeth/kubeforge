/**
 * Unit-level test for the Kerberos three-step orchestration (no Windows box or real SSH needed).
 * Run: node test/e2e-kerberos-steps.cts
 */
const assert = require('assert');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');

const stub = (rel, exports) => {
  let p;
  try { p = require.resolve(rel); } catch { p = require.resolve(`${rel}.ts`); }
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  // ESM `.ts` modules require node:test module mocking; require.cache cannot replace them.
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
};

stub('../src/install/kerberos.ts', {
  async start(project, input) {
    project.kerberos = {
      dcVm: input.dcVm,
      workers: input.workers.map((name) => ({ name, state: 'prepared' })),
      domain_fqdn: input.domain_fqdn,
      netbios_name: input.netbios_name,
      baseUrl: input.backend_url,
    };
    project.markModified('kerberos');
    await project.save();
    return { ...project.kerberos };
  },
  async runDc(project, emit) {
    emit({ type: 'status', state: 'running' });
    return { state: 'completed', message: 'DC script completed' };
  },
});
stub('../src/install/installer.ts', {
  async overview() { return [{ software: 'kerberos', meta: { state: 'completed' } }]; },
});

const { runSetup, chooseHosts } = require('../src/services/kerberosSetupOrchestrator.ts');

const makeProject = (discovery) => ({
  id: 'p1', type: 'kerberos', status: 'Draft',
  vms: [
    { name: 'dc01', ip: '10.0.0.1', port: 5986, os: 'windows', role: 'DC', credentialRef: 'win' },
    { name: 'w1', ip: '10.0.0.2', port: 22, os: 'linux', role: 'Worker', credentialRef: 'ssh' },
  ],
  discovery,
  kerberosSetup: { domain_fqdn: 'corp.example.com', netbios_name: 'CORP', baseUrl: 'http://10.0.0.5:5000' },
  kerberos: null,
  markModified() {},
  async save() {},
});

(async () => {
  const project = makeProject({ dc01: { connection: 'Connected' }, w1: { connection: 'Connected' } });
  assert.strictEqual(chooseHosts(project).dc.name, 'dc01');
  assert.deepStrictEqual(chooseHosts(project).workers.map((w) => w.name), ['w1']);

  const events = [];
  const result = await runSetup(project, (e) => events.push(e));
  assert.strictEqual(result.state, 'Ready');
  assert.strictEqual(project.status, 'Ready');
  assert(events.some((e) => e.type === 'status' && e.status === 'Setting Up'));
  assert(events.some((e) => e.type === 'status' && e.status === 'Ready'));
  assert(events.some((e) => e.type === 'log' && e.entry.output.includes('Workers: w1=completed')));
  assert(project.kerberos.workers[0].state === 'completed');
  console.log('ok: Start Setup prepares the DC/workers, runs the DC script and reaches Ready');

  await assert.rejects(() => runSetup(makeProject({}), () => {}), /Run Discover/);
  await assert.rejects(
    () => runSetup(makeProject({ dc01: { connection: 'Failed' }, w1: { connection: 'Connected' } }), () => {}),
    /Discovery failed for dc01/,
  );
  console.log('ok: Start Setup refuses unchecked or unreachable hosts');

  console.log('\nKERBEROS STEP TESTS PASSED');
  process.exit(0);
})().catch((e) => { console.error('\nKERBEROS STEP TEST FAILED:', e); process.exit(1); });
