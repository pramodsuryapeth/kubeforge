const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { derivePassphrase, encrypt, decrypt } = require('../src/install/crypto.ts');

const KEY = 'd'.repeat(64);

function hasOpenssl() { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } }

test.beforeEach(() => { process.env.CREDENTIAL_ENCRYPTION_KEY = KEY; });

test('passphrases are deterministic per scope, isolated, and require a master key', () => {
  const a = derivePassphrase('10.0.0.10:rke2');
  assert.equal(a, derivePassphrase('10.0.0.10:rke2'));
  assert.match(a, /^[a-f0-9]{64}$/);
  assert.notEqual(a, derivePassphrase('10.0.0.11:rke2'));
  assert.notEqual(a, derivePassphrase('10.0.0.10:wildfly'));
  process.env.CREDENTIAL_ENCRYPTION_KEY = 'e'.repeat(64); assert.notEqual(a, derivePassphrase('10.0.0.10:rke2'));
  delete process.env.CREDENTIAL_ENCRYPTION_KEY; assert.throws(() => derivePassphrase('x'), /CREDENTIAL_ENCRYPTION_KEY is not set/);
});

test('encrypt/decrypt round-trips utf8 with Salted__ and fresh salt', () => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = KEY;
  const passphrase = derivePassphrase('10.0.0.10:rke2');
  const plaintext = 'apiVersion: v1\nkind: Secret\ntoken: ✓-ümlaut\n';
  const first = encrypt(plaintext, passphrase); const second = encrypt(plaintext, passphrase);
  assert.equal(first.subarray(0, 8).toString(), 'Salted__'); assert.equal(first.subarray(8, 16).length, 8);
  assert.notDeepEqual(first.subarray(8, 16), second.subarray(8, 16));
  assert.equal(decrypt(first, passphrase), plaintext); assert.equal(decrypt(second, passphrase), plaintext);
});

test('wrong passphrase and malformed payload fail closed', () => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = KEY;
  const passphrase = derivePassphrase('10.0.0.10:rke2'); const payload = encrypt('top secret', passphrase);
  assert.throws(() => decrypt(payload, 'wrong'), /bad decrypt|wrong final block|unable to/i);
  assert.throws(() => decrypt(Buffer.from('not-openssl'), passphrase), /Not an openssl-format encrypted file/);
});

test('host-side openssl can decrypt backend payloads', { skip: !hasOpenssl() && 'openssl CLI not installed' }, () => {
  process.env.CREDENTIAL_ENCRYPTION_KEY = KEY;
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const passphrase = derivePassphrase('10.0.0.10:rke2'); const plaintext = JSON.stringify({ username: 'deploy', token: 'abc123' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kubeforge-crypto-')); const file = path.join(dir, 'payload.enc');
  try {
    fs.writeFileSync(file, encrypt(plaintext, passphrase));
    const output = execFileSync('openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '100000', '-md', 'sha256', '-pass', 'stdin', '-in', file], { input: `${passphrase}\n` });
    assert.equal(output.toString('utf8'), plaintext);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
