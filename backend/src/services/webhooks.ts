import crypto from 'crypto';
import WebhookEndpoint from '../models/WebhookEndpoint.ts';
import cryptoVault from './cryptoVault.ts';
const { encrypt, decrypt } = cryptoVault;

export const WEBHOOK_EVENTS = [
  'approval.requested',
  'approval.approved',
  'approval.rejected',
  'job.failed',
  'drift.detected',
  'webhook.test',
] as const;

const EVENT_RE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/;
const SECRET_FIELD_RE = /(password|passphrase|secret|token|credential|private[_-]?key|api[_-]?key)/i;
const METADATA_HOSTS = new Set([
  '169.254.169.254', 'metadata.google.internal', '[fd00:ec2::254]', '100.100.100.200',
]);
const MAX_PAYLOAD_BYTES = 32 * 1024;

export function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function validateWebhookUrl(raw: any) {
  let url: URL;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw new Error('url must be an absolute http(s) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('url must use http or https');
  if (url.username || url.password) throw new Error('url must not contain credentials');
  if (!url.hostname) throw new Error('url must include a hostname');
  if (METADATA_HOSTS.has(url.hostname.toLowerCase())) throw new Error('url must not point at a cloud metadata service');
  if (url.href.length > 2000) throw new Error('url is too long');
  const allowed = String(process.env.WEBHOOK_ALLOWED_HOSTS || '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(url.hostname.toLowerCase())) {
    throw new Error('url host is not in WEBHOOK_ALLOWED_HOSTS');
  }
  return url.href;
}

export function generateSecret() {
  return `whsec_${crypto.randomBytes(32).toString('base64url')}`;
}

/** `sha256=<hex>` over `<timestamp>.<canonical-body>`, so a replay cannot re-sign a changed body. */
export function signatureFor(secret: any, timestamp: any, body: string) {
  return `sha256=${crypto.createHmac('sha256', String(secret)).update(`${timestamp}.${body}`).digest('hex')}`;
}

export function verifySignature({ secret, timestamp, body, signature, toleranceSeconds = 300, now = Date.now() }: any) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  if (Math.abs(now / 1000 - ts) > toleranceSeconds) return false;
  const expected = signatureFor(secret, timestamp, body);
  const a = Buffer.from(String(signature || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Bounded, secret-free payload. Delivery must never leak a credential. */
export function sanitizePayload(value: any, depth = 0): any {
  if (depth > 5) return '[truncated]';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'string') return value.slice(0, 2000);
    return value;
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitizePayload(v, depth + 1));
  const out: any = {};
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELD_RE.test(key)) continue;
    out[key] = sanitizePayload(child, depth + 1);
  }
  return out;
}

export function validateEvents(events: any) {
  if (events == null) return [];
  if (!Array.isArray(events)) throw new Error('events must be an array');
  const clean = [...new Set(events.map((e: any) => String(e).trim()).filter(Boolean))];
  for (const event of clean) {
    if (event === '*') continue;
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) {
      throw new Error(`Unsupported webhook event: ${event}`);
    }
    if (!EVENT_RE.test(event)) throw new Error(`Invalid webhook event: ${event}`);
  }
  return clean;
}

function publicEndpoint(doc: any) {
  const raw = doc && typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
  delete raw.secret;
  return raw;
}

export async function createWebhook(input: any, { model = WebhookEndpoint }: any = {}) {
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('name is required (80 characters at most)');
  const url = validateWebhookUrl(input.url);
  const events = validateEvents(input.events);
  if (!events.length) throw new Error('at least one event is required');
  const secret = String(input.secret || generateSecret());
  if (secret.length < 16 || secret.length > 256) throw new Error('secret must be 16-256 characters');
  const doc = await model.create({
    owner: input.owner,
    name,
    url,
    secret: encrypt(secret),
    events,
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
    description: String(input.description || '').slice(0, 300),
  });
  return { endpoint: publicEndpoint(doc), secret };
}

