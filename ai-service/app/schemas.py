from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class EvidenceItem(BaseModel):
    command: str = ""
    stdout: str = ""
    stderr: str = ""
    exit_code: int = 0


class DiagnoseRequest(BaseModel):
    vm_name: str
    current_state: dict = {}
    kubernetes_requirements: dict = {}
    failure_info: str
    issue_key: Optional[str] = None
    issue_label: Optional[str] = None
    severity: Optional[str] = None
    failure_signatures: List[str] = []
    suggested_issue_key: Optional[str] = None
    evidence: List[EvidenceItem] = []
    os: str = "linux"
    context: Dict[str, str] = {}
    top_k: int = Field(default=3, ge=1, le=10)
    dynamic_apply: Optional[bool] = None


class ProbeRequest(BaseModel):
    vm_name: str
    failure_info: str
    evidence: List[EvidenceItem] = []
    failure_signatures: List[str] = []
    issue_key: Optional[str] = None
    issue_label: Optional[str] = None
    suggested_issue_key: Optional[str] = None
    os: str = "linux"
    context: Dict[str, str] = {}


class ProbeResponse(BaseModel):
    commands: List[str] = []
    planner: str = "local-model"


class RemediationStep(BaseModel):
    action: str
    description: str
    command: Optional[str] = None
    rollback: Optional[str] = None
    dynamic: bool = False


class ReasoningHypothesis(BaseModel):
    id: str = ""
    title: str = ""
    score: float = 0.0
    risk_level: str = "medium"
    status: str = "alternative"
    support: List[str] = []


class ModelReview(BaseModel):
    preferred: Optional[str] = None
    notes: str = ""
    accepted: bool = False


class HighLevelReasoning(BaseModel):
    mode: str = "bounded-high-level"
    selected: Optional[str] = None
    hypotheses: List[ReasoningHypothesis] = []
    evidence_gaps: List[str] = []
    checks: List[str] = []
    trace: str = ""
    needs_more_evidence: bool = False
    confidence_adjustment: float = 0.0
    model_review: Optional[ModelReview] = None


class DiagnoseResponse(BaseModel):
    root_cause: str
    explanation: str
    remediation_plan: List[RemediationStep]
    confidence: float
    risk_level: str  # "low" | "medium" | "high"
    matched_knowledge: List[str]
    matched_ids: List[str] = []
    scores: List[float] = []
    signals: List[str] = []
    matched_id: Optional[str] = None
    planner: str = "retrieval"  # "retrieval" or "local-model"
    planner_note: str = ""
    abstained: bool = False
    case_matches: List[str] = []
    reasoning: Optional[HighLevelReasoning] = None


class FeedbackRequest(BaseModel):
    matched_id: str
    success: bool


class VerifiedCaseRequest(BaseModel):
    signature: str = ""
    failure: str = ""
    root_cause: str = ""
    matched_id: Optional[str] = None
    risk_level: str = "medium"
    context: Dict[str, str] = {}
    commands: List[str] = []
    success: bool = True


class DynamicCandidateRequest(BaseModel):
    signature: str = ""
    failure: str = ""
    root_cause: str = ""
    matched_id: Optional[str] = None
    risk_level: str = "medium"
    context: Dict[str, str] = {}
    commands: List[str] = []
    verified: bool = True


class ApprovalRequest(BaseModel):
    approved_by: str = Field(default="", min_length=1, max_length=120)


class RejectRequest(BaseModel):
    reason: str = Field(default="", max_length=240)


class DynamicOutcomeRequest(BaseModel):
    id: str = Field(default="", min_length=1, max_length=120)
    success: bool


class TeacherProposalRequest(BaseModel):
    signature: str = Field(default="", max_length=240)
    failure: str = Field(default="", max_length=240)
    root_cause: str = Field(default="", max_length=400)
    matched_id: Optional[str] = Field(default=None, max_length=120)
    kb_id: Optional[str] = Field(default=None, max_length=120)
    risk_level: str = Field(default="medium", max_length=20)
    context: Dict[str, str] = {}
    commands: List[str] = Field(default=[], max_length=4)
    model: str = Field(default="", max_length=120)
    notes: str = Field(default="", max_length=400)


class TeacherPromoteRequest(BaseModel):
    # Attestation that the operator actually ran this on a host.
    verified_by: str = Field(default="", min_length=1, max_length=120)


class TeacherRejectRequest(BaseModel):
    reason: str = Field(default="", max_length=240)
