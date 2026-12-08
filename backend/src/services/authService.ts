import crypto from 'crypto';
import jwt from 'jsonwebtoken';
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
  // S4: do NOT derive the JWT signing key from the vault master key.
  // One key must not protect both credentials and sessions.
  throw new Error('Set a separate JWT_SECRET (unique random >=32 chars); CREDENTIAL_ENCRYPTION_KEY cannot sign sessions');
}

function scrypt(password: any, salt: any): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => (err ? reject(err) : resolve(key))));
}

async function hashPassword(password: any) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password: any, stored: any) {
  const [scheme, saltB64, keyB64] = String(stored || '').split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const signSession = (user: any) => jwt.sign({ sub: String(user.id || user._id), name: user.name, email: user.email, role: user.role || 'viewer', ...(user.tenantId ? { tenantId: String(user.tenantId) } : {}), ...(user.platformRole === 'platform_owner' ? { platformRole: 'platform_owner' } : {}), ...(user.tokenVersion ? { tv: Number(user.tokenVersion) } : {}) }, secret(), { expiresIn: `${SESSION_HOURS}h` });

function readSession(req: any) {
  const header = req.headers.cookie || '';
  const raw = header.split(';').map((s: any) => s.trim()).find((s: any) => s.startsWith(`${COOKIE}=`));
  if (!raw) return null;
  try {
    const p = jwt.verify(decodeURIComponent(raw.slice(COOKIE.length + 1)), secret());
    if (!p || typeof p === 'string') return null;
    return { id: p.sub, name: p.name, email: p.email, role: p.role || 'viewer', ...(p.tenantId ? { tenantId: String(p.tenantId) } : {}), ...(p.platformRole === 'platform_owner' ? { platformRole: 'platform_owner' } : {}), ...(p.tv ? { tv: Number(p.tv) } : {}) };
  } catch { return null; }
}

function cookieFlags() {
  return `HttpOnly; SameSite=Strict; Path=/${process.env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`;
}
const setSessionCookie = (res: any, token: any) => res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_HOURS * 3600}; ${cookieFlags()}`);
const clearSessionCookie = (res: any) => res.setHeader('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieFlags()}`);

export default { hashPassword, verifyPassword, signSession, readSession, setSessionCookie, clearSessionCookie, COOKIE };

export { hashPassword };
export { verifyPassword };
export { signSession };
export { readSession };
export { setSessionCookie };
export { clearSessionCookie };
export { COOKIE };
