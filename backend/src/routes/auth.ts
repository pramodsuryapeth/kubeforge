import express from 'express';
import User from '../models/User.ts';
import mod_21 from '../services/authService.ts';
import { verifyCredential, GoogleAuthError, clientId as googleClientId } from '../services/googleAuth.ts';
import { getTenantId } from '../services/tenant.ts';
import Tenant from '../models/Tenant.ts';
import TenantMembership from '../models/TenantMembership.ts';
import Invitation from '../models/Invitation.ts';
import { recordAudit } from '../services/audit.ts';
import crypto from 'crypto';
import mongoose from 'mongoose';
const { hashPassword, verifyPassword, signSession, readSession, setSessionCookie, clearSessionCookie } = mod_21;

const router = express.Router();
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function publicUser(u: any) {
  return { id: String(u.id || u._id), name: u.name, email: u.email };
}

// Login throttle: at most 8 attempts per IP+email per 10 minutes (in memory; fine for one backend instance).
const attempts = new Map();
function throttled(key: any) {
  const now = Date.now();
  const rec = attempts.get(key);
  if (!rec || now - rec.first > 10 * 60 * 1000) { attempts.set(key, { first: now, count: 1 }); return false; }
  rec.count += 1;
  return rec.count > 8;
}

// Get the server-derived tenant ID from the authenticated session.
function getCurrentTenant(req: any): string {
  return getTenantId(req);
}

// ---------------------------------------------------------------------------
// POST /api/auth/register
// Personal registration (single-tenant backward compat). Creates User only.
// Does NOT accept role/tenantId/platformRole. First-user admin is NOT applied
// here; use /register-company for multi-tenant company registration.
// ---------------------------------------------------------------------------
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

function slugifyName(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'my-company';
}

async function uniqueTenantSlug(base: string): Promise<string> {
  let slug = base;
  let i = 1;
  // Avoid slug collisions; slug field has unique index anyway.
  // eslint-disable-next-line no-await-in-loop
  while (await Tenant.findOne({ slug }).lean().catch(() => null)) { i += 1; slug = `${base}-${i}`; if (i > 1000) slug = `${base}-${crypto.randomBytes(3).toString('hex')}`; if (i > 1005) break; }
  return slug;
}

// ---------------------------------------------------------------------------
// POST /api/auth/register-company
// Company registration: creates User + Tenant + TenantMembership (admin).
// First registered user becomes Tenant Admin, NOT Platform Owner.
// Never accepts role, tenantId, organizationId, platformRole, googleSub, passwordHash.
// ---------------------------------------------------------------------------
router.post('/register-company', async (req, res, next) => {
  try {
    if (process.env.ALLOW_REGISTRATION === 'false') return res.status(403).json({ error: 'Registration is disabled on this server' });
    const { name, email, password, companyName } = req.body || {};
    const errors: string[] = [];
    if (!name || !String(name).trim() || String(name).trim().length > 80) errors.push('Name is required (80 characters at most)');
    if (!EMAIL_RE.test(String(email || ''))) errors.push('A valid email address is required');
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) errors.push('Password must be 8 to 128 characters');
    if (!companyName || !String(companyName).trim()) errors.push('Company/Organization name is required');
    if (errors.length) return res.status(400).json({ error: 'Registration failed validation', details: errors });

    const lower = String(email).trim().toLowerCase();
    if (await User.findOne({ email: lower })) return res.status(409).json({ error: 'An account with this email already exists' });

    let user: any;
    try {
      user = await User.create({ name: String(name).trim(), email: lower, passwordHash: await hashPassword(password) });
    } catch (err) {
      if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this email already exists' });
      throw err;
    }

    // Create the Tenant
    let tenant: any;
    try {
      const slug = await uniqueTenantSlug(slugifyName(String(companyName).trim()));
      tenant = await Tenant.create({ name: String(companyName).trim(), slug, createdBy: user.id });
    } catch (err) {
      await User.deleteOne({ _id: user._id }).catch(() => {});
      throw err;
    }

    // Create TenantMembership: first user is admin
    let membership: any;
    try {
      membership = await TenantMembership.create({
        tenantId: tenant.id,
        userId: user.id,
        role: 'admin',
        status: 'active',
      });
    } catch (err) {
      await User.deleteOne({ _id: user._id }).catch(() => {});
      await Tenant.deleteOne({ _id: tenant._id }).catch(() => {});
      throw err;
    }

    // Point the user's active tenant at their newly created organization
    user.tenantId = tenant.id;
    await user.save?.(); // mongoose persist

    setSessionCookie(res, signSession(user));
    void recordAudit({ actor: user, action: 'Company registration', target: { resource: 'tenant', id: tenant.id, name: tenant.name }, result: 'ok', status: 201 }).catch(() => {});
    return res.status(201).json({ user: publicUser(user), tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug } });
  } catch (err) { return next(err); }
});

