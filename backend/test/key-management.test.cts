const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const K1 = 'a'.repeat(64);
const K2 = 'b'.repeat(64);

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try { return fn(); } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function freshModules() {
  for (const key of Object.keys(require.cache)) {
    if (/src\/services\/(kmsProvider|keyRotation|cryptoVault|audit)\.ts$/.test(key)) delete require.cache[key];
  }
}

async function withEnvAsync(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try { return await fn(); } finally {
    for (const key of Object.keys(previous)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function encryptWith(keyId, plaintext) {
  const { getKey } = require('../src/services/kmsProvider.ts');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(keyId), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    ciphertext: ciphertext.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
    keyId,
  };
}

function fakeModel(docs) {
  return {
    saved: [],
    find() {
      const state = { max: 0 };
      const cursor = {
        async *[Symbol.asyncIterator]() {
          const slice = state.max > 0 ? docs.slice(0, state.max) : docs;
          for (const doc of slice) yield doc;
        },
      };
      return {
        limit(n) { state.max = Number(n) || 0; return this; },
        cursor() { return cursor; },
      };
    },
  };
}

function fakeDoc(ref, secret, passphrase = null) {
  const doc = {
    ref,
    secret,
    passphrase,
    set(patch) { Object.assign(doc, patch); },
    async save() { doc.savedAt = new Date().toISOString(); },
  };
  return doc;
}

test('env provider loads a single key and a versioned ring', () => {
  freshModules();
  withEnv({ CREDENTIAL_ENCRYPTION_KEY: K1, CREDENTIAL_ENCRYPTION_KEYS: undefined, CREDENTIAL_ACTIVE_KEY_ID: undefined, CREDENTIAL_KEY_PROVIDER: undefined, CREDENTIAL_ENCRYPTION_KEYS_FILE: undefined, CREDENTIAL_ENCRYPTION_KEY_FILE: undefined, CREDENTIAL_ENCRYPTION_KEY_ID: undefined }, () => {
    const kms = require('../src/services/kmsProvider.ts');
    assert.deepEqual(kms.keyRingInfo(), { provider: 'env', activeKeyId: 'k1', keyIds: ['k1'] });
    assert.equal(kms.getKey('k1').toString('hex'), K1);
  });
  freshModules();
  withEnv({ CREDENTIAL_ENCRYPTION_KEY: undefined, CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ k1: K1, k2: K2 }), CREDENTIAL_ACTIVE_KEY_ID: 'k2', CREDENTIAL_KEY_PROVIDER: undefined }, () => {
    const kms = require('../src/services/kmsProvider.ts');
    assert.deepEqual(kms.keyRingInfo(), { provider: 'env', activeKeyId: 'k2', keyIds: ['k1', 'k2'] });
    assert.equal(kms.getKey('k1').toString('hex'), K1);
    assert.equal(kms.getKey('k2').toString('hex'), K2);
  });
});

