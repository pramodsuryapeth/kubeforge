"""
KubeForge AI service.

Thin FastAPI wrapper around app.diagnose.diagnose(): validates the request,
runs evidence-based retrieval + synthesis, and returns a typed response.
Also exposes /feedback so verified outcomes can improve future ranking, and a
small authenticated dynamic-KB review API for approved reusable fixes, and an
inert intake for externally generated "teacher" proposals.
"""
import hmac
import os
from typing import Optional

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware

from app import cases, dynamic_kb, local_model, reasoning, teacher
from app.schemas import (
    ApprovalRequest, DiagnoseRequest, DiagnoseResponse, DynamicCandidateRequest,
    DynamicOutcomeRequest, FeedbackRequest, ProbeRequest, ProbeResponse,
    RejectRequest, TeacherProposalRequest, TeacherPromoteRequest,
    TeacherRejectRequest, VerifiedCaseRequest,
)
from app.diagnose import diagnose as run_diagnosis
from app.knowledge_base import KNOWLEDGE_BASE
from app.kb_loader import KB_VERSION
from app.local_model import status as local_model_status
from app.outcomes import record_outcome, all_stats

_ADMIN_TOKEN = os.getenv("AI_ADMIN_TOKEN") or ""

app = FastAPI(
    title="KubeForge AI Service",
    description=(
        "Evidence-based diagnosis and remediation planning for Kubernetes node "
        "readiness, software installation and Kerberos setup failures."
    ),
    version="1.2.0",
)

_AI_CORS_ORIGINS = [
    origin.strip()
    for origin in os.getenv("AI_CORS_ORIGINS", "").split(",")
    if origin.strip()
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_AI_CORS_ORIGINS,  # no wildcard; server-to-server backend doesn't need CORS
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "X-Admin-Token"],
)

_KNOWN_IDS = {entry["id"] for entry in KNOWLEDGE_BASE}


def _require_admin(token):
    """Dynamic knowledge is the only writable trust boundary in this service."""
    if not _ADMIN_TOKEN or not token or not hmac.compare_digest(str(token), _ADMIN_TOKEN):
        raise HTTPException(status_code=403, detail="AI_ADMIN_TOKEN is required for this operation")


def _is_known_id(matched_id):
    return (
        matched_id in _KNOWN_IDS
        or matched_id in cases.known_ids()
        or matched_id in dynamic_kb.known_ids()
    )


def _linked_kb_id(matched_id):
    if matched_id in _KNOWN_IDS:
        return matched_id
    return cases.linked_kb_id(matched_id) or matched_id


@app.get("/health")
def health():
    return {
        "status": "ok",
        "service": "kubeforge-ai",
        "knowledge_entries": len(KNOWLEDGE_BASE),
        "knowledge_version": KB_VERSION,
        "local_model": local_model_status(),
        "reasoning": reasoning.status(),
        "cases": cases.status(),
        "dynamic_kb": dynamic_kb.status(),
        "teacher_proposals": teacher.status(),
    }


@app.post("/diagnose", response_model=DiagnoseResponse)
def diagnose_endpoint(req: DiagnoseRequest, x_admin_token: Optional[str] = Header(default=None)) -> DiagnoseResponse:
    _require_admin(x_admin_token)
    evidence = [e.model_dump() for e in req.evidence]
    result = run_diagnosis(
        req.failure_info,
        evidence,
        top_k=req.top_k,
        os=req.os,
        issue_key=req.issue_key,
        issue_label=req.issue_label,
        current_state=req.current_state,
        requirements=req.kubernetes_requirements,
        signatures=req.failure_signatures,
        suggested_issue_key=req.suggested_issue_key,
        context=req.context,
        dynamic_apply=req.dynamic_apply,
    )
    return DiagnoseResponse(**result)


@app.post("/probe", response_model=ProbeResponse)
def probe_endpoint(req: ProbeRequest, x_admin_token: Optional[str] = Header(default=None)) -> ProbeResponse:
    _require_admin(x_admin_token)
    """Dynamic investigation: local-SLM-written, validated read-only probes.

    The backend re-validates the commands and falls back to the deterministic
    catalog if the model is disabled, unavailable or proposes anything unsafe.
    """
    if not local_model.DYNAMIC_INVESTIGATION_ENABLED:
        return ProbeResponse(commands=[], planner="disabled")
    suggested = req.suggested_issue_key or req.issue_key
    result = local_model.probe({
        "os": req.os,
        "issue_key": suggested,
        "issue_label": req.issue_label,
        "failure_info": req.failure_info,
        "signatures": req.failure_signatures,
        "evidence": [e.model_dump() for e in req.evidence][:12],
    })
    return ProbeResponse(
        commands=(result or {}).get("commands", []),
        planner="local-model",
    )


@app.post("/feedback")
def feedback_endpoint(req: FeedbackRequest, x_admin_token: Optional[str] = Header(default=None)):
    _require_admin(x_admin_token)
    """Records a verified fix outcome. Unknown ids are ignored so a stale
    client cannot pollute the outcome history."""
    if not _is_known_id(req.matched_id):
        return {"status": "ignored", "reason": "unknown matched_id"}
    record_outcome(req.matched_id, req.success)
    # Approved dynamic entries are demoted automatically when they keep failing.
    if req.matched_id in dynamic_kb.known_ids():
        dynamic_kb.report_outcome(req.matched_id, req.success)
    return {"status": "recorded"}


