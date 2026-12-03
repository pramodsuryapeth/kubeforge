import express from 'express';
import { requireRole } from '../middleware/auth.ts';
import { renderPrometheus, snapshot } from '../services/metrics.ts';

const router = express.Router();

router.get('/', requireRole(['admin']), (req, res) => {
  if (req.query.format === 'json') return res.json({ metrics: snapshot() });
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  return res.send(renderPrometheus());
});

export default router;
