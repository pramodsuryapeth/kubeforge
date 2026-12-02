/**
 * Final gate before anything from KubeForge AI is allowed to execute.
 *
 * A fix is auto-applied only when all of these hold:
 *   - the plan has a real command (manual-review notes are never executable);
 *   - the AI matched a known knowledge entry with calibrated confidence;
 *   - the entry is low or medium risk and contains no hard-blocked action;
 *   - no command matches a destructive shell/PowerShell pattern.
 *
 * High-risk fixes always wait for a human, who is shown the exact command.
 *
 * Everything else waits for a human. This keeps model output advisory rather
 * than authoritative.
 */
const { isAllowlistedDynamicCommand, containsSecretMaterial } = require('./dynamicAiGuard');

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
function isHardBlocked(diagnosis) {
  const os = (diagnosis && diagnosis.os) === 'windows' ? 'windows' : 'linux';
  const plan = Array.isArray(diagnosis && diagnosis.remediation_plan) ? diagnosis.remediation_plan : [];
  if (plan.some((step) => step && step.destructive === true)) return true;
  if (plan.some((step) => step && ALWAYS_RISKY_ACTIONS.has(step.action))) return true;
  if (plan.some((step) => step && step.dynamic === true && (
    !isAllowlistedDynamicCommand(step.command, os) || containsSecretMaterial(step.command)
  ))) return true;
  return plan.some((step) => (
    step
    && typeof step.command === 'string'
    && step.command.trim()
    && DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(step.command))
  ));
}

function evaluateSafety(diagnosis) {
  const plan = Array.isArray(diagnosis && diagnosis.remediation_plan) ? diagnosis.remediation_plan : [];
  const executable = plan.filter((step) => step && typeof step.command === 'string' && step.command.trim());

  if (executable.length === 0) {
    return { classification: 'RISKY', reason: 'No executable command was supplied — manual action is required' };
  }

  const hasHardRiskyAction = plan.some((step) => step && (
    step.destructive === true || ALWAYS_RISKY_ACTIONS.has(step.action)
  ));
  if (hasHardRiskyAction) {
    return { classification: 'RISKY', reason: 'Plan includes a destructive/irreversible action' };
  }

  const destructiveCommand = executable.find((step) => (
    DESTRUCTIVE_COMMAND_PATTERNS.some((pattern) => pattern.test(step.command))
  ));
  if (destructiveCommand) {
    return { classification: 'RISKY', reason: `Command matches a destructive pattern: ${destructiveCommand.command.slice(0, 160)}` };
  }

  // SLM-written commands are untrusted. Only a known-reversible command may be
  // auto-applied; anything else waits for a human even with autoApproveRisky.
  const dynamicStep = executable.find((step) => step.dynamic === true);
  if (dynamicStep) {
    const os = (diagnosis && diagnosis.os) === 'windows' ? 'windows' : 'linux';
    if (!isAllowlistedDynamicCommand(dynamicStep.command, os)) {
      return { classification: 'RISKY', reason: `Dynamic command is not on the reversible allow-list: ${dynamicStep.command.slice(0, 160)}` };
    }
    if (containsSecretMaterial(dynamicStep.command)) {
      return { classification: 'RISKY', reason: 'Dynamic command contains credential-like material' };
    }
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

  return {
    classification: 'SAFE',
    reason: diagnosis.risk_level === 'medium'
      ? 'Medium-risk fix auto-approved by policy; command shown before execution'
      : 'Low-risk, reversible change with a confident known match',
  };
}

module.exports = {
  evaluateSafety, isHardBlocked, ALWAYS_RISKY_ACTIONS, MIN_AUTO_CONFIDENCE, DESTRUCTIVE_COMMAND_PATTERNS,
};
