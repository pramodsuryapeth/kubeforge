import { readSession } from '../services/authService.ts';
import { bearerToken, verifyApiToken } from '../services/apiTokens.ts';

function unauthorized(res: any) {
  res.status(401);
  return res.json({ error: 'Please sign in' });
}

export async function requireAuth(req: any, res: any, next: any) {
  try {
    const raw = bearerToken(req);
    if (raw) {
      const tokenUser = await verifyApiToken(raw);
      if (!tokenUser) return unauthorized(res);
      req.user = tokenUser;
      req.apiToken = tokenUser;
      return next();
    }
    const user = readSession(req);
    if (!user) return unauthorized(res);
    req.user = user;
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

export default { requireAuth, requireRole, hasRole };
