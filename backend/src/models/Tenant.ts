import mongoose from 'mongoose';

/**
 * Tenant / Organization model.
 *
 * Each company / organization that uses KubeForge has its own Tenant document.
 * Tenants are created during company registration and are always server-created,
 * never accepted from a frontend request.
 *
 * A user may belong to multiple tenants via TenantMembership documents.
 */
const TenantSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    slug: { type: String, required: true, unique: true, lowercase: true, index: true },
    status: {
      type: String,
      enum: ['active', 'suspended', 'deactivated'],
      default: 'active',
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  },
  { timestamps: true },
);

// Prevent duplicate slug creation; slug is unique. Names need not be unique.
// Slug uniqueness is enforced by the `slug` field's unique index; registration
// generates a non-colliding slug server-side.

/** Document shape used by the API and UI. */
export interface TenantDocument {
  id: string;
  name: string;
  slug: string;
  status: 'active' | 'suspended' | 'deactivated';
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

const Tenant = (mongoose.models.Tenant || mongoose.model('Tenant', TenantSchema)) as mongoose.Model<TenantDocument>;

export default Tenant;