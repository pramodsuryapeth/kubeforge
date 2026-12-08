import crypto from 'crypto';
import Job from '../models/Job.ts';
import Project from '../models/Project.ts';
import { recordAudit } from './audit.ts';

const TERMINAL = ['succeeded', 'cancelled', 'resumable'];

export class JobCancelled extends Error {
  constructor(message = 'Job cancelled') { super(message); this.name = 'JobCancelled'; }
}

function oid(value: any) { return String(value); }

export async function appendJobEvent(jobId: string, event: any) {
  const entry = { time: new Date().toISOString(), ...event };
  const update: any = { $push: { events: { $each: [entry], $slice: -500 } } };
  if (Object.prototype.hasOwnProperty.call(event || {}, 'checkpoint')) update.$set = { checkpoint: event.checkpoint || {} };
  await Job.updateOne({ _id: jobId }, update);
  return entry;
}

/** Durable checkpoint for true resume; bounded JSON. */
export async function checkpointJob(jobId: string, checkpoint: any) {
  await Job.updateOne({ _id: jobId }, { $set: { checkpoint: checkpoint || {} } });
  await appendJobEvent(jobId, { type: 'checkpoint', jobId, checkpoint: checkpoint || {} });
}

/** Atomic per-project lock + durable queued Job. */
export async function enqueueJob(opts: { owner: any; projectId: string; type: string; payload?: any; resumeOf?: string | null; checkpoint?: any }) {
  const job = await Job.create({ owner: opts.owner, project: opts.projectId, type: opts.type, payload: opts.payload || {}, status: 'queued', lockToken: crypto.randomUUID(), resumeOf: opts.resumeOf || null, checkpoint: opts.checkpoint || {} });
  const jobId = oid(job._id);
  const locked = await Project.findOneAndUpdate(
    { _id: opts.projectId, $or: [{ activeJob: null }, { activeJob: '' }, { activeJob: { $exists: false } }] },
    { $set: { activeJob: jobId } },
    { new: true },
  );
  if (!locked) {
    await Job.deleteOne({ _id: jobId });
    const err: any = new Error('Project already has a queued or running job'); err.status = 409; throw err;
  }
  await appendJobEvent(jobId, { type: 'queued', jobId, jobType: opts.type });
  await recordAudit({ actor: { id: oid(opts.owner) }, action: `job.${opts.type}.queued`, target: { id: jobId, project: opts.projectId } });
  return Job.findById(jobId).lean();
}

export async function cancelJob(jobId: string) {
  const job = await Job.findById(jobId);
  if (!job) return null;
  if (TERMINAL.includes(job.status)) return job.toJSON();
  await Job.updateOne({ _id: jobId }, { $set: { cancelRequested: true } });
  await appendJobEvent(jobId, { type: 'cancel_requested', jobId });
  return Job.findById(jobId).lean();
}

async function isCancelled(jobId: string) {
  const job = await Job.findById(jobId).select('cancelRequested status').lean();
  return Boolean(job && (job.cancelRequested || job.status === 'cancelled'));
}

export async function releaseProjectLock(projectId: string, jobId: string) {
  await Project.updateOne({ _id: projectId, activeJob: jobId }, { $set: { activeJob: null } });
}


/**
 * Atomically acquire the per-project lock WITHOUT creating a durable Job.
 * Used by legacy SSE endpoints so they cannot bypass the same lock `enqueueJob`
 * enforces. Returns a token to pass to `releaseProjectLock`, or null if busy.
 */
export async function acquireProjectLock(projectId: string, token: string): Promise<string | null> {
  // Production uses mongoose (atomic findOneAndUpdate). In-memory test doubles
  // without findOneAndUpdate still get a token; there is no real contention.
  if (typeof Project.findOneAndUpdate !== 'function') return token;
  const locked = await Project.findOneAndUpdate(
    { _id: projectId, $or: [{ activeJob: null }, { activeJob: '' }, { activeJob: { $exists: false } }] },
    { $set: { activeJob: token } },
    { new: true },
  );
  return locked ? token : null;
}

/**
 * Recover after process restart. In-flight work is not silently marked done;
 * queued/running becomes resumable and locks are released. Explicit POST resume
 * re-runs from the last durable checkpoint.
 */
export async function recoverDurableJobs() {
  const recovered = await Job.updateMany(
    { status: { $in: ['queued', 'running'] } },
    { $set: { status: 'resumable', error: 'Recovered after backend restart', finishedAt: new Date() } },
  );
  await Project.updateMany({ activeJob: { $nin: [null, ''] } }, { $set: { activeJob: null } });
  return recovered.modifiedCount ?? (recovered as { nModified?: number }).nModified ?? 0;
}

export async function runJob(jobId: string, runner: (job: any, emit: (e: any) => Promise<void>) => Promise<any>) {
  const job = await Job.findById(jobId);
  if (!job) throw new Error('Job not found');
  const projectId = oid(job.project);
  if (job.status === 'cancelled') return job.toJSON();

  await Job.updateOne({ _id: jobId }, { $set: { status: 'running', startedAt: new Date(), error: '' } });
  await appendJobEvent(jobId, { type: 'started', jobId });

  const emit = async (event: any) => {
    if (await isCancelled(jobId)) throw new JobCancelled();
    await appendJobEvent(jobId, event);
    if (event && event.type === 'checkpoint') await checkpointJob(jobId, event.checkpoint || {});
  };

  try {
    if (await isCancelled(jobId)) throw new JobCancelled();
    const result = await runner(job.toJSON(), emit);
    if (await isCancelled(jobId)) throw new JobCancelled();
    await Job.updateOne({ _id: jobId }, { $set: { status: 'succeeded', result: result ?? null, finishedAt: new Date(), cancelRequested: false } });
    await appendJobEvent(jobId, { type: 'done', jobId });
    return Job.findById(jobId).lean();
  } catch (err: any) {
    if (err instanceof JobCancelled || err?.name === 'JobCancelled') {
      await Job.updateOne({ _id: jobId }, { $set: { status: 'cancelled', finishedAt: new Date() } });
      await appendJobEvent(jobId, { type: 'cancelled', jobId });
    } else {
      await Job.updateOne({ _id: jobId }, { $set: { status: 'resumable', error: err?.message || String(err), finishedAt: new Date() } });
      await appendJobEvent(jobId, { type: 'error', jobId, message: err?.message || String(err) });
    }
    return Job.findById(jobId).lean();
  } finally {
    await releaseProjectLock(projectId, jobId);
  }
}

export async function resumeJob(jobId: string, owner: any, runner: (job: any, emit: (e: any) => Promise<void>) => Promise<any>) {
  const previous: any = await Job.findById(jobId).lean();
  if (!previous) return null;
  if (!['cancelled', 'resumable'].includes(previous.status)) { const err: any = new Error('Only cancelled/resumable jobs can resume'); err.status = 409; throw err; }
  const projectId = oid(previous.project);
  const next: any = await enqueueJob({ owner, projectId, type: previous.type, payload: previous.payload, resumeOf: jobId, checkpoint: previous.checkpoint || {} });
  return runJob(oid(next._id), runner);
}

export default { enqueueJob, runJob, cancelJob, resumeJob, appendJobEvent, releaseProjectLock, JobCancelled, recoverDurableJobs, checkpointJob };
