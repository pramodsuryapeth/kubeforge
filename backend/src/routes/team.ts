import express from 'express';
import User from '../models/User.ts';
import Tenant from '../models/Tenant.ts';
import TenantMembership from '../models/TenantMembership.ts';
import Invitation from '../models/Invitation.ts';
import AuditEvent from '../models/AuditEvent.ts';
import mongoose from 'mongoose';
import { getTenantId } from '../services/tenant.ts';
import { sendInvitationEmail, buildAcceptLink, emailConfigStatus } from '../services/emailService.ts';
import crypto from 'crypto';

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getCurrentTenant(req: any): string {
  return getTenantId(req);
}

function requireTenantAdmin(req: any, res: any, next: any) {
  const tenantId = getCurrentTenant(req);
  const userId = req.user.id || req.user._id || req.user.sub;
  TenantMembership.findOne({ tenantId, userId, role: 'admin', status: 'active' })
    .then((membership) => {
      if (!membership) return res.status(403).json({ error: 'Tenant administrator required' });
      next();
    })
    .catch(next);
}

function requireActiveMembership(req: any, res: any, next: any) {
  const tenantId = getCurrentTenant(req);
  const userId = req.user.id || req.user._id || req.user.sub;
  TenantMembership.findOne({ tenantId, userId, status: 'active' })
    .then((membership) => {
      if (!membership) return res.status(403).json({ error: 'Active tenant membership required' });
      next();
    })
    .catch(next);
}

// generateInvitationToken helper (same logic as was in auth.ts)
function generateInvitationToken(): { token: string; tokenHash: string; expiresAt: Date } {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  return { token, tokenHash, expiresAt };
}

// ---------------------------------------------------------------------------
// POST /api/team/invitations — Tenant Admin invites a new member
// ---------------------------------------------------------------------------
router.post('/invitations', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const { email, role } = req.body || {};
    const errors: string[] = [];
    if (!email || !EMAIL_RE.test(String(email))) errors.push('A valid email address is required');
    if (!role || !['operator', 'approver', 'reviewer', 'viewer'].includes(role) && role !== 'admin') {
      errors.push('Role must be one of: admin, operator, approver, reviewer, viewer');
    }
    if (errors.length) return res.status(400).json({ error: 'Invalid invitation request', details: errors });

    const tenantId = getCurrentTenant(req);
    const inviterId = req.user.id || req.user._id || req.user.sub;
    const { token, tokenHash, expiresAt } = generateInvitationToken();
    const invitedEmail = String(email).trim().toLowerCase();
    const roleStr = String(role);

    // Revoke any existing pending invitation for same email+tenant before creating new
    try {
      const existingPending = await Invitation.findOne({ tenantId, email: invitedEmail, usedAt: null, revokedAt: null });
      if (existingPending) {
        existingPending.revokedAt = new Date();
        await existingPending.save();
      }
    } catch { /* non-fatal cleanup */ }

    let invitation: any;
    try {
      invitation = await Invitation.create({
        tenantId,
        email: invitedEmail,
        role,
        invitedBy: inviterId,
        tokenHash,
        expiresAt,
      });
    } catch (err: any) {
      if (err && err.code === 11000) {
        return res.status(409).json({ error: 'A pending invitation already exists for this email.', retry: true });
      }
      throw err;
    }

    // One secure link can be sent by email and, only to this tenant admin,
    // copied + shared when SMTP isn't configured. Only the hash remains in DB.
    const acceptLink = buildAcceptLink(token);

    // Send invitation email
    const emailStatus = emailConfigStatus();
    const emailConfigured = emailStatus.configured;
    const transportAvailable = emailStatus.transportAvailable;
    let emailResult: { sent: boolean; reason?: string; missingConfig?: string[]; transportAvailable?: boolean } = { sent: false, reason: 'Email not attempted' };
    let emailError: string | null = null;
    try {
      // Get org name + inviter name
      const tenantDoc = await Tenant.findById(tenantId).lean().catch(() => null);
      const orgName = (tenantDoc as any)?.name || (tenantDoc as any)?.slug || 'your organization';
      const inviterName = req.user?.name || req.user?.email || 'A team admin';
      emailResult = await sendInvitationEmail({
        to: invitedEmail,
        orgName,
        inviterName,
        role: roleStr,
        acceptLink,
        expiresAt,
      });
      
      if (!emailResult.sent) {
        emailError = emailResult.reason || 'Email delivery failed';
      }
    } catch (err) {
      emailResult = { sent: false, reason: err instanceof Error ? err.message.slice(0, 200) : 'Email delivery failed' };
      emailError = emailResult.reason || 'Email delivery failed';
    }

    // If email couldn't be sent, DON'T mark as delivered. Invitation exists in DB
    // so admin can re-send once email is configured. Return meaningful error.
    return res.status(201).json({
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
      },
      acceptLink,
      emailSent: emailResult.sent,
      emailError,
      emailConfigured,
      transportAvailable,
      ...(emailResult.missingConfig?.length ? { missingConfig: emailResult.missingConfig } : {}),
    });
  } catch (err) {
    return next(err);
  }
});

