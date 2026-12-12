import aiClient from './aiClient.ts';
import mod_48 from './safetyEngine.ts';
import mod_49 from './evidenceEngine.ts';
import mod_50 from './failureInvestigator.ts';
import mod_51 from './evidenceCatalog.ts';
import crypto from 'crypto';
import manualPlaybooks from './manualPlaybooks.ts';
import targetedFix from './targetedFix.ts';
import { containsSecretMaterial } from './dynamicAiGuard.ts';
const { evaluateSafety, isHardBlocked, MIN_AUTO_CONFIDENCE } = mod_48;
const { collectDynamicEvidence } = mod_49;
const { investigate, extractSignatures } = mod_50;
const { selectProbes } = mod_51;
const DEFAULT_MAX_ATTEMPTS = 3;
const MIN_ADAPTIVE_CONFIDENCE = 0.62;
const MAX_ADAPTIVE_PROBES = 2;
const noop = () => {};

function emitStep(emit: any, message: any) {
  if (emit) emit({ type: 'step', message });
}

function appendText(base: any, extra: any) {
  return [base, extra].filter(Boolean).join('\n').slice(0, 4000);
}

function uniqueEvidence(items: any) {
  const seen = new Set();
  return (items || []).filter((item: any) => {
    if (!item || typeof item !== 'object') return false;
    const key = JSON.stringify([item.command, item.stdout, item.stderr, item.exit_code]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 16);
}

function normalizeEntries(entries: any) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    const raw: any = entry || {};
    const exitCode = raw.exitCode !== undefined ? raw.exitCode : raw.exit_code;
    const exitOk = exitCode === undefined || exitCode === null || Number(exitCode) === 0;
    const reportedOk = raw.success === undefined || raw.success === null
      || raw.success === true || raw.success === 'true';
    return { ...raw, success: reportedOk && exitOk };
  });
}

function failedEntryLines(entries: any) {
  return (entries || [])
    .filter((entry: any) => entry && !entry.success)
    .map((entry: any) => [entry.command, entry.stderr, entry.stdout, entry.note].filter(Boolean).join(' '))
    .filter(Boolean);
}

function hasExecutableFix(diagnosis: any) {
  return (diagnosis && diagnosis.remediation_plan || []).some((step: any) => step && step.command && String(step.command).trim());
}

function manualNote(diagnosis: any) {
  const plan = (diagnosis && diagnosis.remediation_plan) || [];
  return plan.map((step: any) => step && step.description).filter(Boolean).join('; ')
    || 'No automated fix is known for this failure';
}

/**
 * Records an outcome only when there is something real to credit: either a
 * matched knowledge entry or a verified fix payload. Best-effort by design.
 */
async function recordOutcome(diagnosis: any, success: any, details: any = {}, tenantId: any = null) {
  const matchedId = diagnosis && diagnosis.matched_id ? diagnosis.matched_id : null;
  const verifiedCase = details.verifiedCase || null;
  const scope = (diagnosis && diagnosis.experienceScope) || {};
  const tenant = tenantId || scope.tenantId || null;
  // Experience memory learns from failures too, keyed by the error the fix
  // was meant to solve. Recorded independently of the coarse outcome below.
  await recordExperience(diagnosis, success, details, tenant);
  if (!matchedId && !verifiedCase) return false;
  return aiClient.reportOutcome({
    matchedId,
    success: Boolean(success),
    case: verifiedCase,
    tenantId: tenant,
  });
}

function attemptedCommands(diagnosis: any, details: any = {}) {
  // A targeted fix touches different files/lines on every VM. Its identity
  // for learning is the reviewed template, so "proven" can accumulate.
  if (diagnosis && diagnosis.targeted && Array.isArray(diagnosis.targeted.templates)) {
    return diagnosis.targeted.templates;
  }
  const fromCase = details.verifiedCase && Array.isArray(details.verifiedCase.commands)
    ? details.verifiedCase.commands : [];
  if (fromCase.length) return fromCase;
  const fromEntries = (details.entries || [])
    .map((entry: any) => entry && entry.command)
    .filter((command: any) => typeof command === 'string' && command.trim());
  if (fromEntries.length) return fromEntries;
  return (diagnosis && diagnosis.remediation_plan || [])
    .map((step: any) => step && step.command)
    .filter((command: any) => typeof command === 'string' && command.trim());
}

async function recordExperience(diagnosis: any, success: any, details: any = {}, tenantId: any = null) {
  if (!diagnosis || !diagnosis.experience || typeof aiClient.reportExperience !== 'function') return false;
  const scope = diagnosis.experienceScope || {};
  try {
    return await aiClient.reportExperience({
      experience: diagnosis.experience,
      matchedId: diagnosis.matched_id || null,
      commands: attemptedCommands(diagnosis, details),
      success: Boolean(success),
      host: scope.host || null,
      humanApproved: Boolean(details.humanApproved || diagnosis.approvedByHuman),
      tenantId,
    });
  } catch (err) {
    return false; // learning is best-effort; never break a running repair
  }
}

