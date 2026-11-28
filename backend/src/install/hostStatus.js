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

const emptyRow = (vm) => ({ vm: vm.name, ip: vm.ip, reachable: null, installations: [], details: {}, checkedAt: null });
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function rows(project) {
  const cache = project.hostStatus || {};
  return (project.vms || []).map((vm) => clone(cache[vm.name]) || emptyRow(vm));
}

function row(project, vmName) {
  const vm = (project.vms || []).find((v) => v.name === vmName);
  if (!vm) return null;
  const cached = (project.hostStatus || {})[vmName];
  return clone(cached) || emptyRow(vm);
}

/** Live refresh: only called by Check Connection (and never on page load). Caller saves the project. */
async function snapshot(project, { only = null, results = null } = {}) {
  const cache = { ...(project.hostStatus || {}) };
  const vms = (project.vms || []).filter((vm) => !only || only.includes(vm.name));
  const checkedAt = new Date().toISOString();
  for (const vm of vms) {
    // Reachability is decided by the SSH/WinRM check, not by whether sudo-backed install
    // inspection works. A host can be perfectly reachable but its SSH user may not have sudo.
    const connection = results?.[vm.name] || null;
    const reachable = connection ? connection.result === 'Connected' : null;
    try {
      // installer.overview filters out installs that belong to another kind of project.
      const installations = await installer.overview(project, vm.name);
      const details = {};
      for (const inst of installations) {
        try { details[inst.software] = await installer.details(project, vm.name, inst.software); } catch { /* overview is still useful */ }
      }
      cache[vm.name] = { vm: vm.name, ip: vm.ip, reachable, connection, installations, details, checkedAt, installError: null };
    } catch (err) {
      cache[vm.name] = { vm: vm.name, ip: vm.ip, reachable, connection, installations: [], details: {}, checkedAt, installError: err.message };
    }
  }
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

/** Keep the cache truthful after a user-triggered action without opening another SSH/WinRM session. Caller saves. */
function update(project, vmName, software, { meta = null, remove = false } = {}) {
  const cache = { ...(project.hostStatus || {}) };
  const entry = cache[vmName];
  if (!entry) return rows(project);
  const details = { ...(entry.details || {}) };
  let installations = entry.installations || [];
  if (remove) {
    installations = installations.filter((i) => i.software !== software);
    delete details[software];
  } else if (meta) {
    const vm = (project.vms || []).find((v) => v.name === vmName);
    const record = installations.find((i) => i.software === software);
    const next = record
      ? { ...record, meta: { ...record.meta, ...meta } }
      : { software, meta, ports: meta.ports || [], uninstallable: catalog.canUninstall(software, vm?.os) };
    installations = installations.map((i) => (i.software === software ? next : i));
    if (!record) installations.push(next);
    // Keep the saved log/values from Check Connection; only the state changes after an action.
    if (details[software]?.meta) details[software] = { ...details[software], meta: { ...details[software].meta, ...meta } };
  } else {
    return rows(project);
  }
  cache[vmName] = { ...entry, installations, details, checkedAt: new Date().toISOString() };
  project.hostStatus = cache;
  if (project.markModified) project.markModified('hostStatus');
  return rows(project);
}

module.exports = { rows, row, snapshot, details, update };