// ---------------------------------------------------------------------------
// POST /api/auth/login
// ---------------------------------------------------------------------------
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    const lower = String(email || '').trim().toLowerCase();
    if (throttled(`${req.ip}|${lower}`)) return res.status(429).json({ error: 'Too many attempts. Try again in a few minutes.' });
    const user = lower ? await User.findOne({ email: lower }) : null;
    // verify against a dummy hash when the user does not exist so timing does not reveal which emails are registered
    const ok = await verifyPassword(String(password || ''), user ? user.passwordHash : 'scrypt$AAAAAAAAAAAAAAAAAAAAAA==$AAAA');
    if (!user || !ok) return res.status(401).json({ error: 'Incorrect email or password' });
    if (user.active === false) return res.status(403).json({ error: 'Account has been deactivated' });
    attempts.delete(`${req.ip}|${lower}`);
    setSessionCookie(res, signSession(user));
    void recordAudit({ actor: user, action: 'User login', target: { resource: 'session', id: user.id }, result: 'ok', status: 200 }).catch(() => {});
    return res.json({ user: publicUser(user) });
  } catch (err) { return next(err); }
});

// ---------------------------------------------------------------------------
// POST /api/auth/google
// Official Google Identity Services. Verify Google ID token; match by Google
// sub; link existing verified accounts only with password; create passwordless
// Google account if registration allowed. No platformRole/tenantId/role injection.
// ---------------------------------------------------------------------------
router.post('/google', async (req, res, next) => {
  try {
    if (throttled(`google|${req.ip}`)) return res.status(429).json({ error: 'Too many Google sign-in attempts. Try again in a few minutes.' });

    const { credential, password } = req.body || {};
    const profile = await verifyCredential(credential);

    let user = await User.findOne({ googleSub: profile.sub });
    let linked = false;

    if (!user) {
      const existing = await User.findOne({ email: profile.email });
      if (existing) {
        if (!existing.passwordHash || !(await verifyPassword(String(password || ''), existing.passwordHash))) {
          return res.status(409).json({
            error: 'This email already has an account. Sign in with its password to link Google.',
            code: 'LINK_REQUIRED',
            email: profile.email,
          });
        }
        user = existing;
        user.googleSub = profile.sub;
        user.emailVerified = true;
        user.picture = profile.picture;
        await user.save?.();
        linked = true;
      } else {
        if (process.env.ALLOW_REGISTRATION === 'false') return res.status(403).json({ error: 'Registration is disabled on this server' });
        if (!profile.authoritative) return res.status(403).json({ error: 'Google is not authoritative for this email address; sign in with your account password to link Google.', code: 'GOOGLE_NOT_AUTHORITATIVE' });
        try {
          user = await User.create({
            name: profile.name,
            email: profile.email,
            googleSub: profile.sub,
            passwordHash: null,
            emailVerified: true,
            picture: profile.picture,
          });
        } catch (err) {
          if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this Google identity already exists' });
          throw err;
        }
      }
    }

    attempts.delete(`google|${req.ip}`);
    setSessionCookie(res, signSession(user));
    return res.json({ user: publicUser(user), linked });
  } catch (err) {
    if (err instanceof GoogleAuthError) return res.status(err.status).json({ error: err.message, code: err.code });
    return next(err);
  }
});

// ---------------------------------------------------------------------------
// GET /api/auth/config
// ---------------------------------------------------------------------------
router.get('/config', (req, res) => {
  const clientID = googleClientId();
  res.json({
    registrationOpen: process.env.ALLOW_REGISTRATION !== 'false',
    googleEnabled: Boolean(clientID),
    googleClientId: clientID || null,
  });
});

router.post('/logout', (req, res) => { clearSessionCookie(res); res.status(204).end(); });
router.get('/me', async (req, res, next) => {
  try {
    const sessionUser = readSession(req);
    if (!sessionUser) return res.status(401).json({ error: 'Not signed in' });
    let out: any = { ...sessionUser };
    
    const userId = sessionUser.id;
    if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
      try {
        const dbUser = await User.findById(userId).lean() as any;
        if (dbUser) {
          if (dbUser.active === false || dbUser.status === 'deactivated' || dbUser.status === 'suspended') {
            return res.status(403).json({ error: 'Account has been deactivated' });
          }
          out.name = dbUser.name || out.name;
          out.email = dbUser.email || out.email;
          out.role = dbUser.role || out.role || 'viewer';
          out.platformRole = dbUser.platformRole || 'none';
          if (dbUser.tenantId) {
            out.tenantId = String(dbUser.tenantId);
            // Merge active membership's current per-tenant role
            try {
              const membership = await TenantMembership.findOne({ tenantId: dbUser.tenantId, userId, status: 'active' }).lean() as any;
              if (membership) out.role = membership.role || out.role;
            } catch { /* membership read failed; keep session role */ }
          }
        }
      } catch { /* DB hiccup; return session-only */ }
    }
    return res.json({ user: out, registrationOpen: process.env.ALLOW_REGISTRATION !== 'false' });
  } catch (err) { return next(err); }
});

