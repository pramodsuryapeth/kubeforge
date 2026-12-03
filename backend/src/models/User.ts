import mongoose from 'mongoose';
const UserSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
  },
  {
    timestamps: true,
    toJSON: { virtuals: true, transform: (doc, ret) => { delete (ret as { passwordHash?: unknown }).passwordHash; delete (ret as { __v?: unknown }).__v; return ret; } },
  },
);

export default mongoose.model('User', UserSchema);
