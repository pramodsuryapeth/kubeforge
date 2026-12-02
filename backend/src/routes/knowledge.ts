import express from 'express';
import mod_24 from '../services/aiClient.ts';
const {
  listDynamicKnowledge,
  proposeDynamicCandidate,
  approveDynamicKnowledge,
  rejectDynamicKnowledge,
  reportDynamicOutcome,
} = mod_24;

const router = express.Router();

/**
 * Dynamic knowledge is writable, so it is gated twice: the backend requires a
 * signed-in user, and the AI service requires AI_ADMIN_TOKEN. Set
 * KNOWLEDGE_ADMIN_EMAILS to a comma-separated list to restrict review to those
 * accounts; when unset, any signed-in user may review candidates.
 */
function canReview(req: any) {
  const allow = String(process.env.KNOWLEDGE_ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  if (!allow.length) return true;
  return allow.includes(String(req.user && req.user.email || '').toLowerCase());
}

function denyIfNotReviewer(req: any, res: any) {
  if (canReview(req)) return false;
  res.status(403).json({ error: 'This account cannot review dynamic knowledge' });
  return true;
}

function unavailable(res: any, action: any) {
  res.status(502).json({ error: `KubeForge AI could not ${action}` });
}

// GET /api/knowledge/dynamic — candidates, approved entries and rejections
router.get('/dynamic', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const data = await listDynamicKnowledge();
    if (!data) return unavailable(res, 'list dynamic knowledge');
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

// POST /api/knowledge/dynamic — submit a verified fix for review
router.post('/dynamic', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const { signature, failure, root_cause, matched_id, risk_level, context, commands } = req.body || {};
    if (!String(signature || '').trim() || !Array.isArray(commands) || !commands.length) {
      return res.status(400).json({ error: 'signature and at least one command are required' });
    }
    const data = await proposeDynamicCandidate({
      signature, failure, root_cause, matched_id, risk_level, context, commands,
    });
    if (!data) return unavailable(res, 'submit a dynamic knowledge candidate');
    return res.status(201).json(data);
  } catch (err) {
    return next(err);
  }
});

// POST /api/knowledge/dynamic/:id/approve — makes exact commands retrievable
router.post('/dynamic/:id/approve', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const approvedBy = String(req.user.name || req.user.email || 'user').slice(0, 120);
    const data = await approveDynamicKnowledge(req.params.id, approvedBy);
    if (!data) return res.status(404).json({ error: 'No approvable candidate with that id' });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

// POST /api/knowledge/dynamic/:id/reject — stops a candidate from returning
router.post('/dynamic/:id/reject', async (req, res, next) => {
  try {
    if (denyIfNotReviewer(req, res)) return;
    const reason = String(req.body && req.body.reason || '').slice(0, 240);
    const data = await rejectDynamicKnowledge(req.params.id, reason);
    if (!data) return res.status(404).json({ error: 'No rejectable entry with that id' });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

// POST /api/knowledge/dynamic/:id/outcome — demote a repeatedly failing entry
router.post('/dynamic/:id/outcome', async (req, res, next) => {
  try {
    const success = Boolean(req.body && req.body.success);
    const data = await reportDynamicOutcome(req.params.id, success);
    if (!data) return res.status(502).json({ error: 'KubeForge AI could not record that outcome' });
    return res.json(data);
  } catch (err) {
    return next(err);
  }
});

export default router;
