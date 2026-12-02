"""Learning tests reuse the memory fixtures (InMemory + Postgres/RLS store parametrisation, deterministic manager)."""
from __future__ import annotations

import sys
from pathlib import Path

_MEMORY_TESTS = str(Path(__file__).resolve().parent.parent / "memory")
if _MEMORY_TESTS not in sys.path:
    sys.path.insert(0, _MEMORY_TESTS)

from memfx import fx, make_store, pg_pool, store_kind  # noqa: F401
