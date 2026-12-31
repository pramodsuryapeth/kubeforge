import kerberos from '../install/kerberos.ts';
import installer from '../install/installer.ts';
import drivers from '../install/drivers.ts';
import harness from './repairHarness.ts';
import rebootWaiter from './rebootWaiter.ts';
const WORKER_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_MS = 4000;
const sleep = (ms: any) => new Promise((resolve) => setTimeout(resolve, ms));

function logEntry(host: any, command: any, output: any, stage = 'setup') {
  return { time: new Date().toISOString(), host, command, output, stage };
}

function log(emit: any, host: any, command: any = '', output: any = '', stage: any = 'setup') {
  if (emit) emit({ type: 'log', entry: logEntry(host, command, output, stage) });
}

function setStatus(project: any, emit: any, status: any) {
  project.status = status;
  if (emit) emit({ type: 'status', status });
}

const dcComplete = (result: any) => ['completed', 'complete'].includes(String(result && result.state).toLowerCase());

function dcFailure(dc: any, result: any) {
  const output = result.detail || result.message || 'No DC script output';
  return {
    issue: {
      vmName: dc.name,
      key: 'kerberos-dc-script-failed',
      label: 'Kerberos DC script failed',
      description: `Domain controller script ${result.state}: ${result.message}`,
      output,
      severity: 'high',
      root: drivers.windows.root('kerberos-dc'),
      task: 'KubeForge-kerberos-dc',
    },
    evidence: [{
      command: 'KerberosDC.ps1',
      stdout: '',
      stderr: output,
      exit_code: 1,
    }],
  };
}

function recordFixEntries(project: any, emit: any, host: any, entries: any) {
  for (const entry of entries || []) {
    if (!entry.command) continue; // eslint-disable-line no-continue
    project.executionLog.push(entry);
    log(emit, host, entry.command, entry.stderr || entry.stdout || '', 'remediation');
  }
}

/** Runs the DC script and, when promotion restarts the DC, waits for it and continues without the user. */
function runDc(project: any, dc: any, emit: any) {
  return rebootWaiter.runDcThroughReboots(dc, () => kerberos.runDc(project, (event: any) => {
    if (event.type === 'log') log(emit, dc.name, event.line, event.line);
    else if (event.type === 'step') log(emit, dc.name, '[step]', event.message);
    else if (event.type === 'status') setStatus(project, emit, event.state);
  }), {
    onWaiting: async (message) => {
      setStatus(project, emit, 'Awaiting Reboot');
      log(emit, dc.name, '[REBOOT]', message);
      await project.save();
    },
    onUpdate: (message) => log(emit, dc.name, '[REBOOT]', message),
    onResume: async (message) => {
      setStatus(project, emit, 'Setting Up');
      log(emit, dc.name, '[REBOOT]', message);
      await project.save();
    },
  });
}

/** Uses the shared harness for the Windows DC script, which previously had no AI repair path at all. */
async function repairDcFailure(project: any, dc: any, initialResult: any, emit: any) {
  const initial = dcFailure(dc, initialResult);
  return harness.runRepairLoop({
    project,
    vmName: dc.name,
    os: 'windows',
    issue: initial.issue,
    evidence: initial.evidence,
    autoApproveRisky: project.autoApproveRisky,
    stage: 'kerberos-dc',
    emit,
    applyFix: async (diagnosis: any) => {
      const entries = await drivers.windows.applyFix(project, initial.issue, diagnosis);
      recordFixEntries(project, emit, dc.name, entries);
      return entries;
    },
    verify: async () => {
      const rerun = await runDc(project, dc, emit);
      if (dcComplete(rerun)) return { success: true };
      if (rerun.state === 'waiting_for_reboot') {
        return { success: false, terminal: true, message: rerun.message };
      }
      const retry = dcFailure(dc, rerun);
      return { success: false, message: retry.issue.description, evidence: retry.evidence };
    },
  });
}

function pendingDc(dc: any, result: any, initialResult: any) {
  const issue = result.issue || dcFailure(dc, initialResult || result).issue;
  const extra = {
    safety: 'RISKY',
    safetyReason: result.reason || result.diagnosis?.safetyReason,
    manualPrompt: result.manualPrompt || null,
    external: Boolean(result.playbook?.external),
  };
  if (!result.diagnosis) {
    return { phase: 'kerberos-dc', issue, root_cause: result.reason, remediation_plan: [], ...extra };
  }
  return { phase: 'kerberos-dc', issue, ...result.diagnosis, ...extra };
}

/** Role selection from the host forms; older projects fall back to OS. */
function chooseHosts(project: any) {
  const vms = project.vms || [];
  const hasRoles = vms.some((v: any) => v.role === 'DC' || v.role === 'Worker');
  const dc = vms.find((v: any) => (hasRoles ? v.role === 'DC' : v.os === 'windows'));
  const workers = vms.filter((v: any) => (hasRoles
    ? v.role === 'Worker'
    : (v.os || 'linux') === 'linux' && v.name !== (dc && dc.name)));
  return { dc, workers };
}

async function workerStates(project: any, workers: any) {
  const states: Record<string, string> = {};
  for (const w of workers) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const list = await installer.overview(project, w.name);
      const inst = (list || []).find((i: any) => i.software === 'kerberos');
      states[w.name] = (inst && inst.meta && inst.meta.state) || 'prepared';
    } catch (err) {
      states[w.name] = `error: ${err.message}`;
    }
  }
  return states;
}

