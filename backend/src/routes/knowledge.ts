import express from 'express';
import mod_24 from '../services/aiClient.ts';
import { hasRole, requireRole } from '../middleware/auth.ts';
import { isAllowlistedDynamicCommand, containsSecretMaterial } from '../services/dynamicAiGuard.ts';
import { isHardBlocked } from '../services/safetyEngine.ts';
const {
  listDynamicKnowledge,
  proposeDynamicCandidate,
  approveDynamicKnowledge,
  rejectDynamicKnowledge,
  reportDynamicOutcome,
  listTeacherProposals,
  proposeTeacherProposal,
  promoteTeacherProposal,
  rejectTeacherProposal,
} = mod_24;

const router = express.Router();

/**
 * Dynamic knowledge is writable and global, so it is gated:
 *  - signed-in user + operator/admin role to propose,
 *  - an explicitly configured reviewer to approve/reject,
 *  - AI_ADMIN_TOKEN server-to-server to the AI service,
 *  - commands re-validated against the allow-list + destructive checks
 *    at approval time and again at apply time (safetyEngine).
 *
 * S3 fix: approvals are no longer open when no reviewer is configured.
 */
function canPropose(req: any) {
  return hasRole(req.user, ['operator', 'approver', 'reviewer', 'admin']);
}

