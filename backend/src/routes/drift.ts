import express from 'express';
import DriftReport from '../models/DriftReport.ts';
import { findOwned } from '../services/projectAccess.ts';
import { enqueueJob, runJob } from '../services/jobQueue.ts';
import { recordAudit } from '../services/audit.ts';
import { requireRole } from '../middleware/auth.ts';
import { acceptBaseline, predictMaintenance } from '../services/driftEngine.ts';
import { deliverEvent } from '../services/webhooks.ts';

const router = express.Router();

async function owned(req: any, res: any) {
  const project = await findOwned(req.params.id, req.user.id);
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return null;
  }
  return project;
}

/** Runs the durable drift-check job. Kept here so routes/jobs.ts can dispatch the same type. */
export async function runDriftJob(job: any, emit: any) {
  const Project = (await import('../models/Project.ts')).default;
  const project = await Project.findById(job.project);
  if (!project) throw new Error('Project not found');
  const drift = await import('../services/driftEngine.ts');
  const onLog = async (entry: any) => { await emit({ type: 'log', entry }); };
  const { report, record } = await drift.runDriftCheck(project, onLog);
  if (report.status === 'drift') {
    void deliverEvent('drift.detected', {
      projectId: String(project._id), reportId: String(record._id),
      severity: report.severity, summary: report.summary,
    }).catch(() => {});
  }
  return { reportId: String(record._id), status: report.status, severity: report.severity, summary: report.summary };
}

// GET /:id/drift — latest report, compact history and deterministic maintenance risk
router.get('/:id/drift', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const reports = await DriftReport.find({ project: project._id, owner: req.user.id })
      .sort({ checkedAt: -1 })
      .limit(Number(req.query.limit) || 20)
      .lean();
    const latest = reports[0] || null;
    return res.json({
      drift: project.drift || null,
      latest,
      history: reports.map((r: any) => ({
        id: String(r._id),
        status: r.status,
        severity: r.severity,
        checkedAt: r.checkedAt,
        hostCount: r.hostCount,
        summary: r.summary,
      })),
      maintenance: predictMaintenance(project, reports),
    });
  } catch (err) { return next(err); }
});

// GET /:id/drift/:reportId — full stored report
router.get('/:id/drift/:reportId', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const report = await DriftReport.findOne({ _id: req.params.reportId, project: project._id, owner: req.user.id }).lean();
    if (!report) return res.status(404).json({ error: 'Drift report not found' });
    return res.json(report);
  } catch (err) { return next(err); }
});

// POST /:id/drift/check — queue a read-only re-discovery and compare with the baseline
router.post('/:id/drift/check', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const job = await enqueueJob({ owner: req.user.id, projectId: String(project._id), type: 'drift-check', payload: {} });
    await recordAudit({ actor: { id: req.user.id }, action: 'project.drift.check.queued', target: { id: String(project._id), job: String(job!._id) } });
    void runJob(String(job!._id), async (queued: any, emit: any) => runDriftJob(queued, emit)).catch(() => {});
    return res.status(202).json(job);
  } catch (err: any) { return err?.status ? res.status(err.status).json({ error: err.message }) : next(err); }
});

// POST /:id/drift/accept — make the latest observed snapshot the new baseline (no host contact)
router.post('/:id/drift/accept', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const project = await owned(req, res);
    if (!project) return;
    const reportId = req.body && req.body.reportId ? String(req.body.reportId) : undefined;
    const result = await acceptBaseline(project, reportId);
    await recordAudit({ actor: { id: req.user.id }, action: 'project.drift.baseline.accepted', target: { id: String(project._id), report: result.acceptedReportId } });
    return res.json(result);
  } catch (err: any) { return err?.status ? res.status(err.status).json({ error: err.message }) : next(err); }
});

export default router;
