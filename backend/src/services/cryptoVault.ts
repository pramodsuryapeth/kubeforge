import crypto from 'crypto';
import fs from 'fs';
import Credential from '../models/Credential.ts';
const ALGORITHM = 'aes-256-gcm';
const DEFAULT_KEY_ID = 'k1';

function readHexKey(value: any, label: string) {
  const key = Buffer.from(String(value || ''), 'hex');
  if (key.length !== 32) {
    throw new Error(`${label} must be a 64-character hex string (32 bytes)`);
  }
  return key;
}

/** Key ring for key versioning/rotation. `k1` is the legacy active key id. */
function keyRing() {
  const ring: Record<string, Buffer> = {};
  // Provider: env (default) or file. KMS can be added behind this interface later.
  const provider = String(process.env.CREDENTIAL_KEY_PROVIDER || 'env').trim().toLowerCase();
  const json = provider === 'file'
    ? (process.env.CREDENTIAL_ENCRYPTION_KEYS_FILE ? fs.readFileSync(process.env.CREDENTIAL_ENCRYPTION_KEYS_FILE, 'utf8') : '')
    : (process.env.CREDENTIAL_ENCRYPTION_KEYS || '');
  if (json.trim()) {
    try {
      const parsed = JSON.parse(json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [id, value] of Object.entries(parsed)) {
          ring[id] = readHexKey(value, `CREDENTIAL_ENCRYPTION_KEYS.${id}`);
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) throw new Error(`CREDENTIAL_ENCRYPTION_KEYS is not valid JSON: ${err.message}`);
      throw err;
    }
  }
  const singleFile = provider === 'file' ? process.env.CREDENTIAL_ENCRYPTION_KEY_FILE : '';
  const singleRaw = singleFile ? fs.readFileSync(singleFile, 'utf8').trim() : process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (singleRaw) {
    const id = String(process.env.CREDENTIAL_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
    ring[id] = readHexKey(singleRaw, 'CREDENTIAL_ENCRYPTION_KEY');
  }
  return ring;
}

function activeKeyId() {
  return String(process.env.CREDENTIAL_ACTIVE_KEY_ID || process.env.CREDENTIAL_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
}

function getKey(keyId?: string) {
  const ring = keyRing();
  const id = String(keyId || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
  const key = ring[id];
  if (!key) {
    throw new Error(`CREDENTIAL_ENCRYPTION_KEY for key id "${id}" is not set. Set CREDENTIAL_ENCRYPTION_KEY/KEYS or use npm run generate-key`);
  }
  return key;
}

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
    version: 2, // envelope encryption key id; v1 blobs have no keyId and use k1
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
    passphrase: null,
  };
  if (authType === 'ssh-key') {
    if (!patch.clearPassphrase) next.passphrase = patch.passphrase ? encrypt(patch.passphrase) : doc.passphrase;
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