// GET /api/team/invitations — list pending invitations for the active tenant
router.get('/invitations', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const tenantId = getCurrentTenant(req);
    const invitations = await Invitation.find({
      tenantId,
      usedAt: null,
      revokedAt: null,
    })
      .sort({ createdAt: -1 })
      .lean();
    const safe = invitations.map((i: any) => ({
      id: i.id,
      email: i.email,
      role: i.role,
      invitedBy: i.invitedBy ? String(i.invitedBy).slice(0, 40) + '...' : null,
      expiresAt: i.expiresAt,
      createdAt: i.createdAt,
    }));
    return res.json({ invitations: safe });
  } catch (err) { return next(err); }
});

// POST /api/team/invitations/:id/resend — resend an invitation
router.post('/invitations/:id/resend', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const invitationId = req.params.id;
    const currentTenant = getCurrentTenant(req);
    if (!mongoose.Types.ObjectId.isValid(invitationId)) return res.status(404).json({ error: 'Invitation not found' });
    const existing = await Invitation.findOne({ _id: invitationId, tenantId: currentTenant });
    if (!existing) return res.status(404).json({ error: 'Invitation not found' });
    if (existing.usedAt) return res.status(400).json({ error: 'This invitation has already been used' });

    // Revoke old token
    existing.revokedAt = new Date();
    await existing.save();

    const { token, tokenHash, expiresAt } = generateInvitationToken();

    existing.tokenHash = tokenHash;
    existing.expiresAt = expiresAt;
    existing.revokedAt = null;
    await existing.save();

    // One-time raw token is returned only to this tenant admin + emailed if SMTP works.
    const acceptLink = buildAcceptLink(token);

    // Send email with NEW token
    const emailStatus = emailConfigStatus();
    let emailResult: { sent: boolean; reason?: string; missingConfig?: string[]; transportAvailable?: boolean } = { sent: false };
    let emailError: string | null = null;
    try {
      const tenantId = existing.tenantId;
      const tenantDoc = await Tenant.findById(tenantId).lean().catch(() => null);
      const orgName = (tenantDoc as any)?.name || 'your organization';
      const inviterName = req.user?.name || req.user?.email || 'A team admin';
      emailResult = await sendInvitationEmail({
        to: existing.email,
        orgName,
        inviterName,
        role: existing.role,
        acceptLink,
        expiresAt,
      });
      if (!emailResult.sent) emailError = emailResult.reason || 'Email delivery failed';
    } catch (err) {
      emailError = err instanceof Error ? err.message.slice(0, 200) : 'Email delivery failed';
    }

    return res.json({
      invitation: {
        id: existing.id,
        email: existing.email,
        role: existing.role,
        expiresAt: existing.expiresAt,
      },
      acceptLink,
      emailSent: emailResult.sent,
      emailError,
      emailConfigured: emailStatus.configured,
      transportAvailable: emailStatus.transportAvailable,
      ...(emailResult.missingConfig?.length ? { missingConfig: emailResult.missingConfig } : {}),
    });
  } catch (err) {
    return next(err);
  }
});

