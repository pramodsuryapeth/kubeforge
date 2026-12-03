import crypto from 'crypto';
import DriftReport from '../models/DriftReport.ts';
import mod_discovery from './discoveryEngine.ts';
const { runDiscoveryForProject } = mod_discovery;

const FACT_FIELDS = [
  'ip', 'role', 'os', 'kernel', 'arch', 'cpuCores', 'ramGb', 'diskFreeGb',
  'swapEnabled', 'containerRuntimeActive', 'dnsResolves', 'existingK8sLeftovers',
  'timeSynced', 'rke2ServicePresent', 'rke2ServiceActive', 'kubeadmAvailable',
  'kubeletAvailable', 'python3Available', 'cniConfigFiles', 'containerdVersion',
  'ansibleUser',
];

const HIGH_FACTS = new Set(['ip', 'cpuCores', 'ramGb']);
const MEDIUM_FACTS = new Set([
  'role', 'swapEnabled', 'containerRuntimeActive', 'dnsResolves',
  'existingK8sLeftovers', 'timeSynced', 'rke2ServiceActive',
]);
const LOW_FACTS = new Set(['os', 'kernel', 'arch', 'rke2ServicePresent', 'kubeadmAvailable', 'kubeletAvailable', 'python3Available', 'cniConfigFiles', 'containerdVersion', 'ansibleUser']);

function stable(value: any): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}

export function signatureSnapshot(snapshot: any) {
  const keys = Object.keys(snapshot || {}).sort();
  return crypto.createHash('sha256').update(stable(Object.fromEntries(keys.map((k) => [k, snapshot[k]])))).digest('hex');
}

/** Coarse, bounded facts used for drift. Never includes command output or logs. */
export function normalizeSnapshot(snapshot: any) {
  const out: Record<string, any> = {};
  for (const [host, data] of Object.entries(snapshot || {})) {
    if (!data || typeof data !== 'object') continue;
    const row: Record<string, any> = {};
    for (const field of FACT_FIELDS) {
      const value = (data as any)[field];
      if (value === undefined) continue;
      row[field] = typeof value === 'object' ? value : value;
    }
    row.connection = (data as any).connection || 'Unknown';
    out[host] = row;
  }
  return out;
}

function severityFor(host: string, field: string, from: any, to: any) {
  if (field === 'diskFreeGb') {
    const before = Number(from);
    const after = Number(to);
    if (Number.isFinite(before) && Number.isFinite(after) && before > 0 && after < before * 0.8) return 'high';
    return 'medium';
  }
  if (HIGH_FACTS.has(field)) return 'high';
  if (MEDIUM_FACTS.has(field)) return 'medium';
  if (LOW_FACTS.has(field)) return 'low';
  return 'low';
}

function change(host: string, kind: string, field: string, from: any, to: any, severity: string, detail: string) {
  return { host, kind, field, from: from ?? null, to: to ?? null, severity, detail: String(detail).slice(0, 300) };
}

export function diffSnapshots(baselineInput: any, currentInput: any) {
  const baseline = normalizeSnapshot(baselineInput);
  const current = normalizeSnapshot(currentInput);
  const changes: any[] = [];
  const baselineHosts = new Set(Object.keys(baseline));
  const currentHosts = new Set(Object.keys(current));

  for (const host of [...currentHosts].sort()) {
    if (!baselineHosts.has(host)) {
      changes.push(change(host, 'host_added', 'host', null, host, 'medium', `${host} is present now but was not in the baseline`));
    }
  }
  for (const host of [...baselineHosts].sort()) {
    if (!currentHosts.has(host)) {
      changes.push(change(host, 'host_removed', 'host', host, null, 'high', `${host} was in the baseline but is missing now`));
    }
  }

  for (const host of [...currentHosts].filter((h) => baselineHosts.has(h)).sort()) {
    const before = baseline[host] || {};
    const after = current[host] || {};
    if (after.connection === 'Failed') {
      changes.push(change(host, 'host_unreachable', 'connection', before.connection || 'Unknown', 'Failed', 'high', `${host} is unreachable during the drift check`));
      continue; // eslint-disable-line no-continue
    }
    for (const field of FACT_FIELDS) {
      if (!(field in before) && !(field in after)) continue;
      if (stable(before[field]) === stable(after[field])) continue;
      const severity = severityFor(host, field, before[field], after[field]);
      changes.push(change(host, 'fact_changed', field, before[field], after[field], severity, `${host}.${field} changed`));
    }
  }
  return changes;
}

