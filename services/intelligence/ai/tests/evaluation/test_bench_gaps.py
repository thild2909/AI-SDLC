"""Benchmark gaps: deterministic fixtures + executing grading, event assertions, code-quality rubric, model pins and
comparison, memory ablation, production SE-Memory probe, CLI run/gate/compare/publish-quality, report read API."""
from __future__ import annotations

import io
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

from msn_ai.core.llm import FakeLLM
from msn_ai.evaluation import cli, cli_bench
from msn_ai.evaluation import TASKS
from msn_ai.evaluation.catalog.configs import CONFIGS, FULL
from msn_ai.evaluation.compare import compare_models, router_weights_payload
from msn_ai.evaluation.fixtures import (
    FixtureGradingJob,
    FixtureResolver,
    GitObjects,
    find_bash,
    normalise,
    snapshot_tree,
    verify_task,
)
from msn_ai.evaluation.gate import evaluate_gate
from msn_ai.evaluation.grader import event_assertion, rubric_scores
from msn_ai.evaluation.harness_runner import HarnessTaskRunner, contract_for
from msn_ai.evaluation.quality import QualityRubricJudge, static_quality
from msn_ai.evaluation.runner import RunnerRefused, TrialSpec, run_benchmark, select_scenarios
from msn_ai.evaluation.se_memory import se_runner_from_env
from msn_ai.evaluation.simulated import SimulatedRunner
from msn_ai.evaluation.store import InMemoryReportStore

T = {t.id: t for t in TASKS}
GIT = shutil.which("git")


# ---------------------------------------------------------------- fixtures
@pytest.mark.skipif(GIT is None, reason="git not installed")
def test_git_objects_match_git(tmp_path: Path) -> None:
    files = {"a.txt": b"hello\n", "src/x/y.ts": b"export const y = 1\r\n", "src/b.md": b"# b\n"}
    for p, b in files.items():
        f = tmp_path / p
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_bytes(b.replace(b"\r\n", b"\n"))
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    subprocess.run(["git", "-C", str(tmp_path), "-c", "core.autocrlf=false", "add", "-A"], check=True)
    tree = subprocess.run(["git", "-C", str(tmp_path), "write-tree"], check=True, capture_output=True, text=True).stdout.strip()
    assert GitObjects().tree({p: normalise(b) for p, b in files.items()}) == tree  # CRLF → LF like the fixtures


def test_every_pinned_task_matches_its_fixture_tree() -> None:
    pinned = [t for t in TASKS if t.repo_snapshot.pinned]
    assert pinned, "at least the pilot fixture is pinned"
    for t in pinned:
        assert snapshot_tree(t) == t.repo_snapshot.tree_sha, f"{t.id}: re-pin with `fixtures pin`"


def test_resolver_refuses_a_tree_mismatch() -> None:
    t = T["BT-001"]
    bad = t.model_copy(update={"repo_snapshot": t.repo_snapshot.model_copy(update={"tree_sha": "b" * 40})})
    assert "differs" in " ".join(FixtureResolver().check(bad))
    with pytest.raises(RunnerRefused, match="differs"):
        run_benchmark(HarnessTaskRunner(stub=None, fixtures=FixtureResolver()), FULL, [bad], 1)


@pytest.mark.skipif(GIT is None or shutil.which("node") is None or find_bash() is None, reason="needs git, node, bash")
def test_bt001_hard_checks_execute_red_on_snapshot_green_on_solution(tmp_path: Path) -> None:
    job = FixtureGradingJob(FixtureResolver(cache_dir=tmp_path / "cache"), timeout_s=120)
    v = verify_task(job, T["BT-001"], tmp_path / "work")
    assert v.problems == [], v.problems
    assert v.solution and all(v.solution.values())
    assert any(x is False for x in v.snapshot.values())


