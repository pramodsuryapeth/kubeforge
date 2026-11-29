const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 10000);

const flag = (name, fallback) => String(process.env[name] ?? fallback).trim().toLowerCase() === 'true';
const DYNAMIC_INVESTIGATION_ENABLED = flag('DYNAMIC_INVESTIGATION_ENABLED', 'true');
const DYNAMIC_APPLY_ENABLED = flag('DYNAMIC_APPLY_ENABLED', 'true');

const asText = (value, limit = 2000) => String(value === undefined || value === null ? '' : value).slice(0, limit);
const { validProbeCommands } = require('./dynamicAiGuard');

function cleanEvidence(evidence) {
  if (!Array.isArray(evidence)) return [];
  return evidence.slice(0, 12).map((item) => ({
    command: asText(item && item.command, 300),
    stdout: asText(item && item.stdout, 3000),
    stderr: asText(item && item.stderr, 3000),
    exit_code: Number.isFinite(Number(item && item.exit_code)) ? Number(item.exit_code) : 0,
  }));
}

function cleanPlan(plan) {
  if (!Array.isArray(plan)) return [];
  return plan.slice(0, 10).filter((s) => s && typeof s === 'object').map((s) => ({
    action: asText(s.action, 120),
    description: asText(s.description, 500),
    command: s.command ? asText(s.command, 4000) : null,
    rollback: s.rollback ? asText(s.rollback, 4000) : null,
    dynamic: s.dynamic === true,
  }));
}

const cleanList = (value, limit = 10) => (
  Array.isArray(value) ? value.slice(0, limit).map((v) => asText(v, 200)) : []
);

function cleanReasoning(value) {
  if (!value || typeof value !== 'object') return null;
  const adjustment = Number(value.confidence_adjustment);
  return {
    mode: asText(value.mode, 40) || 'bounded-high-level',
    selected: value.selected ? asText(value.selected, 200) : null,
    hypotheses: Array.isArray(value.hypotheses) ? value.hypotheses.slice(0, 4).map((item) => ({
      id: asText(item && item.id, 200),
      title: asText(item && item.title, 200),
      score: Number.isFinite(Number(item && item.score)) ? Number(item.score) : 0,
      risk_level: ['low', 'medium', 'high'].includes(item && item.risk_level) ? item.risk_level : 'medium',
      status: asText(item && item.status, 40) || 'alternative',
      support: cleanList(item && item.support, 3),
    })) : [],
    evidence_gaps: cleanList(value.evidence_gaps, 5),
    checks: cleanList(value.checks, 6),
    trace: asText(value.trace, 1200),
    needs_more_evidence: Boolean(value.needs_more_evidence),
    confidence_adjustment: Number.isFinite(adjustment) ? Math.max(-0.15, Math.min(0.05, adjustment)) : 0,
    model_review: value.model_review && typeof value.model_review === 'object' ? {
      preferred: value.model_review.preferred ? asText(value.model_review.preferred, 200) : null,
      notes: asText(value.model_review.notes, 500),
      accepted: Boolean(value.model_review.accepted),
    } : null,
  };
}

/**
 * Sends issue metadata + fresh evidence to KubeForge AI and returns the
 * validated diagnosis shape. A timeout is enforced so a stalled model service
 * cannot hang a setup or install forever.
 */
