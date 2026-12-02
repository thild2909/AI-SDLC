"""Typed I/O of the Code Review Agent (docs/modules/reviews.md). The diff is untrusted DATA everywhere."""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

Severity = Literal["critical", "high", "medium", "low", "info"]
Category = Literal["correctness", "security", "perf", "style", "test"]
FindingSource = Literal["analyzer", "llm", "security"]
#: architecture_rules = ADR conformance (msn_ai.review.adr_conformance); only produced when a policy source is configured
#: iac_scan = Infrastructure-as-Code analyzer (msn_ai.review.iac); reported when IaC is touched and always from T3
CheckMethod = Literal["secret_scan", "sca", "sast", "iac_scan", "dast", "docs_links", "api_docs_sync", "architecture_rules"]
CheckResult = Literal["passed", "failed", "not_run"]
SEVERITY_RANK: dict[str, int] = {"critical": 4, "high": 3, "medium": 2, "low": 1, "info": 0}


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class DiffLine(_Model):
    kind: Literal["context", "add", "del"]
    text: str
    old_line: int | None = None
    new_line: int | None = None


class DiffHunk(_Model):
    old_start: int
    old_lines: int
    new_start: int
    new_lines: int
    lines: tuple[DiffLine, ...]


class DiffFile(_Model):
    old_path: str | None
    new_path: str | None
    status: Literal["added", "modified", "deleted", "renamed", "copied"]
    binary: bool = False
    hunks: tuple[DiffHunk, ...] = ()

    @property
    def path(self) -> str:
        return self.new_path or self.old_path or ""

    def added(self) -> list[tuple[int, str]]:
        """(new line number, text) of every added line."""
        return [(ln.new_line or 0, ln.text) for h in self.hunks for ln in h.lines if ln.kind == "add"]

    def removed(self) -> list[tuple[int, str]]:
        return [(ln.old_line or 0, ln.text) for h in self.hunks for ln in h.lines if ln.kind == "del"]

    def new_side(self) -> list[tuple[int, str, bool]]:
        """(new line, text, is_added) for context + added lines, in order."""
        return [(ln.new_line or 0, ln.text, ln.kind == "add") for h in self.hunks for ln in h.lines if ln.kind != "del"]


class Finding(_Model):
    source: FindingSource
    rule_id: str
    severity: Severity
    category: Category
    file: str
    line: int = 0
    title: str
    rationale: str
    suggested_patch: str = ""
    #: LLM findings only: groundedness against the diff (verification/groundedness.py rule twin). False = the finding
    #: names code symbols that occur neither in its file's diff nor in its own suggested patch; None = not checked.
    grounded: bool | None = None
    ungrounded_symbols: tuple[str, ...] = ()


class SecurityCheck(_Model):
    method: CheckMethod
    result: CheckResult
    examined: int = 0
    total: int = 0
    summary: str = ""
    findings: tuple[Finding, ...] = ()
    rule_set_version: str = ""
    limitations: tuple[str, ...] = ()


class ReviewInput(_Model):
    tenant_id: str
    project_id: str = ""
    principal: str = ""
    change_set_id: str
    revision: int = 1
    unified_diff: str
    task_id: str = ""
    risk_tier: str = "T1"
    skip_llm: bool = False
    acceptance_criteria: tuple[str, ...] = ()
    title: str = ""
    #: preview / staging deployment of the change (http/https); when set the DAST probe suite produces a `dast` check
    preview_url: str = ""


class ReviewReport(_Model):
    findings: tuple[Finding, ...] = ()
    checks: tuple[SecurityCheck, ...] = ()
    llm_status: Literal["completed", "skipped", "failed"] = "skipped"
    llm_model: str = ""
    llm_error: str = ""
    analyzers: tuple[str, ...] = ()
    guard_used: bool = False


# ---------------------------------------------------------------- LLM output contract (validated; never trusted)
class LlmFinding(BaseModel):
    severity: Severity
    category: Category
    file: str = Field(min_length=1, max_length=1000)
    line: int = Field(default=0, ge=0)
    title: str = Field(min_length=1, max_length=300)
    rationale: str = Field(min_length=1, max_length=4000)
    suggested_patch: str = Field(default="", max_length=20000)


class LlmReview(BaseModel):
    findings: list[LlmFinding] = Field(default_factory=list, max_length=50)
    summary: str = Field(default="", max_length=2000)
