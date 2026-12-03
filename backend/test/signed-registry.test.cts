const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = require('../src/services/registryEngine.ts');

function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicPem: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  };
}

function validBundle(overrides = {}) {
  return {
    schemaVersion: 1,
    name: 'test-registry',
    issuedAt: '2026-01-01T00:00:00.000Z',
    templates: [{
      id: 'rke2-lab',
      name: 'RKE2 lab',
      type: 'kubernetes',
      description: 'A lab template',
      tags: ['lab'],
      hosts: { min: 2, controlPlane: 1, worker: 1 },
      defaults: { provisioningMethod: 'RKE2', cni: 'Calico', podCidr: '10.42.0.0/16' },
      notes: ['Disable swap.'],
    }],
    plugins: [{
      id: 'drift-guard',
      name: 'Drift guard',
      version: '1.0.0',
      description: 'Read-only checks',
      capabilities: ['project.discovery', 'project.drift.check'],
      steps: [
        { action: 'project.discovery', description: 'Inspect hosts' },
        { action: 'project.drift.check', description: 'Compare to baseline' },
      ],
    }],
    ...overrides,
  };
}

test('canonical JSON is stable across key order and formatting', () => {
  const a = { b: [2, { d: 4, c: 3 }], a: 1 };
  const b = { a: 1, b: [2, { c: 3, d: 4 }] };
  assert.equal(registry.canonicalJson(a), registry.canonicalJson(b));
  assert.equal(registry.bundleDigest(a), registry.bundleDigest(b));
  assert.notEqual(registry.bundleDigest(a), registry.bundleDigest({ ...a, a: 2 }));
});

test('bundled registry loads, is validated and trusted as an artifact', () => {
  registry.clearRegistryCache();
  const loaded = registry.loadRegistry({ dir: null, publicKeys: null });
  assert.equal(loaded.source, 'bundled');
  assert.equal(loaded.trusted, 'application-artifact');
  assert.equal(loaded.signed, false);
  assert.equal(loaded.bundle.schemaVersion, 1);
  assert.ok(loaded.bundle.templates.length >= 3);
  assert.ok(loaded.bundle.plugins.length >= 1);
  for (const template of loaded.bundle.templates) {
    assert.match(template.id, /^[a-z0-9][a-z0-9-]{1,63}$/);
    assert.ok(['kubernetes', 'kerberos', 'software'].includes(template.type));
    assert.equal('password' in template.defaults, false);
    assert.equal('credentialRef' in template.defaults, false);
  }
  for (const plugin of loaded.bundle.plugins) {
    assert.ok(plugin.steps.length > 0);
    for (const step of plugin.steps) assert.ok(registry.PLUGIN_ACTIONS.includes(step.action));
  }
  assert.equal(registry.findTemplate(loaded, 'rke2-calico-ha').type, 'kubernetes');
  assert.equal(registry.findPlugin(loaded, 'nope'), null);
  assert.equal(registry.listTemplates(loaded, 'kerberos').every((t) => t.type === 'kerberos'), true);
});

test('validation rejects unsupported actions, duplicate ids, secrets and bad defaults', () => {
  assert.throws(() => registry.validateBundle(validBundle({
    plugins: [{ id: 'plugin-x', name: 'x', version: '1', capabilities: ['shell.exec'], steps: [{ action: 'shell.exec' }] }],
  })), /capabilities contains unsupported action/);

  assert.throws(() => registry.validateBundle(validBundle({
    plugins: [{ id: 'plugin-x', name: 'x', version: '1', capabilities: ['metrics.snapshot'], steps: [{ action: 'metrics.snapshot' }] }],
    templates: [validBundle().templates[0], validBundle().templates[0]],
  })), /Duplicate template id/);

  assert.throws(() => registry.validateBundle(validBundle({
    templates: [{ ...validBundle().templates[0], defaults: { password: 'hunter2' } }],
  })), /must not contain secret field/);

  assert.throws(() => registry.validateBundle(validBundle({
    templates: [{ ...validBundle().templates[0], defaults: { provisioningMethod: 'Magic' } }],
  })), /provisioningMethod must be one of/);

  assert.throws(() => registry.validateBundle(validBundle({
    templates: [{ ...validBundle().templates[0], defaults: { cni: 'Nope' } }],
  })), /cni must be one of/);

  assert.throws(() => registry.validateBundle(validBundle({
    plugins: [{ id: 'plugin-x', name: 'x', version: '1', capabilities: ['metrics.snapshot'], steps: [{ action: 'project.setup' }] }],
  })), /must be declared in capabilities/);

  assert.throws(() => registry.validateBundle(validBundle({ schemaVersion: 2 })), /Unsupported registry schemaVersion/);
});