// POST /api/team/invitations/:id/revoke — revoke an invitation
router.post('/invitations/:id/revoke', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const invitationId = req.params.id;
    const currentTenant = getCurrentTenant(req);
    if (!mongoose.Types.ObjectId.isValid(invitationId)) return res.status(404).json({ error: 'Invitation not found' });
    const invitation = await Invitation.findOne({ _id: invitationId, tenantId: currentTenant });
    if (!invitation) return res.status(404).json({ error: 'Invitation not found' });

    invitation.revokedAt = new Date();
    await invitation.save();

    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
});

// GET /api/team/members — list team members
router.get('/members', requireActiveMembership, async (req, res, next) => {
  try {
    const tenantId = getCurrentTenant(req);
    const userId = req.user.id || req.user._id || req.user.sub;

    const myMembership = await TenantMembership.findOne({ tenantId, userId, role: 'admin', status: 'active' });
    if (!myMembership) return res.status(403).json({ error: 'Tenant administrator required to view members' });

    const members = await TenantMembership.find({ tenantId })
      .populate('userId', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    const safe = members.map((m: any) => ({
      userId: m.userId?._id || m.userId || null,
      name: m.userId?.name || '',
      email: m.userId?.email || '',
      role: m.role,
      status: m.status,
      joinedAt: m.joinedAt,
    }));

    return res.json({ members: safe });
  } catch (err) { return next(err); }
});

// PATCH /api/team/members/:userId — change member role
router.patch('/members/:userId', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const targetUserId = req.params.userId;
    const { role } = req.body || {};

    if (!role || !['operator', 'approver', 'reviewer', 'viewer'].includes(role) && role !== 'admin') {
      return res.status(400).json({ error: 'Valid role required' });
    }

    const currentTenant = getCurrentTenant(req);
    const targetMembership = await TenantMembership.findOne({ tenantId: currentTenant, userId: targetUserId });
    if (!targetMembership) return res.status(404).json({ error: 'Membership not found' });

    // Cannot modify a Platform Owner's tenant membership from tenant administration
    const targetUser = await User.findById(targetUserId).lean().catch(() => null) as any;
    if (targetUser?.platformRole === 'platform_owner') {
      return res.status(403).json({ error: 'Cannot modify a Platform Owner membership' });
    }

    // Prevent modifying the last admin (protection against lockout)
    // Only relevant if target is currently an active admin being demoted
    if (targetMembership.role === 'admin' && targetMembership.status === 'active' && role !== 'admin') {
      const currentAdminCount = await TenantMembership.countDocuments({
        tenantId: currentTenant,
        role: 'admin',
        status: 'active',
      });
      if (currentAdminCount <= 1) {
        return res.status(400).json({ error: 'Cannot demote the last tenant administrator' });
      }
    }

    const membership = await TenantMembership.findOneAndUpdate(
      { tenantId: currentTenant, userId: targetUserId },
      { role },
      { new: true, runValidators: true }
    );

    if (!membership) return res.status(404).json({ error: 'Membership not found' });

    // Revoke outstanding sessions for this user
    await User.updateOne({ _id: targetUserId }, { $inc: { tokenVersion: 1 } }).catch(() => {});

    return res.json({ membership: { userId: membership.userId, role: membership.role, status: membership.status } });
  } catch (err) {
    return next(err);
  }
});

// DELETE /api/team/members/:userId — deactivate member
router.delete('/members/:userId', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const targetUserId = req.params.userId;
    const currentTenant = getCurrentTenant(req);

    const targetMembership = await TenantMembership.findOne({ tenantId: currentTenant, userId: targetUserId });
    if (!targetMembership) return res.status(404).json({ error: 'Membership not found' });

    // Cannot deactivate a Platform Owner
    const targetUser = await User.findById(targetUserId).lean().catch(() => null) as any;
    if (targetUser?.platformRole === 'platform_owner') {
      return res.status(403).json({ error: 'Cannot deactivate a Platform Owner' });
    }

    // Prevent deactivating the last admin
    if (targetMembership.role === 'admin' && targetMembership.status === 'active') {
      const currentAdminCount = await TenantMembership.countDocuments({
        tenantId: currentTenant,
        role: 'admin',
        status: 'active',
      });
      if (currentAdminCount <= 1) {
        return res.status(400).json({ error: 'Cannot deactivate the last tenant administrator' });
      }
    }

    const membership = await TenantMembership.findOneAndUpdate(
      { tenantId: currentTenant, userId: targetUserId },
      { status: 'deactivated' },
      { new: true }
    );

    if (!membership) return res.status(404).json({ error: 'Membership not found' });

    // Revoke any pending invitations sent to this user's email for this tenant
    if (targetUser?.email) {
      await Invitation.updateMany(
        { tenantId: currentTenant, email: String(targetUser.email).trim().toLowerCase(), usedAt: null, revokedAt: null },
        { $set: { revokedAt: new Date() } }
      );
    }
    
    // Revoke outstanding sessions
    await User.updateOne({ _id: targetUserId }, { $inc: { tokenVersion: 1 } }).catch(() => {});

    return res.json({ success: true, membership: { userId: membership.userId, role: membership.role, status: membership.status } });
  } catch (err) {
    return next(err);
  }
});

// POST /api/team/members/:userId/active — reactivate member
router.post('/members/:userId/active', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const targetUserId = req.params.userId;
    const currentTenant = getCurrentTenant(req);

    // Cannot modify a Platform Owner
    const targetUser = await User.findById(targetUserId).lean().catch(() => null) as any;
    if (targetUser?.platformRole === 'platform_owner') {
      return res.status(403).json({ error: 'Cannot modify a Platform Owner membership' });
    }

    const membership = await TenantMembership.findOneAndUpdate(
      { tenantId: currentTenant, userId: targetUserId },
      { status: 'active' },
      { new: true }
    );

    if (!membership) return res.status(404).json({ error: 'Membership not found' });

    await User.updateOne({ _id: targetUserId }, { $inc: { tokenVersion: 1 } }).catch(() => {});

    return res.json({ success: true, membership: { userId: membership.userId, role: membership.role, status: membership.status } });
  } catch (err) {
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /api/team/audit — Tenant Admin views THIS TENANT's audit events only.
// ---------------------------------------------------------------------------
router.get('/audit', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const tenantId = getCurrentTenant(req);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const events = await AuditEvent.find({ tenantId }).sort({ createdAt: -1 }).limit(limit).lean();
    return res.json({ events });
  } catch (err) { return next(err); }
});

// ---------------------------------------------------------------------------
// Organization dashboard / details / settings
// ---------------------------------------------------------------------------

// GET /api/team/organization — current tenant details + caller's role
router.get('/organization', requireActiveMembership, async (req, res, next) => {
  try {
    const tenantId = getCurrentTenant(req);
    const userId = req.user.id || req.user._id || req.user.sub;
    const tenant = await Tenant.findById(tenantId).lean().catch(() => null) as any;
    const myMembership = await TenantMembership.findOne({ tenantId, userId }).lean();
    if (!tenant) return res.status(404).json({ error: 'Organization not found' });
    return res.json({
      organization: {
        id: tenant._id,
        name: tenant.name,
        slug: tenant.slug,
        status: tenant.status || 'active',
        createdAt: tenant.createdAt,
      },
      myRole: myMembership?.role || 'viewer',
      myStatus: myMembership?.status || 'inactive',
    });
  } catch (err) { return next(err); }
});

