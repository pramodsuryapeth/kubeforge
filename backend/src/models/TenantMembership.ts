import mongoose from 'mongoose';

/**
 * TenantMembership model.
 *
 * Tracks a user's membership in a tenant organization, including their role
 * and status. One user can have multiple memberships (one per tenant).
 * One tenant can have multiple members.
 *
 * The compound index on (tenantId, userId) is unique to prevent duplicate
 * memberships and enforce one membership per user per tenant.
 */
const TenantMembershipSchema = new mongoose.Schema(
  {
    tenantId: { type: String, required: true, index: true },
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'User', index: true },
    role: {
      type: String,
      enum: ['admin', 'operator', 'approver', 'reviewer', 'viewer'],
      default: 'viewer',
    },
    status: {
      type: String,
      enum: ['active', 'invited', 'deactivated'],
      default: 'active',
    },
    joinedAt: { type: Date, default: Date.now },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

// Unique compound index: one membership per (tenantId, userId)
TenantMembershipSchema.index({ tenantId: 1, userId: 1 }, { unique: true, sparse: true });

/** Document shape used by the API and UI. */
export interface TenantMembershipDocument {
  id: string;
  tenantId: string;
  userId: string;
  role: 'admin' | 'operator' | 'approver' | 'reviewer' | 'viewer';
  status: 'active' | 'invited' | 'deactivated';
  joinedAt: Date;
  invitedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const TenantMembership = (mongoose.models.TenantMembership || mongoose.model('TenantMembership', TenantMembershipSchema)) as mongoose.Model<TenantMembershipDocument>;

export default TenantMembership;