import crypto from 'crypto';
import ApiToken from '../models/ApiToken.ts';

export const ROLES = ['viewer', 'operator', 'approver', 'reviewer', 'admin'] as const;
export type Role = typeof ROLES[number];

export const SCOPES = [
  'projects:read', 'projects:write',
  'jobs:read', 'jobs:write',
  'vault:read', 'vault:write',
  'knowledge:read', 'knowledge:write',
  'audit:read',
  'keys:read',
  'metrics:read',
  'tokens:read', 'tokens:write',
  'registry:read', 'registry:write',
  'templates:read', 'templates:write',
] as const;

const VIEWER_READ_SCOPES = [
  'projects:read', 'jobs:read', 'vault:read', 'knowledge:read',
  'registry:read', 'templates:read', 'metrics:read', 'tokens:read',
];
const OPERATOR_WRITES = ['projects:write', 'jobs:write', 'vault:write', 'knowledge:write'] as const;
const ADMIN_SCOPES = [...SCOPES];

const ROLE_RANK: Record<string, number> = { viewer: 0, operator: 1, approver: 2, reviewer: 3, admin: 4 };

export function knownRole(value: any): Role | null {
  const role = String(value || '').trim();
  return (ROLES as readonly string[]).includes(role) ? role as Role : null;
}

export function roleRank(value: any): number {
  return ROLE_RANK[String(value || '')] ?? -1;
}

export function scopesForRole(role: Role): string[] {
  if (role === 'admin') return [...new Set(ADMIN_SCOPES)];
  if (role === 'viewer') return [...VIEWER_READ_SCOPES];
  return [...new Set([...VIEWER_READ_SCOPES, ...OPERATOR_WRITES])];
}

/** Requested scopes must already be allowed for the token's role; no escalation. */
export function normalizeScopes(requested: any, role: Role): string[] {
  const allowed = new Set(scopesForRole(role));
  if (requested == null) return [...allowed].sort();
  if (!Array.isArray(requested) || requested.some((s) => typeof s !== 'string')) {
    throw new Error('scopes must be an array of strings');
  }
  const scopes = [...new Set(requested.map((s) => s.trim()).filter(Boolean))];
  if (!scopes.length) return [...allowed].sort();
  const invalid = scopes.filter((scope) => scope !== '*' && !(SCOPES as readonly string[]).includes(scope));
  if (invalid.length) throw new Error(`Unknown scope(s): ${invalid.join(', ')}`);
  const escalated = scopes.filter((scope) => scope !== '*' && !allowed.has(scope));
  if (escalated.length) throw new Error(`Role ${role} cannot grant scope(s): ${escalated.join(', ')}`);
  if (scopes.includes('*') && role !== 'admin') throw new Error('Only admin tokens may use the * scope');
  return scopes.sort();
}

export function hashToken(raw: any): string {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

export function bearerToken(req: any): string | null {
  const header = String((req && req.headers && req.headers.authorization) || '');
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? (match[1] ?? '').trim() || null : null;
}

export function tokenAllows(scopes: any, needed: string): boolean {
  const list = Array.isArray(scopes) ? scopes : [];
  if (list.includes('*') || list.includes(needed)) return true;
  const [resource] = String(needed).split(':');
  return list.includes(`${resource ?? 'unknown'}:*`);
}

/** Maps `/api/<resource>/...` + HTTP method to the scope a token needs. */
export function scopeForRequest(method: any, originalUrl: any): string {
  const path = (String(originalUrl || '').split('?')[0] ?? '').replace(/^\/api\/?/, '');
  const resource = path.split('/')[0] || 'unknown';
  const write = !['GET', 'HEAD', 'OPTIONS'].includes(String(method || '').toUpperCase());
  return `${resource}:${write ? 'write' : 'read'}`;
}

export function requireTokenScope(req: any, res: any, next: any) {
  // Cookie sessions are role-checked by requireRole; only bearer tokens are scope-limited.
  if (!req.apiToken) return next();
  const needed = scopeForRequest(req.method, req.originalUrl || req.url);
  if (tokenAllows(req.apiToken.scopes, needed)) return next();
  return res.status(403).json({ error: `API token lacks scope: ${needed}` });
}

export interface CreateTokenInput {
  owner: any;
  name: any;
  role?: any;
  scopes?: any;
  expiresInDays?: any;
}

const publicToken = (doc: any) => {
  const raw = doc && typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
  delete raw.tokenHash;
  return raw;
};

export async function createApiToken(input: CreateTokenInput, model: any = ApiToken) {
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('Token name is required (80 characters at most)');
  const role = knownRole(input.role || 'viewer');
  if (!role) throw new Error(`role must be one of ${ROLES.join(', ')}`);
  const scopes = normalizeScopes(input.scopes, role);
  const days = input.expiresInDays == null ? 30 : Number(input.expiresInDays);
  if (!Number.isFinite(days) || days <= 0 || days > 3650) throw new Error('expiresInDays must be between 1 and 3650');
  const raw = `kf_${crypto.randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const doc = await model.create({
    owner: input.owner,
    name,
    prefix: raw.slice(0, 11),
    tokenHash: hashToken(raw),
    role,
    scopes,
    expiresAt,
  });
  return { token: raw, record: publicToken(doc) };
}

export async function verifyApiToken(raw: any, { model = ApiToken, now = new Date() }: any = {}) {
  const text = String(raw || '').trim();
  if (!/^kf_[A-Za-z0-9_-]{20,}$/.test(text)) return null;
  const doc = await model.findOne({ tokenHash: hashToken(text), revokedAt: null }).lean();
  if (!doc) return null;
  if (doc.expiresAt && new Date(doc.expiresAt).getTime() <= now.getTime()) return null;
  const last = doc.lastUsedAt ? new Date(doc.lastUsedAt).getTime() : 0;
  if (now.getTime() - last > 60_000) {
    // Best effort: a failed usage stamp must not break authentication.
    Promise.resolve(model.updateOne({ _id: doc._id }, { $set: { lastUsedAt: now } })).catch(() => {});
  }
  return {
    id: String(doc.owner),
    owner: String(doc.owner),
    role: doc.role,
    scopes: doc.scopes || [],
    tokenId: String(doc._id),
    name: doc.name,
    viaToken: true,
  };
}

export async function listApiTokens(ownerId: any, { model = ApiToken, all = false }: any = {}) {
  const query = all ? {} : { owner: ownerId };
  const docs = await model.find(query).sort({ createdAt: -1 }).limit(200).lean();
  return docs.map((doc: any) => {
    const copy = { ...doc };
    delete copy.tokenHash;
    return copy;
  });
}

export async function revokeApiToken(id: any, ownerId: any, { model = ApiToken, all = false, actor = null }: any = {}) {
  const query = all ? { _id: id } : { _id: id, owner: ownerId };
  const doc = await model.findOneAndUpdate(
    { ...query, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedBy: actor || null } },
    { new: true },
  );
  return doc ? publicToken(doc) : null;
}

export default {
  SCOPES, ROLES, knownRole, roleRank, scopesForRole, normalizeScopes,
  hashToken, bearerToken, tokenAllows, scopeForRequest, requireTokenScope,
  createApiToken, verifyApiToken, listApiTokens, revokeApiToken,
};
