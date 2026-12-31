from typing import Any, Dict, List, Optional

from pydantic import AliasChoices, BaseModel, Field


class EvidenceItem(BaseModel):
    command: str = Field(default="", max_length=2000)
    stdout: str = Field(default="", max_length=20000)
    stderr: str = Field(default="", max_length=20000)
    exit_code: int = 0


class ScopedRequest(BaseModel):
    """Common fields the backend adds so AI settings are request-scoped.

    ``config`` carries only non-secret AI keys (see ``repairmind.runtime_config``);
    ``tenant_id`` is used only to scope local learned stores. Both are optional
    so older clients and direct callers keep working with env fallbacks.
    """

    tenant_id: Optional[str] = None
    config: Optional[Dict[str, Any]] = None
    # Domain pack to use (packs/<name>); empty = the service's default pack.
    pack: Optional[str] = Field(default=None, max_length=64)


class DiagnoseRequest(ScopedRequest):
    vm_name: str = Field(default="", max_length=120)  # the host/target being repaired
    current_state: dict = {}
    # Target requirements (e.g. Kubernetes node requirements for KubeForge).
    # "kubernetes_requirements" is accepted for older clients.
    requirements: dict = Field(default_factory=dict, validation_alias=AliasChoices("requirements", "kubernetes_requirements"))
    failure_info: str = Field(max_length=20000)
    issue_key: Optional[str] = Field(default=None, max_length=120)
    issue_label: Optional[str] = Field(default=None, max_length=120)
    severity: Optional[str] = Field(default=None, max_length=40)
    failure_signatures: List[str] = Field(default_factory=list, max_length=50)
    suggested_issue_key: Optional[str] = Field(default=None, max_length=120)
    evidence: List[EvidenceItem] = Field(default_factory=list, max_length=50)
    os: str = Field(default="linux", max_length=40)
    context: Dict[str, str] = {}
    top_k: int = Field(default=3, ge=1, le=10)
    dynamic_apply: Optional[bool] = None
    # Learning loop: the backend's stable key for this error, the knowledge
    # ids already tried in this repair run and the commands that failed.
    experience_signature: Optional[str] = Field(default=None, max_length=600)
    exclude_ids: List[str] = Field(default_factory=list, max_length=20)
    failed_commands: List[str] = Field(default_factory=list, max_length=20)


class ProbeRequest(ScopedRequest):
    vm_name: str = Field(max_length=120)
    failure_info: str = Field(max_length=20000)
    evidence: List[EvidenceItem] = Field(default_factory=list, max_length=50)
    failure_signatures: List[str] = Field(default_factory=list, max_length=50)
    issue_key: Optional[str] = Field(default=None, max_length=120)
    issue_label: Optional[str] = Field(default=None, max_length=120)
    suggested_issue_key: Optional[str] = Field(default=None, max_length=120)
    os: str = Field(default="linux", max_length=40)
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
    learned: bool = False
    for_each: Optional[str] = None
    for_each_file: Optional[str] = None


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
    experience: Optional[Dict[str, Any]] = None
    proven: bool = False
    # Investigate -> targeted fix -> verify procedure of the selected entry.
    investigate: List[Dict[str, Any]] = []
    verify: List[Dict[str, Any]] = []
    target_paths: List[str] = []


class FeedbackRequest(ScopedRequest):
    matched_id: str = Field(max_length=200)
    success: bool


class ExperienceRequest(ScopedRequest):
    """One verified attempt: success OR failure, for the experience memory."""
    signature: str = Field(min_length=1, max_length=600)
    context: Dict[str, str] = {}
    matched_id: Optional[str] = Field(default=None, max_length=200)
    commands: List[str] = Field(default_factory=list, max_length=20)
    success: bool
    host: Optional[str] = Field(default=None, max_length=64)
    human_approved: bool = False


class VerifiedCaseRequest(ScopedRequest):
    signature: str = Field(default="", max_length=500)
    failure: str = Field(default="", max_length=5000)
    root_cause: str = Field(default="", max_length=5000)
    matched_id: Optional[str] = Field(default=None, max_length=200)
    risk_level: str = Field(default="medium", max_length=40)
    context: Dict[str, str] = {}
    commands: List[str] = Field(default_factory=list, max_length=50)
    success: bool = True


class DynamicCandidateRequest(ScopedRequest):
    signature: str = Field(default="", max_length=500)
    failure: str = Field(default="", max_length=5000)
    root_cause: str = Field(default="", max_length=5000)
    matched_id: Optional[str] = Field(default=None, max_length=200)
    risk_level: str = Field(default="medium", max_length=40)
    context: Dict[str, str] = {}
    commands: List[str] = Field(default_factory=list, max_length=50)
    verified: bool = True


class ApprovalRequest(ScopedRequest):
    approved_by: str = Field(default="", min_length=1, max_length=120)


class RejectRequest(ScopedRequest):
    reason: str = Field(default="", max_length=240)


class DynamicOutcomeRequest(ScopedRequest):
    id: str = Field(default="", min_length=1, max_length=120)
    success: bool


class CommandSearchRequest(BaseModel):
    query: str = Field(min_length=2, max_length=300)
    system: str = Field(default="", pattern="^(|linux|windows|kubernetes)$")
    limit: int = Field(default=5, ge=1, le=10)


class CommandExplainRequest(BaseModel):
    command: str = Field(min_length=1, max_length=4000)
