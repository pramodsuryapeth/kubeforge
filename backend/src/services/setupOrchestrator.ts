import crypto from 'crypto';
import mod_54 from './requirementEngine.ts';
import mod_55 from './preflightEngine.ts';
import mod_56 from './evidenceEngine.ts';
import mod_57 from './discoveryEngine.ts';
import harness from './repairHarness.ts';
import mod_58 from './remediationEngine.ts';
import mod_59 from './provisioner.ts';
import distribution from './kubernetesAdapters.ts';
import mod_60 from './validationEngine.ts';
import mod_61 from './cryptoVault.ts';
import sshClient from './sshClient.ts';
import hostnames from './hostnameIdentity.ts';
import type { AppError } from '../types.ts';
const { ensureDesiredState } = mod_54;
const { generateDiff } = mod_55;
const { collectEvidence } = mod_56;
const { runDiscovery } = mod_57;
const { applyRemediation } = mod_58;
const { provisionCluster, uninstallCluster, cleanupBeforeRetry, ProvisionError } = mod_59;
const { validateClusterHealth } = mod_60;
const { getCredential } = mod_61;
const MAX_PREFLIGHT_LOOPS = 6;
const MAX_PROVISION_RETRIES = 3;
const MAX_VALIDATION_RETRIES = 3;

function noop() {}

function log(emit: any, entry: any) {
  if (emit) emit({ type: 'log', entry });
}

function setStatus(project: any, emit: any, status: any) {
  project.status = status;
  if (emit) emit({ type: 'status', status });
}

/** VMs that actually came back reachable from discovery — everything else is excluded from the cluster. */
function getUsableVMs(project: any) {
  return project.vms.filter((vm: any) => {
    const d = project.discovery[vm.name];
    return d && d.connection === 'Connected';
  });
}

/** True only when fresh discovery still shows this exact check as failing. */
function issueStillFailing(project: any, issue: any) {
  const d = project.discovery[issue.vmName];
  if (!d || d.connection !== 'Connected') return true;
  return generateDiff({ [issue.vmName]: d }, project.desiredState).some((candidate) => candidate.key === issue.key);
}

/** Logs harness remediation entries into the internal rollback log. */
function recordEntries(project: any, emit: any, entries: any, autoApproved: any) {
  for (const entry of entries || []) {
    const tagged = autoApproved ? { ...entry, autoApprovedRisky: true } : entry;
    if (tagged.command) {
      project.executionLog.push(tagged);
      log(emit, tagged);
    }
  }
}

function pendingFromResult(phase: any, issue: any, result: any) {
  const extra = {
    safety: 'RISKY',
    safetyReason: result.reason || result.diagnosis?.safetyReason,
    manualPrompt: result.manualPrompt || null,
    external: Boolean(result.playbook?.external),
  };
  if (!result.diagnosis) return { phase, issue, root_cause: result.reason, remediation_plan: [], ...extra };
  return { phase, issue, ...result.diagnosis, ...extra };
}

/** Approved fixes also enter the local case library, but only after verification. */
async function recordApprovedOutcome(project: any, pending: any, entries: any, verified: any) {
  const details = {
    issue: pending.issue || {},
    investigation: pending.investigation || {
      key: pending.matched_id || (pending.issue && pending.issue.key) || null,
      signatures: [pending.issue && pending.issue.output].filter(Boolean),
    },
    diagnosis: pending,
    entries,
    stage: `kubernetes-${pending.phase || 'setup'}-approval`,
    verification: { success: Boolean(verified) },
  };
  await harness.recordOutcome(pending, verified, {
    verifiedCase: verified
      ? harness.buildVerifiedCase(project, pending.issue && pending.issue.vmName, details) : null,
    entries,
    humanApproved: true,
  }, project && project.tenantId);
  rememberApprovedFix(project, pending, entries, verified);
}

/** Approved fixes enter the same bounded host history as auto-applied ones, but only after verification. */
function rememberApprovedFix(project: any, pending: any, entries: any, verified: any) {
  if (!verified) return false;
  return harness.rememberVerifiedFix(project, pending.issue && pending.issue.vmName, {
    issue: pending.issue || {},
    investigation: pending.investigation || {
      key: pending.matched_id || (pending.issue && pending.issue.key) || null,
      signatures: [pending.issue && pending.issue.output].filter(Boolean),
    },
    diagnosis: pending,
    entries,
    stage: `kubernetes-${pending.phase}-approval`,
    verification: { success: true },
  });
}

