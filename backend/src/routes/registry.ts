import express from 'express';
import { requireRole } from '../middleware/auth.ts';
import {
  loadRegistry, clearRegistryCache, verifyProvidedBundle, listTemplates,
  findTemplate, findPlugin, RegistryError,
} from '../services/registryEngine.ts';

const router = express.Router();

function summary(registry: any) {
  return {
    source: registry.source,
    trusted: registry.trusted,
    signed: registry.signed,
    signatureRequired: registry.signatureRequired,
    keyId: registry.keyId,
    digest: registry.digest,
    loadedAt: registry.loadedAt,
    name: registry.bundle.name,
    schemaVersion: registry.bundle.schemaVersion,
    issuedAt: registry.bundle.issuedAt,
    templateCount: registry.bundle.templates.length,
    pluginCount: registry.bundle.plugins.length,
  };
}

function fail(res: any, err: any, next: any) {
  if (err instanceof RegistryError) return res.status(err.status || 400).json({ error: err.message });
  return next(err);
}

// GET /api/registry — registry status plus declarative content. Read-only.
router.get('/', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res, next) => {
  try {
    const registry = loadRegistry();
    return res.json({
      registry: summary(registry),
      templates: registry.bundle.templates,
      plugins: registry.bundle.plugins,
    });
  } catch (err) { return fail(res, err, next); }
});

router.get('/templates', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res, next) => {
  try {
    const registry = loadRegistry();
    const type = req.query.type ? String(req.query.type) : undefined;
    return res.json({ templates: listTemplates(registry, type) });
  } catch (err) { return fail(res, err, next); }
});

router.get('/templates/:id', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res, next) => {
  try {
    const template = findTemplate(loadRegistry(), String(req.params.id));
    if (!template) return res.status(404).json({ error: 'Template not found' });
    return res.json(template);
  } catch (err) { return fail(res, err, next); }
});

router.get('/plugins', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res, next) => {
  try {
    return res.json({ plugins: loadRegistry().bundle.plugins });
  } catch (err) { return fail(res, err, next); }
});

router.get('/plugins/:id', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), (req, res, next) => {
  try {
    const plugin = findPlugin(loadRegistry(), String(req.params.id));
    if (!plugin) return res.status(404).json({ error: 'Plugin not found' });
    return res.json(plugin);
  } catch (err) { return fail(res, err, next); }
});

// POST /api/registry/reload — re-read the configured registry (admin). Never executes plugin steps.
router.post('/reload', requireRole(['admin']), (req, res, next) => {
  try {
    clearRegistryCache();
    const registry = loadRegistry();
    return res.json({ registry: summary(registry), templates: registry.bundle.templates, plugins: registry.bundle.plugins });
  } catch (err) { return fail(res, err, next); }
});

// POST /api/registry/verify — verify a supplied bundle/signature without storing it (admin).
router.post('/verify', requireRole(['admin']), (req, res, next) => {
  try {
    const body = req.body || {};
    if (!body.bundle || typeof body.bundle !== 'object') return res.status(400).json({ error: 'bundle is required' });
    if (!body.signature) return res.status(400).json({ error: 'signature is required' });
    const keys = process.env.KF_REGISTRY_PUBLIC_KEYS || process.env.REGISTRY_PUBLIC_KEYS || '';
    if (!keys) return res.status(400).json({ error: 'No trusted registry public keys are configured' });
    const result = verifyProvidedBundle(body.bundle, body.signature, keys);
    return res.status(result.ok ? 200 : 400).json({
      ok: result.ok,
      keyId: result.keyId,
      digest: result.digest,
      error: result.error,
      registry: { name: result.bundle.name, templateCount: result.bundle.templates.length, pluginCount: result.bundle.plugins.length },
    });
  } catch (err) { return fail(res, err, next); }
});

export default router;
