/**
 * Short-lived, in-memory cache for installation detail reads.
 *
 * The durable cache is the project's `hostStatus` snapshot (MongoDB). This cache sits in front of
 * the *live* SSH/WinRM detail path — notably "reveal passwords" — so repeated clicks do not open
 * another session for every panel. Entries are memory-only, expire quickly, and are invalidated
 * whenever KubeForge changes the installation state on a host.
 */
const DEFAULT_TTL_MS = Number(process.env.KF_DETAIL_CACHE_TTL_MS || 60000);
const REVEAL_TTL_MS = Number(process.env.KF_REVEAL_CACHE_TTL_MS || 15000);
const MAX_ENTRIES = Number(process.env.KF_DETAIL_CACHE_MAX || 500);

const entries = new Map();
const clone = (value: any) => (value === undefined ? value : JSON.parse(JSON.stringify(value)));
const keyFor = (projectId: any, vmName: any, software: any, reveal: any) => `${projectId}\u0000${vmName}\u0000${software}\u0000${reveal ? '1' : '0'}`;

function get(key: any) {
  const hit = entries.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) { entries.delete(key); return null; }
  return clone(hit.value);
}

function set(key: any, value: any, reveal = false) {
  if (value === null || value === undefined) return value;
  // Keep the cache bounded, dropping the oldest insertion when full.
  if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value);
  entries.set(key, {
    value: clone(value),
    expires: Date.now() + (reveal ? REVEAL_TTL_MS : DEFAULT_TTL_MS),
  });
  return value;
}

function invalidate(projectId: any, vmName = null, software = null) {
  if (!projectId) { entries.clear(); return; }
  const prefix = `${projectId}\u0000`;
  for (const key of entries.keys()) {
    if (!key.startsWith(prefix)) continue;
    if (vmName && !key.startsWith(`${prefix}${vmName}\u0000`)) continue;
    if (software && !key.endsWith(`\u0000${software}\u00000`) && !key.endsWith(`\u0000${software}\u00001`)) continue;
    entries.delete(key);
  }
}

export default { keyFor, get, set, invalidate, clear: () => entries.clear(), get size() { return entries.size; } };

export { keyFor };
export { get };
export { set };
export { invalidate };
export const clear = () => entries.clear();