test('file and exec providers load keys without exposing them over the API', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-kms-'));
  try {
    const ringFile = path.join(dir, 'ring.json');
    const keyFile = path.join(dir, 'single.key');
    fs.writeFileSync(ringFile, JSON.stringify({ active: 'k2', keys: { k1: K1, k2: K2 } }));
    fs.writeFileSync(keyFile, `${K2}\n`);
    freshModules();
    withEnv({ CREDENTIAL_KEY_PROVIDER: 'file', CREDENTIAL_ENCRYPTION_KEYS_FILE: ringFile, CREDENTIAL_ENCRYPTION_KEY_FILE: undefined, CREDENTIAL_ENCRYPTION_KEY: undefined, CREDENTIAL_ENCRYPTION_KEYS: undefined, CREDENTIAL_ACTIVE_KEY_ID: undefined }, () => {
      const kms = require('../src/services/kmsProvider.ts');
      assert.deepEqual(kms.keyRingInfo(), { provider: 'file', activeKeyId: 'k2', keyIds: ['k1', 'k2'] });
    });
    freshModules();
    withEnv({ CREDENTIAL_KEY_PROVIDER: 'file', CREDENTIAL_ENCRYPTION_KEYS_FILE: undefined, CREDENTIAL_ENCRYPTION_KEY_FILE: keyFile, CREDENTIAL_ENCRYPTION_KEY_ID: 'k9', CREDENTIAL_ENCRYPTION_KEY: undefined, CREDENTIAL_ENCRYPTION_KEYS: undefined, CREDENTIAL_ACTIVE_KEY_ID: undefined }, () => {
      const kms = require('../src/services/kmsProvider.ts');
      assert.deepEqual(kms.keyRingInfo(), { provider: 'file', activeKeyId: 'k9', keyIds: ['k9'] });
    });

    freshModules();
    withEnv({ CREDENTIAL_KEY_PROVIDER: 'exec', CREDENTIAL_KMS_COMMAND: `printf '%s' '{"active":"k2","keys":{"k1":"${K1}","k2":"${K2}"}}'`, CREDENTIAL_ENCRYPTION_KEY: undefined, CREDENTIAL_ENCRYPTION_KEYS: undefined, CREDENTIAL_ACTIVE_KEY_ID: undefined }, () => {
      const kms = require('../src/services/kmsProvider.ts');
      assert.deepEqual(kms.keyRingInfo(), { provider: 'exec', activeKeyId: 'k2', keyIds: ['k1', 'k2'] });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bad keys, unknown providers and missing exec commands fail closed', () => {
  freshModules();
  withEnv({ CREDENTIAL_KEY_PROVIDER: 'vault', CREDENTIAL_ENCRYPTION_KEY: K1 }, () => {
    const kms = require('../src/services/kmsProvider.ts');
    assert.throws(() => kms.keyRingInfo(), /must be env, file or exec/);
  });
  freshModules();
  withEnv({ CREDENTIAL_KEY_PROVIDER: 'env', CREDENTIAL_ENCRYPTION_KEY: 'not-hex', CREDENTIAL_ENCRYPTION_KEYS: undefined }, () => {
    const kms = require('../src/services/kmsProvider.ts');
    assert.throws(() => kms.keyRingInfo(), /64-character hex/);
  });
  freshModules();
  withEnv({ CREDENTIAL_KEY_PROVIDER: 'exec', CREDENTIAL_KMS_COMMAND: undefined }, () => {
    const kms = require('../src/services/kmsProvider.ts');
    assert.throws(() => kms.keyRingInfo(), /CREDENTIAL_KMS_COMMAND is required/);
  });
});

test('rotation is idempotent, dry-run by default, and keeps old values readable', async () => {
  freshModules();
  await withEnvAsync({ CREDENTIAL_KEY_PROVIDER: 'env', CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ k1: K1, k2: K2 }), CREDENTIAL_ACTIVE_KEY_ID: 'k2', CREDENTIAL_ENCRYPTION_KEY: undefined }, async () => {
    const rotation = require('../src/services/keyRotation.ts');
    const legacy = fakeDoc('u1:legacy', encryptWith('k1', 'old-secret'));
    delete legacy.secret.keyId; // v1 blob has no key id
    const current = fakeDoc('u1:current', encryptWith('k2', 'new-secret'));
    const model = fakeModel([legacy, current]);

    const status = await rotation.rotationStatus({ model });
    assert.equal(status.activeKeyId, 'k2');
    assert.deepEqual(status.countsByKeyId, { k1: 1, k2: 1 });
    assert.equal(status.staleValues, 1);
    assert.equal(status.scanned, 2);

    const dry = await rotation.rotateCredentials({ model, audit: false });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.rotated, 1);
    assert.equal(dry.unchanged, 1);
    assert.equal(dry.failed.length, 0);
    assert.equal(model.saved.length, 0);

    const applied = await rotation.rotateCredentials({ model, dryRun: false, audit: false });
    assert.equal(applied.rotated, 1);
    assert.equal(legacy.secret.keyId, 'k2');
    assert.ok(legacy.savedAt);
    const { decrypt } = require('../src/services/cryptoVault.ts');
    assert.equal(decrypt(legacy.secret), 'old-secret');

    const again = await rotation.rotateCredentials({ model, dryRun: false, audit: false });
    assert.equal(again.rotated, 0);
    assert.equal(again.unchanged, 2);
  });
});

test('a value encrypted with a missing key is reported, not overwritten', async () => {
  freshModules();
  await withEnvAsync({ CREDENTIAL_KEY_PROVIDER: 'env', CREDENTIAL_ENCRYPTION_KEYS: JSON.stringify({ k1: K1, k2: K2 }), CREDENTIAL_ACTIVE_KEY_ID: 'k2', CREDENTIAL_ENCRYPTION_KEY: undefined }, async () => {
    const rotation = require('../src/services/keyRotation.ts');
    const missing = encryptWith('k1', 'secret');
    missing.keyId = 'gone';
    const doc = fakeDoc('u1:orphan', missing);
    const result = await rotation.rotateCredentials({ model: fakeModel([doc]), dryRun: false, audit: false });
    assert.equal(result.rotated, 0);
    assert.equal(result.failed.length, 1);
    assert.equal(result.failed[0].ref, 'u1:orphan');
    assert.match(result.failed[0].reason, /key id "gone" is not set/);
    assert.equal(doc.secret.keyId, 'gone');
  });
});
