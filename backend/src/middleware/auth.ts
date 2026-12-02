import mod_20 from '../services/authService.ts';
const { readSession } = mod_20;

function unauthorized(res: any) {
  res.status(401);
  return res.json({ error: 'Please sign in' });
}

/** Everything under /api except the public routes mounted before it needs a valid session; sets req.user = { id, name, email }. */
function requireAuth(req: any, res: any, next: any) {
  const user = readSession(req);
  if (!user) return unauthorized(res);
  req.user = user;
  return next();
}

export default { requireAuth };

export { requireAuth };
