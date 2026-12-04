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
  },
  {
    timestamps: true,
    toJSON: { virtuals: true, transform: (doc, ret) => { delete ret.passwordHash; delete ret.__v; return ret; } },
  },
);

export default mongoose.model('User', UserSchema);
