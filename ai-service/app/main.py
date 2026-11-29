"""
KubeForge AI service.

Thin FastAPI wrapper around app.diagnose.diagnose(): validates the request,
runs evidence-based retrieval + synthesis, and returns a typed response.
Also exposes /feedback so verified outcomes can improve future ranking.
"""
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app import cases, local_model, reasoning
from app.schemas import (
    DiagnoseRequest, DiagnoseResponse, FeedbackRequest, ProbeRequest, ProbeResponse,
    VerifiedCaseRequest,
)
from app.diagnose import diagnose as run_diagnosis
from app.knowledge_base import KNOWLEDGE_BASE
from app.kb_loader import KB_VERSION
from app.local_model import status as local_model_status
from app.outcomes import record_outcome, all_stats

app = FastAPI(
    title="KubeForge AI Service",
    description=(
        "Evidence-based diagnosis and remediation planning for Kubernetes node "
        "readiness, software installation and Kerberos setup failures."
    ),
    version="1.2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

_KNOWN_IDS = {entry["id"] for entry in KNOWLEDGE_BASE}


def _is_known_id(matched_id):
    return matched_id in _KNOWN_IDS or matched_id in cases.known_ids()


def _linked_kb_id(matched_id):
    return matched_id if matched_id in _KNOWN_IDS else cases.linked_kb_id(matched_id)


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
    }


@app.post("/diagnose", response_model=DiagnoseResponse)
def diagnose_endpoint(req: DiagnoseRequest) -> DiagnoseResponse:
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
def probe_endpoint(req: ProbeRequest) -> ProbeResponse:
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
def feedback_endpoint(req: FeedbackRequest):
    """Records a verified fix outcome. Unknown ids are ignored so a stale
    client cannot pollute the outcome history."""
    if not _is_known_id(req.matched_id):
        return {"status": "ignored", "reason": "unknown matched_id"}
    record_outcome(req.matched_id, req.success)
    return {"status": "recorded"}


@app.post("/cases")
def case_endpoint(req: VerifiedCaseRequest):
    """Promotes a verified harness fix into the local case library.

    The backend sends signatures, context and commands only — never stdout,
    credentials or secrets. Unknown or malformed cases are ignored.
    """
    case_id = cases.record_case({
        "signature": req.signature,
        "failure": req.failure,
        "root_cause": req.root_cause,
        "kb_id": _linked_kb_id(req.matched_id),
        "risk_level": req.risk_level,
        "context": req.context,
        "commands": req.commands,
    }, success=req.success)
    return {"status": "recorded" if case_id else "ignored", "case_id": case_id}


@app.get("/stats")
def stats_endpoint():
    """Real-world track record of knowledge entries and local cases."""
    return {"knowledge": all_stats(), "cases": cases.status()}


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
