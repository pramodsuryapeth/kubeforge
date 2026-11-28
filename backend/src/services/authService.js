/**
 * Accounts: scrypt password hashes (Node built-in, no native module) and a signed session cookie.
 * The JWT lives in an httpOnly, SameSite=Strict cookie, so the browser sends it on same-origin requests and on EventSource (SSE)
 * streams, which cannot carry an Authorization header, and page scripts can never read it.
 */
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const COOKIE = 'kf_session';
const SESSION_HOURS = Number(process.env.SESSION_HOURS) || 12;

// A placeholder signing key is worse than no key: it looks configured while
// letting anyone forge a session, and changing it silently logs every user out.
const WEAK_SECRET_PATTERNS = [
  /^your[-_]?/i,
  /^(change[-_]?me|replace[-_]?me|placeholder|example|sample|secret|testing|test|password|jwt|token)$/i,
  /^(change[-_]?me|replace[-_]?me|your[-_]?).+/i,
];

function configuredSecret() {
  const value = String(process.env.JWT_SECRET || '').trim();
  if (!value) return null;
  if (value.length < 32 || WEAK_SECRET_PATTERNS.some((pattern) => pattern.test(value))) {
    throw new Error('JWT_SECRET must be a unique random value of at least 32 characters (see .env.example)');
  }
  return value;
}

function secret() {
  const configured = configuredSecret();
  if (configured) return configured;
  const master = process.env.CREDENTIAL_ENCRYPTION_KEY;
  if (!master) throw new Error('Set JWT_SECRET (or CREDENTIAL_ENCRYPTION_KEY) in backend/.env');
  return crypto.createHmac('sha256', Buffer.from(master, 'hex')).update('kubeforge-session-jwt').digest('hex');
}

function scrypt(password, salt) {
  return new Promise((resolve, reject) => crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
  const [scheme, saltB64, keyB64] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const signSession = (user) => jwt.sign({ sub: String(user.id || user._id), name: user.name, email: user.email }, secret(), { expiresIn: `${SESSION_HOURS}h` });

function readSession(req) {
  const header = req.headers.cookie || '';
  const raw = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  try {
    const p = jwt.verify(decodeURIComponent(raw.slice(COOKIE.length + 1)), secret());
    return { id: p.sub, name: p.name, email: p.email };
  } catch { return null; }
}

function cookieFlags() {
  return `HttpOnly; SameSite=Strict; Path=/${process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`;
}
const setSessionCookie = (res, token) => res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_HOURS * 3600}; ${cookieFlags()}`);
const clearSessionCookie = (res) => res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieFlags()}`);

module.exports = { hashPassword, verifyPassword, signSession, readSession, setSessionCookie, clearSessionCookie, COOKIE };
