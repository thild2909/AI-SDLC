"""`run` / `gate` / `compare` commands of the evaluation CLI (`python -m msn_ai.evaluation`).

    run      --config full|data/bench/configs/full.json --out report.json [--task BT-001 …] [--trials 3] [--runner auto|simulated|harness]
             [--no-se-memory] [--memory-ablation] [--store none|postgres] [--gate] [--baseline base.json]
    gate     --report report.json [--baseline base.json | --baseline-from-store] [--skip-baseline-rules] [--out gate.json]
             → exit code
    compare  --config A --config B … (or --configs A,B) --out comparison.json [--router-weights rw.json] [--from-store]
    publish-quality --comparison comparison.json [--url …] → POST /admin/models/quality of the Model Gateway
             (per-model scores for the Go router's cost-aware routing; simulated comparisons are refused)

`--config` takes a configuration id or the path of its JSON file (`data/bench/configs/<id>.json`).

Exit codes: `run` 0 (or, with --gate, the gate code) · `gate` 0 pass · 1 regression · 2 critical · 3 invalid ·
`compare` 0 · any command 4 when the runner refuses (unpinned fixture, unenforceable pin) · 5 bad arguments.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any, TextIO

EXIT_REFUSED = 4
EXIT_USAGE = 5


def _p(out: TextIO, *a: Any) -> None:
    print(*a, file=out)


def _runner(kind: str, addr: str | None) -> Any:
    from ..core.settings import get_settings
    from .harness_runner import HarnessTaskRunner, default_runner
    from .simulated import SimulatedRunner

    if kind == "simulated":
        return SimulatedRunner()
    if kind == "harness":
        return HarnessTaskRunner.connect(addr or get_settings().harness_addr)
    return default_runner()


def _store(kind: str) -> Any:
    if kind == "postgres":
        from .store import PgReportStore
        return PgReportStore()
    return None


def _write(path: str, data: Any) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(data if isinstance(data, str) else json.dumps(data, indent=2), encoding="utf-8")


def _load_report(path: str) -> Any:
    from .report import BenchmarkReport

    return BenchmarkReport.model_validate_json(Path(path).read_text(encoding="utf-8"))


def _verdict_json(v: Any) -> dict[str, Any]:
    return {"exit_code": v.exit_code, "passed": v.passed, "summary": v.summary, "problems": v.problems,
            "rules": [{"rule": r.rule, "passed": r.passed, "critical": r.critical, "detail": r.detail} for r in v.rules]}


def resolve_config(value: str) -> Any:
    """Config id, or a path to a config JSON file (validated with BenchConfig). None when unknown."""
    from .catalog.configs import CONFIGS, BenchConfig

    if value in CONFIGS:
        return CONFIGS[value]
    p = Path(value)
    if p.suffix == ".json" or "/" in value or "\\" in value:
        if p.exists():
            raw = json.loads(p.read_text(encoding="utf-8"))
            return BenchConfig.model_validate({k: v for k, v in raw.items() if k != "$schema"})
        return CONFIGS.get(p.stem)
    return None


def cmd_run(ns: argparse.Namespace, out: TextIO) -> int:
    from .catalog.configs import CONFIGS
    from .gate import evaluate_gate
    from .runner import RunnerRefused, run_benchmark, select_scenarios, select_tasks
    from .se_memory import se_runner_from_env

    cfg = resolve_config(ns.config)
    if cfg is None:
        _p(out, f"unknown config {ns.config!r} ({', '.join(CONFIGS)})")
        return EXIT_USAGE
    try:
        tasks = select_tasks(ns.task or None)
    except KeyError as exc:
        _p(out, str(exc))
        return EXIT_USAGE
    runner = _runner(ns.runner, ns.harness_addr)
    se_runner = se_runner_from_env() if ns.se_memory else None
    try:
        rep = run_benchmark(runner, cfg, tasks, ns.trials, scenarios=select_scenarios(None) if ns.se_memory else (),
                            se_runner=se_runner, revision=ns.revision, memory_ablation=ns.memory_ablation,
                            bench_commit=ns.bench_commit)
    except RunnerRefused as exc:
        _p(out, f"REFUSED: {exc}")
        return EXIT_REFUSED
    store = _store(ns.store)
    verdict = None
    if ns.gate:
        base = _load_report(ns.baseline) if ns.baseline else (
            store.latest(ns.tenant, cfg.id, heldout=False, simulated=False) if store is not None else None)
        verdict = evaluate_gate(rep, base, skip_baseline_rules=base is None)
    if store is not None:
        store.save(ns.tenant, rep, verdict.exit_code if verdict else None)
    _write(ns.out, rep.model_dump_json(indent=2))
    k = rep.kpis
    _p(out, f"{rep.report_id} config={cfg.id} runner={rep.metadata.adapter} simulated={rep.metadata.simulated} "
            f"verified={k.verified_success_rate} pass@1={k.pass_at_1} pass^3={k.pass_hat_3} -> {ns.out}")
    if rep.learning is not None:
        le = rep.learning
        _p(out, f"learning: uplift={le.uplift} (on {le.verified_success_on} / off {le.verified_success_off}) "
                f"valid={le.valid} {le.reason}")
    if verdict is not None:
        _p(out, f"gate: {verdict.summary}")
        if ns.verdict_out:
            _write(ns.verdict_out, _verdict_json(verdict))
        return verdict.exit_code
    return 0


def cmd_gate(ns: argparse.Namespace, out: TextIO) -> int:
    from .gate import evaluate_gate

    try:
        raw = json.loads(Path(ns.report).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        _p(out, f"INVALID: report unreadable ({exc})")
        return 3
    base = None
    if ns.baseline:
        try:
            base = _load_report(ns.baseline)
        except (OSError, ValueError) as exc:
            _p(out, f"INVALID: baseline unreadable ({exc})")
            return 3
    elif ns.baseline_from_store:
        from .store import PgReportStore
        base = PgReportStore().latest(ns.tenant, str(raw.get("metadata", {}).get("config", "")), heldout=False,
                                      simulated=False)
    # first run (no baseline anywhere): rules that need one are skipped unless --require-baseline
    v = evaluate_gate(raw, base, skip_baseline_rules=ns.skip_baseline_rules or (base is None and not ns.require_baseline))
    _p(out, v.summary)
    for r in v.rules:
        _p(out, f"  [{'PASS' if r.passed else 'FAIL' if r.passed is False else 'N/A '}] {r.rule} {r.detail}")
    for pr in v.problems:
        _p(out, f"  problem: {pr}")
    if ns.json:
        _write(ns.json, _verdict_json(v))
    return v.exit_code


def quality_payload(cmp: Any, suite: str = "msn-bench") -> dict[str, Any]:
    """ModelComparison → Model Gateway `POST /admin/models/quality` body. score = verified success rate (0..1),
    pass_rate = mean per-task pass@1, samples = trials; cost / latency in metrics. Unknown models are skipped."""
    scores = []
    for m in cmp.per_model:
        if m.verified_success_rate is None or m.model.endswith(":unknown") or m.model == "unknown":
            continue
        metrics = {k: float(v) for k, v in (("cost_per_verified_usd", m.cost_per_verified_usd),
                                            ("cost_per_trial_usd", m.cost_per_trial_usd),
                                            ("wall_minutes_p50", m.wall_minutes_p50),
                                            ("wall_minutes_p95", m.wall_minutes_p95)) if v is not None}
        scores.append({"model": m.model, "score": m.verified_success_rate, "samples": m.trials,
                       "pass_rate": m.pass_at_1, "metrics": metrics})
    return {"suite": suite, "source": "benchmark", "run_id": cmp.comparison_id, "measured_at": cmp.generated_at,
            "scores": scores}


def _http_post(url: str, body: dict[str, Any], headers: dict[str, str], timeout: float = 30.0) -> tuple[int, str]:
    import urllib.error
    import urllib.request

    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"content-type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 - operator-configured gateway URL
            return int(r.status), r.read().decode("utf-8", "replace")[:2000]
    except urllib.error.HTTPError as e:
        return int(e.code), e.read().decode("utf-8", "replace")[:2000]


#: injectable for tests (no network in tests)
HTTP_POST = _http_post


def cmd_publish_quality(ns: argparse.Namespace, out: TextIO) -> int:
    from ..core.settings import get_settings
    from .compare import ModelComparison

    cmp = ModelComparison.model_validate_json(Path(ns.comparison).read_text(encoding="utf-8"))
    if cmp.simulated and not ns.allow_simulated:
        _p(out, "skipped: simulated comparison (scores from a simulation never steer routing; --allow-simulated to force)")
        return 0
    body = quality_payload(cmp, ns.suite)
    if not body["scores"]:
        _p(out, "skipped: no model with a measured success rate")
        return 0
    s = get_settings()
    url = (ns.url or s.model_gateway_url).rstrip("/") + "/admin/models/quality"
    headers = {"authorization": f"Bearer {ns.token or s.model_gateway_token.get_secret_value()}"}
    if ns.tenant:
        headers["x-msn-tenant-id"] = ns.tenant
    code, text = HTTP_POST(url, body, headers)
    _p(out, f"POST {url} -> {code} ({len(body['scores'])} score(s)) {text[:300]}")
    return 0 if 200 <= code < 300 else 1


def cmd_compare(ns: argparse.Namespace, out: TextIO) -> int:
    from .catalog.configs import CONFIGS
    from .compare import compare_models, comparison_from_reports, router_weights_payload
    from .runner import RunnerRefused, select_tasks

    ids = [c.strip() for c in (ns.configs or "").split(",") if c.strip()] + list(ns.config or [])
    resolved = [(c, resolve_config(c)) for c in ids]
    unknown = [c for c, cfg in resolved if cfg is None]
    if len(ids) < 2 or unknown:
        _p(out, f"need at least 2 known configs (unknown: {unknown}; known: {', '.join(CONFIGS)})")
        return EXIT_USAGE
    cfgs = [cfg for _, cfg in resolved]
    store = _store(ns.store)
    if ns.from_store:
        if store is None:
            _p(out, "--from-store needs --store postgres")
            return EXIT_USAGE
        pairs = []
        for c in cfgs:
            rep = store.latest(ns.tenant, c.id, heldout=False)
            if rep is None:
                _p(out, f"no stored report for {c.id}")
                return EXIT_USAGE
            pairs.append((c, rep))
        cmp = comparison_from_reports(pairs)
    else:
        try:
            cmp, _ = compare_models(_runner(ns.runner, ns.harness_addr), cfgs, select_tasks(ns.task or None), ns.trials,
                                    revision=ns.revision,
                                    on_report=(lambda r: store.save(ns.tenant, r)) if store is not None else None)
        except RunnerRefused as exc:
            _p(out, f"REFUSED: {exc}")
            return EXIT_REFUSED
    _write(ns.out, cmp.model_dump_json(indent=2))
    for a in cmp.arms:
        _p(out, f"{a.config:<20} verified={a.verified_success_rate} pass@1={a.pass_at_1} cost/verified={a.cost_per_verified_usd} "
                f"p50={a.wall_minutes_p50}min delta={a.delta_vs_reference}")
    if ns.router_weights:
        try:
            _write(ns.router_weights, router_weights_payload(cmp))
        except ValueError as exc:
            _p(out, f"router weights not written: {exc}")
    return 0


def add_bench_commands(sub: Any) -> None:
    run = sub.add_parser("run", help="run a benchmark configuration and write report.json")
    run.add_argument("--config", default="full")
    run.add_argument("--task", action="append", help="task id (repeatable); default: all public tasks")
    run.add_argument("--trials", type=int, default=3)
    run.add_argument("--runner", choices=["auto", "simulated", "harness"], default="auto",
                     help="auto = harness over gRPC when reachable, else simulated")
    run.add_argument("--harness-addr")
    run.add_argument("--se-memory", dest="se_memory", action="store_true", default=True,
                     help="run the SE-Memory scenarios (default; the nightly gate needs M07/M12)")
    run.add_argument("--no-se-memory", dest="se_memory", action="store_false")
    run.add_argument("--memory-ablation", action="store_true", help="also run the paired memory-off arm (learning uplift)")
    run.add_argument("--revision")
    run.add_argument("--bench-commit", default="catalog@v1")
    run.add_argument("--out", required=True)
    run.add_argument("--store", choices=["none", "postgres"], default="none")
    run.add_argument("--tenant", default="platform")
    run.add_argument("--gate", action="store_true", help="apply the promotion gate; exit with its code")
    run.add_argument("--baseline", help="baseline report.json for --gate (default: latest stored real run)")
    run.add_argument("--verdict-out", help="--gate: write the verdict JSON here")
    run.set_defaults(fn=cmd_run)

    gate = sub.add_parser("gate", help="promotion gate over a report → exit code 0/1/2/3")
    gate.add_argument("--report", required=True)
    gate.add_argument("--baseline")
    gate.add_argument("--baseline-from-store", action="store_true")
    gate.add_argument("--skip-baseline-rules", action="store_true", help="first run: rules needing a baseline are skipped")
    gate.add_argument("--require-baseline", action="store_true",
                      help="without a baseline the gate is INVALID (3) instead of skipping baseline rules")
    gate.add_argument("--tenant", default="platform")
    gate.add_argument("--json", "--out", dest="json", help="write the verdict JSON here")
    gate.set_defaults(fn=cmd_gate)

    cmp = sub.add_parser("compare", help="compare configurations (model pins) on paired seeds")
    cmp.add_argument("--configs", help="comma-separated config ids (first = reference)")
    cmp.add_argument("--config", action="append", help="config id or JSON path (repeatable; after --configs)")
    cmp.add_argument("--task", action="append")
    cmp.add_argument("--trials", type=int, default=3)
    cmp.add_argument("--runner", choices=["auto", "simulated", "harness"], default="auto")
    cmp.add_argument("--harness-addr")
    cmp.add_argument("--revision")
    cmp.add_argument("--from-store", action="store_true", help="compare the latest stored report of each config")
    cmp.add_argument("--store", choices=["none", "postgres"], default="none")
    cmp.add_argument("--tenant", default="platform")
    cmp.add_argument("--out", required=True)
    cmp.add_argument("--router-weights", help="write the Loop C router_weights candidate payload (real runs only)")
    cmp.set_defaults(fn=cmd_compare)

    pq = sub.add_parser("publish-quality", help="POST a comparison's per-model scores to the Model Gateway")
    pq.add_argument("--comparison", required=True, help="comparison.json written by `compare`")
    pq.add_argument("--url", help="Model Gateway base URL (default MSN_MODEL_GATEWAY_URL)")
    pq.add_argument("--token", help="service token (default MSN_MODEL_GATEWAY_TOKEN)")
    pq.add_argument("--tenant", default="", help="x-msn-tenant-id (empty = global scores)")
    pq.add_argument("--suite", default="msn-bench")
    pq.add_argument("--allow-simulated", action="store_true")
    pq.set_defaults(fn=cmd_publish_quality)
