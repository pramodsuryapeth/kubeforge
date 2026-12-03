import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/**
 * Signed template/plugin registry.
 *
 * The registry is declarative data only: template defaults and named workflow
 * steps. It never carries executable code. A plugin step names one of the
 * bounded actions below; the action itself is implemented and permission-checked
 * by the normal backend routes.
 *
 * Bundled content ships with the application and is treated as code-signed by
 * the release artifact. An operator-supplied registry directory must be signed
 * with Ed25519 and verified against an explicitly trusted public key.
 */

export const PLUGIN_ACTIONS = [
  'project.connection.check',
  'project.discovery',
  'project.drift.check',
  'project.preflight',
  'project.setup',
  'project.rollback',
  'metrics.snapshot',
] as const;

export const TEMPLATE_TYPES = ['kubernetes', 'kerberos', 'software'] as const;
export const TEMPLATE_DEFAULTS = [
  'environment', 'provisioningMethod', 'cni', 'podCidr', 'serviceCidr',
  'kubernetesVersion', 'aiModel', 'tags',
] as const;

const PROVISIONING_METHODS = ['RKE2', 'kubeadm', 'Kubespray'];
const CNI_OPTIONS = ['Calico', 'Cilium', 'Flannel', 'Weave', 'Canal'];
const SECRET_KEY_RE = /(password|passphrase|secret|token|credential|private[_-]?key|api[_-]?key)/i;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const MAX_BUNDLE_BYTES = 512 * 1024;
const MAX_ITEMS = 200;

export class RegistryError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'RegistryError';
  }
}

/** Deterministic JSON: recursively sorted keys, so signatures do not depend on formatting. */
export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function bundleDigest(bundle: any) {
  return crypto.createHash('sha256').update(canonicalJson(bundle)).digest('hex');
}

function normalisePublicKey(input: string) {
  const text = String(input || '').trim();
  if (!text) throw new RegistryError('Empty public key');
  if (text.includes('BEGIN PUBLIC KEY')) return crypto.createPublicKey(text);
  // Base64/DER SPKI is accepted for compact deployment config.
  const der = Buffer.from(text.replace(/\s+/g, ''), 'base64');
  return crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
}

export function parsePublicKeys(input: any): crypto.KeyObject[] {
  const values: string[] = Array.isArray(input) ? input.map(String) : [];
  if (!Array.isArray(input)) {
    const text = String(input || '');
    const blocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/g);
    if (blocks && blocks.length) values.push(...blocks);
    else {
      values.push(...text.split(/[\n,]+/).map((v) => v.trim()).filter(Boolean));
    }
  }
  return values.map((value) => {
    const key = normalisePublicKey(value);
    if (key.asymmetricKeyType !== 'ed25519') throw new RegistryError('Registry keys must be Ed25519 public keys');
    return key;
  });
}

export function publicKeyId(key: crypto.KeyObject) {
  const der = key.export({ format: 'der', type: 'spki' });
  return crypto.createHash('sha256').update(der).digest('hex').slice(0, 16);
}

export function signBundle(bundle: any, privateKeyPem: any) {
  const key = crypto.createPrivateKey(String(privateKeyPem || ''));
  if (key.asymmetricKeyType !== 'ed25519') throw new RegistryError('Registry signing key must be Ed25519');
  return crypto.sign(null, Buffer.from(canonicalJson(bundle)), key).toString('base64');
}

export function verifyBundleSignature(bundle: any, signature: any, publicKeys: any) {
  const keys = parsePublicKeys(publicKeys);
  if (!keys.length) throw new RegistryError('No trusted registry public keys are configured');
  let sig: Buffer;
  try {
    sig = Buffer.from(String(signature || '').trim(), 'base64');
  } catch {
    return { ok: false as const, keyId: null, error: 'Signature is not valid base64' };
  }
  if (!sig.length) return { ok: false as const, keyId: null, error: 'Signature is empty' };
  const payload = Buffer.from(canonicalJson(bundle));
  for (const key of keys) {
    try {
      if (crypto.verify(null, payload, key, sig)) return { ok: true as const, keyId: publicKeyId(key), error: null };
    } catch {
      // Try the next trusted key.
    }
  }
  return { ok: false as const, keyId: null, error: 'Signature does not match any trusted key' };
}

