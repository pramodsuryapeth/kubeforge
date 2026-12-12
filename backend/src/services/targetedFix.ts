/**
 * Investigate -> targeted fix -> verify.
 *
 * A static fix command assumes every VM looks the same. It does not: the stale
 * cdrom source may sit in /etc/apt/sources.list on one host, in a deb822
 * *.sources file on another, and be absent on a third. A knowledge entry can
 * therefore describe a procedure instead of a command:
 *
 *   investigate  read-only probes that LOCATE the problem on this VM and are
 *                parsed into facts (file:line targets, or plain values);
 *   remediation  steps whose `for_each` / `for_each_file` expands over those
 *                facts, so the commands touch exactly what was found;
 *   verify       the success criteria, checked after the fix.
 *
 * Nothing is guessed. When a required probe finds nothing, the hypothesis is
 * NOT confirmed and no command runs. Found values never reach a shell
 * unvalidated: a path must match the entry's `target_paths` allow-list and is
 * single-quoted; a line number must be a small positive integer.
 */
import evidenceEngine from './evidenceEngine.ts';
import { shellSingleQuote } from './shellQuote.ts';

const MAX_PROBES = 4;
const MAX_TARGETS = 20;
const MAX_VERIFY = 4;
const PLACEHOLDER = /\{\{(file|line|basename|value|stamp)\}\}/g;
const HAS_PLACEHOLDER = /\{\{(file|line|basename|value|stamp)\}\}/;

type Target = { file?: string; line?: number; value?: string };
type Facts = Record<string, Target[]>;

function hasInvestigation(diagnosis: any) {
  return Array.isArray(diagnosis && diagnosis.investigate) && diagnosis.investigate.length > 0;
}

function hasTemplates(diagnosis: any) {
  return (diagnosis && diagnosis.remediation_plan || []).some((step: any) => (
    step && (step.for_each || step.for_each_file
      || (typeof step.command === 'string' && HAS_PLACEHOLDER.test(step.command)))
  ));
}

/** `grep -n` style output: "path:line:text". Anything else is ignored. */
function parseFileLines(stdout: string): Target[] {
  const found: Target[] = [];
  for (const raw of String(stdout || '').split('\n')) {
    const match = /^([^:\s][^:]*):(\d{1,7}):/.exec(raw.trim());
    if (!match) continue; // eslint-disable-line no-continue
    found.push({ file: String(match[1]), line: Number(match[2]) });
    if (found.length >= MAX_TARGETS) break;
  }
  return found;
}

function parseLines(stdout: string): Target[] {
  return String(stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)
    .slice(0, MAX_TARGETS).map((value) => ({ value }));
}

function pathAllowed(file: string, patterns: string[], os: string) {
  if (!file || file.length > 300 || file.includes('..') || /[\0\n\r]/.test(file)) return false;
  const absolute = os === 'windows' ? /^[A-Za-z]:\\/.test(file) : file.startsWith('/');
  if (!absolute) return false;
  return (patterns || []).some((pattern) => {
    try { return new RegExp(pattern).test(file); } catch { return false; }
  });
}

function quote(value: string, os: string) {
  return os === 'windows' ? `'${String(value).replace(/'/g, "''")}'` : shellSingleQuote(String(value));
}

/** Runs the read-only probes and turns their output into facts. */
async function investigate({ project, vmName, os = 'linux', diagnosis }: any) {
  const probes = (diagnosis.investigate || []).slice(0, MAX_PROBES)
    .filter((probe: any) => probe && probe.id && probe.command);
  const evidence = await evidenceEngine.collectDynamicEvidence({
    project, vmName, os, commands: probes.map((probe: any) => probe.command),
  });
  const byCommand = new Map((evidence || []).map((item: any) => [item.command, item]));
  const facts: Facts = {};
  const missing: string[] = [];
  const rejected: string[] = [];
  const allowed = diagnosis.target_paths || [];

  for (const probe of probes) {
    const item: any = byCommand.get(probe.command) || {};
    let parsed = probe.parse === 'lines' ? parseLines(item.stdout) : parseFileLines(item.stdout);
    if (probe.parse === 'lines') {
      // A found value reaches a command only when it fully matches the
      // probe's value_pattern (e.g. a swap device path or a service name).
      let pattern: RegExp | null = null;
      try { pattern = probe.value_pattern ? new RegExp(`^(?:${probe.value_pattern})$`) : null; } catch { pattern = null; }
      parsed = parsed.filter((target) => {
        if (!probe.value_pattern) return true; // fact only: the loader forbids injecting it
        const ok = Boolean(pattern && pattern.test(String(target.value)) && String(target.value).length <= 200);
        if (!ok) rejected.push(String(target.value));
        return ok;
      });
    }
    const safe = parsed.filter((target) => {
      if (target.file === undefined) return true;
      const ok = pathAllowed(target.file, allowed, os);
      if (!ok) rejected.push(target.file);
      return ok;
    });
    facts[probe.id] = safe;
    if (probe.require && safe.length === 0) missing.push(probe.description || probe.id);
  }
  // require_group: the cause is confirmed when ANY probe of the group finds
  // something (e.g. a cdrom line in a .list file OR in a deb822 .sources file).
  const groups = new Map<string, any[]>();
  for (const probe of probes) {
    if (probe.require_group) groups.set(probe.require_group, [...(groups.get(probe.require_group) || []), probe]);
  }
  for (const [group, members] of groups) {
    if (!members.some((probe: any) => (facts[probe.id] || []).length)) {
      missing.push(`${group}: ${members.map((probe: any) => probe.description || probe.id).join(' / ')} found nothing`);
    }
  }

  return {
    confirmed: missing.length === 0,
    facts,
    evidence,
    missing,
    rejected: [...new Set(rejected)],
    summary: Object.entries(facts).map(([id, targets]) => `${id}: ${targets.length
      ? targets.map((t) => (t.file ? `${t.file}${t.line ? `:${t.line}` : ''}` : t.value)).join(', ')
      : 'nothing found'}`).join('; '),
  };
}

