/**
 * Kerberos flow (the DC drives it, the backend reacts):
 *   1. start():     upload the worker script to every worker VM (so it is "already installed"), remember the session
 *   2. runDc():     upload + run kerberos-dc-setup.ps1 on the Windows DC over WinRM (as a SYSTEM scheduled task); the script
 *                     - GETs  /api/kerberos/config?project=<id>        (Bearer token) -> domain info + encrypted package + worker list
 *                     - promotes a forest if needed (reboot, then run again)
 *                     - copies worker-config.enc to each worker
 *                     - POSTs /api/kerberos/worker-ready?project=<id>  {"dc info file transfer host": "<worker ip>"}
 *   3. workerReady(): the backend finds that worker by IP, connects to it, and runs the worker script (with the same AI fix loop)
 * The only thing kept in MongoDB is the small session record on the project (project.kerberos); everything about
 * each worker is on the worker VM under /opt/kubeforge/kerberos/.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { derivePassphrase, encrypt } = require('./crypto');
const { withVm } = require('./remote');
const { getCredential } = require('../services/cryptoVault');
const installer = require('./installer');
const hostStatus = require('./hostStatus');
const drivers = require('./drivers');
const catalog = require('./catalog');

const WORKER_DEST = '/opt/kubeforge/kerberos/config/worker-config.enc';

const tokenFor = (projectId) => derivePassphrase(`kerberos-token:${projectId}`);
function tokenOk(projectId, presented) {
  const a = Buffer.from(tokenFor(projectId));
  const b = Buffer.from(String(presented || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const bearer = (req) => (/^Bearer\s+(.+)$/i.exec(req.get('authorization') || '') || [])[1];

function urls(session, projectId) {
  const base = session.baseUrl.replace(/\/+$/, '');
  return {
    config: `${base}/api/kerberos/config?project=${projectId}`,
    ready: `${base}/api/kerberos/worker-ready?project=${projectId}`,
  };
}

async function start(project, input, baseUrl) {
  const errors = [];
  const setup = project.kerberosSetup || {};
  const dcVm = (project.vms || []).find((v) => v.name === input.dcVm);
  if (!dcVm) errors.push('Choose the domain controller VM');
  const workers = (input.workers || []).map((n) => (project.vms || []).find((v) => v.name === n)).filter(Boolean);
  if (workers.length === 0) errors.push('Choose at least one worker VM');
  if (dcVm && workers.some((w) => w.name === dcVm.name)) errors.push('The domain controller cannot also be a worker');

  // Hosts added to a Kerberos project carry the DC/Worker role chosen in the host form. Older projects
  // (all hosts had role "Host") keep working via the OS-based fallback in the wizard.
  const hasHostRoles = (project.vms || []).some((v) => v.role === 'DC' || v.role === 'Worker');
  if (hasHostRoles && dcVm && dcVm.role !== 'DC') errors.push(`${dcVm.name} must have the DC role to be the domain controller`);
  if (hasHostRoles && workers.some((w) => w.role !== 'Worker')) errors.push('Every worker must have the Worker role');
  if (workers.some((w) => w.os === 'windows')) errors.push('Kerberos workers must be Linux hosts');

  // Domain details and the DSRM password can come from the New Project form instead of being retyped here.
  let values = null;
  try {
    values = catalog.normalize('kerberos', {
      domain_fqdn: input.domain_fqdn || setup.domain_fqdn,
      netbios_name: input.netbios_name || setup.netbios_name,
    });
  } catch (e) { errors.push(...(e.details || [e.message])); }
  let dsrm = input.dsrm_password;
  if (!dsrm && setup.dsrm) {
    const { decrypt } = require('./crypto');
    dsrm = decrypt(Buffer.from(setup.dsrm, 'base64'), derivePassphrase(`kerberos-dsrm:${project.id}`));
  }
  if (!dsrm || String(dsrm).length < 8) errors.push('Directory Services Restore Mode password must be at least 8 characters');
  const effectiveBaseUrl = baseUrl || setup.baseUrl;
  if (!effectiveBaseUrl) errors.push('Backend public URL is unknown: set PUBLIC_BASE_URL in backend/.env so the DC can reach it');
  if (errors.length) { const e = new Error('Kerberos settings failed validation'); e.status = 400; e.details = errors; throw e; }

  const workerRecords = [];
  for (const w of workers) {
    const cred = await getCredential(w.credentialRef);
    if (!cred) { const e = new Error(`No credential for worker "${w.name}"`); e.status = 400; throw e; }
    await installer.prepare(project, w.name, 'kerberos', values); // uploads the worker script + kf-run.sh, meta.state = prepared
    workerRecords.push({ name: w.name, ip: w.ip, username: cred.username, ssh_port: w.port || 22, os: 'linux' });
  }
  project.kerberos = {
    dcVm: dcVm.name,
    workers: workerRecords,
    domain_fqdn: values.domain_fqdn,
    netbios_name: values.netbios_name,
    dsrm: encrypt(dsrm, derivePassphrase(`kerberos-dsrm:${project.id}`)).toString('base64'),
    baseUrl: effectiveBaseUrl,
    createdAt: new Date().toISOString(),
    dc: { state: 'prepared', message: 'Worker scripts uploaded; run the domain controller script', at: new Date().toISOString() },
  };
  project.markModified('kerberos');
  await project.save();
  return publicSession(project);
}

function publicSession(project) {
  const k = project.kerberos;
  if (!k) return null;
  const { dsrm, ...rest } = k; // eslint-disable-line no-unused-vars
  return { ...rest, endpoints: urls(k, project.id) };
}

/** What the DC script GETs. Shape is dictated by kerberos-dc-setup.ps1. */
function configResponse(project) {
  const k = project.kerberos;
  const { decrypt } = require('./crypto');
  const dsrm = decrypt(Buffer.from(k.dsrm, 'base64'), derivePassphrase(`kerberos-dsrm:${project.id}`));
  const dcCred = k.dc && k.dc.ip;
  const pkg = encrypt(JSON.stringify({ domain_fqdn: k.domain_fqdn, netbios_name: k.netbios_name, dc_ip: dcCred || null, issued_at: new Date().toISOString() }), derivePassphrase(`kerberos-package:${project.id}`));
  return {
    domain_fqdn: k.domain_fqdn,
    netbios_name: k.netbios_name,
    dsrm_password: dsrm,
    workers: k.workers.map((w) => ({ ip: w.ip, os: 'linux', username: w.username, ssh_port: w.ssh_port, destination: WORKER_DEST })),
    config_package: pkg.toString('base64'),
  };
}

