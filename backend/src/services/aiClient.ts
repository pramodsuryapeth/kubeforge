import mod_33 from './dynamicAiGuard.ts';
import type { AppError } from '../types.ts';
const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://localhost:8000';
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 10000);
const AI_ADMIN_TOKEN = process.env.AI_ADMIN_TOKEN || '';

const flag = (name: any, fallback: any) => String(process.env[name] ?? fallback).trim().toLowerCase() === 'true';
const DYNAMIC_INVESTIGATION_ENABLED = flag('DYNAMIC_INVESTIGATION_ENABLED', 'true');
const DYNAMIC_APPLY_ENABLED = flag('DYNAMIC_APPLY_ENABLED', 'true');

const asText = (value: any, limit = 2000) => String(value === undefined || value === null ? '' : value).slice(0, limit);
const { validProbeCommands } = mod_33;

function cleanEvidence(evidence: any) {
  if (!Array.isArray(evidence)) return [];
  return evidence.slice(0, 12).map((item) => ({
    command: asText(item && item.command, 300),
    stdout: asText(item && item.stdout, 3000),
    stderr: asText(item && item.stderr, 3000),
    exit_code: Number.isFinite(Number(item && item.exit_code)) ? Number(item.exit_code) : 0,
  }));
}

function cleanPlan(plan: any) {
  if (!Array.isArray(plan)) return [];
  return plan.slice(0, 10).filter((s) => s && typeof s === 'object').map((s) => ({
    action: asText(s.action, 120),
    description: asText(s.description, 500),
    command: s.command ? asText(s.command, 4000) : null,
    rollback: s.rollback ? asText(s.rollback, 4000) : null,
    dynamic: s.dynamic === true,
  }));
}

const cleanList = (value: any, limit = 10) => (
  Array.isArray(value) ? value.slice(0, limit).map((v) => asText(v, 200)) : []
);

