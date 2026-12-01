"""Domain events emitted by the AI service (docs/08 §11): skill.adopted / skill.rolled_back (Loop C), …

Sink in production: the platform's hash-chained event log `msn.platform.v1.EventService.Append` (MSN_PLATFORM_ADDR,
bearer `MSN_GRPC_TOKEN` when set), which also feeds the outbox → NATS relay — the AI service never writes
`events.*` tables itself. Emission is best effort *after* the state change committed: a sink failure is logged and
never undoes an adoption / rollback (the Loop C audit log `evaluation.loop_c_events` remains the record of truth).
`MSN_EVENT_SINK=platform|log` (default: platform, `log` when MSN_LLM_MODE=fake / offline).
"""
from __future__ import annotations

import logging
import threading
import uuid
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Protocol

log = logging.getLogger("msn_ai.events")


@dataclass(frozen=True)
class DomainEvent:
    event_type: str
    tenant_id: str
    actor: str
    payload: dict[str, Any] = field(default_factory=dict)
    idempotency_key: str = ""
    event_id: str = field(default_factory=lambda: f"evt_{uuid.uuid4().hex}")
    occurred_at: str = field(default_factory=lambda: datetime.now(UTC).isoformat())
    event_version: int = 1
    schema_ref: str = ""


class EventSink(Protocol):
    def emit(self, e: DomainEvent) -> None: ...


class LoggingEventSink:
    """Offline / dev sink: structured log line per event (no delivery guarantee)."""

    def emit(self, e: DomainEvent) -> None:
        log.info("event %s tenant=%s actor=%s id=%s payload=%s", e.event_type, e.tenant_id, e.actor, e.event_id,
                 e.payload)


class InMemoryEventSink:
    def __init__(self) -> None:
        self.events: list[DomainEvent] = []
        self._lock = threading.Lock()

    def emit(self, e: DomainEvent) -> None:
        with self._lock:
            self.events.append(e)


class PlatformEventSink:
    """EventService.Append on the platform (event log + outbox → NATS). Idempotent by `idempotency_key`."""

    def __init__(self, addr: str, token: str = "", timeout_s: float = 5.0, channel: Any = None) -> None:
        import grpc
        from msn.platform.v1 import platform_pb2_grpc  # type: ignore[import-untyped]

        self._stub = platform_pb2_grpc.EventServiceStub(channel or grpc.insecure_channel(addr))
        self._md = (("authorization", f"Bearer {token}"),) if token else ()
        self._timeout = timeout_s

    def emit(self, e: DomainEvent) -> None:
        from google.protobuf import json_format, struct_pb2
        from msn.common.v1 import common_pb2  # type: ignore[import-untyped]

        payload = struct_pb2.Struct()
        json_format.ParseDict(e.payload, payload)
        env = common_pb2.EventEnvelope(
            event_id=e.event_id, event_type=e.event_type, event_version=e.event_version, tenant_id=e.tenant_id,
            actor=e.actor, correlation_id=e.event_id, idempotency_key=e.idempotency_key, payload=payload,
            schema_ref=e.schema_ref or f"msn.ai/{e.event_type}@{e.event_version}")
        env.occurred_at.FromJsonString(e.occurred_at.replace("+00:00", "Z"))
        self._stub.Append(env, timeout=self._timeout, metadata=self._md)


def emit_safely(sink: EventSink | None, e: DomainEvent) -> bool:
    """Emit without ever raising into the caller (state already committed). Returns delivery success."""
    if sink is None:
        LoggingEventSink().emit(e)
        return False
    try:
        sink.emit(e)
        return True
    except Exception as exc:  # noqa: BLE001 - best effort; the domain audit log keeps the record
        log.warning("event %s (tenant %s) not delivered: %s: %s", e.event_type, e.tenant_id, type(exc).__name__, exc)
        return False


def default_event_sink(settings: Any) -> EventSink:
    import os

    kind = (os.environ.get("MSN_EVENT_SINK") or ("log" if getattr(settings, "llm_mode", "") == "fake"
                                                 else "platform")).lower()
    if kind == "platform":
        return PlatformEventSink(settings.platform_addr, os.environ.get("MSN_GRPC_TOKEN", ""))
    return LoggingEventSink()


__all__ = ["DomainEvent", "EventSink", "InMemoryEventSink", "LoggingEventSink", "PlatformEventSink",
           "default_event_sink", "emit_safely"]