function text(value: any, field: string, max: number, { required = false } = {}) {
  const out = String(value == null ? '' : value).trim();
  if (required && !out) throw new RegistryError(`${field} is required`);
  if (out.length > max) throw new RegistryError(`${field} must be ${max} characters or fewer`);
  return out;
}

function integer(value: any, field: string, min: number, max: number, { required = false } = {}) {
  if (value == null) {
    if (required) throw new RegistryError(`${field} is required`);
    return undefined;
  }
  const out = Number(value);
  if (!Number.isInteger(out) || out < min || out > max) throw new RegistryError(`${field} must be an integer between ${min} and ${max}`);
  return out;
}

function assertNoSecrets(value: any, field: string) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_KEY_RE.test(key)) throw new RegistryError(`${field} must not contain secret field "${key}"`);
    if (child && typeof child === 'object') assertNoSecrets(child, field);
  }
}

function validateTemplate(raw: any, index: number) {
  const where = `templates[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RegistryError(`${where} must be an object`);
  const id = text(raw.id, `${where}.id`, 64, { required: true });
  if (!ID_RE.test(id)) throw new RegistryError(`${where}.id must be a lowercase slug`);
  if (!(TEMPLATE_TYPES as readonly string[]).includes(raw.type)) {
    throw new RegistryError(`${where}.type must be ${TEMPLATE_TYPES.join(', ')}`);
  }
  const defaults = raw.defaults == null ? {} : raw.defaults;
  if (typeof defaults !== 'object' || Array.isArray(defaults)) throw new RegistryError(`${where}.defaults must be an object`);
  assertNoSecrets(defaults, `${where}.defaults`);
  const cleanDefaults: any = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (!(TEMPLATE_DEFAULTS as readonly string[]).includes(key)) {
      throw new RegistryError(`${where}.defaults.${key} is not an allowed template default`);
    }
    if (key === 'provisioningMethod' && !PROVISIONING_METHODS.includes(String(value))) {
      throw new RegistryError(`${where}.defaults.provisioningMethod must be one of ${PROVISIONING_METHODS.join(', ')}`);
    }
    if (key === 'cni' && !CNI_OPTIONS.includes(String(value))) {
      throw new RegistryError(`${where}.defaults.cni must be one of ${CNI_OPTIONS.join(', ')}`);
    }
    if (key === 'tags') {
      if (!Array.isArray(value) || value.length > 20) throw new RegistryError(`${where}.defaults.tags must be an array of at most 20 tags`);
      cleanDefaults.tags = value.map((v: any) => text(v, `${where}.defaults.tags[]`, 40)).filter(Boolean);
      continue;
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new RegistryError(`${where}.defaults.${key} must be a scalar`);
    }
    cleanDefaults[key] = text(value, `${where}.defaults.${key}`, 200);
  }
  const hosts = raw.hosts == null ? {} : raw.hosts;
  if (typeof hosts !== 'object' || Array.isArray(hosts)) throw new RegistryError(`${where}.hosts must be an object`);
  assertNoSecrets(hosts, `${where}.hosts`);
  const cleanHosts: any = {};
  for (const [key, value] of Object.entries(hosts)) {
    if (!['min', 'max', 'controlPlane', 'worker', 'domainController', 'host'].includes(key)) {
      throw new RegistryError(`${where}.hosts.${key} is not a supported host hint`);
    }
    cleanHosts[key] = integer(value, `${where}.hosts.${key}`, 1, 1000);
  }
  const notes = raw.notes == null ? [] : raw.notes;
  if (!Array.isArray(notes) || notes.length > 10) throw new RegistryError(`${where}.notes must be an array of at most 10 notes`);
  return {
    id,
    name: text(raw.name, `${where}.name`, 120, { required: true }),
    type: raw.type,
    description: text(raw.description, `${where}.description`, 500),
    tags: Array.isArray(raw.tags) ? raw.tags.slice(0, 20).map((t: any) => text(t, `${where}.tags[]`, 40)).filter(Boolean) : [],
    hosts: cleanHosts,
    defaults: cleanDefaults,
    notes: notes.map((n: any) => text(n, `${where}.notes[]`, 300)).filter(Boolean),
  };
}

function validatePlugin(raw: any, index: number) {
  const where = `plugins[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RegistryError(`${where} must be an object`);
  const id = text(raw.id, `${where}.id`, 64, { required: true });
  if (!ID_RE.test(id)) throw new RegistryError(`${where}.id must be a lowercase slug`);
  const capabilities = raw.capabilities == null ? [] : raw.capabilities;
  if (!Array.isArray(capabilities) || capabilities.length > PLUGIN_ACTIONS.length) {
    throw new RegistryError(`${where}.capabilities must be an array of supported actions`);
  }
  for (const capability of capabilities) {
    if (!(PLUGIN_ACTIONS as readonly string[]).includes(capability)) {
      throw new RegistryError(`${where}.capabilities contains unsupported action "${String(capability)}"`);
    }
  }
  const steps = raw.steps;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 50) {
    throw new RegistryError(`${where}.steps must contain between 1 and 50 declarative steps`);
  }
  const cleanSteps = steps.map((step: any, stepIndex: number) => {
    const at = `${where}.steps[${stepIndex}]`;
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw new RegistryError(`${at} must be an object`);
    if (!(PLUGIN_ACTIONS as readonly string[]).includes(step.action)) {
      throw new RegistryError(`${at}.action must be one of ${PLUGIN_ACTIONS.join(', ')}`);
    }
    if (!capabilities.includes(step.action)) throw new RegistryError(`${at}.action must be declared in capabilities`);
    return { action: step.action, description: text(step.description, `${at}.description`, 300) };
  });
  return {
    id,
    name: text(raw.name, `${where}.name`, 120, { required: true }),
    version: text(raw.version, `${where}.version`, 40, { required: true }),
    description: text(raw.description, `${where}.description`, 500),
    capabilities: [...new Set(capabilities)] as string[],
    steps: cleanSteps,
  };
}

