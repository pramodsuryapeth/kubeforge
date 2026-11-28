/**
 * Real encrypted secrets store (AES-256-GCM), backed by MongoDB via the
 * Credential model. This is what the "VAULT SERVICE" block in the
 * architecture doc maps to: nothing outside this module ever sees a
 * plaintext secret, secrets are decrypted just-in-time for the single SSH
 * connection attempt that needs them, and the Credential model's own
 * toJSON() strips the encrypted blob as a backstop even if it were ever
 * accidentally serialized.
 *
 * Swap this module for a real HashiCorp Vault / AWS Secrets Manager client
 * if you'd rather not manage the encryption key yourself — getCredential()
 * and storeCredential() are the only functions the rest of the app calls.
 */
const crypto = require('crypto');
const Credential = require('../models/Credential');

const ALGORITHM = 'aes-256-gcm';

function getKey() {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) {
    throw new Error(
      'CREDENTIAL_ENCRYPTION_KEY is not set. Generate one with `npm run generate-key` and put it in backend/.env',
    );
  }
  const key = Buffer.from(raw, 'hex');
  if (key.length !== 32) {
    throw new Error('CREDENTIAL_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)');
  }
  return key;
}

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
  };
}

function decrypt(blob) {
  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), Buffer.from(blob.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(blob.authTag, 'hex'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(blob.ciphertext, 'hex')), decipher.final()]);
  return plaintext.toString('utf8');
}

/**
 * Stores (or overwrites) a credential under `ref`. `secret` is a password
 * or a full PEM private key depending on authType; `passphrase` is only
 * used for a passphrase-protected private key.
 */
/**
 * Credential refs are namespaced per user: the stored (internal) ref is `<ownerId>:<ref>`. VMs keep the internal ref, so
 * every service that calls getCredential(vm.credentialRef) keeps working and one user can never reach another user's secret.
 */
const internalRef = (ownerId, ref) => (ownerId ? `${ownerId}:${ref}` : ref);
const publicRef = (ref) => String(ref).replace(/^[a-f0-9]{24}:/, '');

async function storeCredential(ref, { username, authType, secret, passphrase, domain }, ownerId = null) {
  const encrypted = {
    ref,
    username,
    authType,
    domain: authType === 'windows-password' ? String(domain || '').trim() : '',
    secret: encrypt(secret),
    passphrase: passphrase ? encrypt(passphrase) : null,
  };
  const stored = internalRef(ownerId, ref);
  await Credential.findOneAndUpdate({ ref: stored }, { ...encrypted, ref: stored, owner: ownerId || undefined }, { upsert: true, new: true, setDefaultsOnInsert: true });
}

/** Safe metadata for the Vault edit form. Never returns encrypted blobs or plaintext secrets. */
async function getCredentialMeta(ref, ownerId = null) {
  const doc = await Credential.findOne({ ref: internalRef(ownerId, ref) });
  if (!doc) return null;
  return {
    ref: publicRef(doc.ref), username: doc.username, authType: doc.authType,
    domain: doc.domain || '', createdAt: doc.createdAt,
  };
}

/**
 * Partial update of a credential. A blank secret/passphrase keeps the existing encrypted value,
 * so the UI never has to echo a secret back to the browser. Changing auth type requires a new secret.
 */
async function updateCredential(ref, patch, ownerId = null) {
  const stored = internalRef(ownerId, ref);
  const doc = await Credential.findOne({ ref: stored });
  if (!doc) return null;

  const authType = patch.authType || doc.authType;
  const next = {
    username: patch.username || doc.username,
    authType,
    domain: authType === 'windows-password' ? String(patch.domain || '').trim() : '',
    secret: patch.secret ? encrypt(patch.secret) : doc.secret,
    passphrase: null,
  };
  if (authType === 'ssh-key') {
    if (!patch.clearPassphrase) next.passphrase = patch.passphrase ? encrypt(patch.passphrase) : doc.passphrase;
  }
  await Credential.findOneAndUpdate({ ref: stored }, next);
  return true;
}

async function deleteCredential(ref, ownerId = null) {
  const stored = internalRef(ownerId, ref);
  if (!await Credential.findOne({ ref: stored })) return false;
  await Credential.deleteOne({ ref: stored });
  return true;
}

/** Just-in-time retrieval — decrypts only for the duration of the caller's use. */
async function getCredential(ref) {
  const doc = await Credential.findOne({ ref });
  if (!doc) return null;
  return {
    username: doc.username,
    authType: doc.authType,
    domain: doc.domain || '',
    secret: decrypt(doc.secret),
    passphrase: doc.passphrase ? decrypt(doc.passphrase) : null,
  };
}

async function credentialExists(ref) {
  return Boolean(await Credential.exists({ ref }));
}

/** Safe for API responses — usernames and refs only, never secrets. */
async function listCredentialRefs(ownerId = null) {
  const docs = await Credential.find(ownerId ? { owner: ownerId } : {}).sort({ createdAt: -1 });
  return docs.map((d) => ({
    ref: publicRef(d.ref), username: d.username, authType: d.authType,
    domain: d.domain || '', createdAt: d.createdAt,
  }));
}

module.exports = {
  storeCredential, getCredential, credentialExists, listCredentialRefs,
  getCredentialMeta, updateCredential, deleteCredential, internalRef, publicRef,
};
