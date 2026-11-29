/**
 * Project-scoped snapshot of what Check Connection found on each host.
 *
 * The installer keeps its real state on the machine (/opt/kubeforge or C:\ProgramData\KubeForge),
 * but that state has no project id. Reading it on every page load would both hit the machines
 * constantly and leak the same records into every project that happens to contain the host.
 * So the data is fetched only when Check Connection runs, filtered by project type, and saved
 * on the Project document. All other reads (page open, host drawer, terminal) come from here.
 */
const installer = require('./installer');
const catalog = require('./catalog');
const detailCache = require('./detailCache');

const emptyRow = (vm) => ({ vm: vm.name, ip: vm.ip, reachable: null, installations: [], details: {}, checkedAt: null });
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const SNAPSHOT_TTL_MS = Number(process.env.KF_HOST_SNAPSHOT_TTL_MS || 60000);
const PARALLEL_HOSTS = Number(process.env.KF_HOST_SNAPSHOT_PARALLEL || 6);

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      await fn(items[i]);
    }
  }));
}

function rows(project) {
  const cache = project.hostStatus || {};
  return (project.vms || []).map((vm) => clone(cache[vm.name]) || emptyRow(vm));
}

/** A cached host row is only reusable while it is younger than the snapshot TTL. */
function isRecent(row, now = Date.now()) {
  const at = row?.checkedAt ? Date.parse(row.checkedAt) : NaN;
  return Number.isFinite(at) && now - at < SNAPSHOT_TTL_MS;
}

function row(project, vmName) {
  const vm = (project.vms || []).find((v) => v.name === vmName);
  if (!vm) return null;
  const cached = (project.hostStatus || {})[vmName];
  return clone(cached) || emptyRow(vm);
}

/**
 * Refreshes the saved snapshot. Called by Check Connection, never by page loads.
 * `fresh: false` reuses a recent snapshot (opt-in "cached" check) and opens no host sessions.
 * Live checks read all hosts in parallel and use one session per host for all installations.
 */
async function snapshot(project, { only = null, results = null, fresh = true } = {}) {
  const cache = { ...(project.hostStatus || {}) };
  const vms = (project.vms || []).filter((vm) => !only || only.includes(vm.name));
  const now = Date.now();

  await mapLimit(vms, PARALLEL_HOSTS, async (vm) => {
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
function details(project, vmName, software) {
  const entry = (project.hostStatus || {})[vmName];
  const found = entry?.details?.[software];
  return found ? clone(found) : null;
}

/** Keep the cache truthful after a user-triggered action. Pass `details` to save a fresh host read. Caller saves. */
function update(project, vmName, software, { meta = null, remove = false, details: freshDetails = null } = {}) {
  const cache = { ...(project.hostStatus || {}) };
  const vm = (project.vms || []).find((v) => v.name === vmName);
  const entry = cache[vmName] || emptyRow(vm || { name: vmName });
  const nextDetails = { ...(entry.details || {}) };
  let installations = entry.installations || [];
  if (remove) {
    installations = installations.filter((i) => i.software !== software);
    delete nextDetails[software];
  } else if (meta) {
    const record = installations.find((i) => i.software === software);
    const next = record
      ? { ...record, meta: { ...record.meta, ...meta } }
      : { software, meta, ports: meta.ports || [], uninstallable: catalog.canUninstall(software, vm?.os) };
    installations = installations.map((i) => (i.software === software ? next : i));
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

module.exports = { rows, row, snapshot, details, update, isRecent, SNAPSHOT_TTL_MS };
