import mongoose from 'mongoose';

/**
 * Platform-level AI settings. Singleton document `_id: 'platform'`.
 * These are user-customizable toggles; secrets and infra values stay in `.env`.
 * `resolveAiConfig` merges them (platform defaults < tenant overrides <
 * mandatory restrictions) and the backend forwards the result to the AI service
 * per request, so edits take effect without a redeploy.
 */
const AiSettingsSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: true },
    dynamicInvestigationEnabled: { type: Boolean, default: true },
    dynamicApplyEnabled: { type: Boolean, default: true },
    dynamicKbEnabled: { type: Boolean, default: true },
    highLevelReasoningEnabled: { type: Boolean, default: true },
    highLevelModelReviewEnabled: { type: Boolean, default: false },
    localModelEnabled: { type: Boolean, default: true },
    localModel: { type: String, default: 'qwen2.5:3b-instruct' },
    localEmbeddingsEnabled: { type: Boolean, default: false },
    casesEnabled: { type: Boolean, default: true },
    maxCases: { type: Number, default: 250 },
    maxDynamicKbEntries: { type: Number, default: 200 },
    // Allow-listed read-only probes etc. remain enforced by the safety gate regardless.
    allowDynamicProbes: { type: Boolean, default: true },
    allowModelReviewLowerConfidenceOnly: { type: Boolean, default: true },
  },
  { _id: false },
);

/** Document shape used by the AI settings resolver. No secret values are stored here. */
export interface PlatformSettingsDocument {
  key: string;
  ai?: Record<string, unknown>;
  mandatoryRestrictions?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

const PlatformSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'platform', unique: true, index: true },
    ai: { type: AiSettingsSchema, default: () => ({}) },
    // Platform-owner mandatory restrictions applied LAST; cannot be overridden per tenant. No secrets.
    mandatoryRestrictions: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        const out: Record<string, unknown> = { ...ret };
        delete out.__v;
        return out;
      },
    },
  },
);

const PlatformSettings = (mongoose.models.PlatformSettings
  || mongoose.model('PlatformSettings', PlatformSettingsSchema)) as mongoose.Model<PlatformSettingsDocument>;

export default PlatformSettings;