async function refreshDiscovery(project: any, vmNames: any, emit: any) {
  for (const vmName of vmNames) {
    const vm = project.vms.find((v: any) => v.name === vmName);
    if (!vm) continue; // eslint-disable-line no-continue
    try {
      // eslint-disable-next-line no-await-in-loop
      const { data } = await runDiscovery(vm, (entry: any) => log(emit, entry));
      project.discovery = { ...project.discovery, [vmName]: data };
    } catch (err) {
      project.discovery = { ...project.discovery, [vmName]: { ...project.discovery[vmName], connection: 'Failed', error: err.message } };
    }
  }
}

async function runPreflightRepairLoop(project: any, usableDiscovery: any, emit: any) {
  let discoverySnapshot = usableDiscovery;

  for (let i = 0; i < MAX_PREFLIGHT_LOOPS; i += 1) {
    const issues = generateDiff(discoverySnapshot, project.desiredState);
    project.issues = issues;
    if (issues.length === 0) return { blocked: false };

    setStatus(project, emit, 'Setting Up');
    const touchedVMs = new Set();
    // eslint-disable-next-line no-restricted-syntax
    for (const issue of issues) {
      // The issue list was built before earlier fixes ran. A fix for one check
      // often clears another (loading br_netfilter sets
      // net.bridge.bridge-nf-call-iptables=1), and discovery for this VM was
      // refreshed after that fix. Never ask the AI to repair a check that now
      // passes: that is how an unrelated fix ended up waiting for approval.
      if (!issueStillFailing(project, issue)) {
        log(emit, {
          time: new Date().toISOString(),
          host: issue.vmName,
          command: '[PREFLIGHT]',
          output: `${issue.label || issue.key} now passes (cleared by an earlier fix); no repair needed`,
          stage: 'preflight',
        });
        // eslint-disable-next-line no-continue
        continue;
      }
      const vm = project.vms.find((v: any) => v.name === issue.vmName);
      // eslint-disable-next-line no-await-in-loop
      const result = await harness.runRepairLoop({
        project,
        vmName: issue.vmName,
        os: (vm && vm.os) || 'linux',
        issue: { ...issue, trustedKey: true },
        evidence: await collectEvidence(issue, project),
        autoApproveRisky: project.autoApproveRisky,
        stage: `preflight:${issue.key}`,
        emit,
        applyFix: async (diagnosis: any) => {
          const entries = await applyRemediation(issue, diagnosis, project);
          recordEntries(project, emit, entries, Boolean(project.autoApproveRisky && diagnosis.safety === 'RISKY'));
          return entries;
        },
        verify: async () => {
          await refreshDiscovery(project, [issue.vmName], emit);
          const resolved = !issueStillFailing(project, issue);
          return {
            success: resolved,
            message: resolved ? null : `Preflight check ${issue.key} is still failing after the fix`,
          };
        },
      });

      if (result.status !== 'success') {
        // A deliberate terminal stop (for example "already installed") is not
        // something the user can approve or retry from here.
        if (result.status === 'terminal') {
          setStatus(project, emit, 'Failed');
          project.pendingApproval = null;
          emit({ type: 'log', message: result.reason || `Setup stopped: ${issue.key}` });
          return { blocked: true };
        }
        setStatus(project, emit, 'Awaiting Approval');
        project.pendingApproval = pendingFromResult('preflight', issue, result);
        return { blocked: true };
      }
      touchedVMs.add(issue.vmName);
    }

    discoverySnapshot = Object.fromEntries(
      Object.entries(project.discovery).filter(([vmName]) => vmName in discoverySnapshot),
    );
    // Refresh every touched node once more so the next diff sees the same
    // snapshot the verification used, not stale state from before the fix.
    // eslint-disable-next-line no-await-in-loop
    if (touchedVMs.size) await refreshDiscovery(project, touchedVMs, emit);
  }
  return { blocked: (project.issues || []).length > 0 };
}