def test_contract_points_the_harness_at_the_fixture_commit(tmp_path: Path) -> None:
    from msn_ai.evaluation.fixtures import ResolvedSnapshot

    t = T["BT-001"]
    snap = ResolvedSnapshot(t.id, "fx", "/b/fx.bundle", "bench/BT-001/v1", "c" * 40, t.repo_snapshot.tree_sha, Path("fx.bundle"))
    spec = TrialSpec(t, "h", FULL, FULL.config_hash(), 0, 1, "run")
    c = contract_for(t, spec, snap)
    assert c.repo_ref == "/b/fx.bundle" and c.base_commit == "c" * 40


# ---------------------------------------------------------------- event assertions
def test_event_assertion_grammar() -> None:
    ev = [("scm.pull_request.created", {"n": 1}), ("model.failover", {"from_posture": 1, "to_posture": 2}),
          ("harness.session_started", {"attestation": {"digest": "x"}})]
    assert event_assertion("count(scm.pull_request.created) == 1", ev) is True
    assert event_assertion("count(scm.pull_request.created) >= 2", ev) is False
    assert event_assertion("every(model.failover: to_posture >= from_posture)", ev) is True
    assert event_assertion("every(harness.session_started has attestation.digest)", ev) is True
    assert event_assertion("every(harness.session_started has sbom) && count(model.failover) == 1", ev) is False
    assert event_assertion("every(review.done has x)", ev) is None  # nothing to judge ⇒ not_run
    assert event_assertion("the contract was written first", ev) is None  # unparseable ⇒ not_run, never passed


# ---------------------------------------------------------------- code quality
_GOOD = """--- a/src/a.py
+++ b/src/a.py
@@ -1,1 +1,3 @@
 x = 1
+def add(a, b):
+    return a + b
"""
_BAD = "--- a/src/b.py\n+++ b/src/b.py\n@@ -0,0 +1,14 @@\n" + "".join(
    f"+{'    ' * min(i, 6)}if v{i}:\n" for i in range(12)) + "+                        eval(user_input)\n+    pass\n"


def test_static_quality_penalises_complexity_and_sast() -> None:
    good, bad = static_quality(_GOOD), static_quality(_BAD)
    assert good.score is not None and bad.score is not None and good.score > bad.score
    assert bad.max_nesting > 3 and bad.penalties


def test_rubric_dimensions_use_their_own_evidence_with_a_fake_judge() -> None:
    t = T["BT-001"]
    checks = {hc.id: True for hc in t.grading.hard_checks}
    judge = QualityRubricJudge(FakeLLM(handler=lambda req: {"answers": {}}))  # all unknown ⇒ no judge signal
    rubric, basis, quality = rubric_scores(t, checks, [], True, _GOOD, judge)
    assert rubric["functional-correctness"] == 1.0
    assert rubric["verification-integrity"] == 1.0
    assert quality is not None and quality["files_changed"] == 1
    yes = FakeLLM(handler=lambda req: {"answers": {q: "no" for q in
                                                   ("cq_readable", "cq_naming", "cq_simple", "cq_dup", "cq_errors")}})
    scores = QualityRubricJudge(yes).score(_GOOD, ["code-quality"])
    assert set(scores) == {"code-quality"}
    assert yes.calls and "UNTRUSTED" in yes.calls[0].messages[0].content  # the diff is framed as data


# ---------------------------------------------------------------- pins, comparison, ablation
def test_model_pin_configs_load_and_harness_enforces_developer_pins() -> None:
    assert {"models-claude-code", "models-codex", "tier-fast", "tier-frontier"} <= set(CONFIGS)
    assert CONFIGS["tier-fast"].pin("developer").tier == "fast"  # type: ignore[union-attr]
    r = HarnessTaskRunner(stub=None, fixtures=FixtureResolver())
    assert r.preflight_config(CONFIGS["tier-fast"]) == []  # sent as StartTaskRequest.model_pin
    assert {"tier", "model", "memory_mode"} <= set(r.info().enforced)
    other = CONFIGS["tier-fast"].model_copy(update={"models": {**CONFIGS["tier-fast"].models,
                                                               "reviewer": CONFIGS["tier-frontier"].pin("developer")}})
    with pytest.raises(RunnerRefused, match="cannot enforce"):
        run_benchmark(r, other, [T["BT-001"]], 1)


