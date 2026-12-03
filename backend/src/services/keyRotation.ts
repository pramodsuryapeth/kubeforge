import Credential from '../models/Credential.ts';
import mod_vault from './cryptoVault.ts';
import mod_kms from './kmsProvider.ts';
import { recordAudit } from './audit.ts';
const { encrypt, decrypt } = mod_vault;
const { activeKeyId, getKey, keyRingInfo } = mod_kms;

const LEGACY_KEY_ID = 'k1';

export interface RotationOptions {
  /** Mongoose model or a compatible fake used by tests. */
  model?: any;
  /** When true (default) nothing is written. */
  dryRun?: boolean;
  /** Cap on documents examined; keeps CLI runs bounded. 0 = all. */
  limit?: number;
  /** Disable the audit write in tests / offline tooling. */
  audit?: boolean;
  actor?: any;
}

interface RotationFailure { ref: string; reason: string; }

function blobKeyId(blob: any) {
  return String((blob && (blob.keyId || blob.key_id)) || LEGACY_KEY_ID);
}

function safeReason(err: any) {
  const message = String(err && err.message ? err.message : err || 'unknown error');
  // Never echo ciphertext/key material into a log or API response.
  return message.replace(/[a-f0-9]{32,}/gi, '[redacted]').slice(0, 240);
}

/**
 * Counts stored vault values by the key id that protects them. This is the
 * read-only part used by the CLI and GET /api/keys; it never decrypts.
 */
export async function rotationStatus({ model = Credential, limit = 0 }: RotationOptions = {}) {
  const counts: Record<string, number> = {};
  let scanned = 0;
  const query = limit > 0 ? model.find({}).limit(limit) : model.find({});
  const cursor = query.cursor();
  for await (const doc of cursor) {
    scanned += 1;
    const secretId = blobKeyId(doc.secret);
    counts[secretId] = (counts[secretId] || 0) + 1;
    if (doc.passphrase) {
      const passId = blobKeyId(doc.passphrase);
      counts[passId] = (counts[passId] || 0) + 1;
    }
  }
  const info = keyRingInfo();
  const stale = Object.entries(counts)
    .filter(([id]) => id !== info.activeKeyId)
    .reduce((sum, [, n]) => sum + n, 0);
  return {
    ...info,
    scanned,
    countsByKeyId: counts,
    activeValues: counts[info.activeKeyId] || 0,
    staleValues: stale,
  };
}

/**
 * Re-encrypts every vault value with the active key. Old keys stay in the ring
 * until every value has moved, so a partially completed rotation is always
 * readable. Idempotent: values already on the active key are skipped.
 */
export async function rotateCredentials(options: RotationOptions = {}) {
  const { model = Credential, dryRun = true, limit = 0, audit = true, actor = null } = options;
  const activeId = activeKeyId();
  getKey(activeId); // fail before changing anything when the active key is missing

  let scanned = 0;
  let rotated = 0;
  let unchanged = 0;
  const failed: RotationFailure[] = [];

  const query = limit > 0 ? model.find({}).limit(limit) : model.find({});
  const cursor = query.cursor();
  for await (const doc of cursor) {
    scanned += 1;
    const secretId = blobKeyId(doc.secret);
    const passphraseId = doc.passphrase ? blobKeyId(doc.passphrase) : null;
    if (secretId === activeId && (!passphraseId || passphraseId === activeId)) {
      unchanged += 1;
      continue; // eslint-disable-line no-continue
    }
    try {
      const next: Record<string, any> = { secret: encrypt(decrypt(doc.secret)) };
      if (doc.passphrase) next.passphrase = encrypt(decrypt(doc.passphrase));
      if (!dryRun) {
        doc.set(next);
        if (typeof doc.save === 'function') await doc.save();
      }
      rotated += 1;
    } catch (err) {
      failed.push({ ref: String(doc.ref || doc._id || 'unknown').slice(0, 160), reason: safeReason(err) });
    }
  }

  const result = {
    dryRun,
    activeKeyId: activeId,
    scanned,
    rotated,
    unchanged,
    failed,
    rotatedAt: new Date().toISOString(),
  };

  if (audit && !dryRun) {
    await recordAudit({
      actor,
      action: 'credentials.keys.rotate',
      target: { type: 'credential-key-ring', name: activeId, status: failed.length ? 'partial' : 'ok' },
      result: failed.length ? 'error' : 'ok',
      status: failed.length ? 500 : 200,
    });
  }

  return result;
}

export default { rotationStatus, rotateCredentials };
