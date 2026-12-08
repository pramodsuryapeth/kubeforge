import mongoose from 'mongoose';
const UserSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    // Google-only accounts have no password. The stable Google Account ID is
    // stored separately from email because an email address can be changed.
    passwordHash: { type: String, default: null },
    googleSub: { type: String, unique: true, sparse: true, index: true },
    emailVerified: { type: Boolean, default: false },
    picture: { type: String, default: null },
    // Account-level active flag. false = disabled/suspended. Default true for backward compat.
    active: { type: Boolean, default: true },
    // Session revocation version. Incrementing invalidates previously issued sessions.
    tokenVersion: { type: Number, default: 0 },
    // Multi-tenant SaaS: owning tenant. Membership is server-derived; never trust frontend tenantId.
    tenantId: { type: String, default: null, index: true },
    // Platform-wide role, separate from tenant-specific roles.
    // 'none' = regular user, 'platform_owner' = KubeForge platform owner.
    platformRole: { type: String, enum: ['none', 'platform_owner'], default: 'none' },
    // Per-tenant role is stored in TenantMembership, not in User.role.
    // User.role is retained for backward compatibility and single-tenant deployments.
    role: { type: String, enum: ['viewer', 'operator', 'approver', 'reviewer', 'admin'], default: 'viewer' },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (doc, ret) => {
        const out: Record<string, unknown> = { ...ret };
        delete out.passwordHash;
        delete out.__v;
        return out;
      },
    },
  },
);

export default mongoose.model('User', UserSchema);
