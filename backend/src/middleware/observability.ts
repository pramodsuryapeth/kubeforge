import crypto from 'crypto';
import { increment, observe } from '../services/metrics.ts';

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);

export function normalizeRoute(req: any) {
  if (req.route && req.route.path) {
    const joined = `${req.baseUrl || ''}${req.route?.path ?? ''}`.replace(/\/+/g, '/') || '/';
    return (joined.length > 1 ? joined.replace(/\/+$/, '') : joined).slice(0, 200);
  }
  const path = String((req.originalUrl || req.url || '/')).split('?')[0] ?? '/';
  return path
    .replace(/\/[a-f0-9]{24}(?=\/|$)/gi, '/:id')
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:id')
    .replace(/\/\d{1,12}(?=\/|$)/g, '/:id')
    .replace(/\/[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*(?=\/|$)/g, '/:id')
    .slice(0, 200) || '/';
}

export function parseTraceparent(value: any) {
  const match = TRACEPARENT_RE.exec(String(value || '').trim());
  if (!match) return null;
  if (match[2] === ZERO_TRACE || match[3] === ZERO_SPAN) return null;
  return { version: match[1], traceId: match[2], parentSpanId: match[3], flags: match[4] };
}

export function newTrace(incoming?: any) {
  const parsed = parseTraceparent(incoming);
  return {
    traceId: parsed ? parsed.traceId : crypto.randomBytes(16).toString('hex'),
    parentSpanId: parsed ? parsed.parentSpanId : undefined,
    spanId: crypto.randomBytes(8).toString('hex'),
    flags: parsed ? parsed.flags : '01',
    startedAt: Date.now(),
  };
}

export function traceparent(trace: any) {
  return `00-${trace.traceId}-${trace.spanId}-${trace.flags || '01'}`;
}

export function requestId(req: any, res: any, next: any) {
  const incoming = String(req.headers['x-request-id'] || '').trim();
  req.id = /^[A-Za-z0-9._:-]{1,100}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.id);
  return next();
}

export function tracing(req: any, res: any, next: any) {
  const trace = newTrace(req.headers.traceparent);
  req.trace = trace;
  res.setHeader('traceparent', traceparent(trace));
  return next();
}

const SECRET_QUERY = /([?&](?:token|password|secret|key|authorization)=)[^&]*/gi;

export function accessLogEntry(req: any, res: any, durationMs: number) {
  const user: { id?: unknown; role?: unknown; viaToken?: unknown } = (req.user || {}) as { id?: unknown; role?: unknown; viaToken?: unknown };
  return {
    time: new Date().toISOString(),
    level: Number(res.statusCode) >= 500 ? 'error' : Number(res.statusCode) >= 400 ? 'warn' : 'info',
    msg: 'http_request',
    requestId: req.id || null,
    traceId: req.trace ? req.trace.traceId : null,
    spanId: req.trace ? req.trace.spanId : null,
    method: String(req.method || '').slice(0, 12),
    path: (String(req.originalUrl || req.url || '').split('?')[0] ?? '').replace(SECRET_QUERY, '$1[redacted]').slice(0, 300),
    route: normalizeRoute(req),
    status: Number(res.statusCode) || 0,
    durationMs: Math.round(durationMs * 1000) / 1000,
    userId: user.id ? String(user.id) : null,
    role: user.role ? String(user.role) : null,
    viaToken: Boolean(user.viaToken),
  };
}

export function accessLogger(req: any, res: any, next: any) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    process.stdout.write(`${JSON.stringify(accessLogEntry(req, res, durationMs))}\n`);
  });
  return next();
}

export function httpMetrics(req: any, res: any, next: any) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const durationSeconds = Number(process.hrtime.bigint() - start) / 1e9;
    const labels = {
      method: String(req.method || '').toUpperCase().slice(0, 12),
      route: normalizeRoute(req),
      status: String(res.statusCode || 0),
    };
    increment('http_requests_total', labels);
    observe('http_request_duration_seconds', durationSeconds, { method: labels.method, route: labels.route });
    if (Number(res.statusCode) >= 500) increment('http_server_errors_total', { route: labels.route });
  });
  return next();
}

function otlpEndpoint() {
  const base = String(process.env.OTEL_EXPORTER_OTLP_ENDPOINT || '').trim().replace(/\/+$/, '');
  if (!base) return null;
  if (String(process.env.OTEL_TRACES_EXPORTER || '').toLowerCase() === 'none') return null;
  return base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
}

function ns(millis: number) {
  return String(Math.max(0, Math.round(millis)) * 1_000_000);
}

/** Fire-and-forget OTLP/HTTP JSON span export. A collector is optional; failure never affects a request. */
export async function exportSpan(req: any, res: any, durationMs: number) {
  const endpoint = otlpEndpoint();
  if (!endpoint || !req.trace) return false;
  const end = Date.now();
  const span = {
    traceId: req.trace.traceId,
    spanId: req.trace.spanId,
    ...(req.trace.parentSpanId ? { parentSpanId: req.trace.parentSpanId } : {}),
    name: `${req.method} ${normalizeRoute(req)}`,
    kind: 2,
    startTimeUnixNano: ns(req.trace?.startedAt || end - durationMs),
    endTimeUnixNano: ns(end),
    attributes: [
      { key: 'http.request.method', value: { stringValue: String(req.method || '') } },
      { key: 'url.path', value: { stringValue: (String(req.originalUrl || req.url || '').split('?')[0] ?? '').slice(0, 300) } },
      { key: 'http.response.status_code', value: { intValue: String(res.statusCode || 0) } },
    ],
    status: { code: Number(res.statusCode) >= 500 ? 2 : 1 },
  };
  const body = {
    resourceSpans: [{
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: process.env.OTEL_SERVICE_NAME || 'kubeforge-backend' } },
          { key: 'deployment.environment', value: { stringValue: process.env.NODE_ENV || 'production' } },
        ],
      },
      scopeSpans: [{ scope: { name: 'kubeforge.http' }, spans: [span] }],
    }],
  };
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.OTEL_EXPORT_TIMEOUT_MS) || 2000),
    });
    return true;
  } catch {
    return false;
  }
}

export function traceExporter(req: any, res: any, next: any) {
  if (!otlpEndpoint()) return next();
  res.on('finish', () => {
    const durationMs = Date.now() - (req.trace ? req.trace.startedAt : Date.now());
    void exportSpan(req, res, durationMs);
  });
  return next();
}

/** Installs request id, tracing, JSON access logs, metrics and optional OTLP export. */
export function observability(req: any, res: any, next: any) {
  requestId(req, res, () => {
    tracing(req, res, () => {
      accessLogger(req, res, () => {
        httpMetrics(req, res, () => traceExporter(req, res, next));
      });
    });
  });
}

export default { observability, requestId, tracing, accessLogger, httpMetrics, traceExporter, accessLogEntry, normalizeRoute, parseTraceparent, newTrace, traceparent, exportSpan };