test('sign and verify enforces the trusted key and detects tampering', () => {
  const keys = keypair();
  const other = keypair();
  const bundle = registry.validateBundle(validBundle());
  const signature = registry.signBundle(bundle, keys.privatePem);

  const ok = registry.verifyBundleSignature(bundle, signature, keys.publicPem);
  assert.equal(ok.ok, true);
  assert.match(ok.keyId, /^[a-f0-9]{16}$/);
  assert.equal(registry.publicKeyId(crypto.createPublicKey(keys.publicPem)), ok.keyId);

  // Re-ordered JSON still verifies because the canonical form is signed.
  const reordered = { plugins: bundle.plugins, templates: bundle.templates, issuedAt: bundle.issuedAt, name: bundle.name, schemaVersion: 1 };
  assert.equal(registry.verifyBundleSignature(reordered, signature, keys.publicPem).ok, true);

  const tampered = { ...bundle, name: 'evil' };
  assert.equal(registry.verifyBundleSignature(tampered, signature, keys.publicPem).ok, false);
  assert.equal(registry.verifyBundleSignature(bundle, signature, other.publicPem).ok, false);
  assert.throws(() => registry.verifyBundleSignature(bundle, signature, ''), /No trusted registry public keys/);
  assert.equal(registry.verifyBundleSignature(bundle, 'not base64!!', keys.publicPem).ok, false);
});

test('external registry fails closed without a valid signature', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-registry-'));
  try {
    const keys = keypair();
    const bundle = validBundle();
    const bundleFile = path.join(dir, 'bundle.json');
    fs.writeFileSync(bundleFile, JSON.stringify(bundle, null, 2));
    const signature = registry.signBundle(registry.validateBundle(bundle), keys.privatePem);

    assert.throws(() => registry.loadRegistry({ dir, publicKeys: keys.publicPem }), /signature file is required/);

    fs.writeFileSync(`${bundleFile}.sig`, signature);
    const loaded = registry.loadRegistry({ dir, publicKeys: keys.publicPem });
    assert.equal(loaded.source, 'external');
    assert.equal(loaded.signed, true);
    assert.equal(loaded.trusted, 'operator-key');
    assert.equal(loaded.bundle.templates[0].id, 'rke2-lab');

    assert.throws(() => registry.loadRegistry({ dir, publicKeys: '' }), /No trusted registry public keys/);
    assert.throws(() => registry.loadRegistry({ dir, publicKeys: keypair().publicPem }), /signature rejected/);

    fs.writeFileSync(bundleFile, JSON.stringify({ ...bundle, name: 'tampered' }));
    assert.throws(() => registry.loadRegistry({ dir, publicKeys: keys.publicPem }), /signature rejected/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyProvidedBundle validates content before checking the signature', () => {
  const keys = keypair();
  const bundle = registry.validateBundle(validBundle());
  const signature = registry.signBundle(bundle, keys.privatePem);
  const result = registry.verifyProvidedBundle(bundle, signature, keys.publicPem);
  assert.equal(result.ok, true);
  assert.equal(result.digest, registry.bundleDigest(bundle));

  assert.throws(
    () => registry.verifyProvidedBundle({ ...bundle, templates: [{ id: 'template-x', name: 'x', type: 'kubernetes', defaults: { token: 'nope' } }] }, signature, keys.publicPem),
    /must not contain secret field/,
  );
});