// PATCH /api/team/organization — Tenant Admin updates organization details
router.patch('/organization', requireActiveMembership, requireTenantAdmin, async (req, res, next) => {
  try {
    const tenantId = getCurrentTenant(req);
    const { name } = req.body || {};
    const updates: Record<string, unknown> = {};
    
    if (name !== undefined) {
      const trimmed = String(name).trim();
      if (!trimmed || trimmed.length > 100) return res.status(400).json({ error: 'Valid organization name required (1-100 chars)' });
      updates.name = trimmed;
    }
    // Allowed: name. Slug change intentionally not exposed here. No other tenant fields.
    
    const tenant = await Tenant.findByIdAndUpdate(tenantId, { $set: updates }, { new: true, runValidators: true });
    if (!tenant) return res.status(404).json({ error: 'Organization not found' });
    return res.json({ organization: { id: tenant.id, name: tenant.name, slug: tenant.slug, status: tenant.status } });
  } catch (err) { return next(err); }
});

// GET /api/team/memberships — list the caller's active memberships (for tenant switching)
router.get('/memberships', async (req, res, next) => {
  try {
    const userId = req.user.id || req.user._id || req.user.sub;
    const memberships = await TenantMembership.find({ userId, status: 'active' }).lean();
    const tenantIds = memberships.map((m: any) => m.tenantId).filter(Boolean);
    const objectIds = tenantIds
      .filter((id: string) => mongoose.Types.ObjectId.isValid(String(id)))
      .map((id: string) => new mongoose.Types.ObjectId(String(id)));
    const tenants = await Tenant.find({ _id: { $in: objectIds } }).lean().catch(() => []);
    // _id in mongo is ObjectId; match string id
    const tenantMap = new Map((tenants as any[]).map((t: any) => [String(t._id), t]));
    const safe = memberships.map((m: any) => {
      const t: any = tenantMap.get(String(m.tenantId)) || {};
      return {
        tenantId: m.tenantId,
        tenantName: t.name || m.tenantId,
        slug: t.slug || '',
        role: m.role,
        status: m.status,
      };
    });
    return res.json({ memberships: safe });
  } catch (err) { return next(err); }
});

// POST /api/team/switch — switch active tenant. Server VERIFIES active membership.
router.post('/switch', async (req, res, next) => {
  try {
    const { tenantId } = req.body || {};
    if (!tenantId || typeof tenantId !== 'string') return res.status(400).json({ error: 'tenantId required' });
    const userId = req.user.id || req.user._id || req.user.sub;
    
    // Server-side verification: user must have ACTIVE membership in requested tenant
    const membership = await TenantMembership.findOne({ tenantId, userId, status: 'active' }).lean();
    if (!membership) return res.status(403).json({ error: 'No active membership in requested tenant' });
    
    // Confirm tenant exists + active
    const tenant = await Tenant.findById(tenantId).lean().catch(() => null) as any;
    if (!tenant) return res.status(404).json({ error: 'Tenant not found' });
    if (tenant.status === 'suspended' || tenant.status === 'deactivated') return res.status(403).json({ error: 'Tenant is not active' });
    
    // Persist active tenant for session-derived queries
    const user = await User.findById(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    user.tenantId = tenantId;
    user.role = membership.role || 'viewer'; // harmless; per-tenant checks use membership
    await user.save?.();
    
    // Re-issue session
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const auth = await import('../services/authService.ts');
    const session = auth.signSession({
      id: user.id, name: user.name, email: user.email, role: user.role,
      tenantId, platformRole: user.platformRole || 'none',
    });
    auth.setSessionCookie(res, session);
    
    return res.json({ tenantId, tenantName: tenant.name, role: membership.role });
  } catch (err) { return next(err); }
});

export default router;