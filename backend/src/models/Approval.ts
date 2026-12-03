import mongoose from 'mongoose';

/**
 * Durable record of one approval request. `Project.pendingApproval` is the
 * live gate used by the setup orchestrator; this collection is the audit trail
 * and lets an operator see/decide a request without replaying logs.
 *
 * The stored shape deliberately excludes raw command output and credentials.
 */
const ApprovalSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    phase: { type: String, required: true },
    issueKey: { type: String, default: '' },
    issueLabel: { type: String, default: '' },
    host: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'rejected', 'expired'], default: 'pending', index: true },
    safety: { type: String, enum: ['SAFE', 'RISKY', 'BLOCKED'], default: 'RISKY' },
    risk: { type: String, enum: ['low', 'medium', 'high'], default: 'medium' },
    summary: { type: String, default: '' },
    planDigest: { type: String, required: true, index: true },
    requestedAt: { type: Date, default: Date.now, index: true },
    expiresAt: { type: Date, default: null },
    decidedAt: { type: Date, default: null },
    decidedBy: {
      id: { type: String, default: '' },
      name: { type: String, default: '' },
      role: { type: String, default: '' },
    },
    reason: { type: String, default: '' },
    jobId: { type: String, default: '' },
  },
  { timestamps: true },
);

ApprovalSchema.index({ project: 1, status: 1, requestedAt: -1 });

ApprovalSchema.set('toJSON', {
  transform: (_doc, ret) => ret,
});

export default mongoose.model('Approval', ApprovalSchema);
