"""Signal collection for deployment triage (pure, deterministic): turns a `TriageRequest` into citable evidence items
with stable ids, classifies error log lines and changed files, and computes metric regressions.

Evidence ids (cited as `[id]` in claims, checked by verification/groundedness.py):
  reason            the failure / rollback reason reported by the release workflow
  verify:<kind>     one verification kind (smoke, canary, telemetry, health …)
  metric:<name>     a telemetry delta
  change:<ref>      a change set of the release
  log:<n>           an error log line (n = 1-based position in the request)
  rollback          the rollback plan / state
"""
from __future__ import annotations

import json
import re
from collections.abc import Iterable
from dataclasses import dataclass, field

from .models import Category, ChangeRef, EvidenceItem, MetricDelta, TriageRequest

MAX_LOG_EVIDENCE = 25
MAX_CHANGE_EVIDENCE = 30
_TEXT = 700

#: Error-signature → category (first match wins; ordered from most to least specific).
LOG_SIGNATURES: tuple[tuple[Category, re.Pattern[str]], ...] = (
    ("resource", re.compile(r"OOMKilled|out of memory|OutOfMemory|memory limit|no space left|disk (?:is )?full|ENOSPC|"
                            r"too many open files|CrashLoopBackOff", re.IGNORECASE)),
    ("config", re.compile(r"missing (?:required )?(?:env|environment|config|variable|setting)|invalid (?:config|configuration)|"
                          r"is not set|not configured|permission denied|ImagePullBackOff|ErrImagePull|"
                          r"CreateContainerConfigError|x509|certificate|unknown flag|no such file", re.IGNORECASE)),
    ("data", re.compile(r"migration|relation \S+ does not exist|column \S+ does not exist|duplicate key|"
                        r"violates \S+ constraint|deadlock detected|schema mismatch", re.IGNORECASE)),
    ("dependency", re.compile(r"connection refused|ECONNREFUSED|ETIMEDOUT|ECONNRESET|connection reset|no such host|"
                              r"ENOTFOUND|dial tcp|could not connect|upstream (?:connect )?error|503 service unavailable|"
                              r"deadline exceeded|i/o timeout", re.IGNORECASE)),
    ("code_change", re.compile(r"panic:|Traceback|\bException\b|TypeError|ReferenceError|NullPointer|nil pointer|"
                               r"undefined is not|segmentation fault|AttributeError|KeyError|unhandled rejection|"
                               r"assertion failed", re.IGNORECASE)),
)
_ERRORISH = re.compile(r"\b(?:error|err|fatal|crit(?:ical)?|exception|panic|failed|failure)\b", re.IGNORECASE)

#: Changed-file path → category (a change may touch several).
FILE_CATEGORIES: tuple[tuple[Category, re.Pattern[str]], ...] = (
    ("data", re.compile(r"(?:^|/)(?:migrations?|db|schema)(?:/|$)|\.sql$", re.IGNORECASE)),
    ("dependency", re.compile(r"(?:^|/)(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|go\.(?:mod|sum)|"
                              r"Cargo\.(?:toml|lock)|pyproject\.toml|uv\.lock|requirements[^/]*\.txt)$", re.IGNORECASE)),
    ("config", re.compile(r"(?:^|/)(?:deploy|helm|charts?|k8s|kubernetes|config|infra|terraform)(?:/|$)|"
                          r"\.(?:ya?ml|toml|ini|env|tf|properties)$|Dockerfile|compose\.", re.IGNORECASE)),
)
TIER_WEIGHT = {"T0": 0, "T1": 1, "T2": 2, "T3": 3, "T4": 4}


def clip(s: str, n: int = _TEXT) -> str:
    s = " ".join(str(s or "").split())
    return s if len(s) <= n else s[: n - 1] + "…"


def _num(x: float) -> str:
    return f"{x:g}"


def classify_log(line: str) -> Category | None:
    for cat, rx in LOG_SIGNATURES:
        if rx.search(line):
            return cat
    return None


def is_error_line(line: str, stream: str = "") -> bool:
    return classify_log(line) is not None or bool(_ERRORISH.search(line)) or stream == "stderr"


def change_categories(c: ChangeRef) -> set[Category]:
    out: set[Category] = set()
    for f in c.files:
        for cat, rx in FILE_CATEGORIES:
            if rx.search(f):
                out.add(cat)
    if not c.files or any(not any(rx.search(f) for _, rx in FILE_CATEGORIES) for f in c.files):
        out.add("code_change")
    return out


@dataclass(frozen=True)
class MetricFinding:
    metric: MetricDelta
    regressed: bool
    relative: float | None     # (current - baseline) / |baseline|, None without a usable baseline
    over_threshold: bool


def metric_finding(m: MetricDelta, min_relative: float = 0.2) -> MetricFinding:
    rel: float | None = None
    if m.baseline is not None and abs(m.baseline) > 1e-12:
        rel = (m.current - m.baseline) / abs(m.baseline)
    worse = (lambda d: d > 0) if m.higher_is_worse else (lambda d: d < 0)
    over = m.threshold is not None and ((m.current > m.threshold) if m.higher_is_worse else (m.current < m.threshold))
    drift = rel is not None and abs(rel) >= min_relative and worse(rel)
    zero_base = m.baseline is not None and abs(m.baseline) <= 1e-12 and worse(m.current - m.baseline) and m.current != 0
    return MetricFinding(m, bool(over or drift or zero_base), rel, bool(over))


