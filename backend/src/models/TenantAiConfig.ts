import mongoose from 'mongoose';

/**
 * Per-tenant AI configuration. Independent per `tenantId`. No infrastructure secrets.
 * `overrides` holds only schema-validated, non-secret AI keys. `version` for cache invalidation.
 */
const TenantAiConfigSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, unique: true, index: true },
    overrides: { type: mongoose.Schema.Types.Mixed, default: {} },
    version: { type: Number, default: 1 },
    updatedBy: { type: String, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_d, ret) => {
        const out: Record<string, unknown> = { ...ret };
        delete out.__v;
        return out;
      },
    },
  },
);

/** Document shape used by the AI settings resolver. Only non-secret AI keys are stored. */
export interface TenantAiConfigDocument {
  tenantId: string;
  overrides?: Record<string, unknown>;
  version?: number;
  updatedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

const TenantAiConfig = (mongoose.models.TenantAiConfig
  || mongoose.model('TenantAiConfig', TenantAiConfigSchema)) as mongoose.Model<TenantAiConfigDocument>;

export default TenantAiConfig;