export function validateBundle(raw: any) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RegistryError('Registry bundle must be a JSON object');
  assertNoSecrets(raw, 'bundle');
  if (Number(raw.schemaVersion) !== 1) throw new RegistryError('Unsupported registry schemaVersion; expected 1');
  const templates = raw.templates == null ? [] : raw.templates;
  const plugins = raw.plugins == null ? [] : raw.plugins;
  if (!Array.isArray(templates) || templates.length > MAX_ITEMS) throw new RegistryError(`templates must be an array of at most ${MAX_ITEMS}`);
  if (!Array.isArray(plugins) || plugins.length > MAX_ITEMS) throw new RegistryError(`plugins must be an array of at most ${MAX_ITEMS}`);
  const cleanTemplates = templates.map(validateTemplate);
  const cleanPlugins = plugins.map(validatePlugin);
  for (const [field, items] of [['template', cleanTemplates], ['plugin', cleanPlugins]] as const) {
    const seen = new Set<string>();
    for (const item of items as any[]) {
      if (seen.has(item.id)) throw new RegistryError(`Duplicate ${field} id "${item.id}"`);
      seen.add(item.id);
    }
  }
  return {
    schemaVersion: 1,
    name: text(raw.name, 'name', 80, { required: true }),
    issuedAt: raw.issuedAt ? new Date(raw.issuedAt) : null,
    templates: cleanTemplates,
    plugins: cleanPlugins,
  };
}

export interface LoadOptions {
  dir?: string | null;
  publicKeys?: string | string[] | null;
  requireSignature?: boolean;
  now?: Date;
}

function builtinDir() {
  return path.dirname(fileURLToPath(new URL('../registry/builtin.json', import.meta.url)));
}

function readBounded(file: string) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new RegistryError(`${path.basename(file)} is not a file`);
  if (stat.size > MAX_BUNDLE_BYTES) throw new RegistryError(`${path.basename(file)} exceeds ${MAX_BUNDLE_BYTES} bytes`);
  return fs.readFileSync(file, 'utf8');
}

