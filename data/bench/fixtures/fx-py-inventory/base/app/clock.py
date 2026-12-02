"""Wall clock in one place so tests and graders can freeze it (monkeypatch ``app.clock.now_iso``)."""
from __future__ import annotations

from datetime import UTC, datetime


def now_iso() -> str:
    """Current UTC time as ``YYYY-MM-DDTHH:MM:SSZ``."""
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
