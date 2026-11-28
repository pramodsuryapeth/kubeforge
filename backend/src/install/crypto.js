/**
 * Config/secret encryption for files that live on the VMs.
 *
 * Format is exactly what `openssl enc -aes-256-cbc -pbkdf2 -iter 100000 -md sha256 -pass stdin`
 * produces ("Salted__" + 8-byte salt + ciphertext), so the VM-side wrapper can decrypt with
 * nothing but the openssl binary, and the backend can decrypt the same files in Node
 * (for the "decrypted" view in the UI and for re-runs).
 *
 * The passphrase is never stored: it is derived from the backend master key
 * (CREDENTIAL_ENCRYPTION_KEY) + vm + software, and handed to the VM only over the SSH
 * session's stdin for the lifetime of one run.
 */
const crypto = require('crypto');

const ITER = 100000;

function masterKey() {
  const raw = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!raw) throw new Error('CREDENTIAL_ENCRYPTION_KEY is not set (see backend/.env.example)');
  return Buffer.from(raw, 'hex');
}

/** Deterministic per-(scope) passphrase, hex string. scope e.g. `${vmIp}:${software}`. */
function derivePassphrase(scope) {
  return crypto.createHmac('sha256', masterKey()).update(`kubeforge:${scope}`).digest('hex');
}

function keyIv(passphrase, salt) {
  const out = crypto.pbkdf2Sync(passphrase, salt, ITER, 48, 'sha256');
  return { key: out.subarray(0, 32), iv: out.subarray(32, 48) };
}

function encrypt(plaintext, passphrase) {
  const salt = crypto.randomBytes(8);
  const { key, iv } = keyIv(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, body]);
}

function decrypt(buf, passphrase) {
  if (buf.subarray(0, 8).toString() !== 'Salted__') throw new Error('Not an openssl-format encrypted file');
  const salt = buf.subarray(8, 16);
  const { key, iv } = keyIv(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
}

module.exports = { derivePassphrase, encrypt, decrypt };
