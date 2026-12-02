import express from 'express';
import User from '../models/User.ts';
import mod_21 from '../services/authService.ts';
const { hashPassword, verifyPassword, signSession, readSession, setSessionCookie, clearSessionCookie } = mod_21;

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Login throttle: at most 8 attempts per IP+email per 10 minutes (in memory; fine for one backend instance).
const attempts = new Map();
function throttled(key: any) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || now - rec.first > 10 * 60 * 1000) { attempts.set(key, { first: now, count: 1 }); return false; }
  rec.count += 1;
  return rec.count > 8;
}

const publicUser = (u: any) => ({ id: String(u.id || u._id), name: u.name, email: u.email });

router.post('/register', async (req, res, next) => {
  try {
    if (process.env.ALLOW_REGISTRATION === 'false') return res.status(403).json({ error: 'Registration is disabled on this server' });
    const { name, email, password } = req.body || {};
    const errors = [];
    if (!name || !String(name).trim() || String(name).trim().length > 80) errors.push('Name is required (80 characters at most)');
    if (!EMAIL_RE.test(String(email || ''))) errors.push('A valid email address is required');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) errors.push('Password must be 8 to 128 characters');
    if (errors.length) return res.status(400).json({ error: 'Registration failed validation', details: errors });

    const lower = String(email).trim().toLowerCase();
    if (await User.findOne({ email: lower })) return res.status(409).json({ error: 'An account with this email already exists' });
    let user;
    try {
      user = await User.create({ name: String(name).trim(), email: lower, passwordHash: await hashPassword(password) });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this email already exists' });
      throw err;
    }
    setSessionCookie(res, signSession(user));
    return res.status(201).json({ user: publicUser(user) });
  } catch (err) { return next(err); }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const lower = String(email || '').trim().toLowerCase();
    if (throttled(`${req.ip}|${lower}`)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    const user = lower ? await User.findOne({ email: lower }) : null;
    // verify against a dummy hash when the user does not exist so timing does not reveal which emails are registered
    const ok = await verifyPassword(String(password || ''), user ? user.passwordHash : 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA');
    if (!user || !ok) return res.status(401).json({ error: 'Incorrect email or password' });
    attempts.delete(`${req.ip}|${lower}`);
    setSessionCookie(res, signSession(user));
    return res.json({ user: publicUser(user) });
  } catch (err) { return next(err); }
});

router.get('/config', (req, res) => res.json({ registrationOpen: process.env.ALLOW_REGISTRATION !== 'false' }));

router.post('/logout', (req, res) => { clearSessionCookie(res); res.status(204).end(); });

router.get('/me', (req, res) => {
  const user = readSession(req);
  if (!user) return res.status(401).json({ error: 'Not signed in' });
  return res.json({ user, registrationOpen: process.env.ALLOW_REGISTRATION !== 'false' });
});

export default router;
