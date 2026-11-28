const { readSession } = require('../services/authService');

/** Everything under /api except the public routes mounted before it needs a valid session; sets req.user = { id, name, email }. */
function requireAuth(req, res, next) {
  const user = readSession(req);
  if (!user) return res.status(401).json({ error: 'Please sign in' });
  req.user = user;
  return next();
}

module.exports = { requireAuth };
