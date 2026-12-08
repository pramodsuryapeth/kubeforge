import PlatformSettings from '../models/PlatformSettings.ts';
import TenantAiConfig from '../models/TenantAiConfig.ts';

const flag = (name: string, def: boolean) => {
  const v = process.env[name];
  if (v === undefined || v === '') return def;
  return String(v).toLowerCase() === 'true';
};

export interface EffectiveAiSettings {
  enabled: boolean;
  dynamicInvestigationEnabled: boolean;
  dynamicApplyEnabled: boolean;
  dynamicKbEnabled: boolean;
  highLevelReasoningEnabled: boolean;
  highLevelModelReviewEnabled: boolean;
  localModelEnabled: boolean;
  localModel: string;
  localEmbeddingsEnabled: boolean;
  casesEnabled: boolean;
  maxCases: number;
  maxDynamicKbEntries: number;
  allowDynamicProbes: boolean;
  allowModelReviewLowerConfidenceOnly: boolean;
}

// ---- schema validation. Explicit false and 0 are preserved; invalid falls back. ----
const BOOL_KEYS = ['enabled','dynamicInvestigationEnabled','dynamicApplyEnabled','dynamicKbEnabled','highLevelReasoningEnabled','highLevelModelReviewEnabled','localModelEnabled','localEmbeddingsEnabled','casesEnabled','allowDynamicProbes','allowModelReviewLowerConfidenceOnly'] as const;
const NUM_KEYS = { maxCases: { min: 0, max: 100000 }, maxDynamicKbEntries: { min: 0, max: 100000 } } as const;
/** Every non-secret AI key that may appear in a tenant/platform override layer. */
export const AI_OVERRIDE_KEYS: readonly (keyof EffectiveAiSettings)[] = [
  ...BOOL_KEYS,
  ...(Object.keys(NUM_KEYS) as (keyof typeof NUM_KEYS)[]),
  'localModel',
];
// Infrastructure secrets are NEVER tenant-configurable keys.
const SECRET_PREFIXES = ['AI_ADMIN_TOKEN','CREDENTIAL','JWT','MONGODB','LOCAL_MODEL_URL','KUBESPRAY','RKE2','KF_','SECRET','KEY','TOKEN','PASSWORD'];

function sanitizeOverrides(input: unknown): Partial<EffectiveAiSettings> {
  const out: Partial<EffectiveAiSettings> = {};
  if (!input || typeof input !== 'object') return out;
  const obj = input as Record<string, unknown>;
  for (const k of BOOL_KEYS) {
    if (k in obj) {
      const v = obj[k];
      if (typeof v === 'boolean') out[k] = v;           // explicit false respected
      else if (v === 'false') out[k] = false;           // string false respected
      else if (v === 'true') out[k] = true;
      // anything else: ignore (fallback)
    }
  }
  for (const k of Object.keys(NUM_KEYS) as (keyof typeof NUM_KEYS)[]) {
    if (k in obj) {
      const n = Number(obj[k]);
      if (Number.isFinite(n)) {                         // explicit 0 respected
        const { min, max } = NUM_KEYS[k];
        out[k] = Math.max(min, Math.min(max, n));
      }
    }
  }
  if (typeof obj.localModel === 'string' && obj.localModel.trim()) out.localModel = obj.localModel.trim().slice(0, 120);
  return out;
}

function envDefaults(): EffectiveAiSettings {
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
    maxCases: Number(process.env.MAX_CASES ?? 250),
    maxDynamicKbEntries: Number(process.env.MAX_DYNAMIC_KB_ENTRIES ?? 200),
    allowDynamicProbes: true,
    allowModelReviewLowerConfidenceOnly: true,
  };
}

export interface ResolvedAiConfig {
  tenantId: string;
  config: EffectiveAiSettings;
  source: Record<string, 'mandatory' | 'tenant' | 'platform' | 'env' | 'default'>;
  version: number;
}