function envKeys() {
  return process.env.KF_REGISTRY_PUBLIC_KEYS || process.env.REGISTRY_PUBLIC_KEYS || '';
}

const cache = new Map<string, any>();

/** Clears the in-process cache; used by the admin reload route and tests. */
export function clearRegistryCache() {
  cache.clear();
}

/**
 * Loads and validates a registry. External directories fail closed unless a
 * signature matches a trusted Ed25519 key. Bundled content is trusted because it
 * is part of the deployment artifact.
 */
export function loadRegistry(options: LoadOptions = {}) {
  const dir = options.dir !== undefined ? options.dir : (process.env.KF_REGISTRY_DIR || null);
  const external = Boolean(dir);
  const requireSignature = options.requireSignature !== undefined ? options.requireSignature : external;
  const keysInput = options.publicKeys !== undefined ? options.publicKeys : envKeys();
  const root = external ? path.resolve(String(dir)) : builtinDir();
  const bundleFile = path.join(root, external ? 'bundle.json' : 'builtin.json');
  if (!fs.existsSync(bundleFile)) throw new RegistryError(`Registry bundle not found: ${bundleFile}`);
  const stat = fs.statSync(bundleFile);
  // Include mtime/size so a replaced bundle is noticed even without an explicit reload.
  const cacheKey = `${bundleFile}|${stat.mtimeMs}|${stat.size}|${requireSignature}|${bundleDigest(String(keysInput || ''))}`;
  if (cache.has(cacheKey)) return cache.get(cacheKey);
  let bundle;
  try {
    bundle = validateBundle(JSON.parse(readBounded(bundleFile)));
  } catch (err: any) {
    if (err instanceof RegistryError) throw err;
    throw new RegistryError(`Registry bundle is not valid JSON: ${err.message}`);
  }

  let signed = false;
  let keyId: string | null = null;
  if (requireSignature || !external) {
    if (external) {
      const sigFile = `${bundleFile}.sig`;
      if (!fs.existsSync(sigFile)) throw new RegistryError('Registry signature file is required for an external registry');
      if (!keysInput) throw new RegistryError('No trusted registry public keys are configured');
      const result = verifyBundleSignature(bundle, readBounded(sigFile), keysInput);
      if (!result.ok) throw new RegistryError(`Registry signature rejected: ${result.error}`);
      signed = true;
      keyId = result.keyId;
    }
  }

  const loaded = {
    source: external ? 'external' : 'bundled',
    trusted: external ? 'operator-key' : 'application-artifact',
    signed,
    signatureRequired: Boolean(requireSignature),
    keyId,
    digest: bundleDigest(bundle),
    loadedAt: (options.now || new Date()).toISOString(),
    bundle,
  };
  cache.set(cacheKey, loaded);
  return loaded;
}

/** Verifies a bundle supplied over the API without storing or executing it. */
export function verifyProvidedBundle(bundle: any, signature: any, publicKeys: any) {
  const clean = validateBundle(bundle);
  const result = verifyBundleSignature(clean, signature, publicKeys);
  return { ...result, digest: bundleDigest(clean), bundle: clean };
}

export function listTemplates(registry: any, type?: string) {
  const templates = registry?.bundle?.templates || [];
  return type ? templates.filter((t: any) => t.type === type) : templates;
}

export function findTemplate(registry: any, id: string) {
  return (registry?.bundle?.templates || []).find((t: any) => t.id === id) || null;
}

export function findPlugin(registry: any, id: string) {
  return (registry?.bundle?.plugins || []).find((p: any) => p.id === id) || null;
}

export default {
  PLUGIN_ACTIONS, TEMPLATE_TYPES, TEMPLATE_DEFAULTS, RegistryError,
  canonicalJson, bundleDigest, parsePublicKeys, publicKeyId,
  signBundle, verifyBundleSignature, validateBundle,
  loadRegistry, clearRegistryCache, verifyProvidedBundle,
  listTemplates, findTemplate, findPlugin,
};
