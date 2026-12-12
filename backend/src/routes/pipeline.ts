import express from 'express';
import mod_25 from '../services/projectAccess.ts';
import mod_26 from '../services/connectionEngine.ts';
import mod_27 from '../services/discoveryEngine.ts';
import mod_28 from '../services/kerberosDiscoveryEngine.ts';
import kerberosOrchestrator from '../services/kerberosSetupOrchestrator.ts';
import orchestrator from '../services/setupOrchestrator.ts';
import hostStatus from '../install/hostStatus.ts';
import { requireRole } from '../middleware/auth.ts';
import { acquireProjectLock, releaseProjectLock } from '../services/jobQueue.ts';
import crypto from 'crypto';
import hostnames from '../services/hostnameIdentity.ts';
const { findOwned, verifyProjectTenant } = mod_25;
const { checkConnectionForProject } = mod_26;
const { runDiscoveryForProject } = mod_27;
const { runKerberosDiscoveryForProject } = mod_28;
const router = express.Router();

// Legacy GET streams have side effects; require operator. Ordinary reads stay read-only.
router.use((req: any, res: any, next: any) => {
  if (req.method === 'GET' && !String(req.path || '').includes('/stream')) return next();
  return requireRole(['operator', 'approver', 'admin'])(req, res, next);
});

/**
 * Every action below streams over SSE instead of a plain POST response:
 * the frontend sees each command as it actually runs, not just a final
 * result after a long silent wait. EventSource (what the browser uses to
 * consume this) only supports GET, which is why these are GET routes
 * despite having side effects — a deliberate, documented exception to
 * REST GET-safety for a same-origin, single-operator app like this one.
 *
 * Every stream ends with exactly one `done` or `error` event and then
 * closes the connection; the frontend must call EventSource.close() on
 * either, or the browser will auto-reconnect and re-run the action.
 */
function sseStart(res: any) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
}

