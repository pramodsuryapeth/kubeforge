/**
 * Minimal in-process rate limiting / defensive headers.
 *
 * The deployment is single-instance (nginx / Vite proxy in front), so an
 * in-memory fixed-window limiter is sufficient and adds no dependency. Auth
 * brute-force protection lives in `routes/auth.ts`; this complements it with a
 * global per-caller write budget and a security-header baseline.
 */

export interface RateLimitOptions {
  windowMs?: number;
  max?: number;
  /** Override the bucket key. Defaults to signed-in user, else client IP. */
  key?: (req: any) => string;
  message?: string;
  /** Only count these methods (default: every request). */
  methods?: string[];
}

const DEFAULTS = { windowMs: 60_000, max: 240 };

export function rateLimit(options: RateLimitOptions = {}) {
  const windowMs = options.windowMs ?? DEFAULTS.windowMs;
  const max = options.max ?? DEFAULTS.max;
  const message = options.message ?? 'Too many requests. Please retry shortly.';
  const only = options.methods ? new Set(options.methods.map((m) => m.toUpperCase())) : null;
  const buckets = new Map<string, { count: number; reset: number }>();

  const bucketKey = (req: any) => {
    if (options.key) return options.key(req);
    const user = req && req.user;
    if (user && (user.id || user._id || user.sub)) return `u:${user.id || user._id || user.sub}`;
    return `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
  };

  return function rateLimitMiddleware(req: any, res: any, next: any) {
    if (only && !only.has(String(req.method || '').toUpperCase())) return next();
    const now = Date.now();
    const key = bucketKey(req);
    // Opportunistic cleanup keeps a long-running process bounded.
    if (buckets.size > 10_000) {
      for (const [k, rec] of buckets) if (now >= rec.reset) buckets.delete(k);
    }
    const rec = buckets.get(key);
    if (!rec || now >= rec.reset) {
      buckets.set(key, { count: 1, reset: now + windowMs });
      return next();
    }
    rec.count += 1;
    if (rec.count > max) {
      const retry = Math.max(1, Math.ceil((rec.reset - now) / 1000));
      res.setHeader('Retry-After', String(retry));
      return res.status(429).json({ error: message, retryAfterSeconds: retry });
    }
    return next();
  };
}

/** Conservative headers for an API-only origin (the UI is served by nginx). */
export function securityHeaders(req: any, res: any, next: any) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const forwarded = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (req.secure || (forwarded.split(',')[0] || '').trim() === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  return next();
}

export default { rateLimit, securityHeaders };
