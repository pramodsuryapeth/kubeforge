import express from 'express';
import { requireRole, requirePlatformOwner } from '../middleware/auth.ts';
import { keyRingInfo, getKey } from '../services/kmsProvider.ts';
import { rotationStatus, rotateCredentials } from '../services/keyRotation.ts';

const router = express.Router();

// Key identities and rotation state only — never key material.
router.get('/', requirePlatformOwner, async (req, res, next) => {
  try {
    const info = keyRingInfo();
    return res.json({ ...info, ...(await rotationStatus()) });
  } catch (err) { return next(err); }
});

router.get('/health', requirePlatformOwner, async (req, res, next) => {
  try {
    const info = keyRingInfo();
    const activeKeyLoaded = Boolean(getKey(info.activeKeyId));
    return res.json({ ok: activeKeyLoaded, ...info });
  } catch (err: any) {
    return res.status(503).json({ ok: false, error: String(err && err.message || 'key ring unavailable').slice(0, 240) });
  }
});

// Dry-run by default. Send { "apply": true } to actually re-encrypt.
router.post('/rotate', requirePlatformOwner, async (req, res, next) => {
  try {
    const body = req.body || {};
    const apply = body.apply === true;
    const result = await rotateCredentials({
      dryRun: !apply,
      limit: Math.max(0, Math.min(10000, Number(body.limit) || 0)),
      actor: req.user,
    });
    return res.status(apply && result.failed.length ? 207 : 200).json(result);
  } catch (err) { return next(err); }
});

export default router;
