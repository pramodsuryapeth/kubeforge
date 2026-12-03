import express from 'express';
import { requireRole } from '../middleware/auth.ts';
import {
  createWebhook, listWebhooks, deleteWebhook, deliverEvent, WEBHOOK_EVENTS,
} from '../services/webhooks.ts';

const router = express.Router();

router.get('/events', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res) => {
  res.json({ events: WEBHOOK_EVENTS });
});

router.get('/', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try { return res.json({ endpoints: await listWebhooks(req.user.id) }); } catch (err) { return next(err); }
});

// POST /api/webhooks — plaintext secret is returned exactly once
router.post('/', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const created = await createWebhook({ owner: req.user.id, ...(req.body || {}) });
    return res.status(201).json({
      endpoint: created.endpoint,
      secret: created.secret,
      warning: 'Store this signing secret now. It cannot be shown again.',
    });
  } catch (err: any) { return res.status(400).json({ error: err.message }); }
});

router.delete('/:id', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const removed = await deleteWebhook(req.params.id, req.user.id);
    if (!removed) return res.status(404).json({ error: 'Webhook endpoint not found' });
    return res.json({ endpoint: removed });
  } catch (err) { return next(err); }
});

// POST /api/webhooks/:id/test — sends a signed test delivery to that endpoint only
router.post('/:id/test', requireRole(['operator', 'approver', 'admin']), async (req, res, next) => {
  try {
    const endpoints = (await listWebhooks(req.user.id)).filter((e: any) => String(e._id) === String(req.params.id) && e.enabled);
    if (!endpoints.length) return res.status(404).json({ error: 'Webhook endpoint not found or disabled' });
    // Re-query through the model so the encrypted secret is available.
    const Model = (await import('../models/WebhookEndpoint.ts')).default;
    const docs = await Model.find({ _id: req.params.id, owner: req.user.id }).lean();
    if (!docs.length) return res.status(404).json({ error: 'Webhook endpoint not found' });
    const results = await deliverEvent('webhook.test', { message: 'KubeForge webhook test' }, { endpoints: docs });
    return res.json({ delivered: results.length, results });
  } catch (err) { return next(err); }
});

export default router;
