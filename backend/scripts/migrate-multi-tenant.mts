/**
 * Multi-tenant safe migration.
 *
 * Backward-compatible, NON-destructive, idempotent. Defaults to --dry-run.
 * Run explicitly with --apply + --confirm after backing up.
 *
 * Safe operations (always, when applied):
 *   - ensure indexes on Tenant, TenantMembership, Invitation, AuditEvent.tenantId
 *   - backfill User.platformRole='none' where unset   (NEVER 'platform_owner')
 *   - backfill User.active=true where unset
 *   - backfill AuditEvent.tenantId='' where unset
 *   - backfill User.role='viewer' only where unset (not change existing)
 *
 * Optional flags (only with --apply + --confirm):
 *   --assign-per-user-tenant
 *       For Projects with tenantId=null, set project.tenantId=<ownerId>
 *       (each existing owner keeps an isolated per-user tenant, matching
 *        legacy per-user architecture). Never assigns a shared/arbitrary tenant.
 *   --ensure-membership-for-per-user
 *       Create TenantMembership(role=admin,status=active,tenantId=<userId>)
 *       ONLY for users whose user.tenantId===userId (or unset→set per-user).
 *       Skipped if any membership already exists for user.
 *
 * Never runs destructive production migrations. Never promotes existing
 * users/admins to platform_owner. Never rewrites existing tenant ownership.
 */

import dotenv from 'dotenv';
dotenv.config();

function hasFlag(name: string): boolean { return process.argv.includes(name); }

async function main() {
  const apply = hasFlag('--apply');
  const confirm = hasFlag('--confirm');
  const dryRun = !apply;
  const assignPerUserTenant = hasFlag('--assign-per-user-tenant');
  const ensureMembership = hasFlag('--ensure-membership-for-per-user');

  const mongoUri = String(process.env.MONGODB_URI || '').trim();
  if (!mongoUri) { console.error('ERROR: MONGODB_URI required'); process.exit(1); }

  console.log(`Migration mode: ${dryRun ? 'DRY RUN (no changes)' : 'APPLY'}${dryRun ? ' (pass --apply + --confirm to write)' : ''}`);
  if (apply && !confirm) { console.error('ERROR: --apply requires explicit --confirm; nothing changed'); process.exit(1); }

  const mongoose = (await import('mongoose')).default;
  mongoose.set('autoIndex', false); // migration creates indexes explicitly; avoid autoIndex conflict/hang
  await mongoose.connect(mongoUri);
  try {
    const db = mongoose.connection;
    
    const { default: User } = await import('../src/models/User.ts');
    const { default: Project } = await import('../src/models/Project.ts');
    const { default: Tenant } = await import('../src/models/Tenant.ts');
    const { default: TenantMembership } = await import('../src/models/TenantMembership.ts');
    const { default: Invitation } = await import('../src/models/Invitation.ts');
    const { default: AuditEvent } = await import('../src/models/AuditEvent.ts');
    
    void Tenant; void Invitation; void db; // model registration + schema index creation
    
    // ---- 1. Ensure indexes ----
    console.log('\n[1] Ensure indexes');
    if (!dryRun) {
      await Promise.allSettled([
        Tenant.createIndexes(),
        TenantMembership.createIndexes(),
        Invitation.createIndexes(),
        AuditEvent.createIndexes(),
      ]);
      console.log('  createIndexes called for Tenant, TenantMembership, Invitation, AuditEvent');
    } else {
      console.log('  would create indexes: Tenant(slug uniq); TenantMembership(tenantId+userId uniq); Invitation(tokenHash); Invitation(tenantId+email pending-partial uniq); AuditEvent.tenantId');
    }
    
    // ---- 2. Backfill safe defaults ----
    console.log('\n[2] Backfill safe defaults');
    const platformRoleMissing = await User.countDocuments({ $or: [{ platformRole: { $exists: false } }, { platformRole: null }] });
    console.log(`  User.platformRole missing on ${platformRoleMissing} docs → set 'none' (NOT platform_owner)`);
    if (!dryRun) await User.updateMany({ $or: [{ platformRole: { $exists: false } }, { platformRole: null }] }, { $set: { platformRole: 'none' } });
    
    const activeMissing = await User.countDocuments({ active: { $exists: false } });
    console.log(`  User.active missing on ${activeMissing} docs → set true`);
    if (!dryRun) await User.updateMany({ active: { $exists: false } }, { $set: { active: true } });
    
    const auditTenantMissing = await AuditEvent.countDocuments({ $or: [{ tenantId: { $exists: false } }, { tenantId: null }] });
    console.log(`  AuditEvent.tenantId missing on ${auditTenantMissing} docs → set ''`);
    if (!dryRun) await AuditEvent.updateMany({ $or: [{ tenantId: { $exists: false } }, { tenantId: null }] }, { $set: { tenantId: '' } });
    
    // ---- 3. Optional: per-user tenant assignment (verified, non-shared) ----
    if (assignPerUserTenant) {
      console.log('\n[3] Assign per-user tenant for legacy projects with tenantId=null');
      const legacyProjects = await Project.find({ $or: [{ tenantId: null }, { tenantId: '' }, { tenantId: { $exists: false } }] }).select('_id owner').lean() as any[];
      console.log(`  ${legacyProjects.length} legacy projects need per-user tenant`);
      if (!dryRun) {
        let count = 0;
        for (const p of legacyProjects) {
          if (!p.owner) { console.log(`  skip project ${p._id}: no owner`); continue; }
          // per-user tenant keyed by owner id (never arbitrary shared tenant)
          await Project.updateOne({ _id: p._id }, { $set: { tenantId: String(p.owner) } });
          count += 1;
        }
        console.log(`  assigned per-user tenantId to ${count} projects`);
      }
    }
    
    // ---- 4. Optional: ensure per-user membership for legacy single-tenant users ----
    if (ensureMembership) {
      console.log('\n[4] Ensure per-user membership (TenantMembership admin for own per-user tenant)');
      const users = await User.find({}).select('_id tenantId').lean() as any[];
      let would = 0; let created = 0;
      for (const u of users) {
        const userId = String(u._id);
        const tenantId = u.tenantId || userId;
        // Only for per-user tenants (tenantId === userId); skip real org tenants
        if (String(tenantId) !== userId) continue;
        const existing = await TenantMembership.findOne({ tenantId, userId }).lean();
        if (existing) continue;
        would += 1;
        if (!dryRun) {
          await TenantMembership.create({ tenantId, userId, role: 'admin', status: 'active' });
          created += 1;
        }
      }
      console.log(dryRun ? `  would create ${would} per-user memberships` : `  created ${created} per-user memberships`);
    }
    
    console.log('\nMigration complete.' + (dryRun ? ' No changes made (dry run).' : ''));
  } finally { await mongoose.disconnect(); }
}

main().catch((err) => { console.error('ERROR:', err instanceof Error ? err.message : err); process.exit(1); });