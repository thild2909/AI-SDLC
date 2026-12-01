"""Flaky-test detection from run history (docs/06 §6.1 TEST_DEFECT signals). Pure."""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from .types import TestRun


@dataclass(frozen=True)
class FlakyVerdict:
    test_id: str
    flaky: bool
    mixed_on_same_commit: bool
    flip_rate: float
    runs: int
    reason: str


def detect_flaky(runs: Sequence[TestRun], test_id: str, window: int = 20, min_runs: int = 5,
                 flip_rate_threshold: float = 0.3) -> FlakyVerdict:
    """Flaky when (a) one commit has both pass and fail (definitive) or (b) the flip rate over the last `window`
    runs (≥ `min_runs`) reaches the threshold."""
    mine = sorted((r for r in runs if r.test_id == test_id), key=lambda r: (r.at, r.commit))[-window:]
    by_commit: dict[str, set[bool]] = {}
    for r in mine:
        by_commit.setdefault(r.commit, set()).add(r.passed)
    mixed = [c for c, s in by_commit.items() if len(s) > 1]
    flips = sum(1 for a, b in zip(mine, mine[1:], strict=False) if a.passed != b.passed)
    rate = flips / (len(mine) - 1) if len(mine) > 1 else 0.0
    by_rate = len(mine) >= min_runs and rate >= flip_rate_threshold
    reason = (f"pass and fail on the same commit ({', '.join(mixed[:3])})" if mixed else
              f"flip rate {rate:.2f} ≥ {flip_rate_threshold} over {len(mine)} runs" if by_rate else
              f"stable over {len(mine)} runs")
    return FlakyVerdict(test_id, bool(mixed) or by_rate, bool(mixed), rate, len(mine), reason)
