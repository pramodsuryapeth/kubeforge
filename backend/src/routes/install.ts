import express from 'express';
import mod_23 from '../services/projectAccess.ts';
import { hasRole } from '../middleware/auth.ts';
import catalog from '../install/catalog.ts';
import installer from '../install/installer.ts';
import kerberos from '../install/kerberos.ts';
import hostStatus from '../install/hostStatus.ts';
import rebootWaiter from '../services/rebootWaiter.ts';
const { findOwned, verifyProjectTenant } = mod_23;
const router = express.Router();

/* ---------- SSE (same contract as pipeline.js: one `done` or `error` event, then close) ---------- */
function sseStart(res: any) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
}
const sseSend = (res: any, payload: any) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`); };

async function loadProject(req: any, res: any) {
  const project = await findOwned(req.params.id, req.user.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return null; }
  if (typeof verifyProjectTenant === 'function' && !(await verifyProjectTenant(req, project))) { res.status(404).json({ error: 'Project not found' }); return null; }
  return project;
}

/** handler(project, req, emit) -> result. */
const stream = (handler: any) => async (req: any, res: any, next: any) => {
  let project;
  try { project = await loadProject(req, res); } catch (err) { return next(err); }
  if (!project) return undefined;
  sseStart(res);
  const emit = (p: any) => sseSend(res, p);
  const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keep-alive\n\n'); }, 20000);
  try {
    const result = await handler(project, req, emit);
    emit({ type: 'done', result });
  } catch (err) {
    emit({ type: 'error', message: err.message, details: err.details });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
  return undefined;
};

const wrap = (fn: any) => async (req: any, res: any, next: any) => {
  try {
    const project = await loadProject(req, res);
    if (!project) return;
    await fn(project, req, res);
  } catch (err) { next(err); }
};

/** A host can be shared by projects of different kinds; never expose software installs outside a software project. */
function softwareAllowed(project: any, id: any) {
  const allowed = catalog.visibleIds(project.type);
  return !allowed || allowed.includes(id);
}
const softwareError = (project: any, id: any) => {
  const e = new Error(`"${id}" is not available in a ${project.type} project`); e.status = 400; return e;
};
/** One short live read after an action, so the snapshot has the real detail record the UI renders. */
async function freshDetails(project: any, vm: any, software: any) {
  try { return await installer.details(project, vm, software); } catch { return null; }
}

/** Reflect an action in the saved snapshot without making the UI reconnect to the host. */
function rememberResult(project: any, vm: any, software: any, result: any, details = null) {
  const patch: Record<string, unknown> = { state: result.state, lastError: ['completed', 'uninstalled'].includes(result.state) ? null : result.message };
  // Carry terminal decisions into the saved snapshot so the drawer can offer
  // the port prompt or retry button immediately, without opening another host
  // session. Clear them when the new state no longer needs them.
  patch.portPrompt = result.portPrompt || null;
  patch.manualPrompt = result.manualPrompt || null;
  patch.manualAction = result.manualAction || null;
  patch.alreadyInstalled = result.alreadyInstalled === true;
  patch.portDecision = result.portDecision || null;
  // The VM is the source of truth for a pending fix; only clear it when the
  // new state can no longer need approval.
  if (result.state !== 'awaiting_approval') patch.pendingFix = null;
  if (result.state === 'completed') { patch.completedAt = new Date().toISOString(); patch.uninstallFailed = false; }
  return hostStatus.update(project, vm, software, { meta: patch, details });
}

/* ---------- catalog ---------- */
router.get('/install/catalog', (req, res) => {
  res.json({ software: catalog.publicCatalog(), publicBaseUrl: process.env.PUBLIC_BASE_URL || '' });
});

/* ---------- per project ---------- */
// Host status is read from the project's Check Connection snapshot; opening a page never contacts a machine.
router.get('/projects/:id/installations', wrap(async (project: any, req: any, res: any) => {
  const only = req.query.vms ? String(req.query.vms).split(',') : null;
  const rows = hostStatus.rows(project);
  res.json(only ? rows.filter((r: any) => only.includes(r.vm)) : rows);
}));

router.get('/projects/:id/vms/:vm/installations', wrap(async (project: any, req: any, res: any) => {
  const row = hostStatus.row(project, req.params.vm);
  if (!row) return res.status(404).json({ error: 'Host not found' });
  return res.json(row);
}));

router.get('/projects/:id/vms/:vm/installations/:software', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  // Saved data is enough for the UI. A legacy snapshot may have the installation card but no detail
  // record; read it once and heal the snapshot instead of leaving the drawer loading forever.
  let info;
  if (req.query.reveal === '1') {
    // SECURITY: reveal=1 returns generated account passwords; restrict to
    // authorized roles. Viewers cannot reveal credentials. Backend re-checks;
    // frontend hiding isn't sufficient. (Requirement: viewer cannot reveal.)
    if (!hasRole(req.user, ['operator', 'approver', 'reviewer', 'admin'])) { res.status(403).json({ error: 'Requires operator, approver, reviewer or admin to reveal credentials' }); return undefined; }
    info = await installer.details(project, req.params.vm, req.params.software, { reveal: true });
  } else {
    info = hostStatus.details(project, req.params.vm, req.params.software);
    if (!info) {
      try {
        info = await installer.details(project, req.params.vm, req.params.software);
        if (info) { hostStatus.update(project, req.params.vm, req.params.software, { details: info }); await project.save(); }
      } catch { info = null; }
    }
  }
  if (!info) return res.status(404).json({ error: 'No saved host data for this software. Run Check Connection first.' });
  return res.json(info);
}));

// Validate the form, build the config, upload script + encrypted config to /opt/kubeforge/<software>/ on the VM.
router.post('/projects/:id/vms/:vm/installations/:software', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  const meta = await installer.prepare(project, req.params.vm, req.params.software, req.body.values || {});
  const details = await freshDetails(project, req.params.vm, req.params.software);
  await hostStatus.update(project, req.params.vm, req.params.software, { meta, details });
  await project.save();
  res.status(201).json(meta);
}));

// Push the backend's current script (and generated runner) to a prepared VM
// without changing settings, ports or installation state. Used after a
// KubeForge update so the host stops holding an older installer copy.
router.post('/projects/:id/vms/:vm/installations/:software/sync-script', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  const result = await installer.syncScript(project, req.params.vm, req.params.software);
  const details = await freshDetails(project, req.params.vm, req.params.software);
  await hostStatus.update(project, req.params.vm, req.params.software, {
    meta: { scriptSha256: result.scriptSha256, scriptOutdated: false },
    details,
  });
  await project.save();
  return res.json(result);
}));

// The install failed on a port conflict and KubeForge asked the user for a new
// port. Patch only those values on the VM; the caller then starts the normal run.
router.post('/projects/:id/vms/:vm/installations/:software/retry-port', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  const meta = await installer.retryPorts(project, req.params.vm, req.params.software, req.body.ports || {});
  const details = await freshDetails(project, req.params.vm, req.params.software);
  await hostStatus.update(project, req.params.vm, req.params.software, { meta, details });
  await project.save();
  res.json(meta);
}));

// The user chose to keep the configured port. KubeForge re-inspects the exact
// holder, stops it only after explicit confirmation, then the caller re-runs.
router.post('/projects/:id/vms/:vm/installations/:software/clear-port', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  const meta = await installer.clearPort(project, req.params.vm, req.params.software, req.body.holders || [], { confirmed: req.body.confirmed === true });
  const details = await freshDetails(project, req.params.vm, req.params.software);
  await hostStatus.update(project, req.params.vm, req.params.software, { meta, details });
  await project.save();
  res.json(meta);
}));

// An external change (VM size, Vault credential, CIDR, firewall) was completed
// outside this host session. KubeForge only records the confirmation; the
// caller re-runs the normal verification flow. No client shell command is run.
router.post('/projects/:id/vms/:vm/installations/:software/ack-manual', wrap(async (project: any, req: any, res: any) => {
  if (!softwareAllowed(project, req.params.software)) { res.status(400).json({ error: softwareError(project, req.params.software).message }); return undefined; }
  const meta = await installer.acknowledgeManual(project, req.params.vm, req.params.software, { confirmed: req.body.confirmed === true });
  const details = await freshDetails(project, req.params.vm, req.params.software);
  await hostStatus.update(project, req.params.vm, req.params.software, { meta, details });
  await project.save();
  res.json(meta);
}));

router.get('/projects/:id/vms/:vm/installations/:software/run', stream(async (project: any, req: any, emit: any) => {
  if (!softwareAllowed(project, req.params.software)) throw softwareError(project, req.params.software);
  const result = await installer.run(project, req.params.vm, req.params.software, emit, { restart: req.query.restart === '1' });
  await rememberResult(project, req.params.vm, req.params.software, result, await freshDetails(project, req.params.vm, req.params.software));
  await project.save();
  return result;
}));

router.get('/projects/:id/vms/:vm/installations/:software/approve', stream(async (project: any, req: any, emit: any) => {
  if (!softwareAllowed(project, req.params.software)) throw softwareError(project, req.params.software);
  const result = await installer.run(project, req.params.vm, req.params.software, emit, { approve: true });
  await rememberResult(project, req.params.vm, req.params.software, result, await freshDetails(project, req.params.vm, req.params.software));
  await project.save();
  return result;
}));

// Only offered when that exact software has a completed installation on this host (checked in installer.uninstall).
router.get('/projects/:id/vms/:vm/installations/:software/uninstall', stream(async (project: any, req: any, emit: any) => {
  if (!softwareAllowed(project, req.params.software)) throw softwareError(project, req.params.software);
  const result = await installer.uninstall(project, req.params.vm, req.params.software, emit, { purgeData: req.query.purgeData === '1' });
  if (result.state === 'uninstalled') {
    await hostStatus.update(project, req.params.vm, req.params.software, { remove: true });
  } else {
    // The uninstall failed, so the software is still installed. Do not flip the card to
    // "failed" (which hid the Uninstall button): keep it completed and mark the retry,
    // so the user can fix the host problem and press "Retry uninstall".
    await hostStatus.update(project, req.params.vm, req.params.software, {
      meta: { state: 'completed', uninstallFailed: true, lastError: result.message },
      details: await freshDetails(project, req.params.vm, req.params.software),
    });
  }
  await project.save();
  return result;
}));

/* ---------- Kerberos ---------- */
router.post('/projects/:id/kerberos', wrap(async (project: any, req: any, res: any) => {
  const baseUrl = req.body.backend_url || process.env.PUBLIC_BASE_URL || '';
  const session = await kerberos.start(project, { ...req.body, workers: req.body.workers || [] }, baseUrl);
  res.status(201).json(session);
}));

router.get('/projects/:id/kerberos', wrap(async (project: any, req: any, res: any) => {
  res.json(kerberos.publicSession(project));
}));

router.get('/projects/:id/kerberos/run', stream(async (project: any, req: any, emit: any) => {
  const dc = (project.vms || []).find((v: any) => v.name === project.kerberos?.dcVm);
  if (!dc) return kerberos.runDc(project, emit); // reports the missing setup or host
  const step = (message: string) => emit({ type: 'step', message });
  return rebootWaiter.runDcThroughReboots(dc, () => kerberos.runDc(project, emit), { onWaiting: step, onUpdate: step, onResume: step });
}));

export default router;
