"""Working memory checkpoint / restore (docs/07 §5 store 1, §14 P0 "không mất tiến trình", SE-Memory M4).

One versioned `working` memory per task (optimistic concurrency): every checkpoint is a new version in the structured
store (Postgres — durable fallback), written through to the Redis working store (hot path, TTL). A session that lost
its context window (reset / compaction) restores the latest state from Redis, or from Postgres when Redis misses or is
down. The Redis entry references the memory id, so forgetting/ending the task invalidates it.
"""
from __future__ import annotations

import json
import logging
from typing import Any

from pydantic import BaseModel, ConfigDict

from .cache import MemoryCache
from .errors import MemoryError
from .manager import MemoryManager
from .store.types import MemoryRow, ProjectVisible, UnitFilter
from .types import ForgetResult, MemoryActor, MemoryDomain, MemoryForm, MemoryScope, WriteInput

log = logging.getLogger(__name__)


class WorkingCheckpoint(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: str
    memory_id: str
    version: int
    seq: int
    label: str | None = None
    state: Any
    at: str
    source: str = "store"  # store | cache


class WorkingMemory:
    def __init__(self, manager: MemoryManager, cache: MemoryCache | None = None, *, ttl_seconds: int = 7 * 24 * 3600) -> None:
        self.m = manager
        self.cache = cache
        self.ttl = ttl_seconds
        if cache is not None:
            manager.register_cache_invalidator(cache)

    @staticmethod
    def _subject(task_id: str) -> str:
        return f"working:{task_id}"

    @staticmethod
    def _key(actor: MemoryActor, task_id: str) -> str:
        return f"wm:{actor.tenant_id}:{actor.project_id or '-'}:{actor.principal}:{task_id}"

    def _current(self, actor: MemoryActor, task_id: str) -> MemoryRow | None:
        rows = self.m.store.query(actor.tenant_id, UnitFilter(
            task_id=task_id, forms=[MemoryForm.WORKING], subjects=[self._subject(task_id)],
            project=ProjectVisible(actor.project_id)))
        return next((r for r in rows if r.provenance.created_by == actor.principal or actor.role in r.access_roles), None)

    def checkpoint(self, actor: MemoryActor, task_id: str, state: Any, label: str | None = None) -> WorkingCheckpoint:
        if not task_id.strip():
            raise MemoryError("INVALID_INPUT", "task_id is required")
        cur = self._current(actor, task_id)
        prev_seq = cur.content.get("seq") if cur is not None and isinstance(cur.content, dict) else None
        seq = (int(prev_seq) if isinstance(prev_seq, int) else (cur.version if cur else 0)) + 1
        content: dict[str, Any] = {"kind": "working_checkpoint", "task_id": task_id, "seq": seq, "state": state}
        if label:
            content["label"] = label
        text = f"Working state of task {task_id}" + (f" ({label})" if label else "")
        if cur is not None:
            unit = self.m.update(actor, cur.memory_id, cur.version, {"content": content, "text": text},
                                 f"checkpoint #{seq}")
        else:
            unit = self.m.write(WriteInput(
                actor=actor, idempotency_key=f"wm:{actor.tenant_id}:{task_id}:{actor.principal}",
                form=MemoryForm.WORKING, domain=MemoryDomain.TASK, scope=MemoryScope.AGENT,
                subject=self._subject(task_id), content=content, text=text, evidence_refs=[], task_id=task_id,
                access_roles=[actor.role]))
        stored = unit.content if isinstance(unit.content, dict) else content
        cp = WorkingCheckpoint(task_id=task_id, memory_id=unit.memory_id, version=unit.version, seq=seq, label=label,
                               state=stored.get("state"), at=unit.updated_at)
        if self.cache is not None:
            try:
                self.cache.put(self._key(actor, task_id), actor.tenant_id, [unit.memory_id],
                               cp.model_dump_json(), self.ttl)
            except Exception as exc:  # noqa: BLE001 - Redis down: Postgres already holds the checkpoint
                log.warning("working-memory cache write failed (%s); Postgres checkpoint kept", type(exc).__name__)
        return cp

    def restore(self, actor: MemoryActor, task_id: str, seq: int | None = None) -> WorkingCheckpoint | None:
        """Latest checkpoint (or a specific seq). Redis first, Postgres fallback; None when none exists / task ended."""
        if seq is None and self.cache is not None:
            raw = self.cache.get(self._key(actor, task_id))
            if raw:
                try:
                    return WorkingCheckpoint.model_validate({**json.loads(raw), "source": "cache"})
                except ValueError:
                    log.warning("corrupt working-memory cache entry for task %s; falling back", task_id)
        cur = self._current(actor, task_id)
        if cur is None:
            return None
        row = cur
        if seq is not None:
            found = next((v for v in self.m.store.list_versions(actor.tenant_id, cur.memory_id)
                          if isinstance(v.content, dict) and v.content.get("seq") == seq), None)
            if found is None:
                return None
            row = found
        c = row.content if isinstance(row.content, dict) else {}
        return WorkingCheckpoint(task_id=task_id, memory_id=row.memory_id, version=row.version,
                                 seq=int(c.get("seq", row.version)), label=c.get("label"), state=c.get("state"),
                                 at=row.updated_at, source="store")

    def end(self, actor: MemoryActor, task_id: str) -> ForgetResult:
        """Working memory expires at task end (Postgres rows hard-deleted; Redis entry invalidated)."""
        res = self.m.end_task(actor, task_id)
        if self.cache is not None:
            try:
                self.cache.delete(self._key(actor, task_id))
            except Exception as exc:  # noqa: BLE001
                log.warning("working-memory cache delete failed (%s)", type(exc).__name__)
        return res
