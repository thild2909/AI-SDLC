"""Implementation of `python -m msn_ai.evaluation` (see `__main__`). Every command is a plain function over typed
inputs so tests drive it in-process (`main([...])`)."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from collections.abc import Sequence
from pathlib import Path
from typing import Any, TextIO


def _p(out: TextIO, *a: Any) -> None:
    print(*a, file=out)


# ------------------------------------------------------------------------------------------------ fixtures
def cmd_fixtures(ns: argparse.Namespace, out: TextIO) -> int:
    from .catalog.tasks import TASKS
    from .fixtures import FixtureGradingJob, FixtureResolver, build_fixture, load_manifest, pin_tasks, verify_task
    from .runner import select_tasks

    if ns.action == "pin":
        changed = pin_tasks(task_ids=ns.task or None)
        for tid, (old, new) in sorted(changed.items()):
            _p(out, f"{tid}: {old[:12]} -> {new}")
        _p(out, f"{len(changed)} task(s) re-pinned")
        return 0
    if ns.action == "build":
        dest = Path(ns.out) if ns.out else None
        resolver = FixtureResolver(cache_dir=dest)
        for fx in sorted({t.repo_snapshot.fixture for t in TASKS}):
            try:
                load_manifest(fx)
            except Exception as exc:  # noqa: BLE001
                _p(out, f"{fx}: skipped ({exc})")
                continue
            repo = build_fixture(fx, TASKS, resolver.cache_dir)
            _p(out, f"{fx}: {repo.bundle} base={repo.base_commit[:12]} refs={len(repo.refs)}")
        return 0
    # verify
    job = FixtureGradingJob(FixtureResolver(), timeout_s=ns.timeout, extra_path=[str(Path(sys.executable).parent)])
    problems: list[str] = []
    report: dict[str, Any] = {}
    with tempfile.TemporaryDirectory(prefix="msn-fx-verify-") as tmp:
        for t in select_tasks(ns.task or None):
            pre = job.resolver.check(t)
            if pre:
                problems += pre
                report[t.id] = {"problems": pre}
                _p(out, f"{t.id}: {'; '.join(pre)}")
                continue
            v = verify_task(job, t, Path(tmp))
            problems += v.problems
            report[t.id] = {"snapshot": v.snapshot, "solution": v.solution, "problems": v.problems}
            _p(out, f"{t.id}: snapshot={v.snapshot} solution={v.solution}" + (f"  PROBLEMS: {v.problems}" if v.problems else ""))
            if ns.verbose and v.problems:
                for k, log in v.logs.items():
                    _p(out, f"--- {k}\n{log}")
    if ns.json:
        Path(ns.json).write_text(json.dumps(report, indent=2), encoding="utf-8")
    return 1 if problems else 0


def cmd_grade(ns: argparse.Namespace, out: TextIO) -> int:
    from .fixtures import FixtureGradingJob, FixtureResolver
    from .runner import select_tasks

    task = select_tasks([ns.task])[0]
    rec = FixtureGradingJob(FixtureResolver(), timeout_s=ns.timeout).grade(task, ns.repo, ns.head, ns.session)
    dest = Path(ns.out)
    dest.mkdir(parents=True, exist_ok=True)
    path = dest / f"{ns.session.replace(':', '_')}.json"
    path.write_text(rec.model_dump_json(indent=2), encoding="utf-8")
    _p(out, f"{path}: {rec.hard_checks}")
    return 0


# ------------------------------------------------------------------------------------------------ parser
def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m msn_ai.evaluation")
    sub = ap.add_subparsers(dest="command", required=True)

    fx = sub.add_parser("fixtures", help="build | pin | verify fixture repositories")
    fx.add_argument("action", choices=["build", "pin", "verify"])
    fx.add_argument("--task", action="append", help="task id (repeatable); default: all")
    fx.add_argument("--out", help="build: bundle output directory (default MSN_BENCH_FIXTURES_CACHE or temp)")
    fx.add_argument("--timeout", type=float, default=300.0, help="verify: per-check timeout seconds")
    fx.add_argument("--json", help="verify: write the per-task results here")
    fx.add_argument("-v", "--verbose", action="store_true", help="verify: print check output of failing tasks")
    fx.set_defaults(fn=cmd_fixtures)

    gr = sub.add_parser("grade", help="fixture grading job for one trial result")
    gr.add_argument("--task", required=True)
    gr.add_argument("--repo", required=True, help="repository (path / URL / bundle) containing the head commit")
    gr.add_argument("--head", required=True, help="head commit of the trial")
    gr.add_argument("--session", required=True, help="harness session id (record file name)")
    gr.add_argument("--out", required=True, help="records directory (MSN_BENCH_FIXTURE_RESULTS_DIR)")
    gr.add_argument("--timeout", type=float, default=300.0)
    gr.set_defaults(fn=cmd_grade)

    from .cli_bench import add_bench_commands
    add_bench_commands(sub)
    return ap


def main(argv: Sequence[str] | None = None, out: TextIO | None = None) -> int:
    ns = build_parser().parse_args(argv)
    return int(ns.fn(ns, out or sys.stdout))