async function waitForWorkers(project: any, workers: any, emit: any, host: any) {
  const deadline = Date.now() + WORKER_TIMEOUT_MS;
  let states: Record<string, string> = {};
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop
    states = await workerStates(project, workers);
    log(emit, host, '[KERBEROS]', `Workers: ${Object.entries(states).map(([n, s]) => `${n}=${s}`).join(', ')}`);
    if (Object.values(states).every((s) => s === 'completed')) return states;
    if (Object.values(states).some((s) => /^failed$|^error:/.test(s))) {
      throw new Error(`Kerberos worker failed: ${Object.entries(states).filter(([, s]) => /^failed$|^error:/.test(s)).map(([n, s]) => `${n} (${s})`).join(', ')}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(POLL_MS);
  }
  throw new Error(`Timed out waiting for Kerberos workers: ${Object.entries(states).map(([n, s]) => `${n}=${s}`).join(', ')}`);
}

async function runSetup(project: any, emit: any) {
  if (project.type !== 'kerberos') throw new Error('Start Setup is only available for Kerberos projects');

  const { dc, workers } = chooseHosts(project);
  if (!dc || !workers.length) {
    throw new Error('A Kerberos project needs one Windows host with the DC role and at least one Linux host with the Worker role');
  }

  const required = [dc, ...workers];
  const missing = required.filter((vm) => !(project.discovery || {})[vm.name]);
  if (missing.length) throw new Error(`Run Discover before starting setup (${missing.map((v) => v.name).join(', ')} not inspected)`);
  const unreachable = required.filter((vm) => (project.discovery || {})[vm.name].connection !== 'Connected');
  if (unreachable.length) throw new Error(`Discovery failed for ${unreachable.map((v) => v.name).join(', ')}. Fix those hosts and run Discover again.`);

  const setup = project.kerberosSetup || {};
  const baseUrl = setup.baseUrl || process.env.PUBLIC_BASE_URL || '';
  const host = dc.name;

  setStatus(project, emit, 'Setting Up');
  log(emit, host, '[KERBEROS]', 'Preparing worker scripts from the domain settings saved on this project');

  const session = await kerberos.start(project, {
    dcVm: dc.name,
    workers: workers.map((w: any) => w.name),
    domain_fqdn: setup.domain_fqdn,
    netbios_name: setup.netbios_name,
    // An empty password tells kerberos.start() to decrypt the creation-time DSRM password.
    dsrm_password: '',
    backend_url: baseUrl,
  }, baseUrl);

  log(emit, host, '[KERBEROS]', `${session.workers.length} worker(s) prepared; running the domain controller script`);

  const dcResult = await runDc(project, dc, emit);

  if (dcResult.state === 'waiting_for_reboot') {
    setStatus(project, emit, 'Awaiting Reboot');
    log(emit, host, '[KERBEROS]', dcResult.message);
    return { state: dcResult.state, workers: {} };
  }
  if (!dcComplete(dcResult)) {
    const repaired = await repairDcFailure(project, dc, dcResult, emit);
    if (repaired.status === 'terminal') {
      setStatus(project, emit, 'Awaiting Reboot');
      log(emit, host, '[KERBEROS]', repaired.message || 'The domain controller is rebooting');
      return { state: 'Awaiting Reboot', workers: {} };
    }
    if (repaired.status !== 'success') {
      setStatus(project, emit, 'Awaiting Approval');
      project.pendingApproval = pendingDc(dc, repaired, dcResult);
      return { state: 'Awaiting Approval', workers: {} };
    }
    log(emit, host, '[KERBEROS]', 'The DC failure was repaired and the domain controller script completed');
  }

  const states = await waitForWorkers(project, workers, emit, host);
  (project.kerberos.workers || []).forEach((w: any) => { if (states[w.name]) w.state = states[w.name]; });
  project.markModified('kerberos');
  setStatus(project, emit, 'Ready');
  log(emit, host, '[KERBEROS]', 'Kerberos setup complete — domain controller and workers are ready');
  return { state: 'Ready', workers: states };
}

/** Applies an approved Kerberos DC fix, then resumes the full setup so the fix is verified. */
async function approveAndResume(project: any, emit: (event: any) => unknown = () => {}) {
  const pending = project.pendingApproval;
  if (!pending) {
    const err = new Error('Nothing is pending approval on this project');
    err.status = 400;
    throw err;
  }

  const issue = pending.issue || {};
  const vm = project.vms.find((v: any) => v.name === issue.vmName)
    || project.vms.find((v: any) => v.name === (project.kerberos && project.kerberos.dcVm));
  if (!vm) throw new Error('The host for the approved Kerberos fix is no longer on this project');

  let entries = [];
  if (pending.external) {
    log(emit, { phase: 'kerberos-dc', vmName: vm.name, note: 'External change confirmed by user; KubeForge will re-verify' });
  } else {
    entries = await drivers.forVm(vm).applyFix(project, {
      ...issue,
      vmName: vm.name,
      root: issue.root || drivers.forVm(vm).root('kerberos-dc'),
      task: issue.task || 'KubeForge-kerberos-dc',
    }, pending);
    recordFixEntries(project, emit, vm.name, entries);
  }
  const appliedOk = pending.external || (entries.length > 0 && entries.every((entry: any) => entry.success));
  project.pendingApproval = null;

  if (!appliedOk) {
    setStatus(project, emit, 'Failed');
    return project;
  }

  const result = await runSetup(project, emit);
  // runSetup reruns the DC script and waits for the workers — that is the
  // verification, so only now is this fix credited as a success.
  const verified = project.status === 'Ready';
  const approvedFix = {
    issue: pending.issue || {},
    investigation: { key: pending.matched_id || null, signatures: [pending.issue && pending.issue.output].filter(Boolean) },
    diagnosis: pending,
    entries,
    stage: 'kerberos-approval',
    verification: { success: verified },
  };
  await harness.recordOutcome(pending, verified, {
    verifiedCase: verified ? harness.buildVerifiedCase(project, vm.name, approvedFix) : null,
    entries,
    humanApproved: true,
  }, project && project.tenantId);
  if (verified) {
    harness.rememberVerifiedFix(project, vm.name, approvedFix);
  }
  return result;
}

export default { runSetup, approveAndResume, chooseHosts };

export { runSetup };
export { approveAndResume };
export { chooseHosts };