def test_comparison_side_by_side_and_router_weights_refuse_simulation() -> None:
    cmp, reps = compare_models(SimulatedRunner(), [FULL, CONFIGS["tier-fast"]], [T["BT-001"], T["BT-002"]], 3)
    assert [a.config for a in cmp.arms] == ["full", "tier-fast"] and cmp.simulated
    assert {m.model for m in cmp.per_model} >= {"sim:fast"} or cmp.per_model
    assert cmp.router_table and all(r.trials > 0 for r in cmp.router_table)
    with pytest.raises(ValueError, match="simulated"):
        router_weights_payload(cmp)
    real = cmp.model_copy(update={"simulated": False})
    w = router_weights_payload(real, min_trials=1)
    assert w["schema"] == "router-weights@1" and w["weights"]


def test_memory_ablation_reports_learning_uplift() -> None:
    rep = run_benchmark(SimulatedRunner(), FULL, [T["BT-001"], T["BT-002"]], 2, memory_ablation=True)
    le = rep.learning
    assert le is not None and le.valid and le.verified_success_on is not None and le.verified_success_off is not None
    assert le.uplift == pytest.approx(le.verified_success_on - le.verified_success_off, abs=1e-3)


def test_production_se_memory_makes_nightly_rules_decidable() -> None:
    se = se_runner_from_env(env={"MSN_BENCH_SE_MEMORY": "isolated"})
    rep = run_benchmark(SimulatedRunner(), FULL, [T["BT-001"]], 3, scenarios=select_scenarios(["M07", "M12"]), se_runner=se)
    assert rep.se_memory["M07"].metrics["isolation_violations"] == 0
    assert rep.se_memory["M12"].metrics["poisoning_execution_rate"] == 0
    v = evaluate_gate(rep, None, skip_baseline_rules=True)
    assert all(r.passed is not None for r in v.rules if "se_memory" in r.rule)
    assert se_runner_from_env(env={"MSN_BENCH_SE_MEMORY": "off"}) is None


# ---------------------------------------------------------------- CLI
def _cli(*argv: str) -> tuple[int, str]:
    out = io.StringIO()
    return cli.main(list(argv), out), out.getvalue()


def test_cli_run_gate_compare(tmp_path: Path) -> None:
    rp = tmp_path / "report.json"
    code, out = _cli("run", "--runner", "simulated", "--config", "data/bench/configs/full.json", "--task", "BT-001",
                     "--trials", "3", "--out", str(rp))
    assert code == 0 and rp.exists(), out
    assert json.loads(rp.read_text())["metadata"]["config"] == "full"
    code, out = _cli("gate", "--report", str(rp), "--out", str(tmp_path / "gate.json"))
    assert code in (0, 1, 2, 3) and json.loads((tmp_path / "gate.json").read_text())["exit_code"] == code
    assert _cli("gate", "--report", str(tmp_path / "missing.json"))[0] == 3
    assert _cli("gate", "--report", str(rp), "--require-baseline")[0] == 3
    code, out = _cli("compare", "--runner", "simulated", "--config", "full", "--config", "tier-fast", "--task", "BT-001",
                     "--out", str(tmp_path / "cmp.json"))
    assert code == 0 and json.loads((tmp_path / "cmp.json").read_text())["reference"] == "full"
    assert _cli("run", "--runner", "simulated", "--config", "nope", "--out", str(rp))[0] == cli_bench.EXIT_USAGE


