import mongoose from 'mongoose';
const AuditEventSchema = new mongoose.Schema({
  actor: { id: { type: String, default: '' }, name: { type: String, default: '' }, email: { type: String, default: '' }, role: { type: String, default: 'viewer' } },
  action: { type: String, required: true, index: true },
  // Tenant scope for multi-tenant auditing. Empty for platform-level / legacy events.
  tenantId: { type: String, default: '', index: true },
  target: { type: mongoose.Schema.Types.Mixed, default: {} },
  result: { type: String, default: 'ok' },
  status: { type: Number, default: 200 },
  requestId: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now, index: true },
}, { timestamps: false, strict: true });
export default mongoose.model('AuditEvent', AuditEventSchema);