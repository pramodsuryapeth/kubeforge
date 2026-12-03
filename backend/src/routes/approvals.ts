import express from 'express';
import Approval from '../models/Approval.ts';
import { findOwned } from '../services/projectAccess.ts';
import { enqueueJob, runJob, cancelJob } from '../services/jobQueue.ts';
import { runJobType } from './jobs.ts';
import { requireRole } from '../middleware/auth.ts';
import { requestApproval, decideApproval, expireApprovals, listApprovals, getApproval, planDigest } from '../services/approvals.ts';
import { preflightReport } from '../services/preflightReport.ts';
import { deliverEvent } from '../services/webhooks.ts';

const router = express.Router();

interface PendingApproval { approvalId?: string | null; phase?: string; issue?: { key?: string } | null; [key: string]: unknown; }

async function owned(req: any, res: any) {
  const project = await findOwned(req.params.id, req.user.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  return project;
}

function notify(event: string, payload: any) {
  void deliverEvent(event, payload).catch(() => {});
}

// GET /:id/preflight — stored-evidence go/no-go. Read-only, no host contact.
router.get('/:id/preflight', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    return res.json(preflightReport(project));
  } catch (err) { return next(err); }
});

// GET /:id/approvals — durable approval history for this project
router.get('/:id/approvals', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    await expireApprovals({ owner: req.user.id, projectId: project._id });
    const approvals = await listApprovals({
      owner: req.user.id,
      projectId: project._id,
      status: req.query.status ? String(req.query.status) : undefined,
      limit: req.query.limit,
    });
    return res.json({
      approvals,
      currentPending: project.pendingApproval ? (() => {
        const pa = project.pendingApproval as PendingApproval;
        return { approvalId: pa.approvalId || null, phase: pa.phase, issueKey: pa.issue && pa.issue.key };
      })() : null,
    });
  } catch (err) { return next(err); }
});

// GET /:id/approvals/:approvalId
router.get('/:id/approvals/:approvalId', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const approval = await getApproval({ id: req.params.approvalId, owner: req.user.id });
    if (!approval || String(approval.project) !== String(project._id)) return res.status(404).json({ error: 'Approval not found' });
    return res.json(approval);
  } catch (err) { return next(err); }
});

// POST /:id/approvals — record the currently pending decision (idempotent on plan digest)
router.post('/:id/approvals', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    if (!project.pendingApproval) return res.status(409).json({ error: 'Nothing is pending approval on this project' });
    const approval = await requestApproval({ owner: req.user.id, projectId: project._id, pending: project.pendingApproval });
    return res.status(201).json(approval);
  } catch (err) { return next(err); }
});

// POST /:id/approvals/:approvalId/decision — approve or reject a recorded request
router.post('/:id/approvals/:approvalId/decision', requireRole(['approver', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const decision = String((req.body && req.body.decision) || '');
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision must be approve or reject' });
    const reason = String((req.body && req.body.reason) || '').slice(0, 1000);

    const approval: any = await getApproval({ id: req.params.approvalId, owner: req.user.id });
    if (!approval || String(approval.project) !== String(project._id)) return res.status(404).json({ error: 'Approval not found' });
    if (approval.status !== 'pending') return res.status(409).json({ error: `Approval is already ${approval.status}` });
    if (approval.expiresAt && new Date(approval.expiresAt).getTime() <= Date.now()) {
      await Approval.updateOne({ _id: approval._id, status: 'pending' }, { $set: { status: 'expired', decidedAt: new Date() } });
      return res.status(409).json({ error: 'Approval has expired; run setup again to request a fresh decision' });
    }

    if (decision === 'reject') {
      const decided = await decideApproval({
        id: approval._id, owner: req.user.id, projectId: project._id, decision: 'reject', actor: req.user, reason,
      });
      if (!decided) return res.status(409).json({ error: 'Approval was already decided' });
      project.pendingApproval = null;
      project.status = 'Failed';
      await project.save();
      notify('approval.rejected', {
        approvalId: String(decided._id), projectId: String(project._id),
        issueKey: decided.issueKey, reason, decidedBy: req.user.email || req.user.name || '',
      });
      return res.json({ approval: decided, project: { id: String(project._id), status: project.status } });
    }

    const pending = project.pendingApproval as PendingApproval | null;
    if (!pending) return res.status(409).json({ error: 'The project no longer has a pending decision' });
    if (String(pending.approvalId || '') && String(pending.approvalId) !== String(approval._id)) {
      return res.status(409).json({ error: 'A newer approval request is pending; decide that one instead' });
    }
    // The operator approves the plan that was recorded, not whatever is pending now.
    if (planDigest(pending) !== approval.planDigest) {
      return res.status(409).json({ error: 'The pending plan changed since this approval was requested; request a fresh decision' });
    }

    // Decide first so two approvers cannot both start a job, then enqueue. If the
    // queue rejects (another job owns the lock) the approval is moved back.
    const decided = await decideApproval({
      id: approval._id, owner: req.user.id, projectId: project._id, decision: 'approve', actor: req.user, reason,
    });
    if (!decided) return res.status(409).json({ error: 'Approval was already decided' });

    let job!: NonNullable<Awaited<ReturnType<typeof enqueueJob>>>;
    try {
      job = (await enqueueJob({ owner: req.user.id, projectId: String(project._id), type: 'approve', payload: { approvalId: String(approval._id) } }))!;
    } catch (err: any) {
      await Approval.updateOne({ _id: approval._id }, { $set: { status: 'pending', decidedAt: null, decidedBy: null, reason: '' } });
      return res.status(err.status || 409).json({ error: err.message || 'Could not queue the approved run' });
    }
    await Approval.updateOne({ _id: approval._id }, { $set: { jobId: String(job._id) } });
    void runJob(String(job._id), runJobType).catch(async () => {
      // runJob records its own error/resumable state; keep the approval record accurate.
      try { await cancelJob(String(job._id)); } catch { /* lock recovery handles it */ }
    });
    notify('approval.approved', {
      approvalId: String(approval._id), jobId: String(job._id), projectId: String(project._id),
      issueKey: approval.issueKey, decidedBy: req.user.email || req.user.name || '',
    });
    return res.status(202).json({ approval: { ...approval, status: 'approved', jobId: String(job._id) }, job });
  } catch (err) { return next(err); }
});

export default router;
