import crypto from 'crypto';
const ITER = 100000;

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

function encrypt(plaintext: any, passphrase: any) {
  const salt = crypto.randomBytes(8);
  const { key, iv } = keyIv(passphrase, salt);
  const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from('Salted__'), salt, body]);
}

function decrypt(buf: any, passphrase: any) {
  if (buf.subarray(0, 8).toString() !== 'Salted__') throw new Error('Not an openssl-format encrypted file');
  const salt = buf.subarray(8, 16);
  const { key, iv } = keyIv(passphrase, salt);
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(buf.subarray(16)), decipher.final()]).toString('utf8');
}

export default { derivePassphrase, encrypt, decrypt };

export { derivePassphrase };
export { encrypt };
export { decrypt };
