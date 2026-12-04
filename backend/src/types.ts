export interface AppError extends Error { status?: number; statusCode?: number; details?: unknown; code?: string | number; errors?: unknown[]; }

// Backend handlers attach HTTP status/details to ordinary Error instances.
declare global {
  namespace Express {
    interface Request {
      user?: any;
    }
  }
  interface Error {
    status?: number;
    statusCode?: number;
    details?: unknown;
    code?: string | number;
    errors?: unknown[];
  }
}