function provisionFailure(project: any, err: any, usableVMs: any) {
  // Kubespray failures originate on the local Ansible controller
  // ("kubespray-runner"/"kubespray-controller"). Give them a real project host
  // as the repair target; previously this became "cluster", which no VM could
  // service, so remediation died before KubeForge AI was even consulted.
  const target = distribution.repairTarget({ method: project.provisioningMethod, err, vms: usableVMs });
  const vmName = (target && target.name) || 'cluster';
  const output = (err.result && (err.result.stderr || err.result.stdout)) || err.message || 'no output';
  const canonicalKey = distribution.repairIssueKey({
    method: project.provisioningMethod,
    cni: project.cni,
    command: err.command,
    output,
  });
  return {
    issue: {
      vmName,
      key: canonicalKey || 'provisioning-command-failed',
      trustedKey: Boolean(canonicalKey),
      label: canonicalKey
        ? canonicalKey.split('-').map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
        : 'Provisioning command failed',
      description: `${distribution.describeProvisioning(project)}: command ${err.command} failed — ${output}`,
      output,
      severity: 'high',
    },
    evidence: [{
      command: err.command || 'provisioning command',
      stdout: (err.result && err.result.stdout) || '',
      stderr: (err.result && err.result.stderr) || output,
      exit_code: (err.result && err.result.code) ?? 1,
    }],
  };
}

/** Fingerprint of the cluster plan; a resume checkpoint is only valid for the same plan. */
function provisionSignature(project: any, vms: any[]): string {
  const plan = {
    method: project.provisioningMethod,
    cni: project.cni,
    version: project.kubernetesVersion || '',
    podCidr: project.podCidr,
    serviceCidr: project.serviceCidr,
    vms: (vms || []).map((v: any) => [v.name, v.ip, v.role, v.privateIp || '']),
  };
  return crypto.createHash('sha1').update(JSON.stringify(plan)).digest('hex');
}

/** Resume checkpoint for this exact cluster plan; a changed plan (CNI, CIDRs, nodes) starts fresh. */
function loadCheckpoint(project: any, usableVMs: any) {
  const signature = provisionSignature(project, usableVMs);
  const saved = project.provisionCheckpoint;
  if (saved && saved.signature === signature && Array.isArray(saved.done)) {
    return { signature, done: [...saved.done] };
  }
  return { signature, done: [] as string[] };
}

function saveCheckpoint(project: any, checkpoint: any) {
  project.provisionCheckpoint = { signature: checkpoint.signature, done: [...checkpoint.done] };
  if (typeof project.markModified === 'function') project.markModified('provisionCheckpoint');
}

function clearCheckpoint(project: any) {
  project.provisionCheckpoint = null;
  if (typeof project.markModified === 'function') project.markModified('provisionCheckpoint');
}

async function runProvisioningWithRepair(project: any, usableVMs: any, emit: any) {
  const onLog = (entry: any) => {
    const withStage = { ...entry, stage: entry.stage || 'provisioning' };
    project.executionLog.push(withStage);
    log(emit, withStage);
  };

  const checkpoint = loadCheckpoint(project, usableVMs);
  try {
    await provisionCluster(project, { onLog, vms: usableVMs, checkpoint });
    project.provisioned = true;
    project.provisionedVMs = usableVMs.map((v: any) => v.name);
    project.provisionedSignature = checkpoint.signature;
    clearCheckpoint(project);
    return { blocked: false };
  } catch (err) {
    saveCheckpoint(project, checkpoint);
    if (!(err instanceof ProvisionError)) throw err;

    const firstFailure = provisionFailure(project, err, usableVMs);
    const result = await harness.runRepairLoop({
      project,
      vmName: firstFailure.issue.vmName,
      os: 'linux',
      issue: firstFailure.issue,
      evidence: firstFailure.evidence,
      autoApproveRisky: project.autoApproveRisky,
      maxAttempts: MAX_PROVISION_RETRIES,
      stage: 'provisioning',
      emit,
      applyFix: async (diagnosis: any) => {
        const entries = await applyRemediation(firstFailure.issue, diagnosis, project);
        recordEntries(project, emit, entries, Boolean(project.autoApproveRisky && diagnosis.safety === 'RISKY'));
        return entries;
      },
      verify: async ({ attempt }: any = {}) => {
        // First retry after a fix: resume from the step that failed. The steps
        // before it already succeeded and are idempotent, so wiping RKE2 and
        // reinstalling from step 1 only costs time and destroys evidence. If
        // resuming fails again, later attempts fall back to a clean full run.
        if (attempt && attempt > 1) {
          onLog({ time: new Date().toISOString(), host: 'cluster', command: '[PROVISION]', output: 'Resume did not succeed; cleaning partial state and running provisioning from the start', stage: 'provisioning' });
          await cleanupBeforeRetry(project, onLog, usableVMs);
          checkpoint.done.length = 0;
        }
        try {
          await provisionCluster(project, { onLog, vms: usableVMs, checkpoint });
          project.provisioned = true;
          project.provisionedVMs = usableVMs.map((v: any) => v.name);
          project.provisionedSignature = checkpoint.signature;
          clearCheckpoint(project);
          return { success: true };
        } catch (retryErr) {
          if (!(retryErr instanceof ProvisionError)) throw retryErr;
          saveCheckpoint(project, checkpoint);
          const retryFailure = provisionFailure(project, retryErr, usableVMs);
          return {
            success: false,
            message: retryFailure.issue.description,
            evidence: retryFailure.evidence,
          };
        }
      },
    });

    if (result.status === 'success') return { blocked: false };
    if (['awaiting_approval', 'manual_action', 'ai_unavailable', 'failed'].includes(result.status)) {
      setStatus(project, emit, 'Awaiting Approval');
      project.pendingApproval = pendingFromResult('provisioning', firstFailure.issue, result);
      return { blocked: true };
    }
  }

  setStatus(project, emit, 'Failed');
  return { blocked: true, failed: true };
}