def _metric_text(f: MetricFinding) -> str:
    m = f.metric
    u = m.unit
    base = "no baseline" if m.baseline is None else f"baseline {_num(m.baseline)}{u}"
    rel = "" if f.relative is None else f" ({'+' if f.relative >= 0 else ''}{_num(round(f.relative * 100, 1))}%)"
    thr = "" if m.threshold is None else f", threshold {_num(m.threshold)}{u}"
    verdict = "regressed" if f.regressed else "within bounds"
    return clip(f"metric {m.name} {verdict}: {base}, current {_num(m.current)}{u}{rel}{thr}")


def _verify_text(kind: str, passed: bool, not_run: bool, examined: int, total: int, summary: str, obs: dict[str, object]) -> str:
    state = "not run" if not_run else ("passed" if passed else "FAILED")
    o = json.dumps(obs, sort_keys=True, default=str)[:300] if obs else ""
    return clip(f"{kind} verification {state} ({examined}/{total}): {summary}" + (f" observations {o}" if o else ""))


def change_text(c: ChangeRef) -> str:
    files = ", ".join(c.files[:12]) + (f" (+{len(c.files) - 12} more)" if len(c.files) > 12 else "")
    parts = [f"change {c.ref}"]
    if c.work_item_id:
        parts.append(f"work item {c.work_item_id}")
    if c.task_id:
        parts.append(f"task {c.task_id}")
    if c.risk_tier:
        parts.append(f"tier {c.risk_tier}")
    if c.head_commit:
        parts.append(f"commit {c.head_commit}")
    head = " ".join(parts)
    return clip(f"{head}: {c.title}" + (f"; files: {files}" if files else "") + (f"; diff: {c.diff_summary}" if c.diff_summary else ""), 900)


@dataclass
class Signals:
    """Evidence + derived facts used by the rule baseline and the model prompt."""
    evidence: dict[str, EvidenceItem] = field(default_factory=dict)
    failed_verify: list[str] = field(default_factory=list)       # evidence ids of failed kinds
    not_run_verify: list[str] = field(default_factory=list)
    unhealthy: bool = False
    metrics: list[tuple[str, MetricFinding]] = field(default_factory=list)
    log_categories: dict[Category, list[str]] = field(default_factory=dict)  # category → log evidence ids
    error_log_ids: list[str] = field(default_factory=list)
    changes: dict[str, ChangeRef] = field(default_factory=dict)           # evidence id → change
    notes: list[str] = field(default_factory=list)

    def add(self, id_: str, kind: str, text: str) -> str:
        self.evidence[id_] = EvidenceItem(id=id_, kind=kind, text=text)
        return id_

    @property
    def regressed_metrics(self) -> list[str]:
        return [i for i, f in self.metrics if f.regressed]


def _safe_id(s: str) -> str:
    return re.sub(r"[^\w.:/#@\-]", "_", s)[:100] or "x"


def collect(req: TriageRequest) -> Signals:
    s = Signals()
    if req.reason.strip():
        s.add("reason", "reason", clip(f"deployment {req.deployment_id} of release {req.version or req.release_id} "
                                       f"on {req.environment or 'the environment'} ({req.trigger}): {req.reason}"))
    if req.healthy is False:
        s.unhealthy = True
    for v in req.verify:
        vid = s.add(f"verify:{_safe_id(v.kind)}", "verify",
                    _verify_text(v.kind, v.passed, v.not_run, v.examined, v.total, v.summary, v.observations))
        if v.not_run:
            s.not_run_verify.append(vid)
        elif not v.passed:
            s.failed_verify.append(vid)
            if "health_probes" in v.observations or "never became healthy" in v.summary:
                s.unhealthy = True
    if s.not_run_verify:
        s.notes.append(f"verification kinds not run: {', '.join(x.split(':', 1)[1] for x in s.not_run_verify)} "
                       "(not_run is never a pass)")
    for m in req.metrics:
        f = metric_finding(m)
        mid = s.add(f"metric:{_safe_id(m.name)}", "metric", _metric_text(f))
        s.metrics.append((mid, f))
    seen_sigs: set[str] = set()
    for n, ln in enumerate(req.logs, start=1):
        if len(s.error_log_ids) >= MAX_LOG_EVIDENCE:
            s.notes.append(f"error log evidence capped at {MAX_LOG_EVIDENCE} lines")
            break
        if not is_error_line(ln.line, ln.stream):
            continue
        sig = re.sub(r"\d+", "#", ln.line.lower())[:160]
        if sig in seen_sigs:
            continue
        seen_sigs.add(sig)
        where = "/".join(x for x in (ln.source, ln.stream) if x)
        lid = s.add(f"log:{n}", "log", clip(f"log{f' [{where}]' if where else ''}{f' {ln.at}' if ln.at else ''}: {ln.line}"))
        s.error_log_ids.append(lid)
        cat = classify_log(ln.line)
        if cat:
            s.log_categories.setdefault(cat, []).append(lid)
    for c in req.changes[:MAX_CHANGE_EVIDENCE]:
        cid = s.add(f"change:{_safe_id(c.ref)}", "change", change_text(c))
        s.changes[cid] = c
    if len(req.changes) > MAX_CHANGE_EVIDENCE:
        s.notes.append(f"{len(req.changes) - MAX_CHANGE_EVIDENCE} change(s) beyond {MAX_CHANGE_EVIDENCE} not analysed")
    rb = req.rollback
    if rb.available or rb.status or rb.strategy:
        s.add("rollback", "rollback", clip(f"rollback plan {rb.strategy or 'unknown'}"
                                           f"{f' to {rb.to_version}' if rb.to_version else ''}: "
                                           f"{'available' if rb.available else 'not available'}"
                                           f"{f', status {rb.status}' if rb.status else ''}"))
    return s


def terms_of(texts: Iterable[str]) -> set[str]:
    from msn_ai.core.evidence_text import content_terms

    out: set[str] = set()
    for t in texts:
        out |= content_terms(t)
    return out
