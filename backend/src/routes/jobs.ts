import express from 'express';
import { findOwned, verifyProjectTenant } from '../services/projectAccess.ts';
import { cancelJob, resumeJob, enqueueJob, runJob } from '../services/jobQueue.ts';
import Job from '../models/Job.ts';
import { requireRole } from '../middleware/auth.ts';
import orchestrator from '../services/setupOrchestrator.ts';
import kerberosOrchestrator from '../services/kerberosSetupOrchestrator.ts';
import { checkConnectionForProject } from '../services/connectionEngine.ts';
import { runDiscoveryForProject } from '../services/discoveryEngine.ts';
import { runKerberosDiscoveryForProject } from '../services/kerberosDiscoveryEngine.ts';
import Project from '../models/Project.ts';
import softwareBatch from '../services/softwareBatch.ts';

const router = express.Router();
const TERMINAL = ['succeeded', 'cancelled', 'resumable'];

async function runJobType(job: any, emit: (e: any) => Promise<void>) {
  const project = await Project.findById(job.project);
  if (!project) throw new Error('Project not found');
  
  // Re-verify ownership + tenant membership at execution time (membership can change after queue)
  const ownerId = String(job.owner);
  if (String(project.owner) !== ownerId) throw new Error('Project not found');
  if (project.tenantId && String(project.tenantId) !== ownerId) {
    const { verifyProjectTenant } = await import('../services/projectAccess.ts');
    // verifyProjectTenant expects req; construct minimal req for membership check
    const fakeReq = { user: { id: job.owner } };
    const ok = await verifyProjectTenant(fakeReq, project);
    if (!ok) throw new Error('Tenant membership revoked or cross-tenant access denied');
  }
  
  const onLog = async (entry: any) => { await emit({ type: 'log', entry }); };
  switch (job.type) {
    case 'connection-check': return checkConnectionForProject(project, onLog, job.payload?.hosts || null);
    case 'discovery': return runDiscoveryForProject(project, onLog);
    case 'kerberos-discovery': return runKerberosDiscoveryForProject(project, onLog);
    case 'kerberos-setup': await kerberosOrchestrator.runSetup(project, async (e: any) => { await emit(e); }); await project.save(); return { ok: true };
    case 'setup': await orchestrator.runSetup(project, async (e: any) => { await emit(e); }); await project.save(); return { ok: true };
    case 'approve':
      if (project.type === 'kerberos') await kerberosOrchestrator.approveAndResume(project, async (e: any) => { await emit(e); });
      else await orchestrator.approveAndResume(project, async (e: any) => { await emit(e); });
      await project.save(); return { ok: true };
    case 'software-batch': return softwareBatch.runPlan(project, job.payload || {}, emit, job.checkpoint || {});
    case 'rollback': await orchestrator.rollback(project, async (e: any) => { await emit(e); }); await project.save(); return { ok: true };
    default: throw new Error(`Unknown job type: ${job.type}`);
  }
}

router.post('/', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const projectId = String((req.body && req.body.projectId) || req.body?.project || '');
    const type = String((req.body && req.body.type) || '');
    if (!projectId || !type) return res.status(400).json({ error: 'projectId and type are required' });
    const project = await findOwned(projectId, req.user.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (typeof verifyProjectTenant === 'function' && !(await verifyProjectTenant(req, project))) return res.status(404).json({ error: 'Project not found' });
    if (type === 'software-batch') {
      // Reject a bad plan now (unknown host, product not available for a host's OS,
      // invalid settings) instead of failing inside the background job.
      const { errors } = softwareBatch.validatePlan(project, req.body?.payload || {});
      if (errors.length) return res.status(400).json({ error: 'Install plan failed validation', details: errors });
    }
    const payload = type === 'software-batch' ? softwareBatch.sealPayload(String(project.id || project._id), req.body?.payload || {}) : (req.body?.payload || {});
    const job = await enqueueJob({ owner: req.user.id, projectId, type, payload });
    if (!job) throw new Error('Could not enqueue the job');
    void runJob(String(job._id), runJobType).catch(() => {});
    return res.status(202).json(job);
  } catch (err: any) { return err?.status ? res.status(err.status).json({ error: err.message }) : next(err); }
});

router.get('/', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try { return res.json({ jobs: await Job.find({ owner: req.user.id }).sort({ createdAt: -1 }).limit(100).lean() }); } catch (err) { return next(err); }
});

router.get('/:id', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const job = await Job.findOne({ _id: req.params.id, owner: req.user.id }).lean();
    if (!job) return res.status(404).json({ error: 'Job not found' });
    return res.json(job);
  } catch (err) { return next(err); }
});

// Read-only SSE view. Durable events in Mongo; this stream does not run work.
router.get('/:id/stream', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const job = await Job.findOne({ _id: req.params.id, owner: req.user.id });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (payload: any) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`); };
    let cursor = 0;
    const flush = async () => {
      const fresh: any = await Job.findById(job._id).lean();
      const evs = Array.isArray(fresh?.events) ? fresh.events : [];
      for (; cursor < evs.length; cursor += 1) send(evs[cursor]);
      if (TERMINAL.includes(String(fresh?.status))) { send({ type: 'done', job: fresh }); res.end(); clearInterval(timer); }
    };
    const timer = setInterval(() => { void flush(); }, 500);
    await flush();
    req.on('close', () => clearInterval(timer));
    return undefined;
  } catch (err) { return next(err); }
});

router.post('/:id/cancel', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const job = await Job.findOne({ _id: req.params.id, owner: req.user.id });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    return res.json(await cancelJob(req.params.id));
  } catch (err) { return next(err); }
});

router.post('/:id/resume', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const job = await Job.findOne({ _id: req.params.id, owner: req.user.id });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.type === 'software-batch') {
      // An install plan finishes as "succeeded" even when some items failed or wait
      // for a person. Resuming it re-runs only the unfinished items (the checkpoint
      // lists the completed ones) as a new background job.
      const result: any = job.result || {};
      const resumable = ['cancelled', 'resumable'].includes(String(job.status)) || (job.status === 'succeeded' && result.ok === false);
      if (!resumable) return res.status(409).json({ error: 'This plan has nothing left to resume' });
      const next = await enqueueJob({ owner: req.user.id, projectId: String(job.project), type: job.type, payload: job.payload, resumeOf: String(job._id), checkpoint: job.checkpoint || {} });
      if (!next) throw new Error('Could not enqueue the job');
      void runJob(String(next._id), runJobType).catch(() => {});
      return res.status(202).json(next);
    }
    return res.status(202).json(await resumeJob(req.params.id, req.user.id, runJobType));
  } catch (err: any) { return err?.status ? res.status(err.status).json({ error: err.message }) : next(err); }
});

export default router;