async function diagnose({ vmName, os = 'linux', currentState, desiredState, issue, evidence, signatures = [], suggestedIssueKey = null, stage = null }) {
  const timeout = Number.isFinite(AI_TIMEOUT_MS) && AI_TIMEOUT_MS > 0 ? AI_TIMEOUT_MS : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  // Keep the canonical check key in free text as well as a dedicated field so
  // older AI service versions still get useful context during a rolling deploy.
  const issueContext = [
    issue && issue.key ? `check ${issue.key}` : '',
    issue && issue.label ? issue.label : '',
    issue && issue.description ? issue.description : '',
  ].filter(Boolean).join(' — ');

  // Context tags let retrieval separate RKE2/Canal from kubeadm/Flannel even
  // when both produce the same generic "CNI not ready" text.
  const current = currentState || {};
  const desired = desiredState || {};
  const context = {
    os: os === 'windows' ? 'windows' : 'linux',
    distro: asText(current.distro || current.os_release || desired.distro, 80),
    cni: asText(desired.cni || current.cni, 60),
    method: asText(desired.provisioningMethod || desired.method || (issue && issue.method), 60),
    stage: asText(stage || (issue && issue.stage), 60),
    software: asText((issue && issue.software) || (issue && issue.softwareName) || desired.software, 80),
  };

  try {
    const res = await fetch(`${AI_SERVICE_URL}/diagnose`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        vm_name: asText(vmName, 200),
        os: os === 'windows' ? 'windows' : 'linux',
        current_state: currentState || {},
        kubernetes_requirements: desiredState || {},
        failure_info: issueContext || 'Unknown failure',
        issue_key: issue && issue.key ? asText(issue.key, 200) : null,
        issue_label: issue && issue.label ? asText(issue.label, 200) : null,
        severity: issue && issue.severity ? asText(issue.severity, 40) : null,
        suggested_issue_key: suggestedIssueKey ? asText(suggestedIssueKey, 200) : null,
        failure_signatures: cleanList(signatures, 8),
        evidence: cleanEvidence(evidence),
        context,
        dynamic_apply: DYNAMIC_APPLY_ENABLED,
      }),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`AI service returned ${res.status}: ${text.slice(0, 500)}`);
      err.status = 502;
      throw err;
    }

    const data = await res.json();
    if (!data || typeof data !== 'object') throw new Error('AI service returned an invalid response');

    const confidence = Number(data.confidence);
    // Explicit allow-list: unknown fields from the AI service never reach the
    // repair harness, and the host OS is carried for context-bound validation.
    return {
      root_cause: asText(data.root_cause, 1000),
      explanation: asText(data.explanation, 2000),
      remediation_plan: cleanPlan(data.remediation_plan),
      matched_knowledge: cleanList(data.matched_knowledge),
      matched_ids: cleanList(data.matched_ids),
      scores: Array.isArray(data.scores) ? data.scores.slice(0, 10).map(Number).filter(Number.isFinite) : [],
      signals: cleanList(data.signals),
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
      risk_level: ['low', 'medium', 'high'].includes(data.risk_level) ? data.risk_level : 'high',
      matched_id: data.matched_id ? asText(data.matched_id, 200) : null,
      planner: asText(data.planner || 'retrieval', 40),
      planner_note: asText(data.planner_note, 300),
      abstained: Boolean(data.abstained),
      case_matches: cleanList(data.case_matches, 10),
      os: context.os,
      ...(Object.prototype.hasOwnProperty.call(data, 'reasoning') ? { reasoning: cleanReasoning(data.reasoning) } : {}),
    };
  } catch (err) {
    if (err.name === 'AbortError') {
      err.message = `KubeForge AI timed out after ${timeout}ms`;
      err.status = 504;
    } else if (!err.status) {
      err.status = 502;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the optional local SLM for read-only follow-up probes when the first
 * diagnosis is weak. Best-effort and strictly bounded: a disabled model, a
 * timeout, or an unsafe proposal falls back to the deterministic catalogue.
 */
async function suggestProbes({
  vmName, os = 'linux', issue, evidence, signatures = [],
  suggestedIssueKey = null, context = {}, stage = null,
}) {
  if (!DYNAMIC_INVESTIGATION_ENABLED) return [];
  const timeout = Number.isFinite(AI_TIMEOUT_MS) && AI_TIMEOUT_MS > 0 ? AI_TIMEOUT_MS : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${AI_SERVICE_URL}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        vm_name: asText(vmName, 200),
        os: os === 'windows' ? 'windows' : 'linux',
        failure_info: asText(
          [issue && issue.key, issue && issue.label, issue && issue.description].filter(Boolean).join(' — '),
          2000,
        ) || 'Unknown failure',
        issue_key: issue && issue.key ? asText(issue.key, 200) : null,
        issue_label: issue && issue.label ? asText(issue.label, 200) : null,
        suggested_issue_key: suggestedIssueKey ? asText(suggestedIssueKey, 200) : null,
        failure_signatures: cleanList(signatures, 8),
        evidence: cleanEvidence(evidence),
        context: {
          os: os === 'windows' ? 'windows' : 'linux',
          distro: asText(context.distro, 80),
          cni: asText(context.cni, 60),
          method: asText(context.method, 60),
          stage: asText(stage || context.stage, 60),
          software: asText(context.software, 80),
        },
      }),
    });
    if (!res.ok) return [];
    const data = await res.json();
    return validProbeCommands(data && data.commands, os === 'windows' ? 'windows' : 'linux', 2);
  } catch (err) {
    // A probe is an enhancement, never a reason to fail a repair.
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reports whether a fix actually resolved the issue. Best-effort: a feedback
 * failure must never break a workflow that is already in progress.
 */
async function reportOutcome({ matchedId, success, case: verifiedCase = null }) {
  if (!matchedId) return false; // e.g. the manual-review fallback has no entry to credit
  // Best-effort does not mean unbounded: a service that accepts the connection
  // but never answers must not leave install/Kerberos workflows hanging.
  const timeout = Number.isFinite(AI_TIMEOUT_MS) && AI_TIMEOUT_MS > 0 ? AI_TIMEOUT_MS : 10000;

  async function post(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const res = await fetch(`${AI_SERVICE_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return true;
    } catch (err) {
      const reason = err && err.name === 'AbortError'
        ? `timed out after ${timeout}ms`
        : (err && err.message) || String(err);
      // eslint-disable-next-line no-console
      console.warn(`Could not report outcome to KubeForge AI (non-fatal): ${reason}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  const recorded = await post('/feedback', {
    matched_id: asText(matchedId, 200),
    success: Boolean(success),
  });
  // A verified fix becomes a reusable local case. This is deliberately a
  // second best-effort call: case storage must never affect the repair result.
  if (verifiedCase && typeof verifiedCase === 'object') {
    await post('/cases', {
      signature: asText(verifiedCase.signature, 240),
      failure: asText(verifiedCase.failure, 240),
      root_cause: asText(verifiedCase.rootCause || verifiedCase.root_cause, 240),
      matched_id: asText(matchedId, 200),
      risk_level: ['low', 'medium', 'high'].includes(verifiedCase.riskLevel)
        ? verifiedCase.riskLevel : 'medium',
      context: verifiedCase.context && typeof verifiedCase.context === 'object'
        ? verifiedCase.context : {},
      commands: Array.isArray(verifiedCase.commands)
        ? verifiedCase.commands.slice(0, 4).map((command) => asText(command, 240)) : [],
      success: Boolean(success),
    });
  }
  return recorded;
}

module.exports = {
  diagnose, suggestProbes, reportOutcome, AI_SERVICE_URL, AI_TIMEOUT_MS,
  DYNAMIC_INVESTIGATION_ENABLED, DYNAMIC_APPLY_ENABLED,
};