/** Turns a failed post-install health check into the same shape preflight/provisioning failures use. */
function validationFailure(project: any, check: any, usableVMs: any) {
  const vmName = check.vmName
    || (usableVMs.find((v: any) => v.role === 'Control Plane') || usableVMs[0] || {}).name
    || 'cluster';
  const canonicalKey = distribution.validationIssueKey({
    method: project.provisioningMethod,
    cni: project.cni,
    key: check.key,
    detail: check.detail,
  });
  return {
    issue: {
      vmName,
      key: canonicalKey,
      trustedKey: true,
      label: check.check,
      description: `${check.check} failed after ${distribution.describeProvisioning(project)}: ${check.detail}`,
      output: check.detail,
      severity: 'high',
    },
    evidence: [{
      command: check.evidenceCommand || 'cluster validation check',
      stdout: check.detail || '',
      stderr: '',
      exit_code: 1,
    }],
  };
}

/**
 * A freshly started cluster is not ready yet: nodes turn Ready, then the CNI,
 * CoreDNS and the bundled charts roll out over the next minutes. Checking
 * 30 seconds after the last agent starts reported "0/2 Ready, CoreDNS
 * Pending" for a cluster that was healthy two minutes later. Poll until every
 * check passes or the settle window ends; only what is still failing then is
 * a real problem for the AI to repair.
 */
