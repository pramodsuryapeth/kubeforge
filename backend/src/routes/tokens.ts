import express from 'express';
import { hasRole } from '../middleware/auth.ts';
import {
  createApiToken, listApiTokens, revokeApiToken, knownRole, roleRank,
} from '../services/apiTokens.ts';

const router = express.Router();

function isAdmin(req: any) {
  return hasRole(req.user, ['admin']);
}

// GET /api/tokens — own tokens; admin may pass ?all=true
router.get('/', async (req, res, next) => {
  try {
    const all = req.query.all === 'true' && isAdmin(req);
    return res.json({ tokens: await listApiTokens(req.user.id, { all }) });
  } catch (err) { return next(err); }
});

// POST /api/tokens — returns the plaintext token exactly once
router.post('/', async (req, res, next) => {
  try {
    const body = req.body || {};
    const role = knownRole(body.role || 'viewer');
    if (!role) return res.status(400).json({ error: 'role must be viewer, operator, approver, reviewer or admin' });
    // A token may never grant a higher role than the person creating it.
    if (roleRank(role) > roleRank(req.user.role)) {
      return res.status(403).json({ error: 'Cannot create a token with a higher role than your own' });
    }
    let created;
    try {
      created = await createApiToken({
        owner: req.user.id,
        name: body.name,
        role,
        scopes: body.scopes,
        expiresInDays: body.expiresInDays,
      });
    } catch (err: any) {
      return res.status(400).json({ error: err.message });
    }
    return res.status(201).json({
      token: created.token,
      tokenRecord: created.record,
      warning: 'Store this token now. It cannot be shown again.',
    });
  } catch (err) { return next(err); }
});

async function revoke(req: any, res: any, next: any) {
  try {
    const doc = await revokeApiToken(req.params.id, req.user.id, { all: isAdmin(req), actor: req.user.id });
    if (!doc) return res.status(404).json({ error: 'Token not found or already revoked' });
    return res.json({ token: doc });
  } catch (err) { return next(err); }
}

router.delete('/:id', revoke);
router.post('/:id/revoke', revoke);

export default router;
