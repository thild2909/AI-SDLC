"""Failure Attribution Engine (docs/06 §6.2):

1. rule layer (always, deterministic) → 2. code-index / lockfile check (DEPENDENCY_API via the KnowledgeService),
flaky history, differential re-run on a clean env → 3. failure-memory lookup → 4. optional closed-question judge
(shadow or active) → class + confidence + root cause + recovery plan.
Below `unknown_threshold` the class is UNKNOWN (escalate with diagnostic package). POLICY / BUDGET detected with
confidence ≥ 0.85 always win and skip re-runs, memory and judge (they must never be retried).
"""
from __future__ import annotations

import re
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Literal, TypeVar

from ..core.vocabulary import DecidedBy
from ..knowledge.model import Clock, iso, system_clock
from .flaky import detect_flaky
from .judge import CLOSED_QUESTIONS, aggregate_closed_answers
from .recovery import PlanContext, plan_recovery
from .rules import package_name, pick_best, run_rules
from .signature import error_signature, root_cause_key
from .types import (
    AttributionRecord,
    Candidate,
    ClosedQuestionModel,
    DifferentialRerunner,
    FailureClass,
    FailureInput,
    FailureMemory,
    FailureMemoryHit,
    RunHistoryProvider,
    SymbolIndex,
)

FC = FailureClass
JudgeMode = Literal["off", "shadow", "active"]
_SAFETY = (FC.POLICY, FC.BUDGET)
T = TypeVar("T")


@dataclass
class EngineDeps:
    clock: Clock = system_clock
    id_gen: Callable[[], str] = field(default=lambda: f"fa_{uuid.uuid4().hex[:24]}")
    rerunner: DifferentialRerunner | None = None
    symbols: SymbolIndex | None = None
    history: RunHistoryProvider | None = None
    memory: FailureMemory | None = None
    judge: ClosedQuestionModel | None = None
    judge_mode: JudgeMode | None = None  # default: "shadow" when a judge is configured
    unknown_threshold: float = 0.5
    rerun_repetitions: int = 3


def pick_safe(cands: list[Candidate]) -> Candidate | None:
    """Safety classes win whenever confidently detected: they must never be retried."""
    for cls in _SAFETY:
        hit = pick_best([c for c in cands if c.cls is cls and c.confidence >= 0.85])
        if hit is not None:
            return hit
    return pick_best(cands)


def _safe(fn: Callable[[], T], signals: list[str], signal: str) -> T | None:
    try:
        return fn()
    except Exception:  # noqa: BLE001 - a failing port never breaks attribution
        if signal not in signals:
            signals.append(signal)
        return None


