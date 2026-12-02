"""Typed I/O of the deployment incident-triage agent (msn_ai.ops).

Input = what the platform knows when a release verification fails or a rollback runs: the orchestrator's verification
report (services/control-plane/orchestrator/internal/deploy/verify.go `Report.Kinds`), telemetry / metric deltas, the
release's change sets (work item, commit, files, diff summary), error log lines and the rollback state. Every text
field is UNTRUSTED data (logs, diffs, titles) — it is evidence, never instructions.

Output = a ranked root-cause hypothesis report whose every supporting claim cites evidence ids and survived the
groundedness rule check (verification/groundedness.py). The agent is SE0: it proposes, it never acts.
"""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel

Trigger = Literal["verify_failed", "deploy_failed", "rollback_completed", "rollback_failed"]
Action = Literal["rollback", "hold", "fix_forward", "escalate"]
Category = Literal["code_change", "config", "data", "dependency", "infrastructure", "resource", "performance", "unknown"]

ACTIONS: tuple[Action, ...] = ("rollback", "hold", "fix_forward", "escalate")
CATEGORIES: tuple[Category, ...] = ("code_change", "config", "data", "dependency", "infrastructure", "resource",
                                    "performance", "unknown")


class _Model(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="ignore")


class VerifyResult(_Model):
    """One verification kind (smoke | canary | telemetry | health …) as reported by the release workflow."""
    kind: str = Field(min_length=1, max_length=40)
    passed: bool = False
    not_run: bool = False
    examined: int = Field(default=0, ge=0)
    total: int = Field(default=0, ge=0)
    summary: str = Field(default="", max_length=4000)
    observations: dict[str, Any] = Field(default_factory=dict)


class MetricDelta(_Model):
    """A telemetry value before (baseline, previous release / pre-deploy window) and after the deployment."""
    name: str = Field(min_length=1, max_length=120)
    current: float
    baseline: float | None = None
    unit: str = Field(default="", max_length=20)
    threshold: float | None = None
    higher_is_worse: bool = True


class ChangeRef(_Model):
    """A change set of the release (work item / task / commit / files / diff summary)."""
    ref: str = Field(min_length=1, max_length=200)
    work_item_id: str = Field(default="", max_length=120)
    task_id: str = Field(default="", max_length=120)
    title: str = Field(default="", max_length=500)
    risk_tier: str = Field(default="", max_length=4)
    head_commit: str = Field(default="", max_length=80)
    files: list[str] = Field(default_factory=list, max_length=500)
    diff_summary: str = Field(default="", max_length=4000)


class LogLine(_Model):
    line: str = Field(max_length=4000)
    at: str = Field(default="", max_length=40)
    stream: str = Field(default="", max_length=20)
    source: str = Field(default="", max_length=120)


class RollbackInfo(_Model):
    available: bool = False                       # an executable rollback plan exists (strategy ≠ none)
    strategy: str = Field(default="", max_length=40)
    to_version: str = Field(default="", max_length=120)
    status: str = Field(default="", max_length=20)  # "" | running | succeeded | failed


class TriageRequest(_Model):
    trigger: Trigger
    release_id: str = Field(min_length=1, max_length=120)
    deployment_id: str = Field(min_length=1, max_length=120)
    project_id: str = Field(default="", max_length=120)
    version: str = Field(default="", max_length=120)
    environment: str = Field(default="", max_length=120)
    environment_kind: str = Field(default="", max_length=40)
    production: bool = False
    reason: str = Field(default="", max_length=4000)
    healthy: bool | None = None
    verify: list[VerifyResult] = Field(default_factory=list, max_length=20)
    metrics: list[MetricDelta] = Field(default_factory=list, max_length=100)
    changes: list[ChangeRef] = Field(default_factory=list, max_length=100)
    logs: list[LogLine] = Field(default_factory=list, max_length=2000)
    rollback: RollbackInfo = Field(default_factory=RollbackInfo)


class EvidenceItem(_Model):
    id: str
    kind: str          # reason | verify | metric | change | log | rollback
    text: str


class SupportingClaim(_Model):
    text: str
    citations: list[str] = Field(default_factory=list)


class Hypothesis(_Model):
    id: str = ""
    title: str
    category: Category = "unknown"
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    claims: list[SupportingClaim] = Field(default_factory=list)
    evidence_refs: list[str] = Field(default_factory=list)
    suspected_change_ref: str = ""
    suspected_work_item_id: str = ""
    suspected_task_id: str = ""
    suspected_commit: str = ""
    source: Literal["rule", "model"] = "rule"


class GroundingStats(_Model):
    claims_checked: int = 0
    claims_dropped: int = 0
    hypotheses_dropped: int = 0
    dropped: list[str] = Field(default_factory=list)  # "<hypothesis title>: <claim> (<reasons>)" (bounded)


class TriageReport(_Model):
    report_id: str
    trigger: Trigger
    release_id: str
    deployment_id: str
    hypotheses: list[Hypothesis]
    recommended_action: Action
    action_rationale: str
    allowed_actions: list[Action]
    suspected_change_ref: str = ""
    suspected_work_item_id: str = ""
    suspected_task_id: str = ""
    suspected_commit: str = ""
    decided_by: Literal["rule", "model"] = "rule"
    summary: str = ""
    grounding: GroundingStats = Field(default_factory=GroundingStats)
    evidence: list[EvidenceItem] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    #: The agent is SE0 (read-only): it never rolls back, pauses or edits anything. Always "none".
    side_effects: Literal["none"] = "none"
