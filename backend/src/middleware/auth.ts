import { readSession } from '../services/authService.ts';
import { recordAudit } from '../services/audit.ts';
import mongoose from 'mongoose';
import User from '../models/User.ts';
import Tenant from '../models/Tenant.ts';
import TenantMembership from '../models/TenantMembership.ts';

function unauthorized(res: any) {
  res.status(401);
  return res.json({ error: 'Please sign in' });
}

function forbidden(res: any, msg = 'Access denied') {
  res.status(403);
  return res.json({ error: msg });
}

/**
 * requireAuth - verify JWT session + re-read authoritative user + membership state.
 * Fails closed on DB errors or revoked/deactivated membership.
 * Backward compatible: single-tenant deployments without TenantMembership work.
 */
export async function requireAuth(req: any, res: any, next: any) {
  try {
    const sessionUser = readSession(req);
    if (!sessionUser) return unauthorized(res);
    req.user = sessionUser;

    // Attempt to re-read authoritative user data from MongoDB
    const userId = sessionUser.id;
    if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
      let dbUser: any = null;
      try {
        dbUser = await User.findById(userId);
      } catch {
        // DB error - fail closed on sensitive operations
        return res.status(503).json({ error: 'Unable to verify account status' });
      }

      if (dbUser) {
        // Reject if user has been deactivated in DB
        if (dbUser.active === false || dbUser.status === 'deactivated' || dbUser.status === 'suspended') {
          return res.status(403).json({ error: 'Account has been deactivated' });
        }
        
        // Session revocation: tokenVersion mismatch means session invalidated
        const sessionVersion = Number((sessionUser as { tv?: number }).tv || 0);
        const dbVersion = Number((dbUser.tokenVersion as number) || 0);
        if (sessionVersion !== dbVersion) {
          return res.status(401).json({ error: 'Session has been revoked; please sign in again' });
        }

        // Update req.user with authoritative values from DB
        req.user.name = dbUser.name || req.user.name;
        req.user.email = dbUser.email || req.user.email;
        req.user.role = dbUser.role || req.user.role || 'viewer';
        req.user.platformRole = dbUser.platformRole || 'none';

        if (dbUser.tenantId) req.user.tenantId = String(dbUser.tenantId);

        // Re-validate tenant membership if user has a tenantId (multi-tenant mode)
        const tenantId = dbUser.tenantId;
        if (tenantId) {
          let membership: any = null;
          try {
            membership = await TenantMembership.findOne({
              tenantId,
              userId,
            });
          } catch {
            return res.status(503).json({ error: 'Unable to verify tenant membership' });
          }

          if (membership) {
            if (membership.status !== 'active') {
              return res.status(403).json({ error: 'Tenant membership is not active' });
            }
            // Use current role from membership (not stale JWT)
            req.user.role = membership.role || req.user.role || 'viewer';
            
            // Reject suspended / deactivated tenants (when tenant doc exists + says so)
            try {
              const tenantDoc = await Tenant.findById(tenantId).lean() as any;
              if (tenantDoc && (tenantDoc.status === 'suspended' || tenantDoc.status === 'deactivated')) {
                return res.status(403).json({ error: 'Tenant is not active' });
              }
            } catch { /* tenant check read error; membership check already passed */ }
          }
          // If no membership found, allow through (backward compat with per-user tenants)
        }
      }
      // If no dbUser found, allow through with JWT-only session (backward compat)
    }

    return next();
  } catch (err) {
    return next(err);
  }
}

const KNOWN_ROLES = new Set(['viewer', 'operator', 'approver', 'reviewer', 'admin']);

export function hasRole(user: any, roles: string[]) {
  const role = String((user && user.role) || 'viewer');
  if (role === 'admin') return true;
  if (!KNOWN_ROLES.has(role)) return false; // adversarial/unknown roles fail closed
  if (roles.includes(role)) return true;
  // `viewer` in required roles means any authenticated known role.
  if (roles.includes('viewer')) return true;
  // reviewer implies approver; approver implies operator. NOT reviewer -> operator/admin.
  if (role === 'reviewer' && roles.includes('approver')) return true;
  if (role === 'approver' && roles.includes('operator')) return true;
  return false;
}

export function requireRole(roles: string[]) {
  return (req: any, res: any, next: any) => {
    if (!req.user) return unauthorized(res);
    if (!hasRole(req.user, roles)) return res.status(403).json({ error: `Requires role: ${roles.join(' or ')}` });
    return next();
  };
}

/**
 * requirePlatformOwner - verifies the authenticated user has platform-level
 * ownership privileges. Re-reads authoritative platformRole from MongoDB
 * (not just JWT claims). Fails closed on missing/unverified user.
 */
export async function requirePlatformOwner(req: any, res: any, next: any) {
  const denyUnauthorized = (msg: string, status: number) => {
    // Record unauthorized platform-access attempts in the audit system
    void recordAudit({
      actor: req.user || {},
      action: `Platform access denied ${req.method || ''} ${req.originalUrl || req.url || ''}`.trim().slice(0, 120),
      target: { id: req.params?.id || '', resource: 'platform', reason: msg },
      result: 'denied',
      status,
    }).catch(() => {});
    return res.status(status).json({ error: msg });
  };

  if (!req.user) return res.status(401).json({ error: 'Please sign in' });

  let authoritativePlatformRole = req.user.platformRole;

  const userId = req.user.id || req.user._id || req.user.sub;
  if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
    try {
      const dbUser = await User.findById(userId) as any;
      if (dbUser && typeof dbUser.platformRole === 'string') {
        authoritativePlatformRole = dbUser.platformRole;
      } else if (!dbUser) {
        // User not found - fail closed
        return denyUnauthorized('Platform Owner privileges required', 403);
      }
    } catch {
      // DB error - fail closed
      return denyUnauthorized('Unable to verify platform privileges', 503);
    }
  }

  if (authoritativePlatformRole !== 'platform_owner') {
    return denyUnauthorized('Platform Owner privileges required', 403);
  }

  // Update req.user with authoritative value
  req.user.platformRole = authoritativePlatformRole;
  return next();
}

export default { requireAuth, requireRole, hasRole, requirePlatformOwner };