function severityRank(value: string) {
  return value === 'high' ? 3 : value === 'medium' ? 2 : value === 'low' ? 1 : 0;
}

export function buildDriftReport(project: any, currentResults: any, { now = new Date() } = {}) {
  const baseline = normalizeSnapshot(project && project.discovery);
  const current = normalizeSnapshot(currentResults);
  const hasBaseline = Object.keys(baseline).length > 0;
  const changes = hasBaseline ? diffSnapshots(baseline, current) : [];
  const summary = { added: 0, removed: 0, unreachable: 0, changed: 0, high: 0, medium: 0, low: 0 };
  for (const c of changes) {
    if (c.kind === 'host_added') summary.added += 1;
    else if (c.kind === 'host_removed') summary.removed += 1;
    else if (c.kind === 'host_unreachable') summary.unreachable += 1;
    else summary.changed += 1;
    summary[c.severity as 'high' | 'medium' | 'low'] += 1;
  }
  const severity = changes.reduce((worst: string, c: any) => (severityRank(c.severity) > severityRank(worst) ? c.severity : worst), 'none');
  const status = !hasBaseline ? 'baseline' : changes.length ? 'drift' : 'in-sync';
  return {
    status,
    severity,
    baselineAt: project && project.updatedAt ? new Date(project.updatedAt) : null,
    checkedAt: now,
    hostCount: Object.keys(current).length,
    summary,
    changes,
    baselineSignature: hasBaseline ? signatureSnapshot(baseline) : '',
    currentSignature: signatureSnapshot(current),
    baseline,
    current,
  };
}

export async function persistDriftReport(project: any, report: any) {
  const doc = await DriftReport.create({
    owner: project.owner,
    project: project.id || project._id,
    status: report.status,
    severity: report.severity,
    baselineAt: report.baselineAt,
    checkedAt: report.checkedAt,
    hostCount: report.hostCount,
    summary: report.summary,
    changes: report.changes,
    baselineSignature: report.baselineSignature,
    currentSignature: report.currentSignature,
    current: report.current,
  });
  try {
    project.drift = {
      status: report.status,
      severity: report.severity,
      checkedAt: report.checkedAt,
      summary: report.summary,
      reportId: String(doc._id),
    };
    if (typeof project.save === 'function') await project.save();
  } catch {
    // The report is durable even if the project summary cache fails.
  }
  return doc;
}

/** Runs a read-only re-discovery and records drift against the stored baseline. */
export async function runDriftCheck(project: any, onLog: any = null) {
  const { results } = await runDiscoveryForProject(project, onLog);
  const report = buildDriftReport(project, results);
  const doc = await persistDriftReport(project, report);
  return { report, record: doc };
}

/** Accepts the latest observed snapshot as the new reference. Never runs discovery. */
export async function acceptBaseline(project: any, reportId: any) {
  let report: any = null;
  if (reportId) {
    report = await DriftReport.findOne({ _id: reportId, project: project.id || project._id }).lean();
  } else {
    report = await DriftReport.findOne({ project: project.id || project._id }).sort({ checkedAt: -1 }).lean();
  }
  if (!report || !report.current || !Object.keys(report.current).length) {
    const err: any = new Error('No drift report with an observed snapshot to accept');
    err.status = 404;
    throw err;
  }
  project.discovery = report.current;
  project.drift = null;
  if (typeof project.markModified === 'function') project.markModified('discovery');
  if (typeof project.save === 'function') await project.save();
  return { acceptedReportId: String(report._id), hostCount: Object.keys(report.current).length };
}

const SEVERITY_WEIGHT: Record<string, number> = { none: 0, low: 1, medium: 2, high: 3 };

/**
 * Deterministic, read-only maintenance risk. This is a prioritisation signal,
 * not a prediction of a specific failure: every factor names its evidence and
 * every recommendation is something an operator can run/read without changes.
 */
