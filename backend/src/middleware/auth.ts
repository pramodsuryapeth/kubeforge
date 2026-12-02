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

export default { requireAuth };