async function settledClusterHealth(project: any, usableVMs: any, emit: any, settleSeconds?: number) {
  const settleMs = Math.max(0, Number(settleSeconds ?? process.env.VALIDATION_SETTLE_SECONDS ?? 600)) * 1000;
  const intervalMs = Math.max(1, Number(process.env.VALIDATION_POLL_SECONDS ?? 20)) * 1000;
  const deadline = Date.now() + settleMs;
  for (;;) {
    let checks: any[];
    let failure: any = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      checks = await validateClusterHealth(project, usableVMs);
    } catch (err) {
      failure = err;
      checks = [];
    }
    const failing = checks.filter((check: any) => check.status !== 'pass');
    project.healthCheckedAt = new Date().toISOString();
    if (!failure && failing.length === 0) return checks;
    if (Date.now() + intervalMs > deadline) {
      if (failure) throw failure;
      return checks;
    }
    log(emit, {
      time: new Date().toISOString(),
      host: 'cluster',
      command: '[VALIDATE]',
      output: failure
        ? `Cluster not answering yet (${failure.message}); waiting for it to settle`
        : `Waiting for the cluster to settle: ${checks.length - failing.length}/${checks.length} checks pass (still waiting on ${failing.map((check: any) => `${check.check}: ${check.detail}`).join('; ').slice(0, 300)})`,
      stage: 'validation',
    });
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** Validation is a setup failure too: it gets evidence, AI diagnosis, safety and verified retries. */
async function runValidationWithRepair(project: any, usableVMs: any, emit: any, { settleSeconds }: { settleSeconds?: number } = {}) {
  let checks;
  try {
    // eslint-disable-next-line no-await-in-loop
    checks = await settledClusterHealth(project, usableVMs, emit, settleSeconds);
  } catch (err) {
    checks = [{
      key: 'control-plane-reachable',
      vmName: (usableVMs.find((v: any) => v.role === 'Control Plane') || usableVMs[0] || {}).name || 'cluster',
      check: 'Cluster validation',
      status: 'fail',
      detail: err.message,
      evidenceCommand: 'kubectl get nodes -o wide 2>&1 || true',
    }];
  }
  project.validation = checks;

  const firstFailure = checks.find((check: any) => check.status !== 'pass');
  if (!firstFailure) {
    setStatus(project, emit, 'Ready');
    return { blocked: false };
  }

  const initial = validationFailure(project, firstFailure, usableVMs);
  const result = await harness.runRepairLoop({
    project,
    vmName: initial.issue.vmName,
    os: 'linux',
    issue: initial.issue,
    evidence: initial.evidence,
    autoApproveRisky: project.autoApproveRisky,
    maxAttempts: MAX_VALIDATION_RETRIES,
    stage: 'validation',
    emit,
    applyFix: async (diagnosis: any) => {
      const entries = await applyRemediation(initial.issue, diagnosis, project);
      recordEntries(project, emit, entries, Boolean(project.autoApproveRisky && diagnosis.safety === 'RISKY'));
      return entries;
    },
    verify: async () => {
      const next = await validateClusterHealth(project, usableVMs);
      project.validation = next;
      const nextFailure = next.find((check: any) => check.status !== 'pass');
      if (!nextFailure) return { success: true };
      return {
        success: false,
        message: `${nextFailure.check}: ${nextFailure.detail}`,
        evidence: [{
          command: nextFailure.evidenceCommand || 'cluster validation check',
          stdout: nextFailure.detail || '',
          stderr: '',
          exit_code: 1,
        }],
      };
    },
  });

  if (result.status === 'success') {
    setStatus(project, emit, 'Ready');
    return { blocked: false };
  }
  if (['awaiting_approval', 'manual_action', 'ai_unavailable', 'failed'].includes(result.status)) {
    setStatus(project, emit, 'Awaiting Approval');
    project.pendingApproval = pendingFromResult('validation', initial.issue, result);
    return { blocked: true };
  }
  setStatus(project, emit, 'Failed');
  return { blocked: true, failed: true };
}

/** Runs the full automated setup starting from wherever the project currently is. `emit`, if given, is called with live { type: 'log' | 'status', ... } events as they happen. */
async function runSetup(project: any, emit: (event: any) => unknown = noop) {
  if (Object.keys(project.discovery || {}).length === 0) {
    const err: AppError = new Error('Run Discover before starting setup');
    err.status = 400;
    throw err;
  }

  const usableVMs = getUsableVMs(project);
  const excludedVMs = project.vms.filter((vm: any) => !usableVMs.some((u: any) => u.name === vm.name));
  if (excludedVMs.length > 0) {
    const entry = {
      time: new Date().toISOString(),
      host: 'cluster',
      command: '[SETUP]',
      output: `Excluding unreachable node(s) from this cluster: ${excludedVMs.map((v: any) => v.name).join(', ')}`,
      stage: 'setup',
    };
    project.executionLog.push(entry);
    log(emit, entry);
  }

  const usableControlPlanes = usableVMs.filter((v: any) => v.role === 'Control Plane');
  if (usableControlPlanes.length === 0) {
    setStatus(project, emit, 'Failed');
    const err: AppError = new Error('No reachable Control Plane node — cannot build a cluster. Fix connectivity to at least one control-plane VM and try again.');
    err.status = 400;
    throw err;
  }

  // Every node needs its own hostname before anything is installed: cloned VMs
  // that share one collide when the second node joins. The user chooses the
  // new names in the UI (POST /:id/hostnames); setup does not guess them.
  const identity = hostnames.hostnameReport(project, usableVMs.map((v: any) => v.name));
  if (!identity.ok) {
    const err: AppError = new Error(`Hostnames must be unique before setup: ${hostnames.describeReport(identity)}. Set a unique hostname for each VM on the project page, then start setup again.`);
    err.status = 409;
    throw err;
  }

  // Rebuild when the selected distribution, CNI, CIDRs or node roles changed.
  // Reusing a stale desiredState compares hosts against a cluster that no
  // longer exists and generates the wrong repair playbook.
  ensureDesiredState(project);

  const usableDiscovery = Object.fromEntries(usableVMs.map((vm: any) => [vm.name, project.discovery[vm.name]]));
  const preflight = await runPreflightRepairLoop(project, usableDiscovery, emit);
  if (preflight.blocked) {
    if (project.status !== 'Awaiting Approval') setStatus(project, emit, 'Failed');
    return project;
  }

  setStatus(project, emit, 'Setting Up');
  // Resume where the run stopped: a cluster already provisioned for this exact
  // plan is not reinstalled when only validation failed; go to validation.
  if (project.provisioned && project.provisionedSignature
    && project.provisionedSignature === provisionSignature(project, usableVMs)) {
    log(emit, {
      time: new Date().toISOString(),
      host: 'cluster',
      command: '[PROVISION]',
      output: 'Cluster is already provisioned for this plan; skipping to validation',
      stage: 'provisioning',
    });
  } else {
    const provisioning = await runProvisioningWithRepair(project, usableVMs, emit);
    if (provisioning.blocked) return project;
  }

  const validation = await runValidationWithRepair(project, usableVMs, emit);
  if (validation.blocked) return project;

  return project;
}

/** Called after the user approves a RISKY fix mid-setup — applies it, then resumes runSetup(). */
async function approveAndResume(project: any, emit: (event: any) => unknown = noop) {
  const pending = project.pendingApproval;
  if (!pending) {
    const err: AppError = new Error('Nothing is pending approval on this project');
    err.status = 400;
    throw err;
  }

  let entries: Array<Record<string, unknown>> = [];
  if (pending.external) {
    // Nothing can be executed from the host shell for this case. The user has
    // confirmed the external change; verification below decides if it worked.
    log(emit, { phase: pending.phase, vmName: pending.issue?.vmName, note: 'External change confirmed by user; KubeForge will re-verify' });
  } else {
    entries = await applyRemediation(pending.issue, pending, project);
    for (const entry of entries) {
      const approved = { ...entry, approvedBy: 'Demo User' };
      project.executionLog.push(approved);
      log(emit, approved);
    }
  }
  const appliedOk = pending.external || entries.every((e) => e.success !== false);
  const unreachable = !appliedOk && harness.transportFailure({ entries });
  if (unreachable) {
    // The VM could not be reached, so the approved fix never ran. Keep the
    // approval card and do not record the fix as wrong; the user can approve
    // again once the network is back.
    log(emit, { time: new Date().toISOString(), host: pending.issue?.vmName || 'cluster', command: '[APPROVAL KEPT]', output: `${pending.issue?.vmName || 'The VM'} was unreachable (${unreachable}); the fix did not run. Approve again when the VM is reachable.`, stage: pending.phase || 'remediation' });
    return { status: project.status, pendingApproval: pending, unreachable: true };
  }
  project.pendingApproval = null;

  let verifiedSuccess = appliedOk;
  if (pending.phase === 'preflight') {
    await refreshDiscovery(project, [pending.issue.vmName], emit);
    verifiedSuccess = appliedOk && !issueStillFailing(project, pending.issue);
    await recordApprovedOutcome(project, pending, entries, verifiedSuccess);
  }

  if (pending.phase === 'validation') {
    // Do not re-provision an already installed cluster just to verify one
    // post-install fix: re-run the same health checks the harness used.
    const usableVMs = getUsableVMs(project);
    try {
      // eslint-disable-next-line no-await-in-loop
      const checks = await validateClusterHealth(project, usableVMs);
      project.validation = checks;
      verifiedSuccess = appliedOk && checks.every((check: any) => check.status === 'pass');
    } catch (err) {
      project.validation = [{
        key: 'control-plane-reachable',
        vmName: pending.issue.vmName,
        check: 'Cluster validation',
        status: 'fail',
        detail: err.message,
        evidenceCommand: 'kubectl get nodes -o wide 2>&1 || true',
      }];
      verifiedSuccess = false;
    }
    setStatus(project, emit, verifiedSuccess ? 'Ready' : 'Failed');
    await recordApprovedOutcome(project, pending, entries, verifiedSuccess);
    return project;
  }

  const result = await runSetup(project, emit);
  if (pending.phase === 'provisioning') {
    const provisioningVerified = appliedOk && result.status === 'Ready';
    await recordApprovedOutcome(project, pending, entries, provisioningVerified);
  }
  return result;
}

/**
 * Health check for a cluster that is already set up: run from the UI
 * ("Re-check now") and by the background health monitor. A failing check is
 * re-checked for HEALTH_CONFIRM_SECONDS (pods restarting, a node rebooting)
 * before it counts; one that keeps failing goes through the same AI repair
 * loop as setup: evidence, diagnosis, safety gate, verified fix, or an
 * approval request for anything risky.
 */
async function checkHealth(project: any, emit: (event: any) => unknown = noop) {
  if (!project.provisioned) {
    const err: AppError = new Error('The cluster is not provisioned yet. Run setup first.');
    err.status = 400;
    throw err;
  }
  const vms = (project.provisionedVMs && project.provisionedVMs.length)
    ? project.vms.filter((v: any) => project.provisionedVMs.includes(v.name))
    : getUsableVMs(project);
  const confirmSeconds = Number(process.env.HEALTH_CONFIRM_SECONDS ?? 90);
  const before = (project.validation || []).filter((c: any) => c.status !== 'pass').map((c: any) => c.key);
  const result = await runValidationWithRepair(project, vms, emit, { settleSeconds: confirmSeconds });
  const after = (project.validation || []).filter((c: any) => c.status !== 'pass').map((c: any) => c.key);
  log(emit, {
    time: new Date().toISOString(),
    host: 'cluster',
    command: '[HEALTH]',
    output: after.length === 0
      ? `Cluster healthy: ${(project.validation || []).length} checks pass${before.length ? ` (recovered: ${before.join(', ')})` : ''}`
      : `Cluster unhealthy: ${after.join(', ')} still failing; status ${project.status}`,
    stage: 'health',
  });
  return result;
}

/** Reverts every reversible remediation (newest first) and, if the cluster was provisioned, uninstalls it for real. */
async function rollback(project: any, emit: (event: any) => unknown = noop) {
  const onLog = (entry: any) => {
    const withStage = { ...entry, stage: 'rollback' };
    project.executionLog.push(withStage);
    log(emit, withStage);
  };

  if (project.provisioned) {
    const vms = (project.provisionedVMs && project.provisionedVMs.length > 0)
      ? project.vms.filter((v: any) => project.provisionedVMs.includes(v.name))
      : project.vms;
    await uninstallCluster(project, { onLog, vms });
    project.provisioned = false;
    project.provisionedVMs = [];
    project.provisionedSignature = null;
  }

  const reversible = project.executionLog
    .filter((e: any) => e.stage === 'remediation' && e.rollbackCommand && e.success)
    .reverse();

  // eslint-disable-next-line no-restricted-syntax
  for (const entry of reversible) {
    const vm = project.vms.find((v: any) => v.name === entry.vmName);
    if (!vm) continue; // eslint-disable-line no-continue

    // eslint-disable-next-line no-await-in-loop
    const credential = await getCredential(vm.credentialRef);
    if (!credential) continue; // eslint-disable-line no-continue

    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await sshClient.withConnection(vm, credential, (conn: any) => sshClient.exec(conn, entry.rollbackCommand, {
        sudo: true,
        password: credential.authType === 'password' ? credential.secret : null,
      }));
      onLog({ time: new Date().toISOString(), host: vm.name, command: entry.rollbackCommand, output: result.code === 0 ? '[OK]' : `[ERROR] ${result.stderr}` });
    } catch (err) {
      onLog({ time: new Date().toISOString(), host: vm.name, command: entry.rollbackCommand, output: `[ERROR] ${err.message}` });
    }
  }

  project.issues = [];
  project.pendingApproval = null;
  project.validation = [];
  clearCheckpoint(project);
  setStatus(project, emit, 'Discovered');
  return project;
}

export default { runSetup, approveAndResume, rollback, getUsableVMs, checkHealth };

export { checkHealth };

export { runSetup };
export { approveAndResume };
export { rollback };
export { getUsableVMs };
