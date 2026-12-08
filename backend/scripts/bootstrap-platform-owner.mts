/**
 * Platform Owner bootstrap — SECURE, CONTROLLED, NOT publicly accessible.
 *
 * Promote an EXISTING verified account, or create a NEW Platform Owner,
 * as platformRole='platform_owner'. Requires a shared secret token +
 * explicit confirmation. Never runs automatically. Never promotes silently.
 *
 * Required env:
 *   MONGODB_URI                     Mongo connection string
 *   PLATFORM_OWNER_EMAIL            Email of target (or new) account
 *   PLATFORM_OWNER_BOOTSTRAP_TOKEN  Shared secret token
 *
 * Required args:
 *   --token=<matching secret>   must equal PLATFORM_OWNER_BOOTSTRAP_TOKEN
 *   --confirm                   explicit confirmation flag
 *
 * Optional (create new account if email doesn't exist):
 *   PLATFORM_OWNER_NAME=...     display name (default: email local part)
 *   PLATFORM_OWNER_PASSWORD=... password (min 8); without it, creation fails
 *
 * Flags:
 *   --reassign                  allow adding Platform Owner when one already
 *                               exists (does NOT demote existing owners;
 *                               requires explicit confirmation)
 *
 * Idempotent: if target is already platform_owner, no change.
 */

import dotenv from 'dotenv';
dotenv.config();

// ---------- helpers ----------
function getArg(name: string): string | null {
  const prefix = `${name}=`;
  const match = process.argv.find((a) => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}
function hasFlag(name: string): boolean { return process.argv.includes(name); }
function fail(msg: string): never { console.error(`ERROR: ${msg}`); process.exit(1); }

function timingSafeEqual(a: string, b: string): boolean {
  // Constant-time-ish comparison for short CLI secret
  const len = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

// ---------- main ----------
async function main() {
  const mongoUri = String(process.env.MONGODB_URI || '').trim();
  if (!mongoUri) fail('MONGODB_URI is not set');

  const email = String(process.env.PLATFORM_OWNER_EMAIL || '').trim().toLowerCase();
  if (!email || !email.includes('@')) fail('PLATFORM_OWNER_EMAIL is required (valid email)');

  const sharedToken = String(process.env.PLATFORM_OWNER_BOOTSTRAP_TOKEN || '').trim();
  if (!sharedToken || sharedToken.length < 16) fail('PLATFORM_OWNER_BOOTSTRAP_TOKEN must be set (>= 16 chars); refusing to run without a secret');

  const providedToken = String(getArg('--token') || '').trim();
  if (!providedToken || !timingSafeEqual(providedToken, sharedToken)) fail('--token=<secret> required and must match PLATFORM_OWNER_BOOTSTRAP_TOKEN');

  if (!hasFlag('--confirm')) fail('--confirm flag required for explicit confirmation; nothing changed');

  const mongoose = (await import('mongoose')).default;
  const { default: User } = await import('../src/models/User.ts');
  const { hashPassword } = await import('../src/services/authService.ts');

  await mongoose.connect(mongoUri);
  try {
    // Idempotent check
    let user = await User.findOne({ email }).select('name email platformRole role active').lean() as any;
    
    if (user?.platformRole === 'platform_owner') {
      console.log(`No change: ${email} is already platform_owner.`);
      return;
    }

    // Check existing Platform Owners
    const existingOwners = await User.countDocuments({ platformRole: 'platform_owner' });
    if (existingOwners > 0 && !hasFlag('--reassign')) {
      const owners = await User.find({ platformRole: 'platform_owner' }).select('email').lean() as any[];
      console.error(`ERROR: A Platform Owner already exists (${owners.map((o) => o.email).join(', ')}).`);
      console.error('Use --reassign + --confirm to add another, or revoke existing ownership first.');
      process.exit(1);
    }
    if (existingOwners > 0 && hasFlag('--reassign')) {
      console.warn(`WARNING: --reassign set; ${existingOwners} existing Platform Owner(s) will NOT be demoted. Review access.`);
    }

    if (!user) {
      // Create NEW Platform Owner account (not via public registration)
      const password = String(process.env.PLATFORM_OWNER_PASSWORD || '');
      if (password.length < 8 || password.length > 128) fail('PLATFORM_OWNER_PASSWORD (8-128 chars) required to create a NEW Platform Owner account');
      const name = String(process.env.PLATFORM_OWNER_NAME || email.split('@')[0]).trim().slice(0, 80) || 'Platform Owner';
      
      const created = await User.create({
        name,
        email,
        passwordHash: await hashPassword(password),
        platformRole: 'platform_owner',
        active: true,
        emailVerified: true,
      });
      console.log(`Created NEW Platform Owner: ${created.email}`);
      console.log('Password was read from PLATFORM_OWNER_PASSWORD env var; change it after first login.');
      return;
    }

    // Promote existing account (explicit, token-protected; not silent)
    await User.updateOne(
      { _id: (user as any)._id },
      { $set: { platformRole: 'platform_owner' } },
    );
    console.log(`Promoted existing account to Platform Owner: ${email}`);
    if (user.role === 'admin') {
      console.log('Note: this account was a tenant admin; tenant role unchanged. Platform + tenant roles are separate.');
    }
    console.log('Sign out and back in to refresh session privileges.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => { console.error('ERROR:', err instanceof Error ? err.message : err); process.exit(1); });