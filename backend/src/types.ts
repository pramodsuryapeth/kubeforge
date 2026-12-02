export interface AppError extends Error { status?: number; statusCode?: number; details?: unknown; code?: string | number; errors?: unknown[]; }