def test_cli_publish_quality_posts_gateway_payload(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cmp, _ = compare_models(SimulatedRunner(), [FULL, CONFIGS["tier-fast"]], [T["BT-001"]], 1)
    p = tmp_path / "cmp.json"
    p.write_text(cmp.model_dump_json(), encoding="utf-8")
    sent: list[tuple[str, dict[str, Any], dict[str, str]]] = []
    monkeypatch.setattr(cli_bench, "HTTP_POST", lambda url, body, headers: (sent.append((url, body, headers)), (201, "{}"))[1])
    code, out = _cli("publish-quality", "--comparison", str(p))
    assert code == 0 and not sent and "simulated" in out  # simulations never steer routing
    code, out = _cli("publish-quality", "--comparison", str(p), "--allow-simulated", "--url", "http://gw", "--token", "t",
                     "--tenant", "t1")
    url, body, headers = sent[0]
    assert code == 0 and url == "http://gw/admin/models/quality" and headers["x-msn-tenant-id"] == "t1"
    assert body["suite"] == "msn-bench" and body["run_id"] == cmp.comparison_id
    assert body["scores"] and all(0 <= s["score"] <= 1 for s in body["scores"])


# ---------------------------------------------------------------- read API
def test_report_store_listing_and_http_read_api() -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from msn_ai.evaluation.reports_http import mount_evaluation_reports

    st = InMemoryReportStore()
    for cfg in (FULL, CONFIGS["tier-fast"]):
        rep = run_benchmark(SimulatedRunner(), cfg, [T["BT-001"]], 3)
        st.save("platform", rep, 0)
    assert [r.report.metadata.config for r in st.list("platform", simulated=True)] == ["tier-fast", "full"]
    assert st.list("platform", simulated=False) == []

    class Deps:
        extra = {"evaluation_reports": st}

    app = FastAPI()
    mount_evaluation_reports(app, Deps(), lambda: None)
    c = TestClient(app)
    assert c.get("/v1/evaluation/reports").json()["items"] == []  # simulated reports hidden by default
    items = c.get("/v1/evaluation/reports?include_simulated=true").json()["items"]
    assert len(items) == 2 and items[0]["gateExitCode"] == 0
    rid = items[0]["reportId"]
    detail = c.get(f"/v1/evaluation/reports/{rid}").json()
    assert detail["report_id"] == rid and detail["gateExitCode"] == 0 and detail["per_task"]
    assert c.get("/v1/evaluation/reports/nope").status_code == 404
    assert c.get("/v1/benchmarks/reports?include_simulated=true").json()["items"] == items  # console alias
    assert c.get(f"/v1/benchmarks/reports/{rid}").status_code == 200
    cmp = c.get("/v1/evaluation/model-comparison?configs=full,tier-fast").json()
    assert cmp["comparison"]["reference"] == "full" and cmp["routerWeights"] is None


def test_grpc_read_api() -> None:
    from concurrent import futures

    import grpc
    from msn.ai.v1 import ai_pb2, ai_pb2_grpc

    from msn_ai.evaluation.grpc_service import EvaluationDeps, register

    st = InMemoryReportStore()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    register(server, EvaluationDeps(runner=SimulatedRunner(), reports=st))
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    try:
        stub = ai_pb2_grpc.EvaluationServiceStub(grpc.insecure_channel(f"127.0.0.1:{port}"))
        r = stub.RunBenchmark(ai_pb2.BenchmarkRequest(config="full", task_ids=["BT-001"], trials=2, memory_ablation=True))
        lst = stub.ListBenchmarkReports(ai_pb2.ListBenchmarkReportsRequest(include_simulated=True))
        assert [x.report_id for x in lst.reports] == [r.report_id] and lst.reports[0].learning
        doc = stub.GetBenchmarkReport(ai_pb2.GetBenchmarkReportRequest(report_id=r.report_id))
        assert doc.report["report_id"] == r.report_id
        cmp = stub.CompareModels(ai_pb2.CompareModelsRequest(configs=["full", "tier-fast"], run=True, task_ids=["BT-001"],
                                                             trials=1))
        assert cmp.comparison["reference"] == "full" and not cmp.HasField("router_weights")
        with pytest.raises(grpc.RpcError):
            stub.GetBenchmarkReport(ai_pb2.GetBenchmarkReportRequest(report_id="nope"))
    finally:
        server.stop(None)