/** Resolved config plus the raw (non-secret) layers, for the Settings UI. */
export interface AiConfigDetail extends ResolvedAiConfig {
  tenantOverrides: Partial<EffectiveAiSettings>;
  platformDefaults: Partial<EffectiveAiSettings>;
  mandatoryRestrictions: Partial<EffectiveAiSettings>;
}

interface ConfigLayers {
  config: EffectiveAiSettings;
  source: ResolvedAiConfig['source'];
  version: number;
  tenantOverrides: Partial<EffectiveAiSettings>;
  platformDefaults: Partial<EffectiveAiSettings>;
  mandatoryRestrictions: Partial<EffectiveAiSettings>;
}

/**
 * Centralized resolver. Priority:
 *   mandatory platform restrictions (LAST, cannot be overridden)
 *   > tenant overrides
 *   > platform defaults
 *   > legacy env fallback
 *   > hardcoded defaults
 * No infrastructure secrets. No duplication. `.env` fallback retained.
 */
async function loadConfigLayers(tenantId: string): Promise<ConfigLayers> {
  const base = envDefaults();                                  // legacy env fallback
  const source: ResolvedAiConfig['source'] = {};
  for (const k of Object.keys(base) as (keyof EffectiveAiSettings)[]) source[k] = 'env';

  let platformDefaults: Partial<EffectiveAiSettings> = {};
  let mandatoryRestrictions: Partial<EffectiveAiSettings> = {};
  try {
    const p = await PlatformSettings.findOne({ key: 'platform' }).lean();
    platformDefaults = sanitizeOverrides(p?.ai ?? {});
    mandatoryRestrictions = sanitizeOverrides(p?.mandatoryRestrictions ?? {});
  } catch { /* fallback to env */ }

  let tenantOverrides: Partial<EffectiveAiSettings> = {};
  let tenantVersion = 0;
  try {
    const t = await TenantAiConfig.findOne({ tenantId: String(tenantId) }).lean();
    tenantOverrides = sanitizeOverrides(t?.overrides ?? {});
    tenantVersion = Number(t?.version || 0);
  } catch { /* fallback */ }

  const config = { ...base } as EffectiveAiSettings;
  const apply = (obj: Partial<EffectiveAiSettings>, label: 'platform' | 'tenant' | 'mandatory') => {
    for (const k of Object.keys(obj) as (keyof EffectiveAiSettings)[]) {
      const value = obj[k];
      if (value === undefined) continue;
      Object.assign(config, { [k]: value });
      source[k] = label;
    }
  };
  apply(platformDefaults, 'platform');
  apply(tenantOverrides, 'tenant');
  apply(mandatoryRestrictions, 'mandatory');                   // owner restrictions win

  return { config, source, version: tenantVersion, tenantOverrides, platformDefaults, mandatoryRestrictions };
}

export async function resolveAiConfig(tenantId: string): Promise<ResolvedAiConfig> {
  const { config, source, version } = await loadConfigLayers(tenantId);
  return { tenantId: String(tenantId), config, source, version };
}

/** Effective config + the non-secret layers the Settings UI needs to render overrides. */
export async function getAiConfigDetail(tenantId: string): Promise<AiConfigDetail> {
  const layers = await loadConfigLayers(tenantId);
  return {
    tenantId: String(tenantId),
    config: layers.config,
    source: layers.source,
    version: layers.version,
    tenantOverrides: layers.tenantOverrides,
    platformDefaults: layers.platformDefaults,
    mandatoryRestrictions: layers.mandatoryRestrictions,
  };
}

/** Backward-compatible singleton helper. */
export async function getAiSettings(tenantId?: string): Promise<EffectiveAiSettings> {
  if (tenantId) return (await resolveAiConfig(tenantId)).config;
  // legacy: platform-only resolution (no tenant)
  const base = envDefaults();
  try {
    const p = await PlatformSettings.findOne({ key: 'platform' }).lean();
    return { ...base, ...sanitizeOverrides(p?.ai ?? {}) };
  } catch { return base; }
}

export { SECRET_PREFIXES, sanitizeOverrides };
