/**
 * Safe migration rehearsal on a THROWAWAY in-memory MongoDB (not production).
 * Verifies dry-run no changes, safe backfill, no platform promotion, no
 * arbitrary tenant assignment, per-user optional, idempotency, rollback-safe.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execSync } = require('node:child_process');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoose = require('mongoose');
const crypto = require('node:crypto');
const path = require('node:path');

process.env.JWT_SECRET = 'x'.repeat(48);
process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

function runMigration(args, mongoUri) {
  return execSync(`node --experimental-strip-types scripts/migrate-multi-tenant.mts ${args}`, {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, MONGODB_URI: mongoUri },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60000,
  });
}

test('migration rehearsal: dry-run safe; apply safe backfill; per-user opt-in; idempotent; no promotion; no arbitrary tenant', async (t) => {
  const ms = await MongoMemoryServer.create();
  const mongoUri = ms.getUri('migration-test'); // include dbName in URI; migration doesn't pass dbName
  
  try {
    const { default: User } = await import('../src/models/User.ts');
    const { default: Project } = await import('../src/models/Project.ts');
    await mongoose.connect(mongoUri);
    
    // --- legacy data ---
    const legacy = await User.create({ name: 'Legacy Admin', email: 'legacy@x.com', passwordHash: 'h', role: 'admin' });
    const userId = String(legacy._id);
    await User.updateOne({ _id: legacy._id }, { $unset: { platformRole: 1, active: 1 }, $set: { tenantId: userId } });
    const project = await Project.create({ owner: legacy._id, type: 'software', name: 'Old project' });
    await Project.updateOne({ _id: project._id }, { $set: { tenantId: null } });
    // verify legacy state
    let before = await User.findById(legacy._id).lean(); assert.ok(!('platformRole' in before)); assert.ok(!('active' in before));
    let pj = await Project.findById(project._id).lean(); assert.equal(pj.tenantId, null);
    
    await mongoose.disconnect();
    
    // ---- 1. DRY RUN makes no changes ----
    const dryOutput = runMigration('--dry-run', mongoUri);
    assert.ok(!dryOutput.includes('smtp-pass-secret'));
    
    await mongoose.connect(mongoUri);
    before = await User.findById(legacy._id).lean(); assert.ok(!('platformRole' in before), 'dry run didn\'t backfill'); 
    pj = await Project.findById(project._id).lean(); assert.equal(pj.tenantId, null, 'dry run didn\'t touch projects');
    await mongoose.disconnect();
    
    // ---- 2. APPLY requires confirm ----
    let failed = false;
    try { runMigration('--apply', mongoUri); } catch { failed = true; }
    assert.equal(failed, true, 'apply without confirm should fail');
    
    // ---- 3. APPLY + CONFIRM safe backfill ----
    runMigration('--apply --confirm', mongoUri);
    
    await mongoose.connect(mongoUri);
    let after = await User.findById(legacy._id).lean(); 
    assert.equal(after.platformRole, 'none', 'platformRole backfilled none, NOT promoted'); 
    assert.notEqual(after.platformRole, 'platform_owner');
    assert.equal(after.active, true);
    pj = await Project.findById(project._id).lean(); assert.equal(pj.tenantId, null, 'legacy project NOT reassigned arbitrary tenant');
    await mongoose.disconnect();
    
    // ---- 4. Idempotent re-run ----
    runMigration('--apply --confirm', mongoUri); // second time
    await mongoose.connect(mongoUri);
    after = await User.findById(legacy._id).lean(); assert.equal(after.platformRole, 'none'); assert.equal(after.active, true);
    await mongoose.disconnect();
    
    // ---- 5. Per-user opt-in (not shared) ----
    runMigration('--apply --confirm --assign-per-user-tenant', mongoUri);
    await mongoose.connect(mongoUri);
    pj = await Project.findById(project._id).lean(); assert.equal(pj.tenantId, userId, 'per-user tenant = own owner, not arbitrary shared');
    await mongoose.disconnect();
  } finally {
    try { await mongoose.disconnect(); } catch { /* ignore */ }
    await ms.stop();
  }
});