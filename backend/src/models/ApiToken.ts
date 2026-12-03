import mongoose from 'mongoose';

/**
 * A scoped API token. Only a SHA-256 hash is stored; the plaintext `kf_...`
 * value is returned once at creation and can never be recovered.
 */
const ApiTokenSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    prefix: { type: String, required: true, index: true },
    tokenHash: { type: String, required: true, unique: true, index: true },
    role: { type: String, enum: ['viewer', 'operator', 'approver', 'reviewer', 'admin'], default: 'viewer' },
    scopes: { type: [String], default: [] },
    expiresAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    revokedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

ApiTokenSchema.index({ owner: 1, createdAt: -1 });

ApiTokenSchema.set('toJSON', {
  virtuals: true,
  transform: (_doc, ret) => {
    delete (ret as { tokenHash?: unknown }).tokenHash;
    return ret;
  },
});

export default mongoose.model('ApiToken', ApiTokenSchema);