/** Stable, non-reversible host id so "verified on N hosts" counts machines, not projects. */
function hostFingerprint(project: any, vmName: any) {
  const vm = (project && project.vms || []).find((v: any) => v.name === vmName);
  const raw = (vm && vm.ip) || `${(project && (project._id || project.id || project.name)) || ''}:${vmName || ''}`;
  return crypto.createHash('sha256').update(String(raw)).digest('hex').slice(0, 16);
}

// The per-VM host drawer shows "what failed and which command fixed it". This
// is a compact ring buffer, not an audit log: no stdout, no credentials, and a
// hard cap on both entries and string lengths so a large fleet stays cheap.
const MAX_VM_REPAIR_HISTORY = 5;
const MAX_HISTORY_COMMAND_LENGTH = 240;
const MAX_HISTORY_TEXT_LENGTH = 200;

const clipHistory = (value: any, limit = MAX_HISTORY_TEXT_LENGTH) => String(value === undefined || value === null ? '' : value).slice(0, limit);

function caseContext(project: any, vmName: any, stage: any, issue: any = {}, currentState: any, desiredState: any) {
  const vm = (project && project.vms || []).find((v: any) => v.name === vmName);
  const discovered = currentState || (project && project.discovery && project.discovery[vmName]) || {};
  const desired = desiredState || (project && project.desiredState) || {};
  return {
    os: (vm && vm.os) || discovered.os || 'linux',
    distro: clipHistory(discovered.distro || discovered.os_release || desired.distro || (vm && vm.os), 80),
    cni: clipHistory(desired.cni || discovered.cni, 60),
    method: clipHistory(desired.provisioningMethod || desired.method || issue.method, 60),
    stage: clipHistory(stage || issue.stage, 60),
    software: clipHistory(issue.software || issue.softwareName || desired.software, 80),
  };
}

function verifiedCommands(entries: any) {
  return (entries || [])
    .filter((entry: any) => {
      if (!entry || !entry.command) return false;
      const raw: any = entry;
      const reportedOk = raw.success === undefined || raw.success === null
        || raw.success === true || raw.success === 'true';
      const code = raw.exitCode !== undefined ? raw.exitCode : raw.exit_code;
      const exitOk = code === undefined || code === null || Number(code) === 0;
      // Verified learning never stores credential-like material, even when the
      // original command ran successfully.
      return reportedOk && exitOk && !containsSecretMaterial(String(raw.command));
    })
    .map((entry: any) => ({
      command: clipHistory(entry.command, MAX_HISTORY_COMMAND_LENGTH),
      exitCode: Number.isFinite(Number(entry.exitCode ?? entry.exit_code)) ? Number(entry.exitCode ?? entry.exit_code) : 0,
    }))
    .slice(0, 4);
}

/**
 * Builds the sanitized payload promoted into the AI service's local case
 * library. It contains no stdout, credentials, or full command output.
 */
function isGenericCaseSignature(signature: any) {
  // Empty signatures are left to the AI service, which already refuses them.
  const text = String(signature || '').trim();
  return Boolean(text) && (/installation fix$/i.test(text) || /^install-[\w.-]+$/i.test(text));
}

function buildVerifiedCase(project: any, vmName: any, {
  issue = {}, investigation = {}, diagnosis = {}, entries = [], stage = 'repair',
  currentState, desiredState,
}: any = {}) {
  const commands = verifiedCommands(entries);
  if (!commands.length) return null;
  const signature = investigation.fingerprint
    || (investigation.signatures || [])[0]
    || issue.output
    || issue.description
    || issue.key;
  // A case is only useful when keyed by the observed error. Generic labels
  // ("Apache Tomcat installation fix", "install-tomcat") match every failure of
  // that software and made the AI replay an unrelated fix, so do not learn one.
  if (isGenericCaseSignature(signature)) return null;
  return {
    signature: clipHistory(signature, MAX_HISTORY_TEXT_LENGTH),
    failure: clipHistory((investigation.signatures || [])[0] || issue.label || issue.description || issue.key),
    rootCause: clipHistory(diagnosis.root_cause),
    matched_id: diagnosis.matched_id || null,
    riskLevel: ['low', 'medium', 'high'].includes(diagnosis.risk_level) ? diagnosis.risk_level : 'medium',
    context: caseContext(project, vmName, stage, issue, currentState, desiredState),
    commands: commands.map((item: any) => item.command),
  };
}

