"""Evaluation CLI — `python -m msn_ai.evaluation <command>` (CI, nightly benchmark, fixture authoring).

    run       run a benchmark configuration, write report.json (and store it: --store postgres)
    gate      promotion gate over a report (+ baseline) → exit code 0 pass · 1 regression · 2 critical · 3 invalid
    compare   run several configurations (e.g. model pins) on paired seeds → per-model comparison JSON
    fixtures  build | pin | verify the benchmark fixture repositories (data/bench/fixtures)
    grade     fixture grading job for one trial result → FixtureGradingRecord JSON (RecordedFixtureProbe input)
"""
from __future__ import annotations

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
