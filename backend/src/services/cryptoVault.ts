import crypto from 'crypto';
import Credential from '../models/Credential.ts';
import mod_kms from './kmsProvider.ts';
const { activeKeyId, getKey } = mod_kms;
const ALGORITHM = 'aes-256-gcm';

interface EncryptedBlob {
  ciphertext: string;
  iv: string;
  authTag: string;
  version?: number | null;
  keyId?: string | null;
  algorithm?: string | null;
}

/** Encrypts a vault value with the active key and records its key id for rotation. */
function encrypt(plaintext: any) {
  const iv = crypto.randomBytes(12);
  const keyId = activeKeyId();
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(keyId), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
    keyId,
    algorithm: ALGORITHM,
    version: 2, // envelope encryption key id; legacy v1 blobs have no keyId and use k1
  };
}

function decrypt(blob: any) {
  const keyId = blob && (blob.keyId || blob.key_id) ? String(blob.keyId || blob.key_id) : undefined;
  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(keyId), Buffer.from(blob.iv, 'hex'));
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
const internalRef = (ownerId: any, ref: any) => (ownerId ? `${ownerId}:${ref}` : ref);
const publicRef = (ref: any) => String(ref).replace(/^[a-f0-9]{24}:/, '');

async function storeCredential(ref: any, { username, authType, secret, passphrase, domain }: any, ownerId = null) {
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
async function getCredentialMeta(ref: any, ownerId = null) {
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
async function updateCredential(ref: any, patch: any, ownerId = null) {
  const stored = internalRef(ownerId, ref);
  const doc = await Credential.findOne({ ref: stored });
  if (!doc) return null;

  const authType = patch.authType || doc.authType;
  const next = {
    username: patch.username || doc.username,
    authType,
    domain: authType === 'windows-password' ? String(patch.domain || '').trim() : '',
    secret: patch.secret ? encrypt(patch.secret) : doc.secret,
    passphrase: null as EncryptedBlob | null,
  };
  if (authType === 'ssh-key') {
    if (!patch.clearPassphrase) next.passphrase = patch.passphrase ? encrypt(patch.passphrase) : (doc.passphrase ?? null);
  }
  await Credential.findOneAndUpdate({ ref: stored }, next);
  return true;
}

async function deleteCredential(ref: any, ownerId = null) {
  const stored = internalRef(ownerId, ref);
  if (!await Credential.findOne({ ref: stored })) return false;
  await Credential.deleteOne({ ref: stored });
  return true;
}

/** Just-in-time retrieval — decrypts only for the duration of the caller's use. */
async function getCredential(ref: any) {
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

async function credentialExists(ref: any) {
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

export default {
  storeCredential, getCredential, credentialExists, listCredentialRefs,
  getCredentialMeta, updateCredential, deleteCredential, internalRef, publicRef,
  encrypt, decrypt,
};

export { storeCredential };
export { getCredential };
export { credentialExists };
export { listCredentialRefs };
export { getCredentialMeta };
export { updateCredential };
export { deleteCredential };
export { internalRef };
export { publicRef };
export { encrypt };
export { decrypt };