export async function listWebhooks(owner: any, { model = WebhookEndpoint }: any = {}) {
  const docs = await model.find({ owner }).sort({ createdAt: -1 }).limit(100).lean();
  return docs.map((doc: any) => publicEndpoint(doc));
}

export async function deleteWebhook(id: any, owner: any, { model = WebhookEndpoint }: any = {}) {
  const doc = await model.findOneAndDelete({ _id: id, owner });
  return doc ? publicEndpoint(doc) : null;
}

/** Parses the stored encrypted secret, or null if it cannot be decrypted. */
export function endpointSecret(doc: any) {
  try {
    return decrypt(doc.secret);
  } catch {
    return null;
  }
}

export function matchesEvent(events: any, event: string) {
  const list = Array.isArray(events) ? events : [];
  if (list.includes('*') || list.includes(event)) return true;
  const [prefix] = event.split('.');
  return list.includes(`${prefix}.*`);
}

/**
 * Delivers one event to every matching enabled endpoint. Best-effort: a sink
 * failure is recorded on the endpoint but never breaks the caller.
 */
export async function deliverEvent(event: string, payload: any, {
  model = WebhookEndpoint,
  fetchImpl = fetch,
  now = new Date(),
  timeoutMs = Number(process.env.WEBHOOK_TIMEOUT_MS) || 5000,
  endpoints = null,
}: any = {}) {
  const results: any[] = [];
  if (!(WEBHOOK_EVENTS as readonly string[]).includes(event)) return results;
  let docs;
  try {
    docs = Array.isArray(endpoints) ? endpoints : await model.find({ enabled: true }).limit(200).lean();
  } catch {
    return results;
  }
  const safeData = sanitizePayload(payload);
  const bodyObject = { event, deliveredAt: now.toISOString(), data: safeData };
  let body = canonicalJson(bodyObject);
  if (Buffer.byteLength(body) > MAX_PAYLOAD_BYTES) {
    body = canonicalJson({ event, deliveredAt: now.toISOString(), data: { truncated: true } });
  }
  const timestamp = Math.floor(now.getTime() / 1000);

  for (const doc of docs) {
    if (!doc || !matchesEvent(doc.events, event)) continue;
    const secret = endpointSecret(doc);
    if (!secret) {
      results.push({ id: String(doc._id), ok: false, error: 'stored secret could not be decrypted' });
      continue;
    }
    const deliveryId = crypto.randomUUID();
    const signature = signatureFor(secret, timestamp, body);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(15000, timeoutMs)));
    let status = 0;
    let ok = false;
    let error = '';
    try {
      const res = await fetchImpl(doc.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'KubeForge-Webhook/1',
          'X-KubeForge-Event': event,
          'X-KubeForge-Delivery': deliveryId,
          'X-KubeForge-Timestamp': String(timestamp),
          'X-KubeForge-Signature': signature,
        },
        body,
        signal: controller.signal,
      });
      status = Number(res.status) || 0;
      ok = status >= 200 && status < 300;
      if (!ok) error = `HTTP ${status}`;
    } catch (err: any) {
      error = err && err.name === 'AbortError' ? 'timeout' : String(err && err.message || 'delivery failed').slice(0, 300);
    } finally {
      clearTimeout(timer);
    }
    results.push({ id: String(doc._id), ok, status, deliveryId, error });
    try {
      await model.updateOne({ _id: doc._id }, {
        $set: {
          lastDeliveryAt: now,
          lastDeliveryEvent: event,
          lastDeliveryStatus: status || null,
          lastDeliveryOk: ok,
          lastError: error.slice(0, 300),
        },
        $inc: { failureCount: ok ? 0 : 1 },
      });
    } catch {
      // The delivery result is already in the return value.
    }
  }
  return results;
}

export default {
  WEBHOOK_EVENTS, validateWebhookUrl, generateSecret, signatureFor, verifySignature,
  sanitizePayload, validateEvents, createWebhook, listWebhooks, deleteWebhook,
  deliverEvent, matchesEvent, endpointSecret,
};
