"""Rule-based learning capture: success-pattern@1 / tool-experience@1 extractors and consolidation of success clusters
and structured failure-pattern learnings (no LLM)."""
from __future__ import annotations

from typing import Any

from lfx import make_learning_fx
from memfx import Fx

from msn_ai.learning.record import from_memory
from msn_ai.memory import DEFAULT_EXTRACTOR_IDS, EvidenceRefInput, TaskEpisode, WriteInput
from msn_ai.memory.extractors import capture_task_end


def _ep(task: str, **over: Any) -> TaskEpisode:
    data: dict[str, Any] = {"task_id": task, "outcome": "success", "evidence_ids": [f"ev_{task}"], "role": "backend",
                            "task_type": "feature", "touched_paths": ["src/api/orders.ts", "src/api/users.ts"],
                            "summary": f"implemented endpoint in {task}"}
    data.update(over)
    return TaskEpisode.model_validate(data)


def test_extractor_ids_registered() -> None:
    assert {"success-pattern@1", "tool-experience@1"} <= set(DEFAULT_EXTRACTOR_IDS)


def test_success_pattern_extractor_and_consolidation(make_store: Any) -> None:
    f: Fx = make_learning_fx(make_store())
    h = f.system(principal="system:harness")
    res = capture_task_end(f.m, h, _ep("S1"))
    units = [f.m.get(f.human(), i) for i in res.candidate_ids]
    succ = [u for u in units if u.subject.startswith("success:")]
    assert len(succ) == 1
    s = succ[0]
    assert (s.form, s.domain, s.kind, s.lifecycle_status) == ("episodic", "task", "positive", "observed")
    assert s.content["signature"] == "success backend feature src api" and s.content["episode_kind"] == "success_pattern"
    # no role / failure / no evidence → no success episode
    assert not any(f.m.get(f.human(), i).subject.startswith("success:") for i in
                   capture_task_end(f.m, h, _ep("S0", role=None)).candidate_ids)
    assert not any(f.m.get(f.human(), i).subject.startswith("success:") for i in
                   capture_task_end(f.m, h, _ep("F0", outcome="failure", error="boom")).candidate_ids)
    for t in ("S2", "S3"):
        f.clock.advance(hours=1)
        capture_task_end(f.m, h, _ep(t))
    rep = f.m.consolidate(f.system(), "project", "batch")
    succ_clusters = [c for c in rep.clusters if c.signature == "success backend feature src api"]
    assert len(succ_clusters) == 1 and len(succ_clusters[0].memory_ids) == 3
    learning = f.m.get(f.human(), succ_clusters[0].learning_memory_id)  # type: ignore[arg-type]
    rec = from_memory(learning)
    assert rec is not None and rec.learning_kind == "success" and rec.applicable_roles == ["backend"]
    assert rec.applicable_paths == ["src/api/**"] and learning.lifecycle_status == "candidate"
    assert learning.subject == "success-pattern:success backend feature src api"
    assert set(learning.content["episodes"]) == set(succ_clusters[0].memory_ids)
    assert not any(p.learning_memory_id == learning.memory_id for p in rep.proposals)  # no skill PR for successes
    # success episodes never join the (task/failure) clusters
    others = [c for c in rep.clusters if c is not succ_clusters[0]]
    assert all(not set(c.memory_ids) & set(succ_clusters[0].memory_ids) for c in others)
    again = f.m.consolidate(f.system(), "project", "batch")
    assert learning.memory_id in again.learning_candidates  # idempotent


def test_failure_pattern_learning_is_structured(fx: Fx) -> None:
    ids = []
    for n, t in enumerate(("T1", "T2", "T3")):
        u = fx.m.write(WriteInput(
            actor=fx.actor("developer"), idempotency_key=f"ep:{t}", form="episodic", domain="failure", scope="project",
            subject="db.migration", content={"signature": f"migration lock timeout on orders_{n}",
                                             "root_cause": "missing index", "failure_class": "data", "role": "backend"},
            text=f"migration lock timeout {t}", evidence_refs=[EvidenceRefInput(evidence_id=f"ev_{t}",
                                                                                source_kind="our_run")], task_id=t))
        ids.append(u.memory_id)
        fx.clock.advance(hours=1)
    rep = fx.m.consolidate(fx.system(), "project", "batch")
    assert len(rep.clusters) == 1
    lm = fx.m.get(fx.human(), rep.clusters[0].learning_memory_id)  # type: ignore[arg-type]
    rec = from_memory(lm)
    assert rec is not None and rec.learning_kind == "failure" and rec.failure_type == "DATA"
    assert rec.root_cause == "missing index" and rec.applicable_roles == ["backend"]
    assert rec.id.startswith("LEARN-PAT-") and rec.source_memory_ids == ids
    assert lm.content["episodes"] == ids and lm.content["signature"] == rep.clusters[0].signature  # legacy keys kept


def test_tool_experience_extractor(make_store: Any) -> None:
    f: Fx = make_learning_fx(make_store())
    h = f.system(principal="system:harness")
    calls = [
        {"capability": "repo.search_semantic", "ok": False, "error_code": "UPSTREAM_BROKEN", "intent": "find callers"},
        {"capability": "repo.grep", "ok": True, "intent": "find callers"},
        {"capability": "net.fetch", "denied": True},
        {"capability": "repo.write_outside_ws", "fallback_for": "net.fetch", "ok": True},  # never a denial lesson fallback
        {"capability": "shell.exec", "ok": False, "error_code": "TIMEOUT", "retries": 2},
        {"capability": "repo.read", "ok": True},
    ]
    res = capture_task_end(f.m, h, _ep("X1", outcome="failure", error="tests failed", tool_calls=calls))
    tools = {u.content["tool"]["capability"]: u for u in (f.m.get(f.human(), i) for i in res.candidate_ids)
             if u.domain == "learning"}
    assert set(tools) == {"repo.search_semantic", "net.fetch", "shell.exec"}
    fb = tools["repo.search_semantic"]
    assert (fb.lifecycle_status, fb.trust_level, fb.kind) == ("observed", "system", "caution")
    assert fb.content["tool"]["fallback"] == "repo.grep" and fb.content["learning_kind"] == "tool_experience"
    assert fb.content["applicable_roles"] == ["backend"] and fb.content["tool"]["when_not_to_use"] == "find callers"
    denied = tools["net.fetch"]
    assert denied.content["tool"]["denials"] == 1 and "fallback" not in denied.content["tool"]
    assert "no fallback" in denied.text
    assert tools["shell.exec"].content["tool"]["errors"] == 1 and tools["shell.exec"].content["tool"]["retries"] == 2
    # the same experience in a later task deduplicates onto the same memory and adds support
    res2 = capture_task_end(f.m, h, _ep("X2", outcome="failure", error="tests failed", tool_calls=calls[:2]))
    again = [f.m.get(f.human(), i) for i in res2.candidate_ids if f.m.get(f.human(), i).domain == "learning"]
    assert [u.memory_id for u in again] == [fb.memory_id] and again[0].support_count == fb.support_count + 1
    # no tool calls / no evidence → nothing
    assert not any(f.m.get(f.human(), i).domain == "learning"
                   for i in capture_task_end(f.m, h, _ep("X3", evidence_ids=[], tool_calls=calls)).candidate_ids)