function configuredReviewers() {
  const emails = String(process.env.KNOWLEDGE_ADMIN_EMAILS || '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const roles = String(process.env.KNOWLEDGE_REVIEWER_ROLES || '')
    .split(',').map((r) => r.trim().toLowerCase()).filter(Boolean);
  return { emails, roles, configured: emails.length > 0 || roles.length > 0 };
}

function canReview(req: any) {
  const user = req.user || {};
  const email = String(user.email || '').toLowerCase();
  const role = String(user.role || 'viewer').toLowerCase();
  const { emails, roles, configured } = configuredReviewers();
  // Refuse approvals when no reviewer is configured.
  if (!configured && role !== 'admin') return false;
  if (role === 'admin') return true;
  if (!hasRole(user, ['approver', 'reviewer', 'admin'])) return false;
  if (emails.includes(email)) return true;
  if (roles.includes(role)) return true;
  return false;
}

function denyIfNotProposer(req: any, res: any) {
  if (canPropose(req)) return false;
  res.status(403).json({ error: 'This account cannot propose dynamic knowledge' });
  return true;
}

function denyIfNotReviewer(req: any, res: any) {
  if (canReview(req)) return false;
  res.status(403).json({ error: 'This account cannot review dynamic knowledge; configure a reviewer role/email' });
  return true;
}

function unavailable(res: any, action: any) {
  res.status(502).json({ error: `KubeForge AI could not ${action}` });
}

function commandOs(candidate: any) {
  return String((candidate && (candidate.os || candidate.os_list?.[0])) || 'linux').toLowerCase() === 'windows' ? 'windows' : 'linux';
}

/** Shared allow-list + destructive + secret check used at promotion/approval. */
function commandListProblem(commands: any, os: string) {
  if (!Array.isArray(commands) || !commands.length) return 'Candidate has no commands to approve';
  for (const command of commands) {
    if (typeof command !== 'string' || !command.trim()) return 'Candidate contains an empty command';
    if (containsSecretMaterial(command)) return 'Candidate command contains credential-like material';
    if (!isAllowlistedDynamicCommand(command, os)) return `Command is not on the reversible allow-list: ${command.slice(0, 160)}`;
    const hard = isHardBlocked({ os, remediation_plan: [{ command, dynamic: true }] });
    if (hard) return `Command matches a destructive pattern: ${command.slice(0, 160)}`;
  }
  return null;
}

/** Re-run allow-list + destructive checks at approval time. */
async function revalidateCandidateForApproval(id: string) {
  const data = await listDynamicKnowledge();
  const entries = (data && ((data as { entries?: unknown }).entries || data)) || [];
  const candidate = Array.isArray(entries) ? entries.find((e: any) => String(e.id) === String(id)) : null;
  if (!candidate) return { ok: false, status: 404, error: 'No approvable candidate with that id' };
  const commands = Array.isArray(candidate.commands)
    ? candidate.commands
    : (candidate.remediation || []).map((s: any) => s && s.command).filter(Boolean);
  const problem = commandListProblem(commands, commandOs(candidate));
  if (problem) return { ok: false, status: 422, error: problem };
  return { ok: true, candidate };
}

/**
 * A teacher proposal is inert, but promotion must not create a candidate that
 * could never pass the gate. Re-check the stored commands before attesting.
 */
async function revalidateTeacherProposalForPromotion(id: string) {
  const data = await listTeacherProposals();
  const proposals = (data && (data as { proposals?: unknown }).proposals) || [];
  const proposal = Array.isArray(proposals) ? proposals.find((p: any) => String(p.id) === String(id)) : null;
  if (!proposal) return { ok: false, status: 404, error: 'No teacher proposal with that id' };
  if (proposal.status !== 'proposed') return { ok: false, status: 409, error: `Proposal is already ${proposal.status}` };
  const os = String((proposal.context && proposal.context.os) || 'linux').toLowerCase() === 'windows' ? 'windows' : 'linux';
  const problem = commandListProblem(proposal.commands, os);
  if (problem) return { ok: false, status: 422, error: problem };
  return { ok: true, proposal };
}

// GET /api/knowledge/dynamic — candidates, approved entries and rejections
router.get('/dynamic', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const data = await listDynamicKnowledge();
    if (!data) return unavailable(res, 'list dynamic knowledge');
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic — submit a verified fix for review
router.post('/dynamic', async (req, res, next) => {
  try {
    if (denyIfNotProposer(req, res)) return;
    const { signature, failure, root_cause, matched_id, risk_level, context, commands } = req.body || {};
    if (!String(signature || '').trim() || !Array.isArray(commands) || !commands.length) {
      return res.status(400).json({ error: 'signature and at least one command are required' });
    }
    // Do not let a proposer mark arbitrary commands as auto-safe; reviewer + apply gate decide.
    const data = await proposeDynamicCandidate({
      signature, failure, root_cause, matched_id, risk_level: risk_level || 'medium', context, commands,
    });
    if (!data) return unavailable(res, 'submit a dynamic knowledge candidate');
    return res.status(201).json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/approve — makes exact commands retrievable
router.post('/dynamic/:id/approve', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const check = await revalidateCandidateForApproval(req.params.id);
    if (!check.ok) return res.status(check.status || 422).json({ error: check.error });
    const approvedBy = String(req.user.name || req.user.email || 'user').slice(0, 120);
    const data = await approveDynamicKnowledge(req.params.id, approvedBy);
    if (!data) return res.status(404).json({ error: 'No approvable candidate with that id' });
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/reject — stops a candidate from returning
router.post('/dynamic/:id/reject', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const reason = String(req.body && req.body.reason || '').slice(0, 240);
    const data = await rejectDynamicKnowledge(req.params.id, reason);
    if (!data) return res.status(404).json({ error: 'No rejectable entry with that id' });
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/outcome — demote a repeatedly failing entry
// Security: a reviewer/approver role (admin, or a configured KNOWLEDGE_ADMIN_EMAILS / KNOWLEDGE_REVIEWER_ROLES
// reviewer with approver/reviewer role) is required; a plain viewer/operator is rejected with 403.
router.post('/dynamic/:id/outcome', requireRole(['approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const success = Boolean(req.body && req.body.success);
    const data = await reportDynamicOutcome(req.params.id, success);
    if (!data) return res.status(502).json({ error: 'KubeForge AI could not record that outcome' });
    return res.json(data);
  } catch (err) { return next(err); }
});

// GET /api/knowledge/teacher — inert BYO teacher proposals
router.get('/teacher', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const data = await listTeacherProposals();
    if (!data) return unavailable(res, 'list teacher proposals');
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/teacher — submit a proposal generated by your own model
router.post('/teacher', async (req, res, next) => {
  try {
    if (denyIfNotProposer(req, res)) return;
    const body = req.body || {};
    if (!String(body.signature || '').trim() || !Array.isArray(body.commands) || !body.commands.length) {
      return res.status(400).json({ error: 'signature and at least one command are required' });
    }
    const data = await proposeTeacherProposal(body);
    if (!data) return res.status(502).json({ error: 'KubeForge AI could not store that teacher proposal' });
    return res.status(201).json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/teacher/:id/promote — attest host verification; creates a candidate only
router.post('/teacher/:id/promote', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    if (!req.body || req.body.verified !== true) {
      return res.status(400).json({ error: 'Set verified=true only after running the proposed commands on a host' });
    }
    const check = await revalidateTeacherProposalForPromotion(req.params.id);
    if (!check.ok) return res.status(check.status || 422).json({ error: check.error });
    const verifiedBy = String(req.user.name || req.user.email || 'user').slice(0, 120);
    const data = await promoteTeacherProposal(req.params.id, verifiedBy);
    if (!data) return res.status(502).json({ error: 'KubeForge AI could not promote that proposal' });
    return res.status(201).json({
      ...data,
      note: 'A dynamic candidate was created. It is not retrievable or executable until approved.',
    });
  } catch (err) { return next(err); }
});

// POST /api/knowledge/teacher/:id/reject — retire a proposal
router.post('/teacher/:id/reject', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const reason = String(req.body && req.body.reason || '').slice(0, 240);
    const data = await rejectTeacherProposal(req.params.id, reason);
    if (!data) return res.status(404).json({ error: 'No rejectable teacher proposal with that id' });
    return res.json(data);
  } catch (err) { return next(err); }
});

export default router;
