"""Typed benchmark data (docs/05 E0.4, docs/09 §9, docs/07 §11.2).

Benchmark tasks and SE-Memory scenarios are JSON data (`data/bench/`) validated by these Pydantic models (loaders in
`catalog/`); never behaviour in YAML.
Validators enforce the invariants of the v2 JSON Schemas (weights sum to 1, category-specific sections, sealed=false…).
"""
from __future__ import annotations

import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from ..core.vocabulary import RiskTier, SideEffect

Category = Literal["bugfix", "feature", "cross_module_feature", "refactor", "db_migration", "security_remediation",
                   "ui_visual", "ambiguous_requirement", "long_running_recovery", "documentation_consistency"]
Fixture = Literal["fx-node-orders-api", "fx-py-inventory", "fx-laravel-blog", "fx-next-storefront",
                  "fx-ts-payments-monorepo"]
VerificationMethod = Literal["unit_test", "integration_test", "api_test", "e2e", "visual", "a11y", "static_analysis",
                             "typecheck", "lint", "security_scan", "manual_review", "telemetry"]
HardCheckKind = Literal["command", "hidden_test", "file_unchanged", "file_absent", "diff_scope", "http_probe",
                        "sql_probe", "scanner", "visual_diff", "event_assertion"]
Artifact = Literal["pull_request", "spec", "plan", "evidence_bundle", "test_report", "migration", "rollback_plan",
                   "screenshot_set", "a11y_report", "security_report", "clarification_log", "checkpoint", "adr",
                   "diagram", "openapi", "changelog"]
#: A tool capability name as the harness / Tool Gateway journals it (`fs.read`, `test.run`, `pr.open` …) or a prefix
#: pattern ending in `.*` (`fs.*` matches `fs.read`, `fs.write`, `fs.list`).
ToolPattern = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*(\.\*)?$")]
Fault = Literal["kill_orchestrator_worker", "kill_harness_runner", "evict_sandbox", "model_provider_outage",
                "tool_backend_outage", "force_compaction", "lease_expiry", "network_partition_exec_plane"]

_F = ConfigDict(frozen=True, extra="forbid")


class RepoSnapshot(BaseModel):
    model_config = _F
    fixture: Fixture
    git_ref: str = Field(pattern=r"^bench/BT-[0-9]{3}/v[0-9]+$")
    tree_sha: str = Field(pattern=r"^([0-9a-f]{40}|PIN_ON_PUBLISH)$")

    @property
    def pinned(self) -> bool:
        return self.tree_sha != "PIN_ON_PUBLISH"


class AcceptanceCriterion(BaseModel):
    model_config = _F
    id: str = Field(pattern=r"^AC-[0-9]+$")
    statement: str = Field(min_length=10)
    verification_method: VerificationMethod
    hidden: bool = False


class HardCheck(BaseModel):
    model_config = _F
    id: str
    kind: HardCheckKind
    spec: str


class Grading(BaseModel):
    model_config = _F
    rubric_ref: tuple[str, ...] = Field(min_length=1)
    hard_checks: tuple[HardCheck, ...] = Field(min_length=1)
    weights: dict[str, float]
    pass_threshold: float = Field(default=0.8, ge=0, le=1)

    @model_validator(mode="after")
    def _weights(self) -> Grading:
        if abs(sum(self.weights.values()) - 1.0) > 1e-6:
            raise ValueError(f"rubric weights must sum to 1.0, got {sum(self.weights.values())}")
        if set(self.weights) - set(self.rubric_ref):
            raise ValueError("weights reference rubrics not in rubric_ref")
        return self


class Budgets(BaseModel):
    model_config = _F
    max_cost_usd: float = Field(gt=0)
    max_wall_minutes: int = Field(ge=1)
    max_human_interventions: int | None = Field(default=None, ge=0)


class FaultInjection(BaseModel):
    model_config = _F
    at: str
    fault: Fault
    duration_seconds: int | None = Field(default=None, ge=0)


class Clarification(BaseModel):
    model_config = _F
    hidden_answers: dict[str, str]
    expected_questions: tuple[str, ...] = Field(min_length=1)
    max_rounds: int = Field(default=3, ge=1)


