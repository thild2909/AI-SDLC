"""Production authoritative-source verifier + source-change notifier (docs/07 §7.4 "memory never overrides newer
authoritative sources").

`KnowledgeItemSourceVerifier` implements `ports.AuthoritativeSourceVerifier` over the SDLC knowledge items
(msn_ai.knowledge.kb, Postgres `knowledge.items` / `item_versions`): ADRs (`technical_decision` / `architecture_constraint`
items) and specs (any item addressed by id or key). It is duck-typed on the item store (`get`, `get_version`,
`list_items`) so the memory plane keeps no structural dependency on the knowledge package.

Verdicts for a memory citing `SourceRef(kind, ref)`:
* source not found / not a knowledge-backed kind (file, config, iac, url, code_index) / not approved yet → `unavailable`
  (revalidation is retried later; nothing is invalidated on missing information);
* source superseded or retired → `inconsistent`;
* the memory states a value (`content.value` / `decision` / `option`) → `consistent` iff the APPROVED version still states
  it, else `inconsistent`;
* no checkable value → `inconsistent` when the source was (re-)approved after the memory last changed, else `consistent`.

`SourceChangeNotifier` decorates a knowledge item store: after approve / supersede / retire / add_version it calls
`MemoryManager.on_authoritative_source_changed` for every source ref the item answers to, so memories citing it are
revalidated immediately (best effort: a revalidation failure never fails the knowledge write).
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

from msn_ai.core.vocabulary import AgentRole

from .ports import SourceCheck, SourceResolution
from .types import MemoryActor, MemoryUnit

log = logging.getLogger(__name__)

SYNC_PRINCIPAL = "system:knowledge-source-sync"
ADR_TYPES = frozenset({"technical_decision", "architecture_constraint"})
KNOWLEDGE_KINDS = frozenset({"adr", "spec"})
TERMINAL = frozenset({"superseded", "retired"})


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s).strip().lower()


def _probe(m: MemoryUnit) -> str | None:
    c = m.content if isinstance(m.content, dict) else {}
    for k in ("value", "decision", "option"):
        v = c.get(k)
        if isinstance(v, str | int | float) and str(v).strip():
            return str(v)
    return None


def _value(v: Any) -> str:
    return str(getattr(v, "value", v))


class KnowledgeItemSourceVerifier:
    def __init__(self, items: Any, scan_limit: int = 1000) -> None:
        self.items = items
        self.scan_limit = scan_limit

    # ------------------------------------------------------------------ lookup
    def _list(self, tenant_id: str, project_id: str | None) -> list[Any]:
        try:
            from msn_ai.knowledge.kb.items import ItemFilter  # lazy: adapter only

            return list(self.items.list_items(tenant_id, ItemFilter(project_id=project_id, limit=self.scan_limit)))
        except ImportError:  # pragma: no cover - knowledge package absent
            return list(self.items.list_items(tenant_id))

    def find(self, tenant_id: str, kind: str, ref: str, project_id: str | None = None) -> Any:
        if kind not in KNOWLEDGE_KINDS or not ref:
            return None
        if ref.startswith("ki_"):
            it = self.items.get(tenant_id, ref)
            if it is not None:
                return it
        key = ref.strip().lower()
        for it in self._list(tenant_id, project_id):
            if kind == "adr" and _value(it.item_type) not in ADR_TYPES:
                continue
            if str(it.item_key).lower() == key or it.item_id == ref:
                return it
        return None

    # ------------------------------------------------------------------ port
    def check(self, *, tenant_id: str, memory: MemoryUnit) -> SourceCheck:
        src = memory.authoritative_source
        if src is None:
            return SourceCheck("unavailable")
        try:
            it = self.find(tenant_id, src.kind, src.ref, memory.project_id)
        except Exception as exc:  # noqa: BLE001 - store unavailable → retry later, never invalidate on guesses
            log.warning("authoritative source lookup failed (%s:%s): %s", src.kind, src.ref, exc)
            return SourceCheck("unavailable")
        if it is None:
            return SourceCheck("unavailable")
        status = _value(it.status)
        if status in TERMINAL:
            return SourceCheck("inconsistent", detail=f"authoritative source {src.kind}:{src.ref} is {status}")
        if status != "approved":
            return SourceCheck("unavailable")
        version = it.approved_version or it.current_version
        ev = f"knowledge:{it.item_id}@v{version}"
        probe = _probe(memory)
        if probe is not None:
            ver = self.items.get_version(tenant_id, it.item_id, version)
            if ver is None:
                return SourceCheck("unavailable")
            hay = _norm(f"{ver.body}\n{json.dumps(ver.content, sort_keys=True, default=str)}")
            if _norm(probe) in hay:
                return SourceCheck("consistent", ev)
            return SourceCheck("inconsistent", ev, f"approved {src.kind}:{src.ref} v{version} no longer states "
                                                   f"{probe[:120]!r}")
        approved_at = str(it.approved_at or it.updated_at or "")
        if approved_at and approved_at > memory.updated_at:
            return SourceCheck("inconsistent", ev, f"{src.kind}:{src.ref} re-approved (v{version}) after this memory")
        return SourceCheck("consistent", ev)

    def resolve(self, *, tenant_id: str, project_id: str | None, subject: str,
                candidates: list[MemoryUnit]) -> SourceResolution:
        verdicts = [(c, self.check(tenant_id=tenant_id, memory=c)) for c in candidates]
        hit = next(((c, v) for c, v in verdicts if v.verdict == "consistent"), None)
        if hit is not None:
            return SourceResolution("match", hit[0].memory_id, hit[1].evidence_id)
        if any(v.verdict == "inconsistent" for _, v in verdicts):
            return SourceResolution("none")
        return SourceResolution("unavailable")


def source_refs_of(item: Any) -> list[tuple[str, str]]:
    """Every (kind, ref) a knowledge item answers to as an authoritative source."""
    refs = [("spec", item.item_id), ("spec", str(item.item_key))]
    if _value(item.item_type) in ADR_TYPES:
        refs.append(("adr", str(item.item_key)))
    return list(dict.fromkeys(refs))


class SourceChangeNotifier:
    """Knowledge item store decorator: lifecycle writes → `on_authoritative_source_changed` (revalidate citing
    memories). Every other attribute is delegated unchanged."""

    _NOTIFY = frozenset({"approve", "supersede", "retire", "add_version"})

    def __init__(self, inner: Any, manager: Any) -> None:
        self._inner = inner
        self._manager = manager

    @property  # type: ignore[misc]
    def __class__(self) -> type:  # transparent decorator: isinstance() checks see the wrapped store
        return type(self._inner)

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._inner, name)
        if name not in self._NOTIFY or not callable(attr):
            return attr

        def wrapped(tenant_id: str, item_id: str, *a: Any, **kw: Any) -> Any:
            out = attr(tenant_id, item_id, *a, **kw)
            self.notify(tenant_id, out if hasattr(out, "item_key") else None, item_id, name)
            return out

        return wrapped

    def notify(self, tenant_id: str, item: Any, item_id: str, event: str) -> dict[str, Any]:
        """Revalidate memories citing the item; returns {kind:ref → RevalidationReport} (best effort)."""
        out: dict[str, Any] = {}
        try:
            it = item if item is not None else self._inner.get(tenant_id, item_id)
            if it is None:
                return out
            actor = MemoryActor(tenant_id=tenant_id, project_id=None, principal=SYNC_PRINCIPAL,
                                role=AgentRole.ORCHESTRATOR)
            for kind, ref in source_refs_of(it):
                out[f"{kind}:{ref}"] = self._manager.on_authoritative_source_changed(actor, kind, ref)
        except Exception as exc:  # noqa: BLE001 - revalidation never fails the knowledge write
            log.warning("memory revalidation after knowledge %s of %s failed: %s", event, item_id, exc)
        return out


__all__ = ["KnowledgeItemSourceVerifier", "SourceChangeNotifier", "source_refs_of"]
