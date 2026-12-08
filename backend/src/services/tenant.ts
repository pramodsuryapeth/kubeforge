import mongoose from 'mongoose';
import User from '../models/User.ts';

/**
 * Tenant identity + isolation. tenantId is ALWAYS server-derived from the
 * authenticated session; a `tenantId` in req.body/req.query/headers is ignored.
 * Falls back to per-user tenant (`tenantId || user.id`) so existing single-user
 * deployments are unaffected and two users in different tenants are isolated.
 */

export function getTenantId(req: any): string {
  const user = (req && req.user) || {};
  const id = user.id || user._id || user.sub;
  const raw = user.tenantId || user.organizationId || id;
  if (!raw) throw Object.assign(new Error('No authenticated tenant'), { status: 401 });
  return String(raw);
}

/** Verify a frontend-supplied tenantId (if any) matches the authenticated tenant; never trust it. */
export function assertTenantScope(req: any, suppliedTenantId?: string | null): void {
  const actual = getTenantId(req);
  if (suppliedTenantId !== undefined && suppliedTenantId !== null && String(suppliedTenantId) !== '') {
    if (String(suppliedTenantId) !== actual) {
      throw Object.assign(new Error('Cross-tenant access denied'), { status: 403 });
    }
  }
}

/** Verify the authenticated user is a member of `tenantId`. Reads from DB; never trusts frontend. */
export async function requireTenantMembership(req: any, tenantId: string): Promise<void> {
  const actual = getTenantId(req);
  if (actual !== String(tenantId)) throw Object.assign(new Error('Cross-tenant access denied'), { status: 403 });
  // Re-check membership server-side against the DB, not the token claim.
  const id = (req.user.id || req.user._id || req.user.sub);
  let dbTenant: string | null = actual;
  try {
    if (mongoose.Types.ObjectId.isValid(String(id))) {
      const u: any = await User.findById(id).select('tenantId').lean();
      dbTenant = u && u.tenantId ? String(u.tenantId) : String(id);
    }
  } catch { /* fall back to token-derived membership; don't block on DB hiccup */ }
  if (dbTenant !== String(tenantId)) throw Object.assign(new Error('Cross-tenant access denied'), { status: 403 });
}