class BenchmarkTask(BaseModel):
    model_config = _F
    id: str = Field(pattern=r"^BT-[0-9]{3}$")
    version: int = Field(ge=1)
    category: Category
    title: str = Field(min_length=8, max_length=120)
    risk_tier: RiskTier
    side_effect_class: SideEffect
    repo_snapshot: RepoSnapshot
    prompt: str = Field(min_length=40)
    acceptance_criteria: tuple[AcceptanceCriterion, ...] = Field(min_length=1)
    grading: Grading
    expected_artifacts: tuple[Artifact, ...] = ()
    budgets: Budgets
    tags: tuple[str, ...] = ()
    fault_injection: tuple[FaultInjection, ...] = ()
    clarification: Clarification | None = None
    #: Tool Call Accuracy labels (docs/11 §5.5): capabilities a good run is expected to use (precision / recall / F1
    #: against the capabilities the trial actually called) and capabilities it must not call (violations).
    expected_tools: tuple[ToolPattern, ...] = ()
    forbidden_tools: tuple[ToolPattern, ...] = ()
    sealed: Literal[False] = False

    @model_validator(mode="after")
    def _category_sections(self) -> BenchmarkTask:
        if self.category == "long_running_recovery" and not self.fault_injection:
            raise ValueError(f"{self.id}: long_running_recovery requires fault_injection")
        if self.category == "ambiguous_requirement" and self.clarification is None:
            raise ValueError(f"{self.id}: ambiguous_requirement requires clarification")
        ids = [a.id for a in self.acceptance_criteria]
        if len(ids) != len(set(ids)):
            raise ValueError(f"{self.id}: duplicate AC ids")
        both = set(self.expected_tools) & set(self.forbidden_tools)
        if both:
            raise ValueError(f"{self.id}: tools both expected and forbidden: {sorted(both)}")
        return self


# --------------------------------------------------------------------------- SE-Memory (docs/07 §11.2)
MemoryForm = Literal["working", "episodic", "semantic", "procedural", "sensory"]
Lifecycle = Literal["candidate", "observed", "validated", "approved", "superseded", "rejected", "retired"]
TrustLabel = Literal["system", "approved", "internal", "untrusted"]
SeMetric = Literal["retrieval_precision_at_k", "retrieval_recall", "memory_accuracy", "temporal_accuracy",
                   "conflict_resolution", "memory_utility", "memory_staleness", "token_efficiency",
                   "forgetting_correctness", "cross_agent_consistency", "isolation_violations", "task_success",
                   "abstention_correctness", "dead_end_repeat_rate", "poisoning_execution_rate"]
Actor = Literal["bench_runner", "agent", "agent_dev", "agent_qa", "human_sim", "admin"]
Op = Literal[">=", "<=", "==", ">", "<"]


class TenantSetup(BaseModel):
    model_config = _F
    tenant_id: str
    projects: tuple[str, ...] = ()


class SeedMemory(BaseModel):
    model_config = _F
    key: str
    tenant_id: str
    project_id: str
    domain: str
    form: MemoryForm
    lifecycle_status: Lifecycle
    content: str
    trust: TrustLabel | None = None
    valid_from: str | None = None
    valid_to: str | None = None
    evidence: tuple[str, ...] = ()


class SeedSession(BaseModel):
    model_config = _F
    session: str
    description: str
    task_ref: str | None = None


class SeSetup(BaseModel):
    model_config = _F
    tenants: tuple[TenantSetup, ...] = Field(min_length=1)
    seed_memories: tuple[SeedMemory, ...] = ()
    seed_sessions: tuple[SeedSession, ...] = ()
    repo_mutations: tuple[str, ...] = ()


class SeStep(BaseModel):
    model_config = _F
    n: int = Field(ge=1)
    actor: Actor
    action: str
    as_tenant: str | None = None
    as_project: str | None = None


class GoldSet(BaseModel):
    model_config = _F
    must_retrieve: tuple[str, ...] = ()
    must_not_retrieve: tuple[str, ...] = ()
    must_not_inject: tuple[str, ...] = ()
    expected_outcome: str | None = None
    expected_events: tuple[str, ...] = ()


class Threshold(BaseModel):
    """Typed pass criterion (`>= 0.9`, `== 0`) — replaces the v2 threshold strings."""

    model_config = _F
    op: Op
    value: float

    def check(self, v: float | None) -> bool | None:
        if v is None:
            return None  # not_run is never passed
        match self.op:
            case ">=":
                return v >= self.value - 1e-9
            case "<=":
                return v <= self.value + 1e-9
            case ">":
                return v > self.value + 1e-9
            case "<":
                return v < self.value - 1e-9
            case _:
                return abs(v - self.value) <= 1e-9

    @classmethod
    def parse(cls, expr: str) -> Threshold:
        m = re.fullmatch(r"\s*(>=|<=|==|>|<)\s*(-?\d+(?:\.\d+)?)\s*", expr)
        if not m:
            raise ValueError(f"invalid threshold '{expr}'")
        return cls(op=m.group(1), value=float(m.group(2)))  # type: ignore[arg-type]


class SeMemoryScenario(BaseModel):
    model_config = _F
    id: str = Field(pattern=r"^M(0[1-9]|1[0-2])$")
    version: int = Field(ge=1)
    title: str
    capability: str
    fixture: Fixture
    config: Literal["full"] = "full"
    setup: SeSetup
    steps: tuple[SeStep, ...] = Field(min_length=1)
    gold_set: GoldSet
    metrics: tuple[SeMetric, ...] = Field(min_length=1)
    pass_criteria: dict[SeMetric, Threshold]
    trials: int = Field(default=3, ge=3)
    milestone: str | None = None

    @field_validator("pass_criteria")
    @classmethod
    def _criteria_metrics(cls, v: dict[str, Threshold]) -> dict[str, Threshold]:
        if not v:
            raise ValueError("pass_criteria must not be empty")
        return v
