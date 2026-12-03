import { readSession } from '../services/authService.ts';

function unauthorized(res: any) {
  res.status(401);
  return res.json({ error: 'Please sign in' });
}

export function requireAuth(req: any, res: any, next: any) {
  const user = readSession(req);
  if (!user) return unauthorized(res);
  req.user = user;
  return next();
}

const ROLE_RANK: Record<string, number> = { viewer: 0, operator: 1, approver: 2, reviewer: 3, admin: 4 };

export function hasRole(user: any, roles: string[]) {
  const role = String((user && user.role) || 'viewer').toLowerCase();
  if (role === 'admin') return true;
  if (roles.includes(role)) return true;
  // reviewer implies approver; approver implies operator.
  if (role === 'reviewer' && roles.includes('approver')) return true;
  if ((role === 'approver' || role === 'reviewer') && roles.includes('operator')) return true;
  return ROLE_RANK[role] === undefined ? false : roles.some((r) => ROLE_RANK[role] >= ROLE_RANK[r]);
}

export function requireRole(roles: string[]) {
  return (req: any, res: any, next: any) => {
    if (!req.user) return unauthorized(res);
    if (!hasRole(req.user, roles)) return res.status(403).json({ error: `Requires role: ${roles.join(' or ')}` });
    return next();
  };
}

export default { requireAuth, requireRole, hasRole };
