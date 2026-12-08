import express from 'express';
import PlatformSettings from '../models/PlatformSettings.ts';
import { hasRole, requireRole, requirePlatformOwner } from '../middleware/auth.ts';
import TenantAiConfig from '../models/TenantAiConfig.ts';
import { AI_OVERRIDE_KEYS, getAiConfigDetail, sanitizeOverrides } from '../services/platformSettings.ts';
import type { AiConfigDetail } from '../services/platformSettings.ts';
import { getTenantId, assertTenantScope, requireTenantMembership } from '../services/tenant.ts';

const router = express.Router();

/** Public (non-secret) response body. `ai` keeps the original API field name. */
function settingsView(detail: AiConfigDetail) {
  const { config, ...rest } = detail;
  return { ...rest, ai: config };
}

function bool(v: unknown, def: boolean) { return typeof v === 'boolean' ? v : def; }

function asString(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function readBody(req: express.Request): Record<string, unknown> {
  const raw: unknown = req.body;
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
}

// Non-secret AI toggles pulled from `.env` for the Settings page to reflect current env defaults.
function envDefaults() {
  const flag = (name: string, def: boolean) => String(process.env[name] ?? '').toLowerCase() === 'true' || (process.env[name] === undefined ? def : String(process.env[name]).toLowerCase() === 'true');
  return {
    enabled: true,
    dynamicInvestigationEnabled: flag('DYNAMIC_INVESTIGATION_ENABLED', true),
    dynamicApplyEnabled: flag('DYNAMIC_APPLY_ENABLED', true),
    dynamicKbEnabled: flag('DYNAMIC_KB_ENABLED', true),
    highLevelReasoningEnabled: flag('HIGH_LEVEL_REASONING_ENABLED', true),
    highLevelModelReviewEnabled: flag('HIGH_LEVEL_MODEL_REVIEW_ENABLED', false),
    localModelEnabled: flag('LOCAL_MODEL_ENABLED', true),
    localModel: process.env.LOCAL_MODEL || 'qwen2.5:3b-instruct',
    localEmbeddingsEnabled: flag('LOCAL_EMBEDDINGS_ENABLED', false),
    casesEnabled: flag('CASES_ENABLED', true),
    maxCases: Number(process.env.MAX_CASES || 250),
    maxDynamicKbEntries: Number(process.env.MAX_DYNAMIC_KB_ENTRIES || 200),
    allowDynamicProbes: true,
    allowModelReviewLowerConfidenceOnly: true,
  };
}

// GET /api/settings/ai — effective AI config for the AUTHENTICATED tenant (resolved). No secrets.
router.get('/ai', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const tenantId = getTenantId(req);
    const suppliedQuery = asString(req.query.tenantId);
    assertTenantScope(req, suppliedQuery);
    const detail = await getAiConfigDetail(tenantId);
    return res.json({
      ...settingsView(detail),
      envKeys: envKeyList(),
      // Roles are advisory for the UI; every write route re-checks server-side.
      canEditTenant: hasRole(req.user, ['operator', 'approver', 'reviewer', 'admin']),
      canEditPlatform: req.user?.platformRole === 'platform_owner',
    });
  } catch (err) { return next(err); }
});

// PUT /api/settings/ai — write PER-TENANT overrides to TenantAiConfig. tenantId is server-derived; ignore frontend.
router.put('/ai', requireRole(['operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const body = readBody(req);
    const tenantId = getTenantId(req);
    const supplied = asString(body.tenantId) ?? asString(req.query.tenantId);
    assertTenantScope(req, supplied); // reject spoofed tenant
    await requireTenantMembership(req, tenantId);
    // Only validated, non-secret AI keys are stored. Keys omitted here inherit
    // from platform defaults / env again (that is how "reset" works).
    const overrides = sanitizeOverrides(body.ai !== undefined ? body.ai : body);
    await TenantAiConfig.findOneAndUpdate(
      { tenantId },
      { $set: { overrides, updatedBy: String(req.user?.id || req.user?.email || '') }, $inc: { version: 1 }, $setOnInsert: { tenantId } },
      { new: true, upsert: true },
    ).lean();
    return res.json(settingsView(await getAiConfigDetail(tenantId)));
  } catch (err) { return next(err); }
});

// DELETE /api/settings/ai — clear the tenant's overrides so it inherits platform/env again.
router.delete('/ai', requireRole(['operator', 'approver', 'reviewer', 'admin']), async (req, res, next) => {
  try {
    const tenantId = getTenantId(req);
    assertTenantScope(req, asString(req.query.tenantId));
    await requireTenantMembership(req, tenantId);
    await TenantAiConfig.findOneAndUpdate(
      { tenantId },
      { $set: { overrides: {}, updatedBy: String(req.user?.id || req.user?.email || '') }, $inc: { version: 1 }, $setOnInsert: { tenantId } },
      { new: true, upsert: true },
    ).lean();
    return res.json(settingsView(await getAiConfigDetail(tenantId)));
  } catch (err) { return next(err); }
});

// PUT /api/settings/ai/platform — PLATFORM-OWNER admin only: global defaults + mandatory restrictions. No secrets.
router.put('/ai/platform', requirePlatformOwner, async (req, res, next) => {
  try {
    const body = readBody(req);
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, ''> = {};
    // `defaults` replaces the platform layer: keys absent from the payload fall
    // back to env/defaults again (an explicit "inherit" reset).
    if (body.defaults && typeof body.defaults === 'object') {
      const defaults = sanitizeOverrides(body.defaults);
      for (const k of AI_OVERRIDE_KEYS) {
        if (k in defaults) $set[`ai.${k}`] = defaults[k];
        else $unset[`ai.${k}`] = '';
      }
    }
    if (body.mandatoryRestrictions !== undefined) {
      $set.mandatoryRestrictions = sanitizeOverrides(body.mandatoryRestrictions);
    }
    const update: Record<string, unknown> = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;
    if (Object.keys(update).length) {
      await PlatformSettings.findOneAndUpdate(
        { key: 'platform' },
        { ...update, $setOnInsert: { key: 'platform' } },
        { new: true, upsert: true },
      );
    }
    // Return the caller's effective view so the UI can refresh immediately.
    return res.json(settingsView(await getAiConfigDetail(getTenantId(req))));
  } catch (err) { return next(err); }
});

/** Non-secret `.env` keys for AI the operator may customize; secrets are NOT here. */
function envKeyList() {
  return [
    'AI_SERVICE_URL', 'AI_TIMEOUT_MS',
    'DYNAMIC_INVESTIGATION_ENABLED', 'DYNAMIC_APPLY_ENABLED', 'DYNAMIC_KB_ENABLED', 'MAX_DYNAMIC_KB_ENTRIES',
    'HIGH_LEVEL_REASONING_ENABLED', 'HIGH_LEVEL_MODEL_REVIEW_ENABLED',
    'LOCAL_MODEL_ENABLED', 'LOCAL_MODEL', 'LOCAL_MODEL_URL', 'LOCAL_MODEL_TIMEOUT', 'LOCAL_MODEL_MAX_PROMPT',
    'LOCAL_EMBEDDINGS_ENABLED', 'LOCAL_EMBEDDINGS_MODEL', 'LOCAL_EMBEDDINGS_URL',
    'CASES_ENABLED', 'CASES_PATH', 'MAX_CASES',
    'KNOWLEDGE_ADMIN_EMAILS', 'KNOWLEDGE_REVIEWER_ROLES',
    // Secrets — set in `.env`/Vercel, never via this API: CREDENTIAL_ENCRYPTION_KEY, JWT_SECRET, AI_ADMIN_TOKEN, ...
  ];
}

export default router;
