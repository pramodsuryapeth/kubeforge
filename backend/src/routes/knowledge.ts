import express from 'express';
import mod_24 from '../services/aiClient.ts';
import { hasRole } from '../middleware/auth.ts';
import { isAllowlistedDynamicCommand, containsSecretMaterial } from '../services/dynamicAiGuard.ts';
import { isHardBlocked } from '../services/safetyEngine.ts';
import { getTenantId } from '../services/tenant.ts';
const {
  searchCommands,
  explainCommand,
  listDynamicKnowledge,
  proposeDynamicCandidate,
  approveDynamicKnowledge,
  rejectDynamicKnowledge,
  reportDynamicOutcome,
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

/** Re-run allow-list + destructive checks at approval time. */
async function revalidateCandidateForApproval(id: string, tenantId: string) {
  const data = await listDynamicKnowledge(tenantId);
  const container = data as Record<string, unknown> | null;
  const entries = (container && (container.entries || data)) || [];
  const candidate = Array.isArray(entries) ? entries.find((e: any) => String(e.id) === String(id)) : null;
  if (!candidate) return { ok: false, status: 404, error: 'No approvable candidate with that id' };
  const commands = Array.isArray(candidate.commands)
    ? candidate.commands
    : (candidate.remediation || []).map((s: any) => s && s.command).filter(Boolean);
  if (!commands.length) return { ok: false, status: 422, error: 'Candidate has no commands to approve' };
  const os = commandOs(candidate);
  for (const command of commands) {
    if (typeof command !== 'string' || !command.trim()) return { ok: false, status: 422, error: 'Candidate contains an empty command' };
    if (containsSecretMaterial(command)) return { ok: false, status: 422, error: 'Candidate command contains credential-like material' };
    if (!isAllowlistedDynamicCommand(command, os)) return { ok: false, status: 422, error: `Command is not on the reversible allow-list: ${command.slice(0, 160)}` };
    const hard = isHardBlocked({ os, remediation_plan: [{ command, dynamic: true }] });
    if (hard) return { ok: false, status: 422, error: `Command matches a destructive pattern: ${command.slice(0, 160)}` };
  }
  return { ok: true, candidate };
}

// GET /api/knowledge/dynamic — candidates, approved entries and rejections
router.get('/dynamic', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const data = await listDynamicKnowledge(getTenantId(req));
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
    }, getTenantId(req));
    if (!data) return unavailable(res, 'submit a dynamic knowledge candidate');
    return res.status(201).json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/approve — makes exact commands retrievable
router.post('/dynamic/:id/approve', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const tenantId = getTenantId(req);
    const check = await revalidateCandidateForApproval(req.params.id, tenantId);
    if (!check.ok) return res.status(check.status || 422).json({ error: check.error });
    const approvedBy = String(req.user.name || req.user.email || 'user').slice(0, 120);
    const data = await approveDynamicKnowledge(req.params.id, approvedBy, tenantId);
    if (!data) return res.status(404).json({ error: 'No approvable candidate with that id' });
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/reject — stops a candidate from returning
router.post('/dynamic/:id/reject', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const reason = String(req.body && req.body.reason || '').slice(0, 240);
    const data = await rejectDynamicKnowledge(req.params.id, reason, getTenantId(req));
    if (!data) return res.status(404).json({ error: 'No rejectable entry with that id' });
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/dynamic/:id/outcome — demote a repeatedly failing entry
router.post('/dynamic/:id/outcome', async (req, res, next) => {
  try {
    // Only privileged roles may demote/promote a global approved entry.
    if (!canPropose(req)) { res.status(403).json({ error: 'This account cannot record dynamic-knowledge outcomes' }); return; }
    const success = Boolean(req.body && req.body.success);
    const data = await reportDynamicOutcome(req.params.id, success, getTenantId(req));
    if (!data) return res.status(502).json({ error: 'KubeForge AI could not record that outcome' });
    return res.json(data);
  } catch (err) { return next(err); }
});

const SYSTEMS = ['', 'linux', 'windows', 'kubernetes'];

// POST /api/knowledge/commands/search — which documented command fits a task (any signed-in user; read-only)
router.post('/commands/search', async (req, res, next) => {
  try {
    const query = String(req.body?.query || '').trim();
    const system = String(req.body?.system || '');
    if (query.length < 2 || query.length > 300) return res.status(400).json({ error: 'Write the task in 2 to 300 characters' });
    if (!SYSTEMS.includes(system)) return res.status(400).json({ error: 'system must be linux, windows or kubernetes' });
    const data = await searchCommands(query, system);
    if (!data) return unavailable(res, 'search commands');
    return res.json(data);
  } catch (err) { return next(err); }
});

// POST /api/knowledge/commands/explain — what a command line does; it is never executed
router.post('/commands/explain', async (req, res, next) => {
  try {
    const command = String(req.body?.command || '').trim();
    if (!command || command.length > 4000) return res.status(400).json({ error: 'Paste a command of at most 4000 characters' });
    const data = await explainCommand(command);
    if (!data) return unavailable(res, 'explain this command');
    return res.json(data);
  } catch (err) { return next(err); }
});

export default router;
