/**
 * Install plan: several catalog products on one or many hosts as one durable
 * backend job. For every host the products run in the order given (so Docker
 * can come before Harbor); hosts run in parallel with a small limit.
 *
 * Each product goes through the normal single-install path — prepare (validate,
 * build config, upload) then installer.run, which already does preflight, the
 * script run, KubeForge AI diagnosis, targeted fixes and verification. The plan
 * adds no new way to change a host; it only chains the existing steps, records
 * the outcome on the project, and checkpoints finished items so a resumed job
 * skips them.
 *
 * An item that needs a person (a high-risk fix to approve, a new port, a manual
 * cloud change) stops only that host's remaining items by default, because a
 * later product may depend on it; other hosts carry on.
 */
import installer from '../install/installer.ts';
import hostStatus from '../install/hostStatus.ts';
import catalog from '../install/catalog.ts';
import { derivePassphrase, encrypt, decrypt } from '../install/crypto.ts';

/**
 * Plan values can hold passwords (Redis, Tomcat manager, databases). The job
 * payload is stored in MongoDB, so the items are kept there only encrypted with
 * a key scoped to the project and decrypted inside the running job.
 */
const planKey = (projectId: string) => derivePassphrase(`install-plan:${projectId}`);
function sealPayload(projectId: string, payload: PlanPayload) {
  const items = Array.isArray(payload.items) ? payload.items : [];
  return {
    hosts: payload.hosts || [],
    continueOnFailure: payload.continueOnFailure === true,
    parallel: payload.parallel,
    products: items.map((i) => i.software),
    sealedItems: encrypt(JSON.stringify(items), planKey(projectId)).toString('base64'),
  };
}
function openPayload(projectId: string, payload: any): PlanPayload {
  if (!payload || !payload.sealedItems) return payload || {};
  const items = JSON.parse(decrypt(Buffer.from(String(payload.sealedItems), 'base64'), planKey(projectId)));
  return { ...payload, items };
}

export interface PlanItem { software: string; values?: Record<string, unknown> }
export interface PlanPayload { hosts?: string[]; items?: PlanItem[]; continueOnFailure?: boolean; parallel?: number }

const MAX_ITEMS = 12;
const MAX_LOG_LINES_PER_ITEM = 60;
const NEEDS_PERSON = new Set(['awaiting_approval', 'manual_required', 'needs_port', 'port_conflict', 'manual']);

const key = (host: string, software: string) => `${host}::${software}`;

/** Checks the plan before anything runs: hosts exist, every product exists for each host's OS and its values validate. */
function validatePlan(project: any, payload: PlanPayload) {
  const errors: string[] = [];
  const hostNames = Array.isArray(payload.hosts) ? [...new Set(payload.hosts.map(String))] : [];
  const items = Array.isArray(payload.items) ? payload.items : [];
  if (project.type !== 'software') errors.push('Install plans are available in Software projects');
  if (hostNames.length === 0) errors.push('Choose at least one host');
  if (items.length === 0) errors.push('Add at least one product to the plan');
  if (items.length > MAX_ITEMS) errors.push(`A plan can hold at most ${MAX_ITEMS} products`);
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.software)) errors.push(`${item.software} is in the plan twice`);
    seen.add(item.software);
  }
  const vms = hostNames.map((name) => {
    const vm = (project.vms || []).find((v: any) => v.name === name);
    if (!vm) errors.push(`Host ${name} is not in this project`);
    return vm;
  }).filter(Boolean);
  const allowed = catalog.visibleIds(project.type);
  for (const vm of vms) {
    for (const item of items) {
      if (allowed && !allowed.includes(item.software)) { errors.push(`${item.software} is not available in a ${project.type} project`); continue; }
      try {
        catalog.normalize(item.software, item.values || {}, vm.os === 'windows' ? 'windows' : 'linux');
      } catch (err: any) {
        errors.push(`${vm.name} · ${item.software}: ${[err.message, ...(err.details || [])].join('; ')}`);
      }
    }
  }
  return { errors: [...new Set(errors)], vms, items };
}

/** Bounded parallel map. */
async function pool<T>(list: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, async () => {
    while (next < list.length) {
      const item = list[next];
      next += 1;
      // eslint-disable-next-line no-await-in-loop
      await fn(item as T);
    }
  }));
}

function remember(project: any, vm: string, software: string, result: any, details: any) {
  const patch: Record<string, unknown> = {
    state: result.state,
    lastError: ['completed', 'uninstalled'].includes(result.state) ? null : result.message,
    portPrompt: result.portPrompt || null,
    manualPrompt: result.manualPrompt || null,
    manualAction: result.manualAction || null,
    alreadyInstalled: result.alreadyInstalled === true,
    portDecision: result.portDecision || null,
  };
  if (result.state !== 'awaiting_approval') patch.pendingFix = null;
  if (result.state === 'completed') { patch.completedAt = new Date().toISOString(); patch.uninstallFailed = false; }
  return hostStatus.update(project, vm, software, { meta: patch, details });
}

/**
 * Runs the plan. `emit` receives durable job events:
 *   plan    { hosts, items, total }
 *   item    { host, software, state, message }   (state: queued|preparing|running|completed|failed|awaiting_approval|skipped|...)
 *   log     { host, software, line }              (bounded per item)
 *   checkpoint { done: [host::software] }
 */
async function runPlan(project: any, sealed: any, emit: (e: any) => Promise<void>, checkpoint: any = {}) {
  const payload = openPayload(String(project.id || project._id), sealed);
  const { errors, vms, items } = validatePlan(project, payload);
  if (errors.length) { const e: any = new Error('Install plan failed validation'); e.status = 400; e.details = errors; throw e; }
  const done = new Set<string>(Array.isArray(checkpoint?.done) ? checkpoint.done : []);
  const continueOnFailure = payload.continueOnFailure === true;
  const parallel = Math.min(Math.max(Number(payload.parallel) || 3, 1), 6);
  const summary: Record<string, { state: string; message?: string }> = {};

  // One project document is shared by parallel hosts: serialise saves.
  let saving: Promise<unknown> = Promise.resolve();
  const save = () => { saving = saving.then(() => project.save()).catch(() => project.save()); return saving; };

  await emit({ type: 'plan', hosts: vms.map((v: any) => v.name), items: items.map((i) => i.software), total: vms.length * items.length });
  for (const vm of vms) for (const item of items) {
    if (done.has(key(vm.name, item.software))) summary[key(vm.name, item.software)] = { state: 'completed', message: 'Completed in an earlier run of this plan' };
    await emit({ type: 'item', host: vm.name, software: item.software, state: done.has(key(vm.name, item.software)) ? 'completed' : 'queued' });
  }

  await pool(vms, parallel, async (vm: any) => {
    let blocked = '';
    for (const item of items) {
      const id = key(vm.name, item.software);
      if (done.has(id)) continue;
      if (blocked) {
        summary[id] = { state: 'skipped', message: blocked };
        // eslint-disable-next-line no-await-in-loop
        await emit({ type: 'item', host: vm.name, software: item.software, state: 'skipped', message: blocked });
        continue;
      }
      let lines = 0;
      const forward = async (event: any) => {
        if (!event) return;
        if (event.type === 'status') await emit({ type: 'item', host: vm.name, software: item.software, state: event.state || 'running', message: event.message });
        else if (event.type === 'step') await emit({ type: 'log', host: vm.name, software: item.software, line: `» ${event.message || event.step || ''}` });
        else if (event.type === 'log' && lines < MAX_LOG_LINES_PER_ITEM) {
          const line = String(event.line ?? event.message ?? event.entry?.output ?? '');
          if (/error|fail|warn|ai |fix|verify|repair|kubeforge/i.test(line)) { lines += 1; await emit({ type: 'log', host: vm.name, software: item.software, line }); }
        }
      };
      let result: any;
      try {
        // eslint-disable-next-line no-await-in-loop
        await emit({ type: 'item', host: vm.name, software: item.software, state: 'preparing' });
        // eslint-disable-next-line no-await-in-loop
        const meta = await installer.prepare(project, vm.name, item.software, item.values || {});
        // eslint-disable-next-line no-await-in-loop
        await hostStatus.update(project, vm.name, item.software, { meta, details: null });
        // eslint-disable-next-line no-await-in-loop
        await emit({ type: 'item', host: vm.name, software: item.software, state: 'running' });
        // eslint-disable-next-line no-await-in-loop
        result = await installer.run(project, vm.name, item.software, (e: any) => { forward(e).catch(() => { /* cancellation is checked between items */ }); });
      } catch (err: any) {
        result = { state: 'failed', message: [err.message, ...(err.details || [])].join(' — ') };
      }
      let details = null;
      // eslint-disable-next-line no-await-in-loop
      try { details = await installer.details(project, vm.name, item.software); } catch { details = null; }
      // eslint-disable-next-line no-await-in-loop
      await remember(project, vm.name, item.software, result, details);
      // eslint-disable-next-line no-await-in-loop
      await save();
      summary[id] = { state: result.state, message: result.message };
      // eslint-disable-next-line no-await-in-loop
      await emit({ type: 'item', host: vm.name, software: item.software, state: result.state, message: result.message });
      if (result.state === 'completed') {
        done.add(id);
        // eslint-disable-next-line no-await-in-loop
        await emit({ type: 'checkpoint', checkpoint: { done: [...done] } });
      } else if (!continueOnFailure) {
        const label = catalog.CATALOG[item.software]?.label || item.software;
        blocked = NEEDS_PERSON.has(result.state)
          ? `Waiting for ${label} on ${vm.name}: ${result.message || 'a decision is needed'} — open the host to continue, then resume the plan.`
          : `${label} failed on ${vm.name}, so the later products on this host were not started (they may depend on it). Fix it, then resume the plan.`;
      }
    }
  });
  await saving;

  const states = Object.values(summary).map((s) => s.state);
  const counts = states.reduce((acc: Record<string, number>, s) => { acc[s] = (acc[s] || 0) + 1; return acc; }, {});
  return { ok: states.every((s) => s === 'completed'), counts, items: summary };
}

export default { runPlan, validatePlan, sealPayload, openPayload, MAX_ITEMS };
export { runPlan, validatePlan, sealPayload, openPayload };
