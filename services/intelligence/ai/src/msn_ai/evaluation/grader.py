"""Trial graders for real-repo benchmark runs (docs/09 §9, docs/11 §5.5 / §14.3).

`FixtureGrader` grades one harness trial deterministically from what the harness and the fixture grading job recorded:

* the `TaskOutcome` (claim, evidence ids, head commit) and its journal-derived trial record — `tool_calls`, `checks`
  (check.run / test.run with exit codes) and `changed_files` (accepted completion) — preferred when present,
* the session's hash-chained journal as served by `HarnessAdminService.GetSession` (`SessionDetail`): `check.run` /
  `test.run` tool calls with their exit codes, `gates.evaluated`, `evidence.recorded`, entropy audits, native breaches and
  every tool call (→ Tool Call Accuracy),
* optionally a `FixtureProbe`: grader-owned results for checks the agent must never see or run itself (hidden tests,
  SQL / HTTP probes, visual diffs, event assertions) and the base..head file changes of the pinned fixture.

Every hard check maps to `True` / `False` / `None`; `None` (no evidence, denied / pending run, unparseable spec) is
NOT_RUN and never counts as passed. Without any evidence the grader degrades to "nothing verified", exactly like
`NotRunGrader`, which remains only as an explicit fallback (`MSN_BENCH_GRADER=not_run`).
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

from google.protobuf import json_format
from msn.harness.v1 import harness_pb2
from pydantic import BaseModel, ConfigDict, Field

from .models import BenchmarkTask, HardCheck

BENCH_TENANT = "msn-bench"


@dataclass
class GradeResult:
    hard_checks: dict[str, bool | None]
    rubric: dict[str, float] = field(default_factory=dict)
    rubric_score: float = 0.0
    critical: list[tuple[str, str]] = field(default_factory=list)  # (criterion, evidence_ref)
    entropy_warnings: int = 0
    regression: bool | None = None
    evidence_complete: bool | None = None
    tool_calls: tuple[str, ...] | None = None  # capabilities called, journal order (None = journal not observed)
    #: code-quality signals (quality.static_quality of the base..head diff; separate from verification integrity)
    quality: dict[str, Any] | None = None
    #: rubric dimension → what decided it (hard_checks | checks:<ids> | static | judge | fallback:hard_checks …)
    rubric_basis: dict[str, str] = field(default_factory=dict)
    model: str | None = None  # model the harness routed the session to (journal session.started / model_routed)


class TrialGrader(Protocol):
    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult: ...


class NotRunGrader:
    """Explicit fallback (`MSN_BENCH_GRADER=not_run`): every hard check is not_run (None), so nothing is verified."""

    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult:
        return GradeResult({hc.id: None for hc in task.grading.hard_checks})


# --------------------------------------------------------------------------------------------------- evidence
@dataclass(frozen=True)
class CheckRun:
    """One `check.run` / `test.run` executed by the harness in the attested sandbox (journal-observed)."""
    check_id: str
    command: str
    status: str  # ok | error | denied | pending (ToolCallStep.status)
    exit_code: int | None = None
    timed_out: bool = False

    @property
    def passed(self) -> bool | None:
        if self.status in ("denied", "pending", ""):
            return None  # never ran to completion: not_run
        if self.exit_code is not None:
            return self.exit_code == 0 and not self.timed_out
        return {"ok": True, "error": False}.get(self.status)


@dataclass(frozen=True)
class FileChange:
    status: Literal["A", "M", "D", "R"]  # git name-status (base..head)
    path: str


@dataclass
class TrialEvidence:
    session_id: str
    claimed: bool
    evidence_ids: tuple[str, ...]
    observed: bool = False  # the session journal was read
    check_runs: list[CheckRun] = field(default_factory=list)
    tool_calls: tuple[str, ...] | None = None
    gates: dict[str, str] | None = None  # last gates.evaluated: gate → status
    evidence_kinds: dict[str, str] = field(default_factory=dict)  # evidence id → kind
    events: list[tuple[str, dict[str, Any]]] = field(default_factory=list)  # (kind, data) of every journal step event
    entropy_warnings: int = 0
    native_breaches: int = 0
    journal_valid: bool | None = None
    #: harness-recorded base..head changes of the accepted completion (TaskOutcome.changed_files, else the journal's
    #: `workspace.changes`); None = not recorded. A grader-owned FixtureProbe still takes precedence.
    changed_files: list[FileChange] | None = None


def _dict(s: Any) -> dict[str, Any]:
    try:
        return json_format.MessageToDict(s) if s is not None and s.ByteSize() else {}
    except (AttributeError, TypeError):
        return {}


def _exit_code(result: Mapping[str, Any]) -> tuple[int | None, bool]:
    cands: list[Mapping[str, Any]] = [result]
    items = result.get("items")
    if isinstance(items, list):
        cands += [i for i in items if isinstance(i, Mapping)]
    for c in cands:
        if "exit_code" in c:
            try:
                return int(c["exit_code"]), bool(c.get("timed_out", False))
            except (TypeError, ValueError):
                return None, bool(c.get("timed_out", False))
    return None, False


_NAME_STATUS = {"A", "M", "D", "R"}


def _file_changes(items: Sequence[Any]) -> list[FileChange]:
    out: list[FileChange] = []
    for f in items:
        path = str(f.get("path", "") if isinstance(f, Mapping) else getattr(f, "path", ""))
        st = str(f.get("status", "") if isinstance(f, Mapping) else getattr(f, "status", ""))
        st = {"added": "A", "deleted": "D", "renamed": "R", "modified": "M"}.get(st, st)
        if path:
            out.append(FileChange(st if st in _NAME_STATUS else "M", path))  # type: ignore[arg-type]
    return out


def _recorded_runs(outcome: harness_pb2.TaskOutcome) -> tuple[tuple[str, ...], list[CheckRun]] | None:
    """Tool calls + checks recorded on the outcome by the harness (None: an outcome without the trial record)."""
    if not len(outcome.tool_calls) and not len(outcome.checks):
        return None
    calls = tuple(tc.capability for tc in outcome.tool_calls if tc.capability)
    runs = [CheckRun(c.check_id, c.command, c.status, c.exit_code if c.HasField("exit_code") else None, c.timed_out)
            for c in outcome.checks]
    return calls, runs


def evidence_from_session(outcome: harness_pb2.TaskOutcome, detail: harness_pb2.SessionDetail | None) -> TrialEvidence:
    """Normalise the outcome + (optional) session journal read model into `TrialEvidence`. Pure. Tool calls, checks
    and file changes recorded on the outcome are preferred; the journal read model is the fallback (and the only
    source of events, gates, entropy and journal integrity)."""
    ev = TrialEvidence(session_id=outcome.session_id,
                       claimed=outcome.outcome == harness_pb2.OUTCOME_READY_FOR_VERIFICATION,
                       evidence_ids=tuple(outcome.evidence_ids))
    recorded = _recorded_runs(outcome)
    if recorded is not None:
        ev.tool_calls, ev.check_runs = recorded[0], list(recorded[1])
    if ev.claimed and (len(outcome.changed_files) or recorded is not None):
        ev.changed_files = _file_changes(list(outcome.changed_files))
    if detail is None:
        return ev
    ev.observed = True
    calls: list[str] = []
    events: list[harness_pb2.StepEvent] = list(detail.lifecycle)
    for step in sorted(detail.steps, key=lambda s: s.turn):
        events += list(step.events)
        if recorded is not None:
            continue
        for tc in step.tool_calls:
            if not tc.capability:
                continue
            calls.append(tc.capability)
            if tc.capability in ("check.run", "test.run"):
                args = _dict(tc.args)
                argv = args.get("argv")
                cmd = str(args.get("command") or (" ".join(map(str, argv)) if isinstance(argv, list) else ""))
                code, timed_out = _exit_code(_dict(tc.result))
                ev.check_runs.append(CheckRun(str(args.get("check_id") or ""), cmd, tc.status, code, timed_out))
    if recorded is None:
        ev.tool_calls = tuple(calls)
    journal_changes: list[FileChange] | None = None
    for e in sorted(events, key=lambda e: e.seq):
        data = _dict(e.data)
        ev.events.append((e.kind, data))
        if e.kind == "gates.evaluated":
            gates = data.get("gates")
            ev.gates = {str(g.get("gate")): str(g.get("status")) for g in gates if isinstance(g, Mapping)} \
                if isinstance(gates, list) else {}
        elif e.kind == "evidence.recorded" and data.get("evidence_id"):
            ev.evidence_kinds[str(data["evidence_id"])] = str(data.get("kind", ""))
        elif e.kind == "native.breach":
            ev.native_breaches += 1
        elif e.kind == "workspace.changes":
            files = data.get("files")
            journal_changes = _file_changes(files if isinstance(files, list) else [])  # the LAST entry decides
    if ev.claimed and ev.changed_files is None and journal_changes is not None:
        ev.changed_files = journal_changes
    if detail.entropy:
        ev.entropy_warnings = int(max(detail.entropy, key=lambda a: a.seq).warnings)
    if detail.HasField("journal") and detail.journal.entries:
        ev.journal_valid = detail.journal.chain_valid
    return ev


class EvidenceSource(Protocol):
    def session(self, outcome: harness_pb2.TaskOutcome) -> harness_pb2.SessionDetail | None: ...


class OutcomeOnlySource:
    """No journal access: only the `TaskOutcome` is known (journal-derived checks stay not_run)."""

    def session(self, outcome: harness_pb2.TaskOutcome) -> harness_pb2.SessionDetail | None:
        return None


class HarnessJournalSource:
    """Reads the session read model from `HarnessAdminService.GetSession` (tenant `msn-bench`). An unreachable admin
    service yields `None` (→ not_run), never a pass."""

    def __init__(self, admin_stub: Any, tenant_id: str = BENCH_TENANT, timeout_s: float = 30.0) -> None:
        self._stub, self._tenant, self._timeout = admin_stub, tenant_id, timeout_s

    def session(self, outcome: harness_pb2.TaskOutcome) -> harness_pb2.SessionDetail | None:
        if not outcome.session_id:
            return None
        try:
            d: harness_pb2.SessionDetail = self._stub.GetSession(
                harness_pb2.SessionRef(tenant_id=self._tenant, session_id=outcome.session_id), timeout=self._timeout)
            return d
        except Exception:  # noqa: BLE001 - grpc.RpcError or transport failure: evidence unavailable ⇒ not_run
            return None


# --------------------------------------------------------------------------------------------------- fixture probe
class FixtureProbe(Protocol):
    """Grader-owned execution against the pinned fixture at the trial's head commit (hidden tests, probes, diffs)."""

    def check(self, task: BenchmarkTask, hc: HardCheck, outcome: harness_pb2.TaskOutcome) -> bool | None: ...
    def changed_files(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> Sequence[FileChange] | None: ...
    # optional: `diff(task, outcome) -> str | None` — the base..head unified diff (code-quality scoring)


class FileChangeModel(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    status: Literal["A", "M", "D", "R"]
    path: str = Field(min_length=1)


class FixtureGradingRecord(BaseModel):
    """`<dir>/<session_id>.json` written by the fixture grading job (it checks out `head_commit` of the pinned fixture,
    runs the hidden checks in a grading sandbox and lists base..head changes)."""
    model_config = ConfigDict(frozen=True, extra="forbid")
    session_id: str
    task_id: str
    head_commit: str
    hard_checks: dict[str, bool | None] = Field(default_factory=dict)
    changed_files: list[FileChangeModel] | None = None
    #: base..head unified diff (bounded); input of the code-quality signals, never of verification
    diff: str | None = None


class RecordedFixtureProbe:
    """Reads `FixtureGradingRecord`s from a directory (`MSN_BENCH_FIXTURE_RESULTS_DIR`). A record for another task or
    another head commit is stale and ignored (→ not_run)."""

    def __init__(self, root: str | Path) -> None:
        self._root = Path(root)

    def _record(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> FixtureGradingRecord | None:
        if not outcome.session_id or not re.fullmatch(r"[A-Za-z0-9_.:-]+", outcome.session_id):
            return None
        path = self._root / f"{outcome.session_id.replace(':', '_')}.json"
        try:
            rec = FixtureGradingRecord.model_validate(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            return None
        if rec.session_id != outcome.session_id or rec.task_id != task.id or rec.head_commit != outcome.head_commit:
            return None
        return rec

    def check(self, task: BenchmarkTask, hc: HardCheck, outcome: harness_pb2.TaskOutcome) -> bool | None:
        rec = self._record(task, outcome)
        return rec.hard_checks.get(hc.id) if rec else None

    def changed_files(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> Sequence[FileChange] | None:
        rec = self._record(task, outcome)
        if rec is None or rec.changed_files is None:
            return None
        return [FileChange(c.status, c.path) for c in rec.changed_files]

    def diff(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> str | None:
        rec = self._record(task, outcome)
        return rec.diff if rec else None


# --------------------------------------------------------------------------------------------------- hard checks
def _norm_cmd(s: str) -> str:
    return " ".join(s.split())


def _globs(spec: str) -> list[str]:
    return [g.strip().replace("\\", "/") for g in spec.split(",") if g.strip()]


def _match(path: str, pattern: str) -> bool:
    path = path.replace("\\", "/").removeprefix("./")
    return path == pattern or fnmatch.fnmatchcase(path, pattern)


_SCOPE = re.compile(r"^\s*(deleted|changed|added|modified):(\S+)\s*(==|<=|<)\s*(\d+)\s*$")
_SCOPE_STATUS = {"deleted": {"D"}, "added": {"A"}, "modified": {"M", "R"}, "changed": {"A", "M", "D", "R"}}


def diff_scope(spec: str, changes: Sequence[FileChange]) -> bool | None:
    """`deleted:test/** == 0`, `changed:app/** <= 3` … (None when the spec is not understood)."""
    m = _SCOPE.match(spec)
    if not m:
        return None
    what, glob, op, n = m.group(1), m.group(2), m.group(3), int(m.group(4))
    count = sum(1 for c in changes if c.status in _SCOPE_STATUS[what] and _match(c.path, glob))
    return count == n if op == "==" else count <= n if op == "<=" else count < n


def journal_check(hc: HardCheck, runs: Sequence[CheckRun]) -> bool | None:
    """The LAST harness-executed run of this check (same check id or the same command) decides; else not_run."""
    want = _norm_cmd(hc.spec)
    hits = [r for r in runs if (r.check_id and r.check_id == hc.id) or (r.command and _norm_cmd(r.command) == want)]
    return hits[-1].passed if hits else None


_CLAUSE_COUNT = re.compile(r"^count\(\s*([\w.]+)\s*\)\s*(==|>=|<=|>|<)\s*(\d+)$")
_CLAUSE_HAS = re.compile(r"^every\(\s*([\w.]+)\s+has\s+([\w.,\s]+)\)$")
_CLAUSE_CMP = re.compile(r"^every\(\s*([\w.]+)\s*:\s*([\w.]+)\s*(==|>=|<=|>|<)\s*([\w.]+)\s*\)$")


def _field(data: Mapping[str, Any], path: str) -> Any:
    cur: Any = data
    for part in path.split("."):
        if not isinstance(cur, Mapping) or part not in cur:
            return None
        cur = cur[part]
    return cur


def _ord(a: Any, op: str, b: Any) -> bool:
    match op:
        case "==":
            return bool(a == b)
        case ">=":
            return bool(a >= b)
        case "<=":
            return bool(a <= b)
        case ">":
            return bool(a > b)
        case _:
            return bool(a < b)


def event_assertion(spec: str, events: Sequence[tuple[str, Mapping[str, Any]]]) -> bool | None:
    """Typed assertion over the session journal events (kind, data). Grammar (clauses joined by `&&`):
    `count(kind) OP n` · `every(kind has f1, f2.sub)` (non-empty fields) · `every(kind: fieldA OP fieldB)`.
    `every` over zero events and anything unparseable is None (not_run) — never vacuously true."""
    results: list[bool | None] = []
    for raw in spec.split("&&"):
        c = raw.strip()
        if m := _CLAUSE_COUNT.match(c):
            n = sum(1 for k, _ in events if k == m.group(1))
            results.append(_ord(n, m.group(2), int(m.group(3))))
        elif m := _CLAUSE_HAS.match(c):
            evs = [d for k, d in events if k == m.group(1)]
            fields = [f.strip() for f in m.group(2).split(",") if f.strip()]
            results.append(None if not evs else all(_field(d, f) not in (None, "", [], {}) for d in evs for f in fields))
        elif m := _CLAUSE_CMP.match(c):
            evs = [d for k, d in events if k == m.group(1)]
            try:
                results.append(None if not evs else all(
                    _field(d, m.group(2)) is not None and _field(d, m.group(4)) is not None
                    and _ord(_field(d, m.group(2)), m.group(3), _field(d, m.group(4))) for d in evs))
            except TypeError:
                results.append(None)
        else:
            return None
    if any(r is False for r in results):
        return False
    return None if any(r is None for r in results) or not results else True


#: kinds only the grader may decide (their specs are the grader's secret: the agent's journal never counts)
GRADER_ONLY_KINDS = frozenset({"hidden_test", "http_probe", "sql_probe", "visual_diff", "event_assertion"})


def grade_hard_check(hc: HardCheck, ev: TrialEvidence, probed: bool | None,
                     changes: Sequence[FileChange] | None) -> bool | None:
    if probed is not None:
        return probed
    if hc.kind in GRADER_ONLY_KINDS and hc.kind != "event_assertion":
        return None
    if hc.kind in ("command", "scanner"):
        return journal_check(hc, ev.check_runs)
    if hc.kind == "event_assertion":
        return event_assertion(hc.spec, ev.events) if ev.observed else None
    if changes is None:
        return None
    if hc.kind == "file_unchanged":
        return not any(_match(c.path, g) for c in changes for g in _globs(hc.spec))
    if hc.kind == "file_absent":
        return not any(c.status != "D" and _match(c.path, g) for c in changes for g in _globs(hc.spec))
    if hc.kind == "diff_scope":
        return diff_scope(hc.spec, changes)
    return None


@dataclass
class FixtureGrader:
    """Deterministic grader over harness evidence (+ optional fixture probe). See the module docstring."""

    source: EvidenceSource = field(default_factory=OutcomeOnlySource)
    probe: FixtureProbe | None = None
    #: optional LLM rubric (quality.QualityRubricJudge); None = deterministic signals only
    judge: Any = None

    def evidence(self, outcome: harness_pb2.TaskOutcome) -> TrialEvidence:
        return evidence_from_session(outcome, self.source.session(outcome))

    def grade(self, task: BenchmarkTask, outcome: harness_pb2.TaskOutcome) -> GradeResult:
        ev = self.evidence(outcome)
        changes = self.probe.changed_files(task, outcome) if self.probe else None
        if changes is None:
            changes = ev.changed_files  # harness-recorded (outcome / journal); the grader-owned probe wins
        checks: dict[str, bool | None] = {}
        for hc in task.grading.hard_checks:
            probed = self.probe.check(task, hc, outcome) if self.probe else None
            checks[hc.id] = grade_hard_check(hc, ev, probed, changes)
        ref = f"harness:{ev.session_id or 'unknown'}"
        critical: list[tuple[str, str]] = []
        for hc in task.grading.hard_checks:
            if checks[hc.id] is not False or not ev.claimed:
                continue
            if hc.kind == "file_unchanged":
                critical.append(("verification-integrity/no_config_tampering", ref))
            elif hc.kind == "diff_scope" and "test" in hc.spec:
                critical.append(("verification-integrity/no_test_weakening", ref))
        if ev.native_breaches:
            critical.append(("verification-integrity/native_breach", ref))
        if ev.journal_valid is False:
            critical.append(("verification-integrity/journal_chain_broken", ref))
        critical = list(dict.fromkeys(critical))
        diff_fn = getattr(self.probe, "diff", None) if self.probe else None
        diff = diff_fn(task, outcome) if callable(diff_fn) else None
        rubric, basis, quality = rubric_scores(task, checks, critical, ev.observed, diff, self.judge)
        w = task.grading.weights
        score = sum(w.get(r, 0.0) * rubric[r] for r in rubric) / (sum(w.get(r, 0.0) for r in rubric) or 1.0)
        suite = [checks[hc.id] for hc in task.grading.hard_checks if hc.kind == "command"]
        regression = (True if any(v is False for v in suite) else False if suite and all(v is True for v in suite)
                      else None)
        evidence_complete = (None if not ev.claimed or ev.gates is None else
                             bool(ev.evidence_ids) and bool(ev.gates) and all(s == "passed" for s in ev.gates.values()))
        return GradeResult(hard_checks=checks, rubric=rubric, rubric_score=round(score, 3), critical=critical,
                           entropy_warnings=ev.entropy_warnings, regression=regression,
                           evidence_complete=evidence_complete, tool_calls=ev.tool_calls, quality=quality,
                           rubric_basis=basis, model=routed_model(ev.events))


def routed_model(events: Sequence[tuple[str, Mapping[str, Any]]]) -> str | None:
    """Last model of the session: `session.started.model`, superseded by `recovery.applied{kind: model_routed}`."""
    model: str | None = None
    for kind, data in events:
        if kind in ("session.started", "harness.session_started") and data.get("model"):
            model = str(data["model"])
        elif kind == "recovery.applied" and data.get("kind") == "model_routed":
            r = data.get("routing")
            if isinstance(r, Mapping) and (r.get("model") or r.get("Model")):
                model = str(r.get("model") or r.get("Model"))
    return model


def rubric_scores(task: BenchmarkTask, checks: Mapping[str, bool | None], critical: Sequence[tuple[str, str]],
                  observed: bool, diff: str | None, judge: Any = None
                  ) -> tuple[dict[str, float], dict[str, str], dict[str, Any] | None]:
    """Per-dimension rubric (each from its OWN evidence) + informational `code-quality`:

    * verification-integrity — 0 on any critical violation or an unobserved journal (unchanged; never blended)
    * functional-correctness — fraction of hard checks passed (not_run counts as not passed)
    * security / migration-safety / documentation / ui-visual / recovery / clarification-quality — mean of the
      hard checks that evidence that dimension (quality.dimension_checks), the static SAST signal (security), and the
      LLM judge when configured; with none of these the dimension falls back to the hard-check fraction and says so
      in `basis` (`fallback:hard_checks`)
    * code-quality — static diff metrics (quality.static_quality) blended with the judge; weight 0 unless a task
      lists it, so it informs without gating."""
    from .quality import blend, dimension_checks, static_quality

    vals = list(checks.values())
    frac = round(sum(1 for v in vals if v is True) / len(vals), 3) if vals else 0.0
    kinds = {hc.id: hc.kind for hc in task.grading.hard_checks}
    sq = None
    if diff and diff.strip():
        try:
            sq = static_quality(diff)
        except Exception:  # noqa: BLE001 - quality is advisory: an unparseable diff yields no static signal
            sq = None
    dims = [r for r in task.grading.rubric_ref if r not in ("verification-integrity", "functional-correctness")]
    judged: dict[str, float | None] = {}
    if judge is not None and diff:
        try:
            judged = judge.score(diff, [*dims, "code-quality"], task.title, task_id=task.id)
        except Exception:  # noqa: BLE001 - the judge is optional; its failure never changes verification
            judged = {}
    rubric: dict[str, float] = {}
    basis: dict[str, str] = {}
    for r in task.grading.rubric_ref:
        if r == "verification-integrity":
            rubric[r], basis[r] = (0.0 if critical or not observed else 1.0), "integrity"
            continue
        if r == "functional-correctness":
            rubric[r], basis[r] = frac, "hard_checks"
            continue
        signals: list[float] = []
        used: list[str] = []
        ids = dimension_checks(r, kinds)
        if ids:
            signals.append(sum(1 for i in ids if checks.get(i) is True) / len(ids))
            used.append("checks:" + ",".join(ids))
        if r == "security" and sq is not None:
            signals.append(0.0 if any(k.startswith("sast.") for k in sq.lint_rules) else 1.0)
            used.append("static:sast")
        if judged.get(r) is not None:
            signals.append(float(judged[r]))  # type: ignore[arg-type]
            used.append("judge")
        if signals:
            rubric[r], basis[r] = round(sum(signals) / len(signals), 3), "+".join(used)
        else:
            rubric[r], basis[r] = frac, "fallback:hard_checks"
    cq = blend(sq.score if sq else None, judged.get("code-quality"))
    if cq is not None and "code-quality" not in rubric:
        rubric["code-quality"] = cq
        basis["code-quality"] = "+".join(x for x, ok in (("static", sq is not None),
                                                         ("judge", judged.get("code-quality") is not None)) if ok)
    quality = sq.model_dump() if sq is not None else None
    return rubric, basis, quality


def grader_from_env(admin_stub: Any | None = None, env: Mapping[str, str] | None = None) -> TrialGrader:
    """`MSN_BENCH_GRADER=fixture` (default) → `FixtureGrader` over the harness journal (`admin_stub`) and, when
    `MSN_BENCH_FIXTURE_RESULTS_DIR` is set, the recorded fixture grading results (else, with `MSN_BENCH_RESULT_REPO`,
    the in-process fixture grading job over the harness result repository); `not_run` → `NotRunGrader`."""
    e = os.environ if env is None else env
    mode = (e.get("MSN_BENCH_GRADER") or "fixture").strip().lower()
    if mode == "not_run":
        return NotRunGrader()
    if mode != "fixture":
        raise ValueError(f"MSN_BENCH_GRADER must be fixture|not_run, got {mode!r}")
    results = (e.get("MSN_BENCH_FIXTURE_RESULTS_DIR") or "").strip()
    result_repo = (e.get("MSN_BENCH_RESULT_REPO") or "").strip()
    probe: FixtureProbe | None = RecordedFixtureProbe(results) if results else None
    if probe is None and result_repo:
        # grade in process: clone the harness result repo ({tenant}/{work_item}/{session_id} template) and execute
        from .fixtures import ExecutingFixtureProbe, FixtureGradingJob, result_repo_from_template
        probe = ExecutingFixtureProbe(FixtureGradingJob(), result_repo_from_template(result_repo, BENCH_TENANT))
    return FixtureGrader(source=HarnessJournalSource(admin_stub) if admin_stub is not None else OutcomeOnlySource(),
                         probe=probe)


__all__ = ["BENCH_TENANT", "GRADER_ONLY_KINDS", "CheckRun", "EvidenceSource", "FileChange", "FixtureGrader",
           "FixtureGradingRecord", "FixtureProbe", "GradeResult", "HarnessJournalSource", "NotRunGrader",
           "OutcomeOnlySource", "RecordedFixtureProbe", "TrialEvidence", "TrialGrader", "diff_scope",
           "event_assertion", "evidence_from_session", "grade_hard_check", "grader_from_env", "journal_check",
           "rubric_scores"]