/**
 * Persists only fixes that were VERIFIED by the caller (re-run check, install
 * success, etc.). Call this after verification succeeds, never just because a
 * command exited 0.
 */
function rememberVerifiedFix(project: any, vmName: any, {
  issue = {}, investigation = {}, diagnosis = {}, entries = [], stage = 'repair', verification,
}: any = {}) {
  const vm = (project && project.vms || []).find((v: any) => v.name === vmName);
  if (!vm) return false;

  const commands = verifiedCommands(entries);
  if (!commands.length) return false;

  const signature = (investigation.signatures || [])[0] || issue.output || issue.description;
  vm.repairHistory = [
    ...(vm.repairHistory || []),
    {
      at: new Date().toISOString(),
      phase: clipHistory(stage, 80),
      issueKey: investigation.key || issue.key || null,
      label: investigation.label || issue.label || null,
      failure: clipHistory(signature),
      matchedId: diagnosis.matched_id || null,
      rootCause: clipHistory(diagnosis.root_cause),
      confidence: Number.isFinite(Number(diagnosis.confidence)) ? Number(diagnosis.confidence) : null,
      commands,
      verified: verification ? Boolean(verification.success) : true,
    },
  ].slice(-MAX_VM_REPAIR_HISTORY);
  return true;
}

/** Investigation + evidence + retrieval + safety, without executing anything. */
async function diagnoseFailure({
  project,
  vmName,
  os = 'linux',
  issue = {},
  evidence = [],
  currentState,
  desiredState,
  emit,
  stage = 'repair',
  enableAdaptiveProbes = true,
  excludeIds = [],
  failedCommands = [],
}: any): Promise<any> {
  const investigation = investigate({ ...issue, vmName, os });
  emitStep(emit, `[${stage}] Investigating failure${investigation.key ? ` as ${investigation.key}` : ''}${investigation.signatures.length ? `: ${investigation.signatures.slice(0, 2).join(' | ')}` : ''}`);

  let dynamicEvidence = [];
  if (investigation.evidenceCommands.length) {
    const vm = (project.vms || []).find((v: any) => v.name === vmName);
    dynamicEvidence = await collectDynamicEvidence({
      project,
      vmName,
      os: (vm && vm.os) || os,
      commands: investigation.evidenceCommands,
    });
  }
  let allEvidence = uniqueEvidence([
    ...(evidence || []),
    ...dynamicEvidence,
  ]);
  const context = caseContext(project, vmName, stage, issue, currentState, desiredState);
  const aiIssue = {
    ...issue,
    key: investigation.key || issue.key,
    label: investigation.label || issue.label,
    description: appendText(issue.description, investigation.signatures.slice(0, 4).join('\n')),
  };

  const askAI = (items: any) => aiClient.diagnose({
    vmName,
    os,
    currentState: currentState || (project.discovery && project.discovery[vmName]) || {},
    desiredState: desiredState || project.desiredState || {},
    issue: aiIssue,
    evidence: items,
    signatures: investigation.signatures,
    suggestedIssueKey: investigation.key,
    context,
    stage,
    tenantId: project && project.tenantId,
    experienceSignature: (investigation.signatures || [])[0] || null,
    excludeIds,
    failedCommands,
  });

  const emitReasoning = (value: any) => {
    const trace = value && value.reasoning && value.reasoning.trace;
    if (trace) emitStep(emit, `[${stage}] High-level reasoning: ${trace}`);
  };

  let diagnosis;
  try {
    diagnosis = await askAI(allEvidence);
    emitReasoning(diagnosis);

    // One bounded adaptive round: a weak first diagnosis means the initial
    // playbook evidence was not decisive. Choose only read-only probes that
    // fit the failure, collect them, then retrieve again with the richer
    // evidence. This stays inside the same harness; no fix is attempted yet.
    const weak = diagnosis.abstained
      || Number(diagnosis.confidence || 0) < MIN_ADAPTIVE_CONFIDENCE
      || Boolean(diagnosis.reasoning && diagnosis.reasoning.needs_more_evidence);
    if (weak && enableAdaptiveProbes !== false) {
      // Dynamic investigation: the local SLM may write its own read-only probes
      // from the evidence we already have. Its output is re-validated in the
      // AI client; if it is absent or unsafe we fall back to the fixed catalog.
      let probes: any[] = [];
      if (typeof aiClient.suggestProbes === 'function') {
        try {
          // eslint-disable-next-line no-await-in-loop
          probes = await aiClient.suggestProbes({
            vmName,
            os,
            issue: aiIssue,
            evidence: allEvidence,
            signatures: investigation.signatures,
            suggestedIssueKey: investigation.key,
            context,
            stage,
            tenantId: project && project.tenantId,
          }) || [];
        } catch (err) {
          emitStep(emit, `[${stage}] Dynamic probes unavailable, using the catalog: ${err.message}`);
        }
      }
      if (!probes.length) {
        probes = selectProbes({
          investigation,
          issue: aiIssue,
          context,
          evidence: allEvidence,
          limit: MAX_ADAPTIVE_PROBES,
        });
      }
      probes = probes.slice(0, MAX_ADAPTIVE_PROBES);
      if (probes.length) {
        emitStep(emit, `[${stage}] Adaptive evidence probes: ${probes.join(' | ')}`);
        try {
          // eslint-disable-next-line no-await-in-loop
          const probed = await collectDynamicEvidence({
            project,
            vmName,
            os: context.os,
            commands: probes,
          });
          allEvidence = uniqueEvidence([...allEvidence, ...probed]);
          // Keep the first diagnosis until the refined one has succeeded. A
          // probe is an enhancement and must never erase a usable diagnosis.
          const refined = await askAI(allEvidence);
          diagnosis = refined;
          emitReasoning(diagnosis);
          emitStep(emit, `[${stage}] Refined diagnosis after ${probes.length} probe(s): ${diagnosis.matched_id || 'no match'} (confidence ${Number(diagnosis.confidence || 0).toFixed(2)})`);
        } catch (probeErr) {
          emitStep(emit, `[${stage}] Adaptive probe round could not refine diagnosis; keeping initial diagnosis: ${probeErr.message}`);
        }
      }
    }
  } catch (err) {
    emitStep(emit, `[${stage}] KubeForge AI was unavailable: ${err.message}`);
    return {
      status: 'ai_unavailable',
      evidence: allEvidence,
      investigation,
      diagnosis: {
        root_cause: 'KubeForge AI service unreachable',
        explanation: err.message,
        remediation_plan: [],
        confidence: 0,
        risk_level: 'high',
        matched_knowledge: [],
        matched_ids: [],
        matched_id: null,
        safety: 'RISKY',
        safetyReason: 'KubeForge AI call failed — needs manual review',
      },
    };
  }

  const safety = evaluateSafety(diagnosis);
  const hardBlocked = isHardBlocked(diagnosis);
  const enriched = {
    ...diagnosis,
    safety: safety.classification,
    safetyReason: safety.reason,
    hardBlocked,
    investigation,
    issue,
    experienceScope: { host: hostFingerprint(project, vmName), tenantId: (project && project.tenantId) || null },
  };
  const track = diagnosis.experience && diagnosis.experience.track_record;
  if (track) {
    emitStep(emit, `[${stage}] Experience for this error: ${track.successes} verified success(es) on ${track.hosts} host(s), ${track.failures} failure(s)${diagnosis.proven ? ' — proven fix' : ''}`);
  }
  emitStep(emit, `[${stage}] Diagnosis: ${diagnosis.root_cause} (pattern ${diagnosis.matched_id || 'none'}, confidence ${Number(diagnosis.confidence || 0).toFixed(2)}, ${safety.classification})`);
  return { status: 'diagnosed', evidence: allEvidence, investigation, diagnosis: enriched };
}

/**
 * Diagnoses one failure and, when allowed, applies its fix. The caller keeps
 * control of verification and outcome reporting (see runRepairLoop for the
 * fully automated version).
 */
async function prepareFix(options: any): Promise<any> {
  const emit = options.emit || noop;
  const stage = options.stage || 'repair';
  const diagnosed = await diagnoseFailure(options);
  if (diagnosed.status === 'ai_unavailable') return diagnosed;
  // `let`: an investigated procedure replaces the plan with the commands
  // rendered for this VM (see the targeted-fix block below).
  let { diagnosis } = diagnosed;
  if (options.unconfirmedReason && !targetedFix.hasInvestigation(diagnosis)) {
    return {
      ...diagnosed,
      status: 'manual_action',
      reason: `${options.unconfirmedReason}. KubeForge will not switch to an uninvestigated fix (${diagnosis.matched_id || 'unknown'}) on its own.`,
    };
  }

  if (!hasExecutableFix(diagnosis)) {
    // KubeForge AI deliberately returns no command for manual-review patterns.
    // Resolve a fixed KubeForge playbook instead of asking the browser to run
    // anything. Read-only inspection is collected here, automatically.
    const context = caseContext(options.project, options.vmName, stage, options.issue, options.currentState, options.desiredState);
    const playbook = manualPlaybooks.resolve(diagnosis, { context, os: context.os || options.os || 'linux' });
    let evidence = diagnosed.evidence;
    if (playbook.inspection?.length) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const inspected = await collectDynamicEvidence({
          project: options.project,
          vmName: options.vmName,
          os: context.os || options.os || 'linux',
          commands: playbook.inspection,
        });
        evidence = uniqueEvidence([...evidence, ...inspected]);
      } catch (err) {
        emitStep(emit, `[${stage}] KubeForge inspection could not run: ${err.message}`);
      }
    }

    const prompt = playbook.skipPrompt ? null : {
      id: playbook.id || null,
      title: playbook.title,
      reason: playbook.reason,
      matchedId: diagnosis.matched_id || null,
      inspection: playbook.inspection || [],
      inspectionEvidence: (playbook.inspection?.length ? evidence.slice(-playbook.inspection.length) : []).map((item: any) => ({
        command: item.command || 'inspection',
        exitCode: item.exit_code,
      })),
      commands: (playbook.steps || []).map((s: any) => s.command),
      external: Boolean(playbook.external),
      destructive: Boolean(playbook.destructive),
      at: new Date().toISOString(),
    };
    const base = {
      ...diagnosed,
      evidence,
      playbook,
      manualPrompt: playbook.terminal ? null : prompt,
    };

    if (playbook.terminal) {
      return { ...base, status: 'terminal', reason: playbook.reason };
    }

    if (playbook.steps?.length) {
      const steps = playbook.steps.map((s: any) => ({
        action: s.action,
        description: s.description,
        command: s.command,
        rollback: s.rollback || null,
        destructive: s.destructive === true,
      }));
      const enrichedDiagnosis = {
        ...diagnosis,
        remediation_plan: [...(diagnosis.remediation_plan || []), ...steps],
        safety: playbook.destructive ? 'RISKY' : diagnosis.safety,
        safetyReason: playbook.destructive
          ? 'Destructive KubeForge playbook — one explicit approval is required'
          : 'Deterministic KubeForge playbook',
        playbookId: playbook.id || null,
      };
      const commands = steps.map((s: any) => s.command);
      // Re-check the combined diagnosis after appending playbook steps. A
      // deterministic-looking playbook must never append a hard-blocked step
      // that escapes the safety gate.
      const hardBlocked = diagnosed.hardBlocked || isHardBlocked(enrichedDiagnosis);
      enrichedDiagnosis.hardBlocked = hardBlocked;
      const auto = !playbook.destructive
        && !hardBlocked
        && Number(diagnosis.confidence || 0) >= MIN_AUTO_CONFIDENCE;
      if (!auto || !options.applyFix) {
        emitStep(emit, `[${stage}] Deterministic KubeForge playbook ${playbook.id || ''} is waiting for approval: ${commands.join(' | ').slice(0, 400)}`);
        return {
          ...base,
          diagnosis: enrichedDiagnosis,
          status: 'awaiting_approval',
          reason: playbook.reason,
          commands,
        };
      }
      emitStep(emit, `[${stage}] Applying deterministic KubeForge playbook: ${commands.join(' | ').slice(0, 400)}`);
      let entries = [];
      try {
        entries = normalizeEntries(await options.applyFix(enrichedDiagnosis, diagnosed.investigation));
      } catch (err) {
        entries = [{
          vmName: options.vmName,
          issueKey: diagnosed.investigation.key || diagnosis.matched_id || null,
          command: null,
          stdout: '',
          stderr: err.message,
          exitCode: null,
          success: false,
          note: `Playbook could not be executed: ${err.message}`,
        }];
      }
      const ok = entries.length > 0 && entries.every((entry) => entry.success);
      return {
        ...base,
        diagnosis: enrichedDiagnosis,
        status: ok ? 'applied' : 'fix_failed',
        entries,
        reason: ok ? null : (failedEntryLines(entries).slice(0, 2).join(' | ') || 'The KubeForge playbook failed'),
      };
    }

    return { ...base, status: 'manual_action', reason: playbook.reason };
  }

  // Investigate -> targeted fix: a procedure entry first locates the problem
  // on THIS VM (read-only), then its steps are rendered for exactly what was
  // found. If the investigation finds nothing, the hypothesis is not
  // confirmed and nothing runs; the repair never switches to a guess.
  let investigationEvidence: any[] = [];
  if (targetedFix.hasInvestigation(diagnosis) || targetedFix.hasTemplates(diagnosis)) {
    const os = (diagnosis.os === 'windows' || options.os === 'windows') ? 'windows' : 'linux';
    let found: any = { confirmed: true, facts: {}, evidence: [], missing: [], rejected: [], summary: '' };
    try {
      found = await targetedFix.investigate({ project: options.project, vmName: options.vmName, os, diagnosis });
    } catch (err) {
      found = { ...found, confirmed: false, missing: [`investigation could not run: ${err.message}`] };
    }
    investigationEvidence = found.evidence || [];
    emitStep(emit, `[${stage}] Investigation for ${diagnosis.matched_id}: ${found.summary || 'no probes'}`);
    if (found.rejected.length) {
      emitStep(emit, `[${stage}] Ignored target(s) outside the allowed paths: ${found.rejected.join(', ')}`);
    }
    if (!found.confirmed) {
      return {
        ...diagnosed,
        evidence: uniqueEvidence([...diagnosed.evidence, ...investigationEvidence]),
        status: 'not_confirmed',
        reason: `Investigation did not confirm "${diagnosis.root_cause}": ${found.missing.join('; ')} — no command was run`,
        investigationFacts: found.facts,
      };
    }
    const templates = (diagnosis.remediation_plan || [])
      .map((step: any) => step && step.command).filter(Boolean);
    const steps = targetedFix.renderPlan(diagnosis, found.facts, { stamp: new Date().toISOString().replace(/\D/g, '').slice(0, 14), os });
    diagnosis = {
      ...diagnosis,
      remediation_plan: steps,
      targeted: { templates, facts: found.facts, summary: found.summary },
    };
    const safety = evaluateSafety(diagnosis);
    diagnosis.safety = safety.classification;
    diagnosis.safetyReason = safety.reason;
    diagnosis.hardBlocked = isHardBlocked(diagnosis);
    emitStep(emit, `[${stage}] Targeted plan for this VM: ${steps.map((step: any) => step.command).join(' | ').slice(0, 800)}`);
  }

  const commands = (diagnosis.remediation_plan || [])
    .map((step: any) => step && step.command)
    .filter((command: any) => typeof command === 'string' && command.trim());

  // Destructive actions are never auto-applied, even when a project opts into
  // automatic high-risk fixes. The approval card still shows the exact command.
  const hardBlocked = (diagnosis.targeted ? diagnosis.hardBlocked : diagnosed.hardBlocked) || isHardBlocked(diagnosis);
  const resolved = {
    ...diagnosed,
    diagnosis,
    evidence: uniqueEvidence([...(diagnosed.evidence || []), ...investigationEvidence]),
  };
  if (hardBlocked || (diagnosis.safety !== 'SAFE' && !options.autoApproveRisky)) {
    return {
      ...resolved,
      status: 'awaiting_approval',
      reason: hardBlocked
        ? 'Destructive actions always require approval, even in fully automatic projects'
        : diagnosis.safetyReason,
      commands,
    };
  }

  if (commands.length) emitStep(emit, `[${stage}] Applying: ${commands.join(' | ').slice(0, 800)}`);
  let entries = [];
  try {
    entries = normalizeEntries(await options.applyFix(diagnosis, diagnosed.investigation));
  } catch (err) {
    entries = [{
      vmName: options.vmName,
      issueKey: diagnosed.investigation.key || diagnosis.matched_id || null,
      command: null,
      stdout: '',
      stderr: err.message,
      exitCode: null,
      success: false,
      note: `Fix could not be executed: ${err.message}`,
    }];
  }

  const ok = entries.length > 0 && entries.every((entry) => entry.success);
  if (!ok) {
    return {
      ...resolved,
      status: 'fix_failed',
      entries,
      reason: failedEntryLines(entries).slice(0, 2).join(' | ') || 'The fix command failed',
    };
  }
  // Exit code 0 is not success: the entry's own success criteria decide.
  const checked = await verifySuccessCriteria(options, diagnosis, emit, stage);
  if (!checked.ok) {
    return {
      ...resolved,
      status: 'fix_failed',
      entries: [...entries, ...checked.entries],
      reason: `Success criteria not met: ${checked.failed.join('; ')}`,
    };
  }
  return { ...resolved, status: 'applied', entries };
}

async function verifySuccessCriteria(options: any, diagnosis: any, emit: any, stage: string) {
  if (!Array.isArray(diagnosis && diagnosis.verify) || !diagnosis.verify.length) return { ok: true, failed: [], entries: [] };
  const os = (diagnosis.os === 'windows' || options.os === 'windows') ? 'windows' : 'linux';
  let result: any;
  try {
    result = await targetedFix.verify({ project: options.project, vmName: options.vmName, os, diagnosis });
  } catch (err) {
    result = { ok: false, results: [{ description: `verification could not run: ${err.message}`, ok: false, item: {} }] };
  }
  for (const check of result.results) emitStep(emit, `[${stage}] Check ${check.ok ? 'passed' : 'FAILED'}: ${check.description}`);
  const failed = result.results.filter((check: any) => !check.ok);
  return {
    ok: result.ok,
    failed: failed.map((check: any) => check.description),
    entries: failed.map((check: any) => ({
      vmName: options.vmName,
      command: check.command || null,
      stdout: (check.item && check.item.stdout) || '',
      stderr: (check.item && check.item.stderr) || '',
      exitCode: check.item ? check.item.exit_code : null,
      success: false,
      note: `Success criterion failed: ${check.description}`,
      stage: 'verification',
    })),
  };
}

function nextFailure(current: any, verification: any, prepared: any) {
  const output = appendText(
    verification && verification.message,
    verification && verification.failure && verification.failure.output,
  ) || failedEntryLines(prepared.entries).join('\n');
  const signatures = extractSignatures(output);
  return {
    ...current,
    description: appendText(
      current.description,
      `Retry after fix produced: ${signatures.slice(0, 4).join(' | ') || output || 'no new detail'}`,
    ),
    output,
  };
}

/**
 * Full automated loop used when a workflow has no other reason to keep its own
 * retry state (Kubernetes provisioning, Kerberos DC). `verify` must resolve to
 * { success: boolean } and may return `terminal: true` for a deliberate pause
 * such as "domain controller is rebooting".
 */
const MAX_TRANSPORT_RETRIES = Math.max(0, Number(process.env.REPAIR_TRANSPORT_RETRIES ?? 3));
const TRANSPORT_RETRY_MS = Math.max(0, Number(process.env.REPAIR_TRANSPORT_RETRY_MS ?? 10000));
const TRANSPORT_ERROR = /timed out while waiting for handshake|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|connection lost before handshake|socket hang up|keepalive timeout|not connected/i;

/** The failure text when a fix failed only because the host could not be reached; '' otherwise. */
function transportFailure(prepared: any): string {
  const entries = (prepared && prepared.entries) || [];
  const failed = entries.filter((entry: any) => entry && entry.success === false);
  if (!failed.length) return TRANSPORT_ERROR.test(String((prepared && prepared.reason) || '')) ? String(prepared.reason).slice(0, 120) : '';
  const texts = failed.map((entry: any) => `${entry.stderr || ''} ${entry.note || ''}`);
  return texts.every((text: string) => TRANSPORT_ERROR.test(text)) ? texts[0].trim().slice(0, 120) : '';
}

async function runRepairLoop(options: any) {
  const maxAttempts = Number.isFinite(options.maxAttempts) && options.maxAttempts > 0
    ? options.maxAttempts : DEFAULT_MAX_ATTEMPTS;
  let currentFailure = { ...(options.issue || {}) };
  let evidence = options.evidence || [];
  let previousFingerprint = null;
  // Learning within a run: a fix that failed is not offered again; the AI
  // moves to its next hypothesis instead of repeating the same mistake.
  const excludeIds: string[] = [...(options.excludeIds || [])];
  const failedCommands: string[] = [...(options.failedCommands || [])];
  const unconfirmed: string[] = [];
  let transportRetries = 0;
  const rememberFailure = (prepared: any) => {
    const id = prepared && prepared.diagnosis && prepared.diagnosis.matched_id;
    if (id && !excludeIds.includes(id)) excludeIds.push(id);
    for (const command of attemptedCommands(prepared && prepared.diagnosis, { entries: prepared && prepared.entries })) {
      if (!failedCommands.includes(command)) failedCommands.push(command);
    }
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const prepared = await prepareFix({
      ...options, issue: currentFailure, evidence, emit: options.emit || noop, excludeIds, failedCommands,
      // Once an investigated cause was ruled out, only another investigated
      // cause may run: never a blind fix picked by elimination.
      unconfirmedReason: unconfirmed.length ? unconfirmed[unconfirmed.length - 1] : null,
    });

    if (prepared.status === 'not_confirmed') {
      // The investigated hypothesis was wrong for this VM. Record it, keep the
      // findings as evidence, and let the next attempt consider only another
      // INVESTIGATED hypothesis: never an unverified fix chosen by elimination.
      emitStep(options.emit, `[${options.stage || 'repair'}] ${prepared.reason}`);
      rememberFailure({ diagnosis: prepared.diagnosis, entries: [] });
      evidence = uniqueEvidence([...evidence, ...(prepared.evidence || [])]);
      unconfirmed.push(prepared.reason);
      // eslint-disable-next-line no-continue
      continue;
    }

    if (['ai_unavailable', 'manual_action', 'awaiting_approval', 'terminal'].includes(prepared.status)) {
      return { ...prepared, attempt };
    }

    if (prepared.status === 'fix_failed' && transportFailure(prepared) && transportRetries < MAX_TRANSPORT_RETRIES) {
      // The host could not be reached, so the fix never ran: that says nothing
      // about whether it is right. Do not record it as failed or exclude it;
      // wait and offer the same fix again (2026-12-12: one SSH handshake
      // timeout made the AI drop the correct br_netfilter fix).
      transportRetries += 1;
      emitStep(options.emit, `[${options.stage || 'repair'}] ${options.vmName} was unreachable while applying the fix (${transportFailure(prepared)}); retrying the same fix (${transportRetries}/${MAX_TRANSPORT_RETRIES})`);
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, TRANSPORT_RETRY_MS * transportRetries));
      attempt -= 1; // eslint-disable-line no-param-reassign
      // eslint-disable-next-line no-continue
      continue;
    }

    if (prepared.status === 'fix_failed' && transportFailure(prepared)) {
      // Still unreachable after every retry. Stop here WITHOUT recording the
      // fix as failed: a network error is not evidence against the fix, and
      // recording it taught the AI to skip the correct br_netfilter fix
      // on every later run (2026-12-12).
      return {
        ...prepared,
        status: 'failed',
        attempt,
        reason: `${options.vmName} is unreachable over SSH (${transportFailure(prepared)}); the fix did not run. Check the VM/network and run setup again.`,
      };
    }

    if (prepared.status === 'fix_failed') {
      // eslint-disable-next-line no-await-in-loop
      await recordOutcome(prepared.diagnosis, false, { entries: prepared.entries }, options.project && options.project.tenantId);
      rememberFailure(prepared);
      // The failed fix's own output is the strongest signal that the next
      // attempt would repeat the same mistake. An investigation fingerprint
      // from the original failure would be too coarse here.
      const fingerprint = failedEntryLines(prepared.entries).join('|')
        || prepared.investigation.fingerprint
        || prepared.reason;
      if (fingerprint && fingerprint === previousFingerprint) {
        return {
          ...prepared,
          status: 'failed',
          attempt,
          reason: 'The fix failed with the exact same error twice; retrying it again would not help',
        };
      }
      previousFingerprint = fingerprint;
      currentFailure = nextFailure(currentFailure, { message: prepared.reason }, prepared);
      evidence = uniqueEvidence([...evidence, ...(prepared.entries || []).map((entry: any) => ({
        command: entry.command || 'fix command',
        stdout: entry.stdout || '',
        stderr: entry.stderr || '',
        exit_code: entry.exitCode,
      }))]);
      // eslint-disable-next-line no-continue
      continue;
    }

    let verification;
    try {
      // eslint-disable-next-line no-await-in-loop
      verification = await (options.verify || (async () => ({ success: true })))({
        attempt,
        diagnosis: prepared.diagnosis,
        entries: prepared.entries,
      });
    } catch (err) {
      verification = { success: false, message: err.message };
    }

    if (verification && verification.terminal) {
      return { ...prepared, status: 'terminal', attempt, message: verification.message };
    }

    const success = Boolean(verification && verification.success);
    const fixDetails = {
      issue: currentFailure,
      investigation: prepared.investigation,
      diagnosis: prepared.diagnosis,
      entries: prepared.entries,
      stage: options.stage,
      verification,
    };
    const verifiedCase = success
      ? buildVerifiedCase(options.project, options.vmName, fixDetails) : null;
    // eslint-disable-next-line no-await-in-loop
    await recordOutcome(prepared.diagnosis, success, { verifiedCase }, options.project && options.project.tenantId);
    if (success) {
      rememberVerifiedFix(options.project, options.vmName, fixDetails);
      return { ...prepared, status: 'success', attempt, verification };
    }

    rememberFailure(prepared);
    currentFailure = nextFailure(currentFailure, verification || {}, prepared);
    evidence = uniqueEvidence([
      ...evidence,
      ...((verification && verification.evidence) || []),
    ]);
  }

  if (unconfirmed.length) {
    return {
      status: 'manual_action',
      attempt: maxAttempts,
      reason: `No investigated cause was confirmed on this VM: ${unconfirmed.join(' | ')}`.slice(0, 1500),
      diagnosis: null,
      evidence,
    };
  }
  return {
    status: 'failed',
    attempt: maxAttempts,
    reason: `KubeForge AI could not verify a fix after ${maxAttempts} attempts`,
    diagnosis: null,
  };
}

export default {
  transportFailure,
  diagnoseFailure,
  prepareFix,
  runRepairLoop,
  recordOutcome,
  recordExperience,
  hostFingerprint,
  rememberVerifiedFix,
  buildVerifiedCase,
  MAX_VM_REPAIR_HISTORY,
  hasExecutableFix,
  manualNote,
  DEFAULT_MAX_ATTEMPTS,
};

export { diagnoseFailure };
export { prepareFix };
export { runRepairLoop };
export { recordOutcome };
export { recordExperience };
export { hostFingerprint };
export { rememberVerifiedFix };
export { buildVerifiedCase };
export { MAX_VM_REPAIR_HISTORY };
export { hasExecutableFix };
export { manualNote };
export { DEFAULT_MAX_ATTEMPTS };
