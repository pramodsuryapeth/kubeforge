import 'express-serve-static-core';

/** Authenticated user attached by `requireAuth` / `requireRole`. */
export interface AuthUser {
  id: string;
  name?: string;
  email?: string;
  role?: string;
  owner?: string;
  scopes?: unknown[];
  tokenId?: string;
  viaToken?: boolean;
  [key: string]: unknown;
}

declare module 'express-serve-static-core' {
  interface Request {
    user: AuthUser;
    apiToken?: AuthUser;
  }
}