function cleanReasoning(value: any) {
  if (!value || typeof value !== 'object') return null;
  const adjustment = Number(value.confidence_adjustment);
  return {
    mode: asText(value.mode, 40) || 'bounded-high-level',
    selected: value.selected ? asText(value.selected, 200) : null,
    hypotheses: Array.isArray(value.hypotheses) ? value.hypotheses.slice(0, 4).map((item: any) => ({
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
async function diagnose({ vmName, os = 'linux', currentState, desiredState, issue, evidence, signatures = [], suggestedIssueKey = null, stage = null }: any) {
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
      headers: { 'Content-Type': 'application/json', ...(AI_ADMIN_TOKEN ? { 'X-Admin-Token': AI_ADMIN_TOKEN } : {}) },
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
      const err: AppError = new Error(`AI service returned ${res.status}: ${text.slice(0, 500)}`);
      err.status = 502;
      throw err;
    }

    const data = (await res.json()) as Record<string, any>;
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('AI service returned an invalid response');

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

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (AI_ADMIN_TOKEN) headers['X-Admin-Token'] = AI_ADMIN_TOKEN;
  return headers;
}

/** Best-effort JSON call. Learning/review must never break a running workflow. */
async function request(path: any, { method = 'GET', body }: { method?: string; body?: unknown } = {}) {
  const timeout = Number.isFinite(AI_TIMEOUT_MS) && AI_TIMEOUT_MS > 0 ? AI_TIMEOUT_MS : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${AI_SERVICE_URL}${path}`, {
      method,
      headers: requestHeaders(),
      signal: controller.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return { ok: true, data: await res.json().catch(() => null) };
  } catch (err) {
    const reason = err && err.name === 'AbortError'
      ? `timed out after ${timeout}ms`
      : (err && err.message) || String(err);
    // eslint-disable-next-line no-console
    console.warn(`Could not reach KubeForge AI (non-fatal): ${reason}`);
    return { ok: false, error: err, reason };
  } finally {
    clearTimeout(timer);
  }
}

function casePayload(verifiedCase: any, matchedId: any, success: any) {
  if (!verifiedCase || typeof verifiedCase !== 'object') return null;
  const vc = verifiedCase as Record<string, any>;
  return {
    signature: asText(vc.signature || vc.failure, 240),
    failure: asText(vc.failure, 240),
    root_cause: asText(vc.rootCause || vc.root_cause, 240),
    matched_id: matchedId ? asText(matchedId, 200) : null,
    risk_level: ['low', 'medium', 'high'].includes(vc.riskLevel || vc.risk_level)
      ? (vc.riskLevel || vc.risk_level) : 'medium',
    context: vc.context && typeof vc.context === 'object'
      ? vc.context : {},
    commands: Array.isArray(vc.commands)
      ? vc.commands.slice(0, 4).map((command: any) => asText(command, 240)) : [],
    success: Boolean(success),
  };
}

/**
 * Asks the optional local SLM for read-only follow-up probes when the first
 * diagnosis is weak. Best-effort and strictly bounded: a disabled model, a
 * timeout, or an unsafe proposal falls back to the deterministic catalogue.
 */
async function suggestProbes({
  vmName, os = 'linux', issue, evidence, signatures = [],
  suggestedIssueKey = null, context = {}, stage = null,
}: any) {
  if (!DYNAMIC_INVESTIGATION_ENABLED) return [];
  const timeout = Number.isFinite(AI_TIMEOUT_MS) && AI_TIMEOUT_MS > 0 ? AI_TIMEOUT_MS : 10000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${AI_SERVICE_URL}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(AI_ADMIN_TOKEN ? { 'X-Admin-Token': AI_ADMIN_TOKEN } : {}) },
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
    const data = (await res.json()) as Record<string, any>;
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
 * failure must never break a workflow that is already in progress. A verified
 * fix is also promoted to a dynamic-KB candidate by the AI service.
 */
async function reportOutcome({ matchedId, success, case: verifiedCase = null }: any) {
  const payload = casePayload(verifiedCase, matchedId, success);
  if (!matchedId && !payload) return false;

  let recorded = false;
  if (matchedId) {
    const result = await request('/feedback', {
      method: 'POST',
      body: { matched_id: asText(matchedId, 200), success: Boolean(success) },
    });
    recorded = result.ok;
  }
  // A verified fix becomes a reusable local case even when no static KB entry
  // matched (the whole point of learning new problems). The AI service turns
  // successful cases into approval-gated dynamic candidates.
  if (payload) recorded = (await request('/cases', { method: 'POST', body: payload })).ok || recorded;
  return recorded;
}

async function listDynamicKnowledge() {
  const result = await request('/dynamic-kb');
  return result.ok ? result.data : null;
}

async function proposeDynamicCandidate(payload: any) {
  const body = casePayload(payload, payload && payload.matched_id, true);
  if (!body) return null;
  const result = await request('/dynamic-kb/candidates', { method: 'POST', body });
  return result.ok ? result.data : null;
}

async function approveDynamicKnowledge(entryId: any, approvedBy: any) {
  const result = await request(`/dynamic-kb/${encodeURIComponent(asText(entryId, 120))}/approve`, {
    method: 'POST',
    body: { approved_by: asText(approvedBy, 120) },
  });
  return result.ok ? result.data : null;
}

async function rejectDynamicKnowledge(entryId: any, reason = '') {
  const result = await request(`/dynamic-kb/${encodeURIComponent(asText(entryId, 120))}/reject`, {
    method: 'POST',
    body: { reason: asText(reason, 240) },
  });
  return result.ok ? result.data : null;
}

async function reportDynamicOutcome(entryId: any, success: any) {
  const result = await request('/dynamic-kb/outcomes', {
    method: 'POST',
    body: { id: asText(entryId, 120), success: Boolean(success) },
  });
  return result.ok ? result.data : null;
}

function teacherPayload(payload: any) {
  const body = {
    signature: asText(payload && payload.signature, 240),
    failure: asText(payload && payload.failure, 240),
    root_cause: asText(payload && payload.root_cause, 400),
    matched_id: payload && payload.matched_id ? asText(payload.matched_id, 120) : null,
    kb_id: payload && payload.kb_id ? asText(payload.kb_id, 120) : null,
    risk_level: asText(payload && (payload.risk_level || 'medium'), 20),
    context: payload && typeof payload.context === 'object' && payload.context ? payload.context : {},
    commands: Array.isArray(payload && payload.commands)
      ? payload.commands.slice(0, 4).map((c: any) => asText(c, 240)).filter(Boolean)
      : [],
    model: asText(payload && payload.model, 120),
    notes: asText(payload && payload.notes, 400),
  };
  if (!body.signature || !body.commands.length) return null;
  return body;
}

async function listTeacherProposals() {
  const result = await request('/teacher/proposals');
  return result.ok ? result.data : null;
}

async function proposeTeacherProposal(payload: any) {
  const body = teacherPayload(payload);
  if (!body) return null;
  const result = await request('/teacher/proposals', { method: 'POST', body });
  return result.ok ? result.data : null;
}

async function promoteTeacherProposal(entryId: any, verifiedBy: any) {
  const result = await request(`/teacher/proposals/${encodeURIComponent(asText(entryId, 120))}/promote`, {
    method: 'POST',
    body: { verified_by: asText(verifiedBy, 120) },
  });
  return result.ok ? result.data : null;
}

async function rejectTeacherProposal(entryId: any, reason = '') {
  const result = await request(`/teacher/proposals/${encodeURIComponent(asText(entryId, 120))}/reject`, {
    method: 'POST',
    body: { reason: asText(reason, 240) },
  });
  return result.ok ? result.data : null;
}

export default {
  diagnose,
  suggestProbes,
  reportOutcome,
  listDynamicKnowledge,
  proposeDynamicCandidate,
  approveDynamicKnowledge,
  rejectDynamicKnowledge,
  reportDynamicOutcome,
  listTeacherProposals,
  proposeTeacherProposal,
  promoteTeacherProposal,
  rejectTeacherProposal,
  AI_SERVICE_URL,
  AI_TIMEOUT_MS,
  DYNAMIC_INVESTIGATION_ENABLED,
  DYNAMIC_APPLY_ENABLED,
};

export { diagnose };
export { suggestProbes };
export { reportOutcome };
export { listDynamicKnowledge };
export { proposeDynamicCandidate };
export { approveDynamicKnowledge };
export { rejectDynamicKnowledge };
export { reportDynamicOutcome };
export { listTeacherProposals };
export { proposeTeacherProposal };
export { promoteTeacherProposal };
export { rejectTeacherProposal };
export { AI_SERVICE_URL };
export { AI_TIMEOUT_MS };
export { DYNAMIC_INVESTIGATION_ENABLED };
export { DYNAMIC_APPLY_ENABLED };
