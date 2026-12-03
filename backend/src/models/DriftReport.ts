import mongoose from 'mongoose';

const ChangeSchema = new mongoose.Schema({
  host: { type: String, default: '' },
  kind: { type: String, required: true },
  field: { type: String, default: '' },
  from: { type: mongoose.Schema.Types.Mixed, default: null },
  to: { type: mongoose.Schema.Types.Mixed, default: null },
  severity: { type: String, enum: ['low', 'medium', 'high'], default: 'low' },
  detail: { type: String, default: '' },
}, { _id: false });

const DriftReportSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
    status: { type: String, enum: ['baseline', 'in-sync', 'drift', 'unknown'], default: 'unknown', index: true },
    severity: { type: String, enum: ['none', 'low', 'medium', 'high'], default: 'none' },
    baselineAt: { type: Date, default: null },
    checkedAt: { type: Date, default: new Date() },
    hostCount: { type: Number, default: 0 },
    summary: {
      added: { type: Number, default: 0 },
      removed: { type: Number, default: 0 },
      unreachable: { type: Number, default: 0 },
      changed: { type: Number, default: 0 },
      high: { type: Number, default: 0 },
      medium: { type: Number, default: 0 },
      low: { type: Number, default: 0 },
    },
    changes: { type: [ChangeSchema], default: [] },
    baselineSignature: { type: String, default: '' },
    currentSignature: { type: String, default: '' },
    // The normalised snapshot observed by this check. Kept so a baseline can be
    // accepted later without contacting hosts again.
    current: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true },
);

DriftReportSchema.index({ project: 1, checkedAt: -1 });

export default mongoose.model('DriftReport', DriftReportSchema);