function fill(template: string | null, target: Target, stamp: string, os: string) {
  if (!template) return template;
  return template.replace(PLACEHOLDER, (_match, name) => {
    if (name === 'stamp') return stamp;
    if (name === 'line') return String(target.line);
    if (name === 'file') return quote(target.file || '', os);
    if (name === 'basename') return quote(String(target.file || '').split(/[\\/]/).pop() || '', os);
    return quote(target.value || '', os);
  });
}

/**
 * Expands template steps over the located targets. A step without for_each
 * runs once. A for_each step whose facts are empty is dropped: there is
 * nothing on this VM for it to change.
 */
function renderPlan(diagnosis: any, facts: Facts, { stamp = '', os = 'linux' }: any = {}) {
  const steps: any[] = [];
  for (const step of diagnosis.remediation_plan || []) {
    if (!step) continue; // eslint-disable-line no-continue
    const source = step.for_each || step.for_each_file;
    if (!source) {
      steps.push({ ...step, command: fill(step.command, {}, stamp, os), rollback: fill(step.rollback, {}, stamp, os) });
      continue; // eslint-disable-line no-continue
    }
    let targets = facts[source] || [];
    if (step.for_each_file) {
      const seen = new Set<string>();
      targets = targets.filter((t) => t.file && !seen.has(t.file) && seen.add(t.file));
    } else {
      // Bottom-up per file: a step that inserts a line must not shift the
      // line numbers of targets still to be processed in the same file.
      targets = [...targets].sort((a, b) => String(a.file).localeCompare(String(b.file)) || (b.line || 0) - (a.line || 0));
    }
    for (const target of targets) {
      if (target.line !== undefined && !(Number.isInteger(target.line) && target.line > 0 && target.line < 1e6)) continue; // eslint-disable-line no-continue
      steps.push({
        ...step,
        description: `${step.description} [${target.file ? `${target.file}${target.line ? `:${target.line}` : ''}` : target.value}]`,
        command: fill(step.command, target, stamp, os),
        rollback: fill(step.rollback, target, stamp, os),
        for_each: undefined,
        for_each_file: undefined,
        targeted: true,
      });
    }
  }
  return steps;
}

/** Success criteria: every check must pass before a fix counts as applied. */
async function verify({ project, vmName, os = 'linux', diagnosis }: any) {
  const checks = (diagnosis.verify || []).slice(0, MAX_VERIFY).filter((check: any) => check && check.command);
  if (!checks.length) return { ok: true, results: [] };
  const evidence = await evidenceEngine.collectDynamicEvidence({
    project, vmName, os, commands: checks.map((check: any) => check.command),
  });
  const byCommand = new Map((evidence || []).map((item: any) => [item.command, item]));
  const results = checks.map((check: any) => {
    const item: any = byCommand.get(check.command) || { stdout: '', stderr: 'not run', exit_code: 1 };
    const expect = String(check.expect || 'exit_0');
    let ok;
    if (expect === 'no_output') ok = !String(item.stdout || '').trim();
    else if (expect === 'output_nonempty') ok = Boolean(String(item.stdout || '').trim());
    else if (expect.startsWith('output_contains:')) ok = String(item.stdout || '').includes(expect.slice(16));
    else ok = Number(item.exit_code) === 0;
    return { description: check.description || check.command, command: check.command, ok, item };
  });
  return { ok: results.every((r: any) => r.ok), results, evidence };
}

export default { hasInvestigation, hasTemplates, investigate, renderPlan, verify, parseFileLines, pathAllowed };
export { hasInvestigation, hasTemplates, investigate, renderPlan, verify, parseFileLines, pathAllowed };
