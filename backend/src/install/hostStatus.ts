import installer from './installer.ts';
import catalog from './catalog.ts';
import detailCache from './detailCache.ts';
interface HostConnection { result?: string; [key: string]: unknown }
interface InstallationRecord { software?: string; meta?: Record<string, unknown>; ports?: unknown[]; uninstallable?: boolean; [key: string]: unknown }
interface HostRow {
  vm?: string;
  ip?: string | null;
  reachable?: boolean | null;
  connection?: HostConnection | null;
  installations?: InstallationRecord[];
  details?: Record<string, { meta?: Record<string, unknown>; [key: string]: unknown }>;
  checkedAt?: string | null;
  installError?: string | null;
  [key: string]: unknown;
}
interface HostStatusCache { [vmName: string]: HostRow }

const emptyRow = (vm: any): HostRow => ({ vm: vm.name, ip: vm.ip, reachable: null, installations: [], details: {}, checkedAt: null });
const clone = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)) as T);
const SNAPSHOT_TTL_MS = Number(process.env.KF_HOST_SNAPSHOT_TTL_MS || 60000);
const PARALLEL_HOSTS = Number(process.env.KF_HOST_SNAPSHOT_PARALLEL || 6);

async function mapLimit(items: any, limit: any, fn: any) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      await fn(items[i]);
    }
  }));
}

/**
 * Adds browser verification links (Tomcat /manager/html, WildFly, NGINX, ...)
 * to every installation of a host row. Computed on read from the stored ports
 * and the VM address, so snapshots saved before links existed, and records
 * created by update(), show them too without a new Check Connection.
 */
function withLinks(hostRow: any, vm: any) {
  if (!hostRow || !Array.isArray(hostRow.installations)) return hostRow;
  hostRow.installations = hostRow.installations.map((inst: any) => {
    const meta = inst?.meta || {};
    const ports = Array.isArray(meta.ports) && meta.ports.length ? meta.ports : (inst?.ports || []);
    return {
      ...inst,
      links: catalog.webLinks(inst?.software, {
        ...meta,
        ports,
        os: meta.os || vm?.os,
        vm: { ...(meta.vm || {}), ip: (meta.vm && meta.vm.ip) || vm?.ip },
      }),
    };
  });
  return hostRow;
}

function rows(project: any) {
  const cache = project.hostStatus || {};
  return (project.vms || []).map((vm: any) => withLinks(clone(cache[vm.name]), vm) || emptyRow(vm));
}

/** A cached host row is only reusable while it is younger than the snapshot TTL. */
function isRecent(row: any, now = Date.now()) {
  const at = row?.checkedAt ? Date.parse(row.checkedAt) : NaN;
  return Number.isFinite(at) && now - at < SNAPSHOT_TTL_MS;
}

function row(project: any, vmName: any) {
  const vm = (project.vms || []).find((v: any) => v.name === vmName);
  if (!vm) return null;
  const cached = (project.hostStatus || {})[vmName];
  return withLinks(clone(cached), vm) || emptyRow(vm);
}

/**
 * Refreshes the saved snapshot. Called by Check Connection, never by page loads.
 * `fresh: false` reuses a recent snapshot (opt-in "cached" check) and opens no host sessions.
 * Live checks read all hosts in parallel and use one session per host for all installations.
 */
async function snapshot(project: any, { only = null, results = null, fresh = true }: { only?: string[] | null; results?: Record<string, HostConnection> | null; fresh?: boolean } = {}) {
  const cache: HostStatusCache = { ...(project.hostStatus || {}) };
  const vms = (project.vms || []).filter((vm: any) => !only || only.includes(vm.name));
  const now = Date.now();

  await mapLimit(vms, PARALLEL_HOSTS, async (vm: any) => {
    const existing = cache[vm.name];
    if (!fresh && isRecent(existing, now)) return;

    // Reachability is decided by the SSH/WinRM check, not by whether sudo-backed install
    // inspection works. A host can be perfectly reachable but its SSH user may not have sudo.
    const connection = results?.[vm.name] || existing?.connection || null;
    const reachable = connection ? connection.result === 'Connected' : null;
    const checkedAt = new Date().toISOString();
    detailCache.invalidate(project.id, vm.name);
    try {
      // One session per host; installer.snapshot filters out installs of other project kinds.
      const { installations, details } = await installer.snapshot(project, vm.name);
      cache[vm.name] = { vm: vm.name, ip: vm.ip, reachable, connection, installations, details, checkedAt, installError: null };
    } catch (err) {
      cache[vm.name] = { vm: vm.name, ip: vm.ip, reachable, connection, installations: [], details: {}, checkedAt, installError: err.message };
    }
  });

  project.hostStatus = cache;
  if (project.markModified) project.markModified('hostStatus');
  return rows(project);
}

/** Cached detail for the terminal/overview. Passwords are never stored: reveal=1 is a live, explicit request. */
function details(project: any, vmName: any, software: any) {
  const entry = (project.hostStatus || {})[vmName];
  const found = entry?.details?.[software];
  return found ? clone(found) : null;
}

/** Keep the cache truthful after a user-triggered action. Pass `details` to save a fresh host read. Caller saves. */
function update(project: any, vmName: any, software: any, { meta = null, remove = false, details: freshDetails = null }: { meta?: Record<string, unknown> | null; remove?: boolean; details?: { meta?: Record<string, unknown>; [key: string]: unknown } | null } = {}) {
  const cache: HostStatusCache = { ...(project.hostStatus || {}) };
  const vm = (project.vms || []).find((v: any) => v.name === vmName);
  const entry = cache[vmName] || emptyRow(vm || { name: vmName });
  const nextDetails: Record<string, { meta?: Record<string, unknown>; [key: string]: unknown }> = { ...(entry.details || {}) };
  let installations: InstallationRecord[] = entry.installations || [];
  if (remove) {
    installations = installations.filter((i: any) => i.software !== software);
    delete nextDetails[software];
  } else if (meta) {
    const record = installations.find((i: any) => i.software === software);
    const next = record
      ? { ...record, meta: { ...(record.meta || {}), ...meta } }
      : { software, meta, ports: Array.isArray(meta.ports) ? meta.ports : [], uninstallable: catalog.canUninstall(software, vm?.os) };
    installations = installations.map((i: any) => (i.software === software ? next : i));
    if (!record) installations.push(next);
    // An action can create the first snapshot record (e.g. install before any Check Connection),
    // so save the detail read with it instead of leaving the drawer waiting for a missing record.
    const existing = nextDetails[software] || {};
    nextDetails[software] = {
      ...existing,
      ...(freshDetails || {}),
      meta: { ...(existing.meta || {}), ...(freshDetails?.meta || {}), ...meta },
    };
  } else if (freshDetails) {
    const existing = nextDetails[software] || {};
    nextDetails[software] = { ...existing, ...freshDetails, meta: { ...(existing.meta || {}), ...(freshDetails.meta || {}) } };
  } else {
    return rows(project);
  }
  cache[vmName] = { ...entry, vm: vmName, ip: entry.ip || vm?.ip || null, installations, details: nextDetails, checkedAt: new Date().toISOString() };
  project.hostStatus = cache;
  if (project.markModified) project.markModified('hostStatus');
  return rows(project);
}

export default { rows, row, snapshot, details, update, isRecent, SNAPSHOT_TTL_MS };

export { rows };
export { row };
export { snapshot };
export { details };
export { update };
export { isRecent };
export { SNAPSHOT_TTL_MS };
