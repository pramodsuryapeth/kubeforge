import crypto from 'crypto';
import Project from '../models/Project.ts';
import orchestrator from './setupOrchestrator.ts';
import { acquireProjectLock, releaseProjectLock } from './jobQueue.ts';

/**
 * Background cluster health monitor. Setup validation runs once; a pod that
 * crashes an hour later was never noticed. Every HEALTH_MONITOR_MINUTES
 * (default 5, 0 disables) each Ready Kubernetes project is re-checked under
 * the same per-project lock the UI uses, so it never overlaps a setup,
 * approval or rollback. A failure that persists for HEALTH_CONFIRM_SECONDS
 * goes to the AI repair loop; a risky fix stops at "Awaiting Approval" and
 * the monitor leaves that project alone until a human acts.
 */
let timer: NodeJS.Timeout | null = null;
let running = false;

async function checkOne(projectId: string) {
  const token = `health:${crypto.randomUUID()}`;
  if (!await acquireProjectLock(projectId, token)) return; // busy: next tick
  try {
    const project: any = await Project.findById(projectId);
    if (!project || project.status !== 'Ready' || !project.provisioned) return;
    const before = project.status;
    await orchestrator.checkHealth(project, (event: any) => {
      if (event && event.type === 'log' && event.entry && /^\[(HEALTH|VALIDATE)\]$/.test(event.entry.command || '')) {
        // Persist only what a human needs: health changes, not every healthy poll.
        if (!/^Cluster healthy: \d+ checks pass$/.test(event.entry.output || '')) project.executionLog.push(event.entry);
      }
    });
    await project.save();
    if (project.status !== before) console.log(`[health-monitor] ${project.name}: ${before} -> ${project.status}`);
  } catch (err: any) {
    console.error(`[health-monitor] ${projectId}: ${err.message}`);
  } finally {
    await releaseProjectLock(projectId, token).catch(() => {});
  }
}

export async function healthTick() {
  if (running) return;
  running = true;
  try {
    const projects = await Project.find({
      type: 'kubernetes', status: 'Ready', provisioned: true, healthMonitor: { $ne: false },
      $or: [{ activeJob: null }, { activeJob: '' }, { activeJob: { $exists: false } }],
    }).select('_id').lean();
    for (const p of projects) {
      // eslint-disable-next-line no-await-in-loop
      await checkOne(String(p._id));
    }
  } catch (err: any) {
    console.error(`[health-monitor] tick failed: ${err.message}`);
  } finally {
    running = false;
  }
}

export function startHealthMonitor() {
  const minutes = Number(process.env.HEALTH_MONITOR_MINUTES ?? 5);
  if (!Number.isFinite(minutes) || minutes <= 0 || timer) return;
  timer = setInterval(() => { void healthTick(); }, minutes * 60_000);
  timer.unref?.();
  console.log(`[health-monitor] checking Ready clusters every ${minutes} min`);
}

export function stopHealthMonitor() {
  if (timer) clearInterval(timer);
  timer = null;
}

export default { startHealthMonitor, stopHealthMonitor, healthTick };
