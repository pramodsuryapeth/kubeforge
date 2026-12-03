#!/usr/bin/env node
/**
 * Signed registry tooling. Declarative data only — this never packages code.
 *
 *   node --experimental-strip-types scripts/registry.mts keygen --out ./registry-keys
 *   node --experimental-strip-types scripts/registry.mts sign --bundle ./registry/bundle.json
 *   node --experimental-strip-types scripts/registry.mts verify --bundle ./registry/bundle.json
 *   node --experimental-strip-types scripts/registry.mts info --dir ./registry
 *
 * The private key is written with mode 0600 and must never be committed or put
 * in the backend environment. Only the public key is configured in
 * KF_REGISTRY_PUBLIC_KEYS.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  signBundle, verifyBundleSignature, validateBundle, loadRegistry,
  bundleDigest, publicKeyId,
} from '../src/services/registryEngine.ts';

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, any> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const [key, inline] = arg.slice(2).split('=', 2);
    if (inline !== undefined) { flags[key] = inline; continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i += 1; }
    else flags[key] = true;
  }
  return { positional, flags };
}

function die(message: string): never {
  process.stderr.write(`registry: ${message}\n`);
  process.exit(1);
}

function keygen(flags: Record<string, any>) {
  const out = path.resolve(String(flags.out || process.cwd()));
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const privateFile = path.join(out, String(flags.name || 'registry-private.pem'));
  const publicFile = path.join(out, 'registry-public.pem');
  if (!flags.force && (fs.existsSync(privateFile) || fs.existsSync(publicFile))) {
    die('key files already exist; pass --force to replace them');
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const publicPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  fs.writeFileSync(privateFile, privatePem, { mode: 0o600 });
  fs.chmodSync(privateFile, 0o600);
  fs.writeFileSync(publicFile, publicPem, { mode: 0o644 });
  return {
    privateKey: privateFile,
    publicKey: publicFile,
    keyId: publicKeyId(publicKey),
    warning: 'Keep the private key offline. Configure only the public key in KF_REGISTRY_PUBLIC_KEYS.',
  };
}

function readBundle(file: string) {
  if (!fs.existsSync(file)) die(`bundle not found: ${file}`);
  return validateBundle(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function sign(flags: Record<string, any>) {
  const bundleFile = String(flags.bundle || '');
  if (!bundleFile) die('sign requires --bundle <file>');
  const keyFile = String(flags.key || 'registry-private.pem');
  if (!fs.existsSync(keyFile)) die(`private key not found: ${keyFile}`);
  const bundle = readBundle(bundleFile);
  const signature = signBundle(bundle, fs.readFileSync(keyFile, 'utf8'));
  const out = String(flags.out || `${bundleFile}.sig`);
  fs.writeFileSync(out, `${signature}\n`, { mode: 0o644 });
  return { bundle: bundleFile, signature: out, digest: bundleDigest(bundle) };
}

function verify(flags: Record<string, any>) {
  const bundleFile = String(flags.bundle || '');
  if (!bundleFile) die('verify requires --bundle <file>');
  const signatureFile = String(flags.signature || `${bundleFile}.sig`);
  if (!fs.existsSync(signatureFile)) die(`signature not found: ${signatureFile}`);
  const keyFile = String(flags['public-key'] || 'registry-public.pem');
  if (!fs.existsSync(keyFile)) die(`public key not found: ${keyFile}`);
  const bundle = readBundle(bundleFile);
  const result = verifyBundleSignature(bundle, fs.readFileSync(signatureFile, 'utf8'), fs.readFileSync(keyFile, 'utf8'));
  if (!result.ok) die(`signature rejected: ${result.error}`);
  return { ok: true, bundle: bundleFile, keyId: result.keyId, digest: bundleDigest(bundle) };
}

function info(flags: Record<string, any>) {
  const dir = flags.dir ? path.resolve(String(flags.dir)) : null;
  const registry = loadRegistry({
    dir,
    publicKeys: flags['public-key'] ? fs.readFileSync(String(flags['public-key']), 'utf8') : undefined,
  });
  return {
    source: registry.source,
    trusted: registry.trusted,
    signed: registry.signed,
    keyId: registry.keyId,
    digest: registry.digest,
    name: registry.bundle.name,
    templates: registry.bundle.templates.map((t: any) => ({ id: t.id, type: t.type })),
    plugins: registry.bundle.plugins.map((p: any) => ({ id: p.id, version: p.version, capabilities: p.capabilities })),
  };
}

const [, , command, ...rest] = process.argv;
const { flags } = parseArgs(rest);
try {
  if (command === 'keygen') process.stdout.write(`${JSON.stringify(keygen(flags), null, 2)}\n`);
  else if (command === 'sign') process.stdout.write(`${JSON.stringify(sign(flags), null, 2)}\n`);
  else if (command === 'verify') process.stdout.write(`${JSON.stringify(verify(flags), null, 2)}\n`);
  else if (command === 'info') process.stdout.write(`${JSON.stringify(info(flags), null, 2)}\n`);
  else die('usage: registry.mts keygen|sign|verify|info [--flags]');
} catch (err: any) {
  die(err && err.message ? err.message : String(err));
}
