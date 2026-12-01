"""Process wiring of the Decision Plane: ONE plane per process (server_main.build_deps), shared by the product and agents
services, with the judgment store, closed-question model and per-point modes from settings.

`MSN_DECISION_MODES` ("risk_tier=shadow,needs_human=shadow,model_tier=active,…"): explicit per-point modes. Points not
listed default to `shadow` when a closed-question model exists, else `off`. Without a model every point is forced
`off` (shadow/active without a model would only record "no model configured" errors). Promotion to `active` is a
deliberate operator decision: the plane's `promotion_check` is advisory only.
"""
from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

from .plane import JUDGMENT_MODES, ClosedQuestionModel, DecisionPlane, JudgmentMode, JudgmentStore
from .points import default_plane

log = logging.getLogger(__name__)


def parse_modes(raw: str) -> dict[str, JudgmentMode]:
    """"a=shadow,b=active" → {"a": "shadow", "b": "active"}. Invalid entries raise ValueError (fail fast at startup)."""
    out: dict[str, JudgmentMode] = {}
    for part in (raw or "").replace(";", ",").split(","):
        part = part.strip()
        if not part:
            continue
        if "=" not in part:
            raise ValueError(f"MSN_DECISION_MODES entry {part!r} must be point=mode")
        point, mode = (x.strip() for x in part.split("=", 1))
        if mode not in JUDGMENT_MODES:
            raise ValueError(f"MSN_DECISION_MODES: invalid mode {mode!r} for {point} (off|shadow|active)")
        out[point] = mode  # type: ignore[assignment]
    return out


def build_decision_plane(*, store: JudgmentStore | None, model: ClosedQuestionModel | None,
                         modes: Mapping[str, JudgmentMode] | str | None = None,
                         model_timeout_sec: float = 10.0) -> DecisionPlane:
    explicit = parse_modes(modes) if isinstance(modes, str) else dict(modes or {})
    plane = default_plane(DecisionPlane(store=store, model=model, model_timeout_sec=model_timeout_sec))
    unknown = sorted(set(explicit) - set(plane.points()))
    if unknown:
        log.warning("MSN_DECISION_MODES names unknown judgment point(s) %s (ignored)", unknown)
    for pid in plane.points():
        has_judge = plane.point(pid).model_judge is not None
        want: JudgmentMode = explicit.get(pid, "shadow" if model is not None else "off")
        if want != "off" and (model is None or not has_judge):
            if pid in explicit:
                log.warning("judgment point %s: mode %s needs a closed-question model; forced off", pid, want)
            want = "off"
        plane.set_mode(pid, want)
    return plane


def describe(plane: DecisionPlane) -> dict[str, Any]:
    """{point: mode} — startup log / admin introspection."""
    return {pid: plane.mode(pid) for pid in plane.points()}


__all__ = ["build_decision_plane", "describe", "parse_modes"]
