import crypto from 'crypto';
const ITER = 100000;
const GCM_VERSION = 1;
// AES-256-GCM layout: MAGIC(6) || version(1) || salt(16) || iv(12) || tag(16) || ciphertext
const GCM_MAGIC = Buffer.from('KFGCM1', 'utf8'); // 6 bytes; version byte follows

function masterKey() {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) throw new Error('CREDENTIAL_ENCRYPTION_KEY is not set (see backend/.env.example)');
  return Buffer.from(raw, 'hex');
}

/** Deterministic per-(scope) passphrase, hex string. scope e.g. `${vmIp}:${software}`. */
function derivePassphrase(scope: any) {
  return crypto.createHmac('sha256', masterKey()).update(`kubeforge:${scope}`).digest('hex');
}

function keyIv(passphrase: any, salt: any) {
  const out = crypto.pbkdf2Sync(passphrase, salt, ITER, 48, 'sha256');
  return { key: out.subarray(0, 32), iv: out.subarray(32, 48) };
}

// ---- AES-256-GCM (current) ----
function gcmKey(passphrase: any, salt: any) {
  return crypto.pbkdf2Sync(passphrase, salt, ITER, 32, 'sha256');
}

function encrypt(plaintext: any, passphrase: any) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = gcmKey(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([GCM_MAGIC, Buffer.from([GCM_VERSION]), salt, iv, tag, body]);
}

// ---- legacy OpenSSL-compatible AES-256-CBC (read-only + host interop) ----
function encryptCbc(plaintext: any, passphrase: any) {
  const salt = crypto.randomBytes(8);
  const { key, iv } = keyIv(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, body]);
}

function decryptCbc(buf: any, passphrase: any) {
  const salt = buf.subarray(8, 16);
  const { key, iv } = keyIv(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
}

function decrypt(buf: any, passphrase: any) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (data.length >= 7 && data.subarray(0, 6).equals(GCM_MAGIC)) {
    const version = data[6];
    if (version !== GCM_VERSION) throw new Error(`Unsupported KubeForge GCM version: ${version}`);
    const salt = data.subarray(7, 23);
    const iv = data.subarray(23, 35);
    const tag = data.subarray(35, 51);
    const body = data.subarray(51);
    const key = gcmKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  }
  // Legacy OpenSSL-format AES-256-CBC files (read-only backward compatibility).
  if (data.subarray(0, 8).toString() !== 'Salted__') throw new Error('Not an openssl-format encrypted file');
  return decryptCbc(data, passphrase);
}

export default { derivePassphrase, encrypt, encryptCbc, decrypt };

export { derivePassphrase };
export { encrypt };
export { encryptCbc };
export { decrypt };
