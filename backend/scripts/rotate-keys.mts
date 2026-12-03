/**
 * Vault key rotation CLI.
 *
 *   npm run keys:status
 *   npm run keys:rotate              # dry run
 *   npm run keys:rotate -- --apply   # re-encrypt with the active key
 *
 * The key ring is read from CREDENTIAL_KEY_PROVIDER (env/file/exec). Keep the
 * old key in the ring until this command reports zero stale values.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import mod_db from '../src/db.ts';
import { rotationStatus, rotateCredentials } from '../src/services/keyRotation.ts';
import { keyRingInfo } from '../src/services/kmsProvider.ts';

dotenv.config();
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const statusOnly = args.has('--status') || args.has('--dry-run');
const limitArg = process.argv.slice(2).find((a) => a.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.split('=')[1]) : 0;

async function main() {
  const info = keyRingInfo();
  console.log(`provider=${info.provider} activeKeyId=${info.activeKeyId} keyIds=${info.keyIds.join(',')}`);

  await mod_db.connectDB();
  try {
    if (statusOnly) {
      const status = await rotationStatus({ limit: Number.isFinite(limit) ? limit : 0 });
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const result = await rotateCredentials({
      dryRun: !apply,
      limit: Number.isFinite(limit) ? limit : 0,
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.failed.length) process.exitCode = 1;
    if (apply && result.rotated > 0) {
      console.log('Re-encrypted with the active key. Remove the old key from the ring only after this reports zero stale values.');
    }
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(`Key rotation failed: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
