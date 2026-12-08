import express from 'express';
import AuditEvent from '../models/AuditEvent.ts';
import { requirePlatformOwner } from '../middleware/auth.ts';
const router = express.Router();
router.get('/', requirePlatformOwner, async (req,res,next)=>{ try { const limit=Math.min(200,Math.max(1,Number(req.query.limit)||100)); return res.json({events: await AuditEvent.find({}).sort({createdAt:-1}).limit(limit).lean()}); } catch(err){ return next(err); } });
export default router;