class FailureAttributionEngine:
    def __init__(self, deps: EngineDeps | None = None) -> None:
        self.d = deps or EngineDeps()
        self.judge_mode: JudgeMode = "off" if self.d.judge is None else (self.d.judge_mode or "shadow")

    def attribute(self, i: FailureInput) -> AttributionRecord:
        if not i.tenant_id:
            raise ValueError("tenant_id is required")
        ro = run_rules(i)
        facts, text = ro.facts, ro.text
        cands = list(ro.candidates)
        extra: list[str] = []
        evidence = list(i.evidence_ids)
        sig = error_signature(text or i.error_code or i.stop_reason or "no diagnostic output")
        dependency: tuple[str, str | None] | None = facts.registry_missing
        failing = sorted(t.test_id for t in i.failing_tests)
        safety = any(c.cls in _SAFETY and c.confidence >= 0.85 for c in cands)

        if not safety:
            sym = self.d.symbols
            # ---- code index / lockfile (DEPENDENCY_API vs ENV vs CODE_COMPILE)
            if sym is not None and facts.missing_module and not facts.missing_module[1]:
                pkg = package_name(facts.missing_module[0])
                r = _safe(lambda: sym.package_declared(i.tenant_id, i.repo_id, pkg), extra, "symbol_index_unavailable")
                if r is not None and r.declared:
                    cands.append(Candidate(FC.ENV, 0.85, "dependency_declared_not_installed",
                                           f"'{pkg}' is declared in the lockfile{f' ({r.version})' if r.version else ''} "
                                           "but not installed in the sandbox", pkg))
                elif r is not None:
                    dependency = (pkg, None)
                    cands.append(Candidate(FC.DEPENDENCY_API, 0.88, "package_not_in_lockfile",
                                           f"code imports '{pkg}', which is not declared in the manifest/lockfile", pkg))
            if sym is not None and facts.missing_export and not re.match(r"^(?:\.{1,2}/|/)", facts.missing_export[0]):
                module, symbol = facts.missing_export
                pkg = package_name(module)
                s = _safe(lambda: sym.symbol_exists(i.tenant_id, i.repo_id, module, symbol), extra,
                          "symbol_index_unavailable")
                if s is not None and not s.exists:
                    dependency = (pkg, s.version)
                    cands.append(Candidate(FC.DEPENDENCY_API, 0.9, "symbol_not_in_index",
                                           f"'{symbol}' does not exist in {pkg}{f'@{s.version}' if s.version else ''} "
                                           "pinned by the lockfile", f"{module}#{symbol}"))
                    extra.append("lockfile_mismatch")
                elif s is not None:
                    cands.append(Candidate(FC.CODE_COMPILE, 0.85, "symbol_exists_in_index",
                                           f"'{symbol}' exists in {pkg}; import/usage is wrong", f"{module}#{symbol}"))
            elif facts.missing_module and not facts.missing_module[1] and dependency is None:
                dependency = (package_name(facts.missing_module[0]), None)

            # ---- test failures: flaky history + differential re-run on a clean env
            testy = facts.is_assertion_failure or facts.is_test_timeout or (i.source == "test" and bool(failing))
            if testy:
                flaky_ids: list[str] = []
                hist = self.d.history
                if hist is not None and failing:
                    runs = _safe(lambda: hist.history(i.tenant_id, failing), extra, "history_unavailable")
                    for tid in failing if runs is not None else []:
                        v = detect_flaky(runs or [], tid)
                        if v.flaky:
                            flaky_ids.append(tid)
                            cands.append(Candidate(FC.TEST_DEFECT, 0.88 if v.mixed_on_same_commit else 0.8,
                                                   f"flaky_history:{tid}", f"test {tid} is flaky: {v.reason}", tid))
                rr = self.d.rerunner
                if rr is not None:
                    res = _safe(lambda: rr.rerun_on_clean_env(i.tenant_id, i.task_id, i.commit, i.command, failing,
                                                              self.d.rerun_repetitions), extra, "rerun_unavailable")
                    if res is not None and res.runs:
                        evidence += list(res.evidence_ids)
                        n, passes = len(res.runs), sum(1 for p in res.runs if p)
                        joined = ",".join(failing)
                        if passes == 0:
                            cands.append(Candidate(FC.CODE_LOGIC, 0.9, "reproduces_on_clean_env",
                                                   f"failure reproduces on a clean environment ({n}/{n} runs failed)"
                                                   f"{f': {chr(44).join(failing)}' if failing else ''}", joined))
                        elif passes < n:
                            cands.append(Candidate(FC.TEST_DEFECT, 0.9, "nondeterministic_on_clean_env",
                                                   "same commit both passes and fails on a clean environment "
                                                   f"({passes}/{n} passed)", joined))
                        elif flaky_ids:
                            cands.append(Candidate(FC.TEST_DEFECT, 0.9, "passes_on_clean_env",
                                                   f"flaky test(s) {', '.join(flaky_ids)} pass on a clean environment",
                                                   ",".join(flaky_ids)))
                        else:
                            cands.append(Candidate(FC.ENV, 0.85, "passes_on_clean_env",
                                                   f"failure does not reproduce on a clean environment ({passes}/{n} "
                                                   "passed) — sandbox state is at fault", "clean_env_pass"))

        # ---- failure memory
        memories: list[FailureMemoryHit] = []
        mem = self.d.memory
        if mem is not None and not safety:
            found = _safe(lambda: mem.lookup(i.tenant_id, sig.text, sig.hash, 5), extra, "memory_unavailable") or []
            memories = sorted(found, key=lambda m: (-m.similarity, m.memory_id))
            pre = pick_safe(cands)
            strong = next((m for m in memories if m.cls is not None and m.similarity >= 0.85), None)
            if strong is not None and strong.cls is not None and (pre is None or pre.confidence < self.d.unknown_threshold):
                cands.append(Candidate(strong.cls, round(strong.similarity * 0.8, 3),
                                       f"failure_memory_match:{strong.memory_id}",
                                       strong.root_cause or f"matches known failure {strong.memory_id}",
                                       strong.memory_id))

        best = pick_safe(cands)
        decided_by = DecidedBy.RULE

        # ---- closed-question judge (Decision Plane): shadow records only; active decides when rules are uncertain
        judge = self.d.judge
        if judge is not None and self.judge_mode != "off" and not safety:
            uncertain = best is None or best.confidence < self.d.unknown_threshold
            if self.judge_mode == "shadow" or uncertain:
                answers = _safe(lambda: judge.answer(CLOSED_QUESTIONS, f"{sig.text}\n---\n{text[:4000]}", i.tenant_id,
                                                     i.task_id), extra, "judge_error")
                verdict = aggregate_closed_answers(answers) if answers is not None else None
                if self.judge_mode == "shadow":
                    extra.append(f"judge_shadow:{verdict.cls.value if verdict else 'abstain'}")
                elif verdict is not None:
                    if best is not None and best.cls is verdict.cls:
                        best = Candidate(best.cls, min(0.95, max(best.confidence, verdict.confidence) + 0.1),
                                         best.signal, best.root_cause, best.discriminator)
                        extra.append("judge_agrees")
                    elif best is None or verdict.confidence > best.confidence:
                        scores = {k.value: round(v, 3) for k, v in verdict.scores.items()}
                        best = Candidate(verdict.cls, verdict.confidence, f"judge:{verdict.cls.value}",
                                         f"closed-question judge: {verdict.cls.value} (scores {scores})", "judge")
                        decided_by = DecidedBy.MODEL
                        extra.append(f"judge:{verdict.cls.value}")
                    else:
                        extra.append(f"judge_disagrees:{verdict.cls.value}")
                else:
                    extra.append("judge_abstained")

        disc = ""
        if best is None or best.confidence < self.d.unknown_threshold:
            cls, conf = FC.UNKNOWN, best.confidence if best else 0.0
            root = (f"low-confidence {best.cls.value}: {best.root_cause}" if best
                    else f"unclassified failure: {sig.text[:200]}")
            if best is not None:
                extra.append(f"low_confidence:{best.cls.value}")
        else:
            cls, conf, root, disc = best.cls, best.confidence, best.root_cause, best.discriminator or ""

        signals = list(dict.fromkeys([*(c.signal for c in cands), *extra]))
        plan = plan_recovery(cls, PlanContext(facts, root, i.error_code, memories, dependency, failing, signals))
        return AttributionRecord(
            attribution_id=self.d.id_gen(), tenant_id=i.tenant_id, task_id=i.task_id, attempt=i.attempt, cls=cls,
            confidence=round(conf, 3), decided_by=decided_by, root_cause=root,
            root_cause_key=root_cause_key(cls.value, sig.text, disc), signature=sig.text, signals=signals,
            evidence_ids=list(dict.fromkeys(evidence)), similar_memory_ids=[m.memory_id for m in memories],
            recovery_plan=plan, workspace_fingerprint=i.workspace_fingerprint, created_at=iso(self.d.clock()),
        )


def attribute_all(engine: FailureAttributionEngine, inputs: Sequence[FailureInput]) -> list[AttributionRecord]:
    return [engine.attribute(x) for x in inputs]
