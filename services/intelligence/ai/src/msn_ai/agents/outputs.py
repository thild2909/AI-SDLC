"""Typed output schemas of the agent roles (what each role must return to the harness completion guard)."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

from msn_ai.core.vocabulary import ProofLevel
from msn_ai.product.models import SpecDraft, WorkPlan

CheckStatus = Literal["passed", "failed", "not_run"]
Severity = Literal["info", "low", "medium", "high", "critical"]


class EvidenceRef(BaseModel):
    evidence_id: str
    kind: str = ""


HttpMethod = Literal["get", "post", "put", "patch", "delete", "head", "options"]


class ApiOperation(BaseModel):
    """One operation of an api-spec@1 path (OpenAPI 3 Operation subset)."""
    summary: str = ""
    security: list[str] = Field(default_factory=list)  # security scheme names that guard it ("bearer", "api_key"); [] = public
    request_body: dict[str, Any] = Field(default_factory=dict)  # JSON Schema of the request body ({} = none)
    responses: dict[str, dict[str, Any]] = Field(min_length=1)  # status code → JSON Schema of the response body


class ApiSpec(BaseModel):
    """api-spec@1: the API a backend / integration builder ACTUALLY built (OpenAPI 3 subset: paths → methods →
    request/response schemas, auth). Post-implementation spec sync: the harness validates it, records it, checks drift
    against the approved interface contract, and dependent frontend / QA / test-planner / docs tasks receive it instead
    of the design-time contract."""
    openapi: str = "3.0.3"
    title: str = ""
    paths: dict[str, dict[HttpMethod, ApiOperation]] = Field(min_length=1)
    security_schemes: dict[str, str] = Field(default_factory=dict)  # name → "http bearer" / "apiKey header X-Key" / …

    def endpoints(self) -> list[tuple[str, str]]:
        return sorted((m.upper(), p) for p, ops in self.paths.items() for m in ops)


class CompletionClaim(BaseModel):
    """Builder roles never mark completion: they CLAIM it with evidence; the harness/gates decide."""

    task_id: str
    summary: str
    acceptance_refs: list[str]
    evidence: list[EvidenceRef] = Field(min_length=1)
    checks: dict[str, CheckStatus]
    files_changed: list[str] = Field(default_factory=list)
    open_unknowns: list[str] = Field(default_factory=list)
    # backend / integration builders of a task with API acceptance criteria: the API actually built (api-spec@1)
    api_spec: ApiSpec | None = None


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


class UiScreen(BaseModel):
    id: str
    name: str
    purpose: str
    elements: list[str] = Field(default_factory=list)  # wireframe: components top-to-bottom, with states
    states: list[str] = Field(default_factory=list)  # empty / loading / error / success …
    acceptance_refs: list[str] = Field(default_factory=list)


class UiSpec(BaseModel):
    """UI/UX design of a change (SDLC stage 4): user flow, information architecture, wireframes, UI spec."""
    user_flows: list[str] = Field(min_length=1)  # "<actor>: step → step → outcome"
    information_architecture: list[str] = Field(default_factory=list)
    screens: list[UiScreen] = Field(min_length=1)
    design_system: list[str] = Field(default_factory=list)  # tokens/components reused; deviations called out
    accessibility: list[str] = Field(default_factory=list)  # WCAG 2.2 AA notes per screen
    open_questions: list[str] = Field(default_factory=list)


class DataField(BaseModel):
    name: str
    type: str  # storage type ("uuid", "text", "timestamptz", "jsonb", …)
    nullable: bool = True
    primary_key: bool = False
    default: str = ""
    references: str = ""  # "<entity>.<field>" for a foreign key
    pii: bool = False  # personal data: retention/masking rules apply


class DataEntity(BaseModel):
    name: str
    purpose: str = ""
    fields: list[DataField] = Field(min_length=1)
    tenant_scoped: bool = True  # carries tenant_id + row-level security
    acceptance_refs: list[str] = Field(default_factory=list)


class DataRelation(BaseModel):
    """ERD edge: `from_entity` references `to_entity` (cardinality "1:1" / "1:n" / "n:m")."""
    from_entity: str
    to_entity: str
    cardinality: Literal["1:1", "1:n", "n:m"] = "1:n"
    on_delete: str = ""  # cascade / restrict / set null


class DataIndex(BaseModel):
    entity: str
    fields: list[str] = Field(min_length=1)
    unique: bool = False
    reason: str = ""  # the query / constraint it serves


class MigrationStep(BaseModel):
    """One schema change of the migration plan. Applied migrations are immutable: every change is a new migration."""
    id: str  # e.g. "0041_add_orders"
    description: str
    backward_compatible: bool  # old code keeps working against the new schema (expand/contract)
    rollback: list[str] = Field(default_factory=list)  # ordered steps that undo it (required when not compatible)
    data_backfill: str = ""


class DataModel(BaseModel):
    """Data model of a change (database role, SDLC stage 3): entities, ERD, indexes, migration plan, retention/PII."""
    entities: list[DataEntity] = Field(min_length=1)
    relations: list[DataRelation] = Field(default_factory=list)
    indexes: list[DataIndex] = Field(default_factory=list)
    migrations: list[MigrationStep] = Field(default_factory=list)
    retention: list[str] = Field(default_factory=list)  # retention / deletion / PII handling notes
    open_questions: list[str] = Field(default_factory=list)

    def breaking_migrations(self) -> list[MigrationStep]:
        """Migrations that are NOT backward compatible (need a coordinated deploy + rollback steps)."""
        return [m for m in self.migrations if not m.backward_compatible]


class IncidentHypothesis(BaseModel):
    cause: str
    confidence: Literal["low", "medium", "high"]
    evidence: list[str] = Field(default_factory=list)  # log lines / metric queries / commits that support it
    suspected_change: str = ""  # commit / work item / migration / config version


class IncidentAnalysis(BaseModel):
    """Monitoring role output: incident triage + root-cause hypotheses (read-only; never mitigates by itself)."""
    summary: str
    severity: Severity
    timeline: list[str] = Field(default_factory=list)
    impact: list[str] = Field(default_factory=list)
    hypotheses: list[IncidentHypothesis] = Field(default_factory=list)
    recommendations: list[str] = Field(default_factory=list)
    unknowns: list[str] = Field(default_factory=list)


class TestScenario(BaseModel):
    id: str
    ac_id: str
    kind: Literal["positive", "negative", "edge", "e2e", "performance", "security", "accessibility"]
    title: str
    steps: list[str] = Field(default_factory=list)
    expected: str
    test_data: list[str] = Field(default_factory=list)
    level: Literal["unit", "integration", "api", "e2e", "performance", "manual"] = "integration"


class TestPlan(BaseModel):
    """test-plan@1 (test_planner role): scenarios per acceptance criterion — positive, negative/edge, e2e for UI flows,
    performance when an NFR asks for it — plus test data and environments. QA automation tasks implement it."""
    scenarios: list[TestScenario] = Field(min_length=1)
    test_data: list[str] = Field(default_factory=list)
    environments: list[str] = Field(default_factory=list)
    out_of_scope: list[str] = Field(default_factory=list)
    open_questions: list[str] = Field(default_factory=list)

    def uncovered(self, ac_ids: list[str]) -> list[str]:
        covered = {s.ac_id for s in self.scenarios}
        return [a for a in ac_ids if a not in covered]


ComplianceArea = Literal["privacy", "pii", "gdpr", "consent", "retention", "access_control", "audit", "other"]


class ComplianceFinding(BaseModel):
    area: ComplianceArea
    requirement: str  # the obligation (regulation article / policy / AC) that is at stake
    file: str = ""
    line: int = 0
    severity: Severity
    remediation: str
    evidence_ids: list[str] = Field(default_factory=list)


class ComplianceReview(BaseModel):
    """compliance-review@1 (compliance role, read-only): privacy / PII / GDPR / consent / retention / access-control /
    audit review of the change. A review-gate input like the security report."""
    verdict: Literal["compliant", "needs_changes", "blocked"]
    data_inventory: list[str] = Field(default_factory=list)  # personal data touched: field → purpose → retention
    regulations: list[str] = Field(default_factory=list)  # GDPR art. 5/17/25, CCPA, HIPAA, internal policy …
    findings: list[ComplianceFinding] = Field(default_factory=list)
    checks_cited: list[str] = Field(default_factory=list)


class StoryEstimate(BaseModel):
    story_id: str
    title: str = ""
    size: Literal["XS", "S", "M", "L", "XL"]
    effort_hours_min: int = Field(ge=0)
    effort_hours_max: int = Field(ge=0)
    confidence: Literal["low", "medium", "high"]
    assumptions: list[str] = Field(default_factory=list)
    risks: list[str] = Field(default_factory=list)


class Estimate(BaseModel):
    """estimate@1 (estimator role, read-only; used by the project orchestrator, not a plan task): per story size,
    effort range, confidence and assumptions."""
    stories: list[StoryEstimate] = Field(min_length=1)
    method: str = ""  # reference-class / three-point / t-shirt …
    open_questions: list[str] = Field(default_factory=list)


class MemberReview(BaseModel):
    task_id: str
    verdict: Literal["pass", "needs_fix"]
    guidance: str = ""  # required in practice for needs_fix: what the member must change
    findings: list[str] = Field(default_factory=list)


class IntegrationFinding(BaseModel):
    severity: Severity
    summary: str  # e.g. "frontend calls POST /orders, backend exposes POST /api/orders"
    tasks: list[str] = Field(default_factory=list)


class TeamReview(BaseModel):
    """team-review@1 (supervisor role): per member task verdict pass | needs_fix with guidance, plus cross-task
    integration findings (frontend calls match the backend API, the backend matches the data model, tests cover the
    test plan …). The orchestrator routes each needs_fix to THAT member task (repair loop), then re-runs the supervisor."""
    team: str
    members: list[MemberReview] = Field(min_length=1)
    integration_findings: list[IntegrationFinding] = Field(default_factory=list)
    summary: str = ""

    def needs_fix(self) -> dict[str, str]:
        return {m.task_id: (m.guidance or "; ".join(m.findings) or "supervisor requested changes")
                for m in self.members if m.verdict == "needs_fix"}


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
    "docs-change@1": DocsChange, "release-package@1": ReleasePackage, "ui-spec@1": UiSpec,
    "data-model@1": DataModel, "incident-analysis@1": IncidentAnalysis, "api-spec@1": ApiSpec,
    "test-plan@1": TestPlan, "compliance-review@1": ComplianceReview, "estimate@1": Estimate,
    "team-review@1": TeamReview,
}