function sseSend(res: any, payload: any) {
  if (res.writableEnded) return;
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function findProjectOr404(req: any, res: any) {
  const project = await findOwned(req.params.id, req.user.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  if (typeof verifyProjectTenant === 'function' && !(await verifyProjectTenant(req, project))) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  return project;
}

/** Wraps a streamed action: resolves the project (plain 404 if missing), opens the SSE stream, runs `fn(project, emit, req)`, and always ends with one done/error event. */
function streamAction(fn: any) {
  return async (req: any, res: any, next: any) => {
    let project;
    try {
      project = await findProjectOr404(req, res);
    } catch (err) {
      return next(err);
    }
    if (!project) return undefined;

    // Unbypassable per-project lock (same atomic lock as jobQueue); disconnects never release it or cancel work.
    const token = `sse:${crypto.randomUUID()}`;
    if (!await acquireProjectLock(String(project.id || project._id), token)) return res.status(409).json({ error: 'Project already has a queued or running job' });

    sseStart(res);
    const emit = (payload: any) => sseSend(res, payload);
    try {
      await fn(project, emit, req);
      sseSend(res, { type: 'done', project });
    } catch (err) {
      sseSend(res, { type: 'error', message: err.message });
    } finally {
      await releaseProjectLock(String(project.id || project._id), token).catch(() => {});
      res.end();
    }
    return undefined;
  };
}

/**
 * Query `?hosts=a,b` narrows the check to ticked hosts / one host from a row menu.
 * With no query, every host in the project is checked (the Kubernetes step button).
 */
function requestedHosts(req: any) {
  const raw = req.query.hosts ?? req.query.host;
  if (!raw) return null;
  const value = Array.isArray(raw) ? raw.join(',') : String(raw);
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  return names.length ? names : null;
}

// POST /:id/vms/:name/ssh-host-key/trust — explicit re-trust after an SSH host-key mismatch.
// SECURITY: clearing a pinned key should be a deliberate, audited action. We keep it simple here;
// operators can also re-pin a known SHA256 fingerprint with { fingerprint }.
router.post('/:id/vms/:name/ssh-host-key/trust', async (req: any, res: any, next: any) => {
  try {
    const project = await findOwned(req.params.id, req.user.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (typeof verifyProjectTenant === 'function' && !(await verifyProjectTenant(req, project))) return res.status(404).json({ error: 'Project not found' });
    const name = decodeURIComponent(req.params.name);
    const vm = (project.vms || []).find((v: any) => v.name === name);
    if (!vm) return res.status(404).json({ error: 'Host not found' });
    const fingerprint = String((req.body && req.body.fingerprint) || '').trim();
    if (fingerprint) {
      vm.sshHostKeyFingerprint = fingerprint;
      vm.sshHostKeyTrustedAt = new Date().toISOString();
    } else {
      vm.sshHostKeyFingerprint = '';
      vm.sshHostKeyTrustedAt = '';
    }
    await project.save();
    return res.json({ ok: true, vmName: vm.name, sshHostKeyFingerprint: vm.sshHostKeyFingerprint, sshHostKeyTrustedAt: vm.sshHostKeyTrustedAt });
  } catch (err) { return next(err); }
});

// GET /:id/connection/check/stream — real SSH reachability + auth check, no data gathered yet
router.get('/:id/connection/check/stream', streamAction(async (project: any, emit: any, req: any) => {
  const names = requestedHosts(req);
  const cached = req.query.cached === '1' || req.query.fresh === '0';
  const onLog = (entry: any) => emit({ type: 'log', entry });
  let results;
  if (cached) {
    // Opt-in fast path: reuse only snapshots still inside the TTL. A missing or
    // stale row must be checked live; otherwise the response would carry an old
    // (or absent) connection result while hostStatus silently opened a session
    // anyway to refresh its install data.
    const targets = names?.length ? names : (project.vms || []).map((v: any) => v.name);
    const saved = project.hostStatus || {};
    const cachedNames = targets.filter((name: any) => saved[name] && hostStatus.isRecent(saved[name]));
    const liveNames = targets.filter((name: any) => !cachedNames.includes(name));
    const connectionOf = (name: any) => saved[name].connection || {
      vmName: name, ip: saved[name].ip, result: saved[name].reachable ? 'Connected' : 'Failed', checkedAt: saved[name].checkedAt,
    };
    results = Object.fromEntries(cachedNames.map((name: any) => [name, connectionOf(name)]));
    if (liveNames.length) Object.assign(results, await checkConnectionForProject(project, onLog, liveNames));
    onLog({
      time: new Date().toISOString(), host: targets.join(', '), command: 'Cached connection check',
      output: `[CACHED] ${cachedNames.length} recent snapshot(s); ${liveNames.length ? `live check for ${liveNames.join(', ')}` : 'no host sessions opened'}`,
      stage: 'connection',
    });
  } else {
    results = await checkConnectionForProject(project, onLog, names);
  }
  const checked = Object.keys(results);
  if (!checked.length) throw new Error('No matching hosts were found to check');

  // A partial check must not erase results from earlier checks of the other hosts.
  project.connection = { ...(project.connection || {}), ...results };
  // Derive the project status from every current host, not just the ones checked
  // this time: checking one healthy host must not hide a previously failed host.
  const vms = project.vms || [];
  const connections = vms.map((vm: any) => project.connection?.[vm.name]).filter(Boolean);
  if (connections.some((c: any) => c.result !== 'Connected')) project.status = 'Failed';
  else if (vms.length && connections.length === vms.length) project.status = 'Connected';
  // A partial check of hosts that were never checked leaves the old status alone;
  // it cannot claim the whole project is connected.

  // This is the only moment we contact hosts for install data. Store it on the project so
  // opening the project later (or switching projects) reads MongoDB instead of every machine.
  if (project.type !== 'kubernetes') await hostStatus.snapshot(project, { only: names, results, fresh: !cached });
  await project.save();
}));

// GET /:id/discovery/run/stream — real, read-only SSH inspection
router.get('/:id/discovery/run/stream', streamAction(async (project: any, emit: any) => {
  const onLog = (entry: any) => emit({ type: 'log', entry });
  const { results } = await runDiscoveryForProject(project, onLog);
  project.discovery = results;
  const allOk = Object.values(results).every((d) => (d as { connection?: string }).connection === 'Connected');
  project.status = allOk ? 'Discovered' : 'Failed';
  await project.save();
}));

// GET /:id/kerberos/discovery/run/stream — OS-aware read-only inspection for DC + workers
router.get('/:id/kerberos/discovery/run/stream', streamAction(async (project: any, emit: any) => {
  const onLog = (entry: any) => emit({ type: 'log', entry });
  const { results } = await runKerberosDiscoveryForProject(project, onLog);
  project.discovery = results;
  const allOk = Object.values(results).every((d) => d.connection === 'Connected');
  project.status = allOk ? 'Discovered' : 'Failed';
  await project.save();
}));

// GET /:id/kerberos/setup/start/stream — prepare -> DC script -> workers -> Ready
router.get('/:id/kerberos/setup/start/stream', streamAction(async (project: any, emit: any) => {
  await kerberosOrchestrator.runSetup(project, emit);
  await project.save();
}));

// GET /:id/setup/start/stream — the fully-automated discover->diagnose->remediate->provision->validate flow
router.get('/:id/setup/start/stream', streamAction(async (project: any, emit: any) => {
  await orchestrator.runSetup(project, emit);
  await project.save();
}));

// GET /:id/setup/approve/stream — apply a pending RISKY fix and resume the automated flow.
// Kerberos projects keep their own DC/worker state machine, so dispatch there.
router.get('/:id/setup/approve/stream', streamAction(async (project: any, emit: any) => {
  if (project.type === 'kerberos') await kerberosOrchestrator.approveAndResume(project, emit);
  else await orchestrator.approveAndResume(project, emit);
  await project.save();
}));

// GET /:id/hostnames — duplicate/invalid hostnames found by discovery, with suggested names
router.get('/:id/hostnames', async (req: any, res: any, next: any) => {
  try {
    const project = await findProjectOr404(req, res);
    if (!project) return undefined;
    return res.json(hostnames.hostnameReport(project));
  } catch (err) {
    return next(err);
  }
});

// POST /:id/hostnames { names: { vmName: hostname } } — apply the hostnames the user chose
router.post('/:id/hostnames', async (req: any, res: any, next: any) => {
  let project: any;
  let token: string | null = null;
  try {
    project = await findProjectOr404(req, res);
    if (!project) return undefined;
    token = await acquireProjectLock(String(project.id || project._id), `hostnames:${crypto.randomUUID()}`);
    if (!token) return res.status(409).json({ error: 'Project already has a queued or running job' });
    const outcome = await hostnames.applyHostnames(project, (req.body && req.body.names) || {});
    await project.save();
    return res.json({ ...outcome, project });
  } catch (err) {
    return next(err);
  } finally {
    if (project && token) await releaseProjectLock(String(project.id || project._id), token).catch(() => {});
  }
});

// GET /:id/health/check/stream — re-check a running cluster; failures that persist go to the AI repair loop
router.get('/:id/health/check/stream', streamAction(async (project: any, emit: any) => {
  await orchestrator.checkHealth(project, emit);
  await project.save();
}));

// GET /:id/rollback/stream — reverts remediations and, if provisioned, uninstalls the cluster — all for real
router.get('/:id/rollback/stream', streamAction(async (project: any, emit: any) => {
  await orchestrator.rollback(project, emit);
  await project.save();
}));

export default router;
