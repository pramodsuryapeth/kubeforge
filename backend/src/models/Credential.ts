import mongoose from 'mongoose';
const EncryptedBlobSchema = new mongoose.Schema({
  ciphertext: { type: String, required: true },
  iv: { type: String, required: true },
  authTag: { type: String, required: true },
  // Added for key rotation. Legacy blobs omit these and are read with key id "k1".
  keyId: { type: String, default: undefined },
  algorithm: { type: String, default: undefined },
  version: { type: Number, default: undefined },
}, { _id: false });

const CredentialSchema = new mongoose.Schema(
  {
    ref: { type: String, required: true, unique: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    username: { type: String, required: true },
    authType: { type: String, enum: ['password', 'ssh-key', 'windows-password'], required: true },
    // Optional AD/workgroup domain for WinRM credentials. Empty means a local account.
    domain: { type: String, default: '' },
    secret: { type: EncryptedBlobSchema, required: true },
    passphrase: { type: EncryptedBlobSchema, default: null },
  },
  { timestamps: true },
);

// Never let the encrypted blob leak into an API response even by accident —
// callers should use cryptoVault.listCredentialRefs() for listings, but this
// is a hard backstop at the model level.
CredentialSchema.set('toJSON', {
  virtuals: true,
  transform: (_doc, ret) => {
    delete (ret as { secret?: unknown }).secret;
    delete (ret as { passphrase?: unknown }).passphrase;
    return ret;
  },
});

export default mongoose.model('Credential', CredentialSchema);