@app.post("/cases")
def case_endpoint(req: VerifiedCaseRequest, x_admin_token: Optional[str] = Header(default=None)):
    _require_admin(x_admin_token)
    """Promotes a verified harness fix into the local case library.

    The backend sends signatures, context and commands only — never stdout,
    credentials or secrets. A successful case also becomes a dynamic-KB
    candidate. It stays non-executable until a human approves it.
    """
    payload = {
        "signature": req.signature,
        "failure": req.failure,
        "root_cause": req.root_cause,
        "kb_id": _linked_kb_id(req.matched_id),
        "risk_level": req.risk_level,
        "context": req.context,
        "commands": req.commands,
    }
    case_id = cases.record_case(payload, success=req.success)
    candidate_id = None
    if case_id and req.success:
        candidate_id = dynamic_kb.propose({**payload, "case_id": case_id, "verified": True})
    return {
        "status": "recorded" if case_id else "ignored",
        "case_id": case_id,
        "candidate_id": candidate_id,
    }


@app.get("/stats")
def stats_endpoint(x_admin_token: Optional[str] = Header(default=None)):
    _require_admin(x_admin_token)
    """Real-world track record of knowledge entries, cases and dynamic entries."""
    return {
        "knowledge": all_stats(),
        "cases": cases.status(),
        "dynamic_kb": dynamic_kb.status(),
    }


@app.get("/knowledge")
def knowledge_endpoint():
    """Machine-readable list of known failure patterns and their context."""
    return [
        {
            "id": entry["id"],
            "title": entry["title"],
            "os": entry.get("os", "linux"),
            "risk_level": entry.get("risk_level", "medium"),
            "distro": entry.get("distro", []),
            "cni": entry.get("cni", []),
            "method": entry.get("method", []),
            "stage": entry.get("stage", []),
            "software": entry.get("software", []),
            "evidence_commands": entry.get("evidence_commands", []),
        }
        for entry in KNOWLEDGE_BASE
    ]


# ---- Dynamic knowledge (approval-gated) ---------------------------------

@app.get("/dynamic-kb")
def dynamic_kb_list(x_admin_token: Optional[str] = Header(default=None)):
    _require_admin(x_admin_token)
    return {"status": dynamic_kb.status(), "entries": dynamic_kb.list_entries()}


@app.post("/dynamic-kb/candidates")
def dynamic_kb_propose(
    req: DynamicCandidateRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    """Manually submit a verified fix. It is always stored as a candidate."""
    _require_admin(x_admin_token)
    entry_id = dynamic_kb.propose({
        "signature": req.signature,
        "failure": req.failure,
        "root_cause": req.root_cause,
        "matched_id": req.matched_id,
        "risk_level": req.risk_level,
        "context": req.context,
        "commands": req.commands,
        "verified": req.verified,
        "case_id": req.matched_id,
    })
    return {"status": "candidate" if entry_id else "ignored", "id": entry_id}


@app.post("/dynamic-kb/{entry_id}/approve")
def dynamic_kb_approve(
    entry_id: str,
    req: ApprovalRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    _require_admin(x_admin_token)
    if not dynamic_kb.approve(entry_id, req.approved_by):
        raise HTTPException(status_code=404, detail="No approvable candidate with that id")
    return {"status": "approved", "id": entry_id}


@app.post("/dynamic-kb/{entry_id}/reject")
def dynamic_kb_reject(
    entry_id: str,
    req: RejectRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    _require_admin(x_admin_token)
    if not dynamic_kb.reject(entry_id, req.reason):
        raise HTTPException(status_code=404, detail="No rejectable entry with that id")
    return {"status": "rejected", "id": entry_id}


@app.post("/dynamic-kb/outcomes")
def dynamic_kb_outcome(
    req: DynamicOutcomeRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    _require_admin(x_admin_token)
    if not dynamic_kb.report_outcome(req.id, req.success):
        return {"status": "ignored", "reason": "not an approved dynamic entry"}
    return {"status": "recorded", "id": req.id}


# ---- BYO teacher proposals (inert intake) --------------------------------
# An operator runs a stronger model elsewhere and submits its proposal here.
# Nothing in this section is retrieved or executable. Promotion creates an
# unapproved dynamic-KB candidate; the normal approval and apply gates remain.

@app.get("/teacher/proposals")
def teacher_list(x_admin_token: Optional[str] = Header(default=None)):
    _require_admin(x_admin_token)
    return {"status": teacher.status(), "proposals": teacher.list_proposals()}


@app.post("/teacher/proposals")
def teacher_propose(
    req: TeacherProposalRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    """Store an external teacher proposal as inert review material."""
    _require_admin(x_admin_token)
    result = teacher.propose({
        "signature": req.signature,
        "failure": req.failure,
        "root_cause": req.root_cause,
        "matched_id": req.matched_id,
        "kb_id": req.kb_id,
        "risk_level": req.risk_level,
        "context": req.context,
        "commands": req.commands,
        "model": req.model,
        "notes": req.notes,
    })
    if not result:
        return {"status": "ignored", "id": None}
    return result


@app.post("/teacher/proposals/{entry_id}/promote")
def teacher_promote(
    entry_id: str,
    req: TeacherPromoteRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    """Attest host verification and create an inert dynamic-KB candidate."""
    _require_admin(x_admin_token)
    candidate_id, reason = teacher.promote(entry_id, req.verified_by)
    if not candidate_id:
        raise HTTPException(status_code=409, detail=reason or "proposal cannot be promoted")
    return {"status": "promoted", "id": entry_id, "candidate_id": candidate_id}


@app.post("/teacher/proposals/{entry_id}/reject")
def teacher_reject(
    entry_id: str,
    req: TeacherRejectRequest,
    x_admin_token: Optional[str] = Header(default=None),
):
    _require_admin(x_admin_token)
    if not teacher.reject(entry_id, req.reason):
        raise HTTPException(status_code=404, detail="No rejectable proposal with that id")
    return {"status": "rejected", "id": entry_id}
