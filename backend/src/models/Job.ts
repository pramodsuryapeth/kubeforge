import mongoose from 'mongoose';
const JobSchema = new mongoose.Schema({
  owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  project: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', required: true, index: true },
  type: { type: String, required: true, index: true },
  status: { type: String, enum: ['queued','running','succeeded','cancelled','resumable'], default: 'queued', index: true },
  cancelRequested: { type: Boolean, default: false },
  resumeOf: { type: mongoose.Schema.Types.ObjectId, ref: 'Job', default: null },
  payload: { type: mongoose.Schema.Types.Mixed, default: {} },
  events: { type: [mongoose.Schema.Types.Mixed], default: [] },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  error: { type: String, default: '' },
  lockToken: { type: String, default: '' },
  lockedAt: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  checkpoint: { type: mongoose.Schema.Types.Mixed, default: {} },
}, { timestamps: true });
JobSchema.index({ project: 1, status: 1 });
export default mongoose.model('Job', JobSchema);
