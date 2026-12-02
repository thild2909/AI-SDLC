"""Loop C proposal path → DSPy optimisation (evaluation.dspy_opt.DspyOptimizationHook), behind
`MSN_LOOP_C_DSPY_OPTIMIZE` (default off).

When enabled, the learning → Loop C path (`POST /v1/learning/{id}:to-loop-c`) and `POST /v1/loop-c/dspy:optimize` run
the registered DSPy programs' optimiser on the TRAIN split of the bench catalog only (`heldout.split_catalog` with the
sealed salt `MSN_LOOP_C_HELDOUT_SALT`; without the salt nothing is optimised — an optimiser must never see a held-out
task) and PROPOSE each compiled program to Loop C as a `dspy_program` candidate. Nothing is adopted here: the candidate
goes through shadow → sealed held-out → owner approval → adopt like every other change, and production loads it only via
`DspyOptimizationHook.load_active`.
"""
from __future__ import annotations

import logging
import os
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from msn_ai.evaluation.loop_c import CandidateChange, LoopC, LoopCRefused

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class DspyTarget:
    program_factory: Callable[[], Any]
    metric: Callable[..., Any]
    to_example: Callable[[Any], Any]


def _clarify_target() -> DspyTarget:
    import dspy

    from msn_ai.evaluation.dspy_opt import clarification_example

    class ClarifyQuestion(dspy.Signature):  # type: ignore[misc]
        """Ask the single most useful clarification question for the request."""

        request: str = dspy.InputField()
        question: str = dspy.OutputField()

    def metric(ex: Any, pred: Any, trace: Any = None) -> bool:
        got = {w for w in str(getattr(pred, "question", "")).lower().split() if len(w) > 3}
        want = {w for w in str(ex.get("question", "")).lower().split() if len(w) > 3}
        return bool(got) and (not want or bool(got & want))

    return DspyTarget(lambda: dspy.Predict(ClarifyQuestion), metric, clarification_example)


#: DSPy program targets optimisable from the bench train split (target name = Loop C target)
TARGETS: dict[str, Callable[[], DspyTarget]] = {"product.clarify": _clarify_target}


def split_from_env(env: Mapping[str, str] | None = None) -> Any:
    """The sealed catalog split (same salt / fraction as the held-out evaluator), or None when not configured."""
    from msn_ai.evaluation.heldout import split_catalog

    e = os.environ if env is None else env
    salt = e.get("MSN_LOOP_C_HELDOUT_SALT") or ""
    if not salt:
        return None
    try:
        return split_catalog(salt, heldout_fraction=float(e.get("MSN_LOOP_C_HELDOUT_FRACTION") or 1 / 3))
    except ValueError as exc:
        log.warning("dspy optimisation: catalog split unavailable: %s", exc)
        return None


def default_hooks(loop_c: LoopC, tenant_id: str, *, split: Any, lm: Any = None,
                  targets: Sequence[str] | None = None) -> list[Any]:
    from msn_ai.evaluation.dspy_opt import DspyOptimizationHook

    hooks = []
    for name in targets or list(TARGETS):
        factory = TARGETS.get(name)
        if factory is None:
            raise LoopCRefused(f"no DSPy program registered for target '{name}'")
        t = factory()
        hook = DspyOptimizationHook(loop_c, tenant_id, name, t.program_factory, t.metric, lm=lm, split=split)
        hook.to_example = t.to_example  # type: ignore[attr-defined]
        hooks.append(hook)
    return hooks


def propose_dspy(hooks: Sequence[Any], proposed_by: str, tenant_id: str) -> tuple[list[CandidateChange], list[str]]:
    """Run each hook on the train split and propose; failures are reported per target, never raised."""
    out: list[CandidateChange] = []
    skipped: list[str] = []
    for h in hooks:
        try:
            to_example = getattr(h, "to_example", None)
            c = (h.propose_from_bench(proposed_by, [tenant_id], to_example) if to_example is not None
                 else h.propose_from_bench(proposed_by, [tenant_id]))
            out.append(c)
        except LoopCRefused as exc:
            skipped.append(f"dspy {h.target}: {exc}")
        except Exception as exc:  # noqa: BLE001 - optimiser / gateway failure never breaks the learning path
            log.warning("dspy optimisation of %s failed: %s", h.target, exc)
            skipped.append(f"dspy {h.target}: optimisation failed ({type(exc).__name__})")
    return out, skipped


def run_dspy_optimization(deps: Any, loop_c: LoopC, tenant_id: str, proposed_by: str,
                          targets: Sequence[str] | None = None) -> tuple[list[CandidateChange], list[str]]:
    """Entry point of the proposal path. `deps.dspy_hooks(loop_c, tenant_id, targets)` overrides hook construction
    (tests inject a DummyLM)."""
    factory = getattr(deps, "dspy_hooks", None)
    if factory is not None:
        hooks = factory(loop_c, tenant_id, targets)
    else:
        split = split_from_env()
        if split is None:
            return [], ["dspy: no sealed catalog split (MSN_LOOP_C_HELDOUT_SALT) — optimisation skipped"]
        hooks = default_hooks(loop_c, tenant_id, split=split, targets=targets)
    return propose_dspy(hooks, proposed_by, tenant_id)


def dspy_enabled(deps: Any) -> bool:
    s = getattr(deps, "settings", None)
    if s is not None and hasattr(s, "loop_c_dspy_optimize"):
        return bool(s.loop_c_dspy_optimize)
    return (os.environ.get("MSN_LOOP_C_DSPY_OPTIMIZE") or "").strip().lower() in ("1", "true", "yes", "on")


__all__ = ["TARGETS", "DspyTarget", "default_hooks", "dspy_enabled", "propose_dspy", "run_dspy_optimization",
           "split_from_env"]