async function setDc(project, state, message, extra = {}) {
  project.kerberos.dc = { ...(project.kerberos.dc || {}), state, message, at: new Date().toISOString(), ...extra };
  project.markModified('kerberos');
  await project.save();
}

async function runDc(project, emit) {
  const k = project.kerberos;
  if (!k) { const e = new Error('Start the Kerberos setup first'); e.status = 409; throw e; }
  const dcVm = installer.findVm(project, k.dcVm);
  if (dcVm.os !== 'windows') { const e = new Error('The domain controller must be a Windows VM (set OS = Windows on the VM)'); e.status = 400; throw e; }
  const win = drivers.windows;
  const entry = catalog.resolve('kerberos-dc', 'windows');
  const id = 'kerberos-dc';
  const u = urls(k, project.id);
  // the token goes in as an environment variable ('@env:' below), never on the command line
  const built = { winArgs: ['-BackendConfigEndpoint', u.config, '-BackendReadyEndpoint', u.ready, '-ApiToken', '@env:KF_DC_TOKEN', '-StateRoot', win.root(id)] };
  const script = fs.readFileSync(path.join(win.scriptDir(), entry.script), 'utf8');

  await setDc(project, 'running', 'Domain controller script is running', { ip: dcVm.ip });
  emit({ type: 'status', state: 'running', message: `Running the DC script on ${dcVm.name} over WinRM` });

  return win.withRemote(dcVm, async (r) => {
    await win.ensureDirs(r, id);
    await win.putFile(r, id, `script/${entry.script}`, script);
    await win.putFile(r, id, win.runnerName, win.runner(id, entry, built));
    emit({ type: 'step', message: 'DC script uploaded' });

    let outcome;
    try {
      outcome = await win.execute(r, dcVm, id, entry, built, 'unused', emit, (l) => String(l).split(tokenFor(project.id)).join('****'), { KF_DC_TOKEN: tokenFor(project.id) });
    } catch (err) {
      // promotion to a domain controller reboots the machine mid-run; the status file written before that says so
      const msg = 'The DC stopped responding (usually the reboot after promotion). Wait for it to come back, then run the DC script again.';
      await setDc(project, 'waiting_for_reboot', msg);
      emit({ type: 'status', state: 'waiting_for_reboot', message: msg });
      return { state: 'waiting_for_reboot', message: msg, detail: err.message, status: {} };
    }

    const raw = await win.getFile(r, id, 'status/dc-setup-status.json');
    let status = {};
    try { status = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')); } catch { /* script wrote no status file */ }
    const state = String(status.status || (outcome.code === 0 ? 'COMPLETED' : 'FAILED')).toLowerCase();
    const message = status.message || (outcome.code === 0 ? 'DC script finished' : `DC script exited with code ${outcome.code}`);
    await setDc(project, state, message);
    emit({ type: 'status', state, message });
    if (state === 'waiting_for_reboot') emit({ type: 'step', message: 'The DC is rebooting to finish promotion. Wait for it to come back, then run the DC script again.' });
    // The harness needs the real error text, not just the friendly status.
    // Tokens are masked exactly as they are in streamed logs.
    const redact = (text) => String(text || '').split(tokenFor(project.id)).join('****');
    const detail = redact([
      ...(outcome.tail || []),
      status.message || '',
      `dc-setup-status.json: ${JSON.stringify(status)}`,
    ].filter(Boolean).join('\n'));
    return { state, message, detail, status };
  });
}

/** DC says it copied the package to `ip`; run the worker script there, in the background. */
function workerReady(project, ip) {
  const k = project.kerberos;
  const w = k && k.workers.find((x) => x.ip === ip);
  if (!w) { const e = new Error(`${ip} is not a worker of this Kerberos setup`); e.status = 404; throw e; }
  setImmediate(() => {
    installer.run(project, w.name, 'kerberos', () => {})
      .then(async (result) => {
        // The DC triggered this run; save its outcome and the fresh detail record in the
        // same project-scoped snapshot the UI reads.
        let details = null;
        try { details = await installer.details(project, w.name, 'kerberos'); } catch { /* keep the state */ }
        await hostStatus.update(project, w.name, 'kerberos', {
          meta: {
            state: result.state,
            lastError: result.state === 'completed' ? null : result.message,
            ...(result.state === 'completed' ? { completedAt: new Date().toISOString() } : {}),
          },
          details,
        });
        await project.save();
      })
      .catch((err) => console.error(`Kerberos worker ${w.name} run failed: ${err.message}`)); // eslint-disable-line no-console
  });
  return { accepted: true, worker: w.name };
}

module.exports = { start, runDc, configResponse, workerReady, publicSession, tokenOk, bearer, tokenFor, urls };
