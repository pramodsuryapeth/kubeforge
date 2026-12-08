/**
 * Official Google Identity Services sign-in, server side.
 *
 * The browser sends the ID token it receives from GIS in `credential`. We do
 * NOT decode or trust it in the browser: the official google-auth-library
 * verifies the signature against Google's rotating public keys plus the
 * `aud`, `iss` and `exp` claims. Only `sub` is used as the stable user key —
 * an email address can change, a Google Account ID cannot.
 */
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);

class GoogleAuthError extends Error {
  override status: number;
  override code: string;
  constructor(message: string, status = 401, code = 'GOOGLE_INVALID_CREDENTIAL') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const clientId = () => String(process.env.GOOGLE_CLIENT_ID || '').trim();

// Load lazily and tolerate both `module.exports.OAuth2Client` (the real
// CommonJS package) and test mocks.
function newOAuth2Client() {
  const lib: any = req('google-auth-library');
  const C = lib.OAuth2Client || lib.default?.OAuth2Client;
  return new C();
}

function allowedDomains() {
  return String(process.env.GOOGLE_ALLOWED_HD || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}

/** True only when Google is authoritative for the email (see Google's ID-token guide). */
function authoritative(payload: any) {
  return /@gmail\.com$/i.test(String(payload.email || '')) || (payload.email_verified === true && Boolean(payload.hd));
}

/**
 * Verify a Google ID token. Throws GoogleAuthError on any failure so callers
 * never accidentally treat an unverified token as a signed-in user.
 */
async function verifyCredential(credential: any) {
  const audience = clientId();
  if (!audience) throw new GoogleAuthError('Google sign-in is not configured on this server', 404, 'GOOGLE_NOT_CONFIGURED');
  if (typeof credential !== 'string' || credential.length < 50 || credential.length > 8192) {
    throw new GoogleAuthError('Invalid Google credential');
  }

  let payload: any;
  try {
    // No client secret is needed: ID tokens are verified with Google's public keys.
    const ticket = await newOAuth2Client().verifyIdToken({ idToken: credential, audience });
    payload = ticket.getPayload();
  } catch {
    throw new GoogleAuthError('Google sign-in failed: the ID token is invalid or expired');
  }

  if (!payload || !payload.sub || !payload.email) throw new GoogleAuthError('Google sign-in failed: the ID token is missing account details');
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (!emailVerified) throw new GoogleAuthError('Your Google account email is not verified', 403, 'GOOGLE_EMAIL_UNVERIFIED');

  const email = String(payload.email).trim().toLowerCase();
  const hd = String(payload.hd || '').trim().toLowerCase();
  const domains = allowedDomains();
  if (domains.length && !domains.includes(hd)) {
    throw new GoogleAuthError('Your Google Workspace domain is not allowed to sign in', 403, 'GOOGLE_DOMAIN_NOT_ALLOWED');
  }

  return {
    sub: String(payload.sub),
    email,
    name: String(payload.name || email.split('@')[0]).slice(0, 80),
    picture: typeof payload.picture === 'string' ? payload.picture.slice(0, 2048) : null,
    emailVerified,
    hd: hd || null,
    authoritative: authoritative({ ...payload, email_verified: emailVerified }),
  };
}

export default { verifyCredential, GoogleAuthError, clientId, authoritative };
export { verifyCredential, GoogleAuthError, clientId, authoritative };
