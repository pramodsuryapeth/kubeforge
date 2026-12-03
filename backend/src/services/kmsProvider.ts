import fs from 'fs';
import { execFileSync } from 'child_process';

/**
 * Credential key-source abstraction.
 *
 * Supported providers:
 *  - `env`  (default): CREDENTIAL_ENCRYPTION_KEYS / CREDENTIAL_ENCRYPTION_KEY
 *  - `file`: CREDENTIAL_ENCRYPTION_KEYS_FILE / CREDENTIAL_ENCRYPTION_KEY_FILE
 *  - `exec`: CREDENTIAL_KMS_COMMAND prints a JSON key ring from an external
 *            secret manager / KMS bridge (no cloud SDK is bundled here).
 *
 * The `exec` bridge exists so a deployment can plug in Vault, AWS Secrets
 * Manager, GCP Secret Manager or a hardware-backed signer without changing
 * KubeForge. The command must print either:
 *   { "active": "k2", "keys": { "k1": "<64 hex>", "k2": "<64 hex>" } }
 * or a bare key map { "k1": "<64 hex>" } — never write keys to disk or argv.
 */
export type KeyProviderName = 'env' | 'file' | 'exec';

export interface KeyRing {
  keys: Record<string, Buffer>;
  activeId: string;
  provider: KeyProviderName;
}

export const DEFAULT_KEY_ID = 'k1';
const HEX_KEY_RE = /^[a-f0-9]{64}$/i;

export function readHexKey(value: any, label: string): Buffer {
  const text = String(value ?? '').trim();
  if (!HEX_KEY_RE.test(text)) {
    throw new Error(`${label} must be a 64-character hex string (32 bytes)`);
  }
  return Buffer.from(text, 'hex');
}

function providerName(): KeyProviderName {
  const raw = String(process.env.CREDENTIAL_KEY_PROVIDER || 'env').trim().toLowerCase();
  if (raw === 'env' || raw === 'file' || raw === 'exec') return raw;
  throw new Error('CREDENTIAL_KEY_PROVIDER must be env, file or exec');
}

function parseRing(json: any, label: string) {
  let parsed: any;
  try {
    parsed = JSON.parse(String(json || '').trim() || '{}');
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error(`${label} is not valid JSON: ${err.message}`);
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  // Allow either { keys: {...}, active } or a bare key map.
  const map = parsed.keys && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys) ? parsed.keys : parsed;
  const keys: Record<string, Buffer> = {};
  for (const [id, value] of Object.entries(map)) {
    if (id === 'active') continue; // eslint-disable-line no-continue
    keys[id] = readHexKey(value, `${label}.${id}`);
  }
  return { keys, active: typeof parsed.active === 'string' ? parsed.active : '' };
}

function execRing() {
  const command = String(process.env.CREDENTIAL_KMS_COMMAND || '').trim();
  if (!command) throw new Error('CREDENTIAL_KMS_COMMAND is required when CREDENTIAL_KEY_PROVIDER=exec');
  // The command is operator-controlled configuration, not user input. Run it
  // through sh so a wrapper script and its arguments work, but pass the
  // environment explicitly and cap runtime/output.
  const output = execFileSync('/bin/sh', ['-c', command], {
    timeout: Number(process.env.CREDENTIAL_KMS_TIMEOUT_MS) || 10000,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return parseRing(output, 'CREDENTIAL_KMS_COMMAND output');
}

/** Reads the configured key ring. Never caches, so a rotation does not need a restart. */
export function loadKeyRing(): KeyRing {
  const provider = providerName();
  const keys: Record<string, Buffer> = {};
  let commandActive = '';

  if (provider === 'exec') {
    const bridge = execRing();
    Object.assign(keys, bridge.keys);
    commandActive = bridge.active;
  }

  if (provider === 'env' || provider === 'file') {
    const json = provider === 'file'
      ? (process.env.CREDENTIAL_ENCRYPTION_KEYS_FILE ? fs.readFileSync(process.env.CREDENTIAL_ENCRYPTION_KEYS_FILE, 'utf8') : '')
      : (process.env.CREDENTIAL_ENCRYPTION_KEYS || '');
    if (json.trim()) {
      const parsed = parseRing(json, 'CREDENTIAL_ENCRYPTION_KEYS');
      Object.assign(keys, parsed.keys);
      if (parsed.active) commandActive = parsed.active;
    }
    const singleFile = provider === 'file' ? process.env.CREDENTIAL_ENCRYPTION_KEY_FILE : '';
    const singleRaw = singleFile ? fs.readFileSync(singleFile, 'utf8').trim() : process.env.CREDENTIAL_ENCRYPTION_KEY;
    if (singleRaw) {
      const id = String(process.env.CREDENTIAL_ENCRYPTION_KEY_ID || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
      keys[id] = readHexKey(singleRaw, 'CREDENTIAL_ENCRYPTION_KEY');
    }
  }

  const activeId = String(
    process.env.CREDENTIAL_ACTIVE_KEY_ID
      || process.env.CREDENTIAL_ENCRYPTION_KEY_ID
      || commandActive
      || DEFAULT_KEY_ID,
  ).trim() || DEFAULT_KEY_ID;

  return { keys, activeId, provider };
}

export function activeKeyId(): string {
  return loadKeyRing().activeId;
}

export function keyIds(): string[] {
  return Object.keys(loadKeyRing().keys).sort();
}

export function getKey(keyId?: string): Buffer {
  const ring = loadKeyRing();
  const id = String(keyId || DEFAULT_KEY_ID).trim() || DEFAULT_KEY_ID;
  const key = ring.keys[id];
  if (!key) {
    throw new Error(`CREDENTIAL_ENCRYPTION_KEY for key id "${id}" is not set. Set CREDENTIAL_ENCRYPTION_KEY/KEYS or use npm run generate-key`);
  }
  return key;
}

/** Safe metadata for an admin endpoint/CLI: identities only, never key bytes. */
export function keyRingInfo() {
  const ring = loadKeyRing();
  return { provider: ring.provider, activeKeyId: ring.activeId, keyIds: Object.keys(ring.keys).sort() };
}

export default { loadKeyRing, activeKeyId, keyIds, getKey, keyRingInfo, DEFAULT_KEY_ID };
