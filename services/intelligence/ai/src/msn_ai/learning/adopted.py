"""Loop C adoptions → runtime effect (docs/03 §15.3 "adopt with version → rollback one step").

`LoopC` only records adoptions; this module is how an ADOPTED payload actually changes behaviour. Every reader goes
through `LoopC.active_payload` (the newest non-rolled-back adoption of a target), so nothing proposed / shadowed /
evaluated / approved-but-not-adopted ever takes effect, and a rollback is visible on the next read (TTL cache).

Targets and their consumers:

| target                    | payload                                        | consumer                                          |
|---------------------------|------------------------------------------------|---------------------------------------------------|
| `skill:<id>`              | `{append_markdown}` (learning → Lessons)       | `SkillRegistry.skills_for_role` (agent skills)    |
| `skill:<id>`              | `{skill_id, version}` (learned draft)          | `SkillRegistry.activate` (`loop_c_adoption_check`)|
| `prompt:<role>`           | `{append_markdown}` or `{text}`                | `SkillContextSources` → role slot (APPROVED)      |
| `memory_profile:<name>`   | `{profile: RequirementProfile}`                | `MemoryManager.resolve_profile` (retrieval)       |
| `router_weights:<name>`   | `{weights: {...}}` (free-form, router-owned)   | `AdoptionService.GetActive` / `GET /v1/loop-c/active` (Go router) |

Every read failure degrades to the baseline (None), never to a non-adopted payload.
"""
from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from typing import Any

from pydantic import BaseModel, ValidationError

from msn_ai.memory.profiles import RequirementProfile

log = logging.getLogger(__name__)

MAX_APPEND_CHARS = 8_000


class ActiveAdoptionView(BaseModel):
    target: str
    version: int
    candidate_id: str
    kind: str
    payload: dict[str, Any]
    adopted_at: str


class LoopCAdoptions:
    """Read-only, TTL-cached view of the active Loop C adoptions of a `LoopC` (any object with `store` +
    `active_payload`)."""

    def __init__(self, loop: Any, *, ttl_s: float = 30.0, clock: Callable[[], float] = time.monotonic) -> None:
        self.loop = loop
        self.ttl = ttl_s
        self.clock = clock
        self._cache: dict[tuple[str, str], tuple[float, ActiveAdoptionView | None]] = {}
        self._lock = threading.Lock()

    def invalidate(self, tenant_id: str | None = None) -> None:
        with self._lock:
            self._cache = {} if tenant_id is None else {k: v for k, v in self._cache.items() if k[0] != tenant_id}

    def active(self, tenant_id: str, target: str) -> ActiveAdoptionView | None:
        key = (tenant_id, target)
        now = self.clock()
        with self._lock:
            hit = self._cache.get(key)
            if hit is not None and hit[0] > now:
                return hit[1]
        view: ActiveAdoptionView | None = None
        try:
            live = [a for a in self.loop.store.adoptions(tenant_id, target) if a.rolled_back_at is None]
            if live:
                a = live[-1]
                c = self.loop.store.get(tenant_id, a.candidate_id)
                if c is not None:
                    view = ActiveAdoptionView(target=target, version=a.version, candidate_id=a.candidate_id,
                                              kind=c.kind.value, payload=dict(c.payload), adopted_at=a.adopted_at)
        except Exception as exc:  # noqa: BLE001 - adoption store unavailable → baseline (never a guess)
            log.warning("loop c adoption lookup failed (%s/%s): %s", tenant_id, target, exc)
            return None
        with self._lock:
            self._cache[key] = (now + self.ttl, view)
        return view

    # ------------------------------------------------------------------ typed readers
    def skill_appendix(self, tenant_id: str, skill_id: str) -> tuple[int, str] | None:
        """(adoption version, markdown) of an adopted `append_section` candidate for `skill:<id>`."""
        v = self.active(tenant_id, f"skill:{skill_id}")
        if v is None:
            return None
        md = v.payload.get("append_markdown")
        if not isinstance(md, str) or not md.strip():
            return None
        return v.version, md.strip()[:MAX_APPEND_CHARS]

    def prompt_appendix(self, tenant_id: str, role: str) -> tuple[int, str] | None:
        """(adoption version, text) of an adopted `prompt:<role>` candidate."""
        v = self.active(tenant_id, f"prompt:{role}")
        if v is None:
            return None
        text = v.payload.get("append_markdown") or v.payload.get("text")
        if not isinstance(text, str) or not text.strip():
            return None
        return v.version, text.strip()[:MAX_APPEND_CHARS]

    def memory_profile(self, tenant_id: str, name: str) -> RequirementProfile | None:
        """The adopted RequirementProfile of `memory_profile:<name>` (must keep the same name)."""
        v = self.active(tenant_id, f"memory_profile:{name}")
        if v is None or not isinstance(v.payload.get("profile"), dict):
            return None
        try:
            p = RequirementProfile.model_validate(v.payload["profile"])
        except ValidationError as exc:
            log.error("adopted memory profile %s (candidate %s) is invalid: %s", name, v.candidate_id, exc)
            return None
        return p if p.name == name else None

    def router_weights(self, tenant_id: str, name: str = "default") -> dict[str, Any] | None:
        v = self.active(tenant_id, f"router_weights:{name}")
        w = v.payload.get("weights") if v is not None else None
        return dict(w) if isinstance(w, dict) else None


__all__ = ["ActiveAdoptionView", "LoopCAdoptions"]
