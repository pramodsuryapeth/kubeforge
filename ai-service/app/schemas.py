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


class RemediationStep(BaseModel):
    action: str
    description: str
    command: Optional[str] = None
    rollback: Optional[str] = None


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
