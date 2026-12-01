"""Typed output schemas of the agent roles (what each role must return to the harness completion guard)."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from msn_ai.core.vocabulary import ProofLevel
from msn_ai.product.models import SpecDraft, WorkPlan

CheckStatus = Literal["passed", "failed", "not_run"]
Severity = Literal["info", "low", "medium", "high", "critical"]


class EvidenceRef(BaseModel):
    evidence_id: str
    kind: str = ""


class CompletionClaim(BaseModel):
    """Builder roles never mark completion: they CLAIM it with evidence; the harness/gates decide."""

    task_id: str
    summary: str
    acceptance_refs: list[str]
    evidence: list[EvidenceRef] = Field(min_length=1)
    checks: dict[str, CheckStatus]
    files_changed: list[str] = Field(default_factory=list)
    open_unknowns: list[str] = Field(default_factory=list)


class AcVerdict(BaseModel):
    ac_id: str
    status: CheckStatus
    proof_level: ProofLevel
    evidence_ids: list[str] = Field(default_factory=list)


class Unknown(BaseModel):
    text: str
    severity: Severity


class CheckResult(BaseModel):
    verdicts: list[AcVerdict] = Field(min_length=1)
    checks: dict[str, CheckStatus]
    unknowns: list[Unknown] = Field(default_factory=list)


class ReviewComment(BaseModel):
    file: str
    line: int
    problem: str
    suggestion: str
    blocking: bool = False


class ReviewVerdict(BaseModel):
    verdict: Literal["approve", "request_changes", "blocked"]
    comments: list[ReviewComment] = Field(default_factory=list)
    checks_cited: list[str] = Field(default_factory=list)


class SecurityFinding(BaseModel):
    file: str
    line: int
    attack_path: str
    severity: Severity
    remediation: str
    evidence_ids: list[str] = Field(default_factory=list)


class SecurityReport(BaseModel):
    threat_model: list[str] = Field(default_factory=list)
    scanners: dict[str, CheckStatus]
    findings: list[SecurityFinding] = Field(default_factory=list)


class Decision(BaseModel):
    title: str
    alternatives: list[str] = Field(min_length=2)
    tradeoff: str
    reversal_cost: Literal["low", "medium", "high"]


class DesignNote(BaseModel):
    interface_contract: str  # contract text/ref consumed by the contract-first gate
    modules: list[str]
    decisions: list[Decision] = Field(default_factory=list)
    risks: list[str] = Field(default_factory=list)


class BriefAssumption(BaseModel):
    statement: str
    # Mom Test: behaviour/data = observed (validated); opinion/speculation = needs a probe about past behaviour
    evidence: Literal["behaviour", "data", "opinion", "speculation"]


class IntakeBrief(BaseModel):
    problem: str
    users: list[str]
    value_hypothesis: str
    non_goals: list[str]
    success_metrics: list[str] = Field(min_length=1)
    open_questions: list[str] = Field(default_factory=list)
    # discovery (product.discovery.DiscoveryBrief); optional so intake-brief@1 stays backward compatible
    jobs: list[str] = Field(default_factory=list)  # "When <situation>, <actor> wants to <motivation>, so <outcome>"
    current_workflow: list[str] = Field(default_factory=list)
    data_sources: list[str] = Field(default_factory=list)
    decisions_supported: list[str] = Field(default_factory=list)
    assumptions: list[BriefAssumption] = Field(default_factory=list)


class TestReport(BaseModel):
    tests: dict[str, CheckStatus]
    ac_links: dict[str, list[str]]
    flaky: list[str] = Field(default_factory=list)


class ChangePlan(BaseModel):
    plan_output_ref: str
    pinned: bool
    rollback: str


class DocsChange(BaseModel):
    files: list[str]
    sources: list[str]


class ReleasePackage(BaseModel):
    changelog: str
    evidence_bundle_ref: str
    rollback_plan: str
    approvals: list[str]


OUTPUT_SCHEMAS: dict[str, type[BaseModel]] = {
    "completion-claim@1": CompletionClaim, "check-result@1": CheckResult, "review-verdict@1": ReviewVerdict,
    "security-report@1": SecurityReport, "design-note@1": DesignNote, "intake-brief@1": IntakeBrief,
    "spec-body@1": SpecDraft, "work-plan@1": WorkPlan, "test-report@1": TestReport, "change-plan@1": ChangePlan,
    "docs-change@1": DocsChange, "release-package@1": ReleasePackage,
}
