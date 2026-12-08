import Project from '../models/Project.ts';
import TenantMembership from '../models/TenantMembership.ts';
import { getTenantId } from '../services/tenant.ts';

/** The project with this id that belongs to the signed-in user, or null (also for malformed ids). Other users' projects look like 404s. */
async function findOwned(id: any, userId: any) {
  try {
    return await Project.findOne({ _id: id, owner: userId });
  } catch (err) {
    if (err.name === 'CastError') return null;
    throw err;
  }
}

/**
 * Tenant-aware project access. Finds project by owner + verifies user's active
 * membership in project.tenantId (when set). Returns null on no access.
 * Keeps findOwned(id,userId) unchanged for backward compatibility.
 */
async function findOwnedForRequest(req: any, id: any) {
  const userId = req.user.id || req.user._id || req.user.sub;
  const project = await findOwned(id, userId);
  if (!project) return null;
  if (!(await verifyProjectTenant(req, project))) return null;
  return project;
}

/**
 * Verify that the authenticated user has access to project.tenantId.
 * Returns true if project has no tenantId (legacy per-user), project.tenantId
 * equals user id (single-tenant), or user has active membership in project.tenantId.
 */
async function verifyProjectTenant(req: any, project: any): Promise<boolean> {
  if (!project || !project.tenantId) return true; // legacy single-tenant
  const userId = req.user.id || req.user._id || req.user.sub;
  if (String(project.tenantId) === String(userId)) return true; // per-user tenant
  const tenantId = project.tenantId;
  let isMember: any = null;
  try {
    isMember = await TenantMembership.findOne({ tenantId, userId, status: 'active' });
  } catch { return false; }
  return Boolean(isMember);
}

export default { findOwned, findOwnedForRequest, verifyProjectTenant };

/**
 * Find projects by tenantId, optionally filtered by owner.
 * Used for listing projects within a tenant.
 */
async function findByTenant(tenantId: string, ownerId?: string) {
  const filter: any = { tenantId };
  if (ownerId) filter.owner = ownerId;
  return await Project.find(filter);
}

export { findOwned, findOwnedForRequest, verifyProjectTenant, findByTenant };