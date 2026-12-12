import mod_53 from './dynamicAiGuard.ts';
const { isAllowlistedDynamicCommand, containsSecretMaterial } = mod_53;

const ALWAYS_RISKY_ACTIONS = new Set(['delete_data', 'wipe_etcd', 'reboot_host']);
const MIN_AUTO_CONFIDENCE = 0.62;

const DESTRUCTIVE_COMMAND_PATTERNS = [
  /(^|[\s;])(rm|del)\s+(-rf|\/s\s+\/q)\s+["']?\/(?:\s|$|["'])/i,
  /\bmkfs\b/i,
  /\b(shutdown|reboot|halt|poweroff|Stop-Computer|Restart-Computer)\b/i,
  /\biptables\s+-F\b/i,
  /\bchmod\s+-R\s+777\s+\//i,
  /\bdd\s+if=/i,
  /\bRemove-Item\s+.+\s+-Recurse\s+.+\\\s*$/i,
];

/** Destructive actions never qualify for auto-apply, even with an opt-in project flag. */
function isHardBlocked(diagnosis: any) {
  const os = (diagnosis && diagnosis.os) === 'windows' ? 'windows' : 'linux';
  const plan = Array.isArray(diagnosis && diagnosis.remediation_plan) ? diagnosis.remediation_plan : [];
  if (plan.some((step: any) => step && step.destructive === true)) return true;
  if (plan.some((step: any) => step && ALWAYS_RISKY_ACTIONS.has(step.action))) return true;
  if (plan.some((step: any) => step && step.dynamic === true && (
    !isAllowlistedDynamicCommand(step.command, os) || containsSecretMaterial(step.command)
  ))) return true;
  // Learned steps (human-approved, verified on several hosts) skip the dynamic
  // allow-list but must never carry credential material.
  if (plan.some((step: any) => step && step.learned === true && containsSecretMaterial(step.command))) return true;
  return plan.some((step: any) => (
    step
    && typeof step.command === 'string'
    && step.command.trim()
    && DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(step.command))
  ));
}

function evaluateSafety(diagnosis: any) {
  const plan = Array.isArray(diagnosis && diagnosis.remediation_plan) ? diagnosis.remediation_plan : [];
  const executable = plan.filter((step: any) => step && typeof step.command === 'string' && step.command.trim());

  if (executable.length === 0) {
    return { classification: 'RISKY', reason: 'No executable command was supplied — manual action is required' };
  }

  const hasHardRiskyAction = plan.some((step: any) => step && (
    step.destructive === true || ALWAYS_RISKY_ACTIONS.has(step.action)
  ));
  if (hasHardRiskyAction) {
    return { classification: 'RISKY', reason: 'Plan includes a destructive/irreversible action' };
  }

  const destructiveCommand = executable.find((step: any) => (
    DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(step.command))
  ));
  if (destructiveCommand) {
    return { classification: 'RISKY', reason: `Command matches a destructive pattern: ${destructiveCommand.command.slice(0, 160)}` };
  }

  // SLM-written commands and approved dynamic-KB commands are untrusted.
  // Only known-reversible commands may auto-apply; re-check EVERY dynamic step.
  const os = (diagnosis && diagnosis.os) === 'windows' ? 'windows' : 'linux';
  const dynamicSteps = executable.filter((step: any) => step.dynamic === true);
  for (const dynamicStep of dynamicSteps) {
    if (!isAllowlistedDynamicCommand(dynamicStep.command, os)) {
      return { classification: 'RISKY', reason: `Dynamic command is not on the reversible allow-list: ${dynamicStep.command.slice(0, 160)}` };
    }
    if (containsSecretMaterial(dynamicStep.command)) {
      return { classification: 'RISKY', reason: 'Dynamic command contains credential-like material' };
    }
  }

  if (executable.some((step: any) => step.learned === true && containsSecretMaterial(step.command))) {
    return { classification: 'RISKY', reason: 'Learned command contains credential-like material' };
  }

  const confidence = Number(diagnosis && diagnosis.confidence);
  if (!Number.isFinite(confidence) || confidence < MIN_AUTO_CONFIDENCE) {
    return { classification: 'RISKY', reason: `Diagnosis confidence ${Number.isFinite(confidence) ? confidence.toFixed(2) : 'unknown'} is below the ${MIN_AUTO_CONFIDENCE} auto-apply threshold` };
  }

  if (!diagnosis || !diagnosis.matched_id) {
    return { classification: 'RISKY', reason: 'Diagnosis is not linked to a known knowledge entry' };
  }

  // Only high risk needs a human. Medium risk is applied automatically, but the
  // exact command is emitted before execution and stored in the solution record.
  if (diagnosis.risk_level === 'high') {
    return { classification: 'RISKY', reason: 'AI reported risk_level=high' };
  }
  if (diagnosis.risk_level !== 'low' && diagnosis.risk_level !== 'medium') {
    return { classification: 'RISKY', reason: `AI reported risk_level=${diagnosis && diagnosis.risk_level}` };
  }

  if (diagnosis.proven === true) {
    return {
      classification: 'SAFE',
      reason: 'Proven fix: verified for this exact error on several hosts with no recent failure',
    };
  }

  return {
    classification: 'SAFE',
    reason: diagnosis.risk_level === 'medium'
      ? 'Medium-risk fix auto-approved by policy; command shown before execution'
      : 'Low-risk, reversible change with a confident known match',
  };
}

export default {
  evaluateSafety, isHardBlocked, ALWAYS_RISKY_ACTIONS, MIN_AUTO_CONFIDENCE, DESTRUCTIVE_COMMAND_PATTERNS,
};

export { evaluateSafety };
export { isHardBlocked };
export { ALWAYS_RISKY_ACTIONS };
export { MIN_AUTO_CONFIDENCE };
export { DESTRUCTIVE_COMMAND_PATTERNS };
