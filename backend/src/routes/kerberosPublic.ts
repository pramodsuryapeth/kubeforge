import express from 'express';
import Project from '../models/Project.ts';
import kerberos from '../install/kerberos.ts';
const router = express.Router();

async function dcAuth(req: any, res: any) {
  const id = String(req.query.project || '');
  let project = null;
  try { project = await Project.findById(id); } catch { project = null; }
  if (!project || !project.kerberos || !kerberos.tokenOk(id, kerberos.bearer(req))) { res.status(401).json({ error: 'Unauthorized' }); return null; }
  return project;
}

router.get('/config', async (req, res, next) => {
  try { const project = await dcAuth(req, res); if (project) res.json(kerberos.configResponse(project)); } catch (err) { next(err); }
});

router.post('/worker-ready', async (req, res, next) => {
  try {
    const project = await dcAuth(req, res);
    if (!project) return;
    const ip = req.body && req.body['dc info file transfer host'];
    if (!ip) { res.status(400).json({ error: 'Missing "dc info file transfer host"' }); return; }
    res.status(202).json(kerberos.workerReady(project, String(ip)));
  } catch (err) { next(err); }
});

export default router;
