import crypto from 'crypto';
import Approval from '../models/Approval.ts';
import { recordAudit } from './audit.ts';
import { deliverEvent } from './webhooks.ts';

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export const DECISIONS = ['approve', 'reject'] as const;

export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

/**
 * A stable digest of what the operator is being asked to approve. It covers the
 * phase, issue and the remediation commands, so a different plan cannot be
 * approved by replaying an old decision.
 */
export function planDigest(pending: any) {
  const plan = (pending && Array.isArray(pending.remediation_plan) ? pending.remediation_plan : [])
    .map((step: any) => ({
      command: String(step && (step.command || step.cmd) || '').slice(0, 4000),
      description: String(step && (step.description || step.reason) || '').slice(0, 500),
    }));
  const stable = {
    phase: String(pending && pending.phase || ''),
    issueKey: String(pending && pending.issue && pending.issue.key || pending && pending.matched_id || ''),
    host: String(pending && pending.issue && pending.issue.vmName || ''),
    safety: String(pending && pending.safety || ''),
    plan,
    external: Boolean(pending && pending.external),
  };
  return crypto.createHash('sha256').update(canonicalJson(stable)).digest('hex');
}

function riskFor(pending: any) {
  const severity = String(pending && pending.issue && pending.issue.severity || '').toLowerCase();
  if (pending && pending.safety === 'BLOCKED') return 'high';
  if (severity === 'high') return 'high';
  if (severity === 'medium') return 'medium';
  return pending && pending.safety === 'RISKY' ? 'medium' : 'low';
}

export function describePending(pending: any) {
  const issue = pending && pending.issue ? pending.issue : {};
  const steps = Array.isArray(pending && pending.remediation_plan) ? pending.remediation_plan.length : 0;
  return {
    phase: String(pending && pending.phase || 'unknown').slice(0, 60),
    issueKey: String(issue.key || pending && pending.matched_id || '').slice(0, 120),
    issueLabel: String(issue.label || issue.description || '').slice(0, 200),
    host: String(issue.vmName || '').slice(0, 120),
    safety: ['SAFE', 'RISKY', 'BLOCKED'].includes(String(pending && pending.safety)) ? pending.safety : 'RISKY',
    risk: riskFor(pending),
    summary: String(pending && pending.manualPrompt || pending && pending.safetyReason || issue.description || '').slice(0, 400),
    planSteps: steps,
    external: Boolean(pending && pending.external),
  };
}

function ttlHours() {
  const value = Number(process.env.APPROVAL_TTL_HOURS);
  return Number.isFinite(value) && value > 0 && value <= 24 * 365 ? value : 72;
}

export interface RequestApprovalInput {
  owner: any;
  projectId: any;
  pending: any;
  now?: Date;
  model?: any;
}

/**
 * Creates (or returns the still-pending equivalent of) an approval request.
 * Idempotent on project + planDigest so a retried setup run does not spam the
 * list or the notification webhooks.
 */
export async function requestApproval(input: RequestApprovalInput) {
  const { owner, projectId, pending } = input;
  const model = input.model || Approval;
  const now = input.now || new Date();
  if (!pending) throw new Error('No pending approval to record');
  const digest = planDigest(pending);
  const existing = await model.findOne({ owner, project: projectId, planDigest: digest, status: 'pending' }).lean();
  if (existing) return existing;
  const details = describePending(pending);
  const expiresAt = new Date(now.getTime() + ttlHours() * 60 * 60 * 1000);
  return model.create({
    owner,
    project: projectId,
    phase: details.phase,
    issueKey: details.issueKey,
    issueLabel: details.issueLabel,
    host: details.host,
    status: 'pending',
    safety: details.safety,
    risk: details.risk,
    summary: details.summary,
    planDigest: digest,
    requestedAt: now,
    expiresAt,
  });
}

/** Best-effort hook used by the setup orchestrators; never breaks a setup run. */
export async function notePendingApproval(project: any, pending: any, model: any = Approval) {
  try {
    if (!project || !pending) return null;
    const owner = project.owner;
    const projectId = project.id || project._id;
    if (!owner || !projectId) return null;
    const approval = await requestApproval({ owner, projectId, pending, model });
    if (pending && typeof pending === 'object') pending.approvalId = String(approval._id);
    void deliverEvent('approval.requested', {
      approvalId: String(approval._id),
      projectId: String(projectId),
      phase: approval.phase,
      issueKey: approval.issueKey,
      risk: approval.risk,
      summary: approval.summary,
      expiresAt: approval.expiresAt,
    }).catch(() => {});
    return approval;
  } catch {
    return null;
  }
}

export interface DecideApprovalInput {
  id: any;
  owner: any;
  projectId?: any;
  decision: 'approve' | 'reject';
  actor?: any;
  reason?: string;
  jobId?: any;
  now?: Date;
  model?: any;
  audit?: boolean;
}

/** Atomically moves one pending approval to a terminal decision. Returns null if it was already decided. */
export async function decideApproval(input: DecideApprovalInput) {
  const model = input.model || Approval;
  if (!(DECISIONS as readonly string[]).includes(input.decision)) throw new Error('decision must be approve or reject');
  const now = input.now || new Date();
  const query: any = { _id: input.id, owner: input.owner, status: 'pending' };
  if (input.projectId) query.project = input.projectId;
  const actor = input.actor || {};
  const doc = await model.findOneAndUpdate(
    query,
    {
      $set: {
        status: input.decision === 'approve' ? 'approved' : 'rejected',
        decidedAt: now,
        decidedBy: {
          id: String(actor.id || actor._id || ''),
          name: String(actor.name || ''),
          role: String(actor.role || ''),
        },
        reason: String(input.reason || '').slice(0, 1000),
        jobId: input.jobId ? String(input.jobId) : '',
      },
    },
    { new: true },
  );
  if (!doc) return null;
  if (input.audit !== false) {
    await recordAudit({
      actor: { id: actor.id || actor._id, name: actor.name, email: actor.email, role: actor.role },
      action: `approval.${doc.status}`,
      target: { id: String(doc._id), project: String(doc.project), issue: doc.issueKey },
    });
  }
  return doc;
}

/** Lazily expires stale pending requests. Never touches project state. */
export async function expireApprovals({ owner, projectId, now = new Date(), model = Approval }: any = {}) {
  const query: any = { status: 'pending', expiresAt: { $ne: null, $lt: now } };
  if (owner) query.owner = owner;
  if (projectId) query.project = projectId;
  const result = await model.updateMany(query, { $set: { status: 'expired', decidedAt: now } });
  return Number(result.modifiedCount || result.nModified || 0);
}

export async function listApprovals({ owner, projectId, status, limit = 50, model = Approval }: any = {}) {
  const query: any = { owner };
  if (projectId) query.project = projectId;
  if (status) query.status = status;
  const bounded = Math.min(200, Math.max(1, Number(limit) || 50));
  return model.find(query).sort({ requestedAt: -1 }).limit(bounded).lean();
}

export async function getApproval({ id, owner, model = Approval }: any = {}) {
  return model.findOne({ _id: id, owner }).lean();
}

export default {
  APPROVAL_STATUSES, DECISIONS, planDigest, describePending, requestApproval,
  notePendingApproval, decideApproval, expireApprovals, listApprovals, getApproval,
};