export function predictMaintenance(project: any, reports: any[] = [], { now = new Date() } = {}) {
  const factors: any[] = [];
  const add = (key: string, weight: number, evidence: string) => factors.push({ key, weight, evidence: String(evidence).slice(0, 240) });
  const latest = reports[0];
  const discovery = project && project.discovery ? Object.values(project.discovery) : [];

  if (latest) {
    if (latest.status === 'drift') add('active-drift', 25 + (SEVERITY_WEIGHT[latest.severity] ?? 0) * 5, `${latest.summary?.changed || 0} changed, ${latest.summary?.removed || 0} removed, ${latest.summary?.unreachable || 0} unreachable`);
    if (latest.status === 'baseline') add('no-baseline', 10, 'No reference discovery has been accepted yet');
  } else {
    add('no-drift-report', 15, 'No drift check has run for this project');
  }

  const recentDrift = reports.filter((r) => r.status === 'drift').length;
  if (recentDrift >= 2) add('recurring-drift', 10 + Math.min(20, (recentDrift - 1) * 5), `${recentDrift} drift reports recorded`);
  if (reports.some((r) => r.status === 'drift' && r.severity === 'high')) add('high-severity-drift', 20, 'At least one high-severity drift report');

  const unreachable = discovery.filter((h: any) => h && h.connection === 'Failed').length;
  if (unreachable) add('unreachable-hosts', Math.min(30, unreachable * 15), `${unreachable} unreachable host(s)`);

  const failingRepairs = (project && Array.isArray(project.vms) ? project.vms : [])
    .flatMap((vm: any) => (Array.isArray(vm.repairHistory) ? vm.repairHistory : []))
    .filter((h: any) => /fail|error|rolled/i.test(String(h && h.outcome || ''))).length;
  if (failingRepairs) add('repair-failures', Math.min(25, failingRepairs * 5), `${failingRepairs} failed/rolled-back repair record(s)`);

  if (project && project.status === 'Failed') add('project-failed', 20, 'Project status is Failed');
  if (project && project.status === 'Awaiting Approval') {
    const since = project.updatedAt ? now.getTime() - new Date(project.updatedAt).getTime() : 0;
    if (since > 24 * 60 * 60 * 1000) add('stale-approval', 10, 'Approval has been pending for more than 24 hours');
  }

  for (const host of discovery as any[]) {
    if (Number(host.diskFreeGb) > 0 && Number(host.diskFreeGb) < 5) add('low-disk', 10, `${host.vmName || host.ip}: ${host.diskFreeGb}GB free`);
    if (host.swapEnabled === true) add('swap-enabled', 5, `${host.vmName || host.ip}: swap is enabled`);
    if (host.timeSynced === false) add('clock-drift', 5, `${host.vmName || host.ip}: NTP not synchronised`);
  }

  const riskScore = Math.max(0, Math.min(100, factors.reduce((sum, f) => sum + f.weight, 0)));
  const riskLevel = riskScore >= 70 ? 'critical' : riskScore >= 45 ? 'high' : riskScore >= 20 ? 'medium' : 'low';
  const recommendations = [];
  if (factors.some((f) => f.key.includes('drift') || f.key === 'unreachable-hosts')) recommendations.push('Review the latest drift report and re-run connection checks on unreachable hosts');
  if (factors.some((f) => f.key === 'low-disk')) recommendations.push('Free disk space or expand volumes before the next install/upgrade');
  if (factors.some((f) => f.key === 'clock-drift')) recommendations.push('Repair NTP/time synchronisation');
  if (factors.some((f) => f.key === 'swap-enabled')) recommendations.push('Disable swap as required by the selected Kubernetes distribution');
  if (factors.some((f) => f.key === 'repair-failures' || f.key === 'project-failed')) recommendations.push('Inspect the failed repair history and the last validation output');
  if (!recommendations.length) recommendations.push('No maintenance action indicated; keep the scheduled drift check enabled');

  return {
    riskScore,
    riskLevel,
    factors: factors.sort((a, b) => b.weight - a.weight),
    recommendations,
    reportCount: reports.length,
    generatedAt: now.toISOString(),
  };
}

export default { buildDriftReport, diffSnapshots, runDriftCheck, acceptBaseline, predictMaintenance, persistDriftReport, normalizeSnapshot, signatureSnapshot };