// ---------------------------------------------------------------------------
// POST /api/auth/accept-invitation
// Secure single-use expiring invitation acceptance. See Invitation model.
// ---------------------------------------------------------------------------
router.post('/accept-invitation', async (req, res, next) => {
  try {
    const { token, name, password } = req.body || {};
    if (!token || typeof token !== 'string') return res.status(400).json({ error: 'Invitation token is required' });

    const presentedHash = crypto.createHash('sha256').update(token).digest('hex');

    const invitation = await Invitation.findOne({
      tokenHash: presentedHash,
      usedAt: null,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).lean();

    if (!invitation) return res.status(400).json({ error: 'Invalid, expired, or already-used invitation token' });

    const tenantId = invitation.tenantId;
    const invitedRole = invitation.role;
    const invitedEmail = String(invitation.email).trim().toLowerCase();

    let user: any;
    const sessionUser = readSession(req); // already-signed-in acceptance

    if (sessionUser && sessionUser.id) {
      user = await User.findById(sessionUser.id);
      if (!user) return res.status(404).json({ error: 'Signed-in user not found' });
      // Cannot accept invitation for another email address
      if (String(user.email).trim().toLowerCase() !== invitedEmail) {
        return res.status(403).json({ error: 'This invitation was sent to a different email address.' });
      }
    } else {
      const existingUser = await User.findOne({ email: invitedEmail });
      if (existingUser) {
        if (!password) {
          return res.status(400).json({
            error: 'This email already has an account. Provide its password to link the invitation membership.',
            code: 'LINK_REQUIRED',
            email: invitedEmail,
          });
        }
        const ok = await verifyPassword(String(password), existingUser.passwordHash);
        if (!ok) return res.status(401).json({ error: 'Incorrect password' });
        user = existingUser;
      } else {
        if (password && password.length >= 8 && password.length <= 128) {
          try {
            user = await User.create({
              name: name || invitedEmail.split('@')[0],
              email: invitedEmail,
              passwordHash: await hashPassword(password),
            });
          } catch (err) {
            if (err && err.code === 11000) return res.status(409).json({ error: 'An account with this email already exists' });
            throw err;
          }
        } else {
          return res.status(400).json({ error: 'A password is required to create an account via invitation' });
        }
      }
    }

    // Atomic claim: mark invitation used ONLY IF still pending + unexpired + unrevoked
    let claimed: any;
    try {
      claimed = await Invitation.findOneAndUpdate(
        { tokenHash: presentedHash, usedAt: null, revokedAt: null, expiresAt: { $gt: new Date() } },
        { $set: { usedAt: new Date() } },
      );
    } catch {
      return res.status(503).json({ error: 'Could not verify invitation' });
    }
    if (!claimed) return res.status(400).json({ error: 'Invalid, expired, or already-used invitation token' });

    // Create or update membership
    let membership: any;
    try {
      membership = await TenantMembership.findOne({ tenantId, userId: user.id });
      if (!membership) {
        membership = await TenantMembership.create({
          tenantId,
          userId: user.id,
          role: invitedRole, // only authorized role from invitation, never from request
          status: 'active',
        });
      } else {
        membership.role = invitedRole;
        membership.status = 'active';
        await membership.save();
      }
    } catch (memErr) {
      // Best-effort rollback of invitation claim
      await Invitation.updateOne({ _id: claimed._id }, { $set: { usedAt: null } }).catch(() => {});
      throw memErr;
    }

    // Establish correct authenticated session + securely set session cookie
    const sessionTenantId = tenantId;
    const sessionRole = user.role || 'viewer'; // keep user.role; membership.role used by per-tenant checks
    
    // Set active tenant to invitation tenant (multi-company users can switch).
    user.tenantId = sessionTenantId;
    await user.save?.(); // mongoose persist

    setSessionCookie(res, signSession({
      id: user.id,
      name: user.name,
      email: user.email,
      role: sessionRole,
      tenantId: sessionTenantId,
      platformRole: user.platformRole || 'none',
    }));

    void recordAudit({
      actor: { id: user.id, name: user.name, email: user.email, role: sessionRole, tenantId: sessionTenantId },
      action: 'Invitation acceptance',
      tenantId: sessionTenantId,
      target: { resource: 'invitation', id: claimed._id ? String(claimed._id) : '', tenantId: sessionTenantId, role: invitedRole },
      result: 'ok',
      status: 200,
    }).catch(() => {});

    return res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        tenantId: sessionTenantId,
        role: sessionRole,
      },
      tenant: { id: tenantId, role: invitedRole },
      membership,
      redirect: '/',
    });
  } catch (err) { return next(err); }
});

export default router;