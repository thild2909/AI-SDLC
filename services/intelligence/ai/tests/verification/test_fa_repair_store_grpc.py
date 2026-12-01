"""Repair-loop rules, flaky detection, signatures, judge aggregation, stores (InMemory + Postgres/RLS), gRPC."""
from __future__ import annotations

import uuid
from collections.abc import Iterator
from concurrent import futures
from datetime import UTC, datetime

import grpc
import pytest
from google.protobuf import struct_pb2
from msn.ai.v1 import ai_pb2, ai_pb2_grpc
from msn.common.v1 import common_pb2
from msn_ai.verification.grpc_service import failure_input_from_request

from msn_ai.core.vocabulary import DecidedBy, RiskTier
from msn_ai.verification import (
    AttributionRecord,
    EngineDeps,
    FailureAttributionEngine,
    FailureAttributionService,
    FailureClass,
    InMemoryAttributionStore,
    NoAttributionError,
    RecoveryKind,
    RecoveryPlan,
    aggregate_closed_answers,
    decide_repair,
    error_signature,
    normalize_line,
)
from msn_ai.verification.flaky import detect_flaky
from msn_ai.verification.grpc_service import AttributionDeps, register
from msn_ai.verification.signature import signature_similarity
from msn_ai.verification.types import FailingTest, FailureInput, TestRun

_seq = {"n": 0}


def rec(attempt: int, cls: FailureClass, kind: RecoveryKind, key: str, ws: str | None = None,
        task: str = "T-1", tenant: str = "t") -> AttributionRecord:
    _seq["n"] += 1
    return AttributionRecord(
        attribution_id=f"fa_{_seq['n']}_{uuid.uuid4().hex[:6]}", tenant_id=tenant, task_id=task, attempt=attempt,
        cls=cls, confidence=0.9, decided_by=DecidedBy.RULE, root_cause=f"rc {key}", root_cause_key=key, signature="s",
        recovery_plan=RecoveryPlan(kind=kind, instructions="do it"), workspace_fingerprint=ws,
        created_at=f"2026-12-01T10:00:0{attempt}.000Z")


C, L = FailureClass.CODE_COMPILE, FailureClass.CODE_LOGIC
RC = RecoveryKind.REPAIR_CODE


class TestRepairLoop:
    def test_refuses_without_attribution(self) -> None:
        with pytest.raises(NoAttributionError, match="without a failure attribution"):
            decide_repair(None, [], RiskTier.T1)

    def test_first_repairable_failure_recovers(self) -> None:
        d = decide_repair(rec(1, C, RC, "k1", "w1"), [], RiskTier.T1)
        assert d.action == "recover" and d.max_loops == 3

    @pytest.mark.parametrize(("tier", "mx"), [(RiskTier.T0, 3), (RiskTier.T1, 3), (RiskTier.T2, 4), (RiskTier.T3, 2),
                                              (RiskTier.T4, 2)])
    def test_tier_limits(self, tier: RiskTier, mx: int) -> None:
        def hist(k: int) -> list[AttributionRecord]:
            return [rec(i + 1, C, RC, f"k{i}", f"w{i}") for i in range(k)]

        assert decide_repair(rec(mx, C, RC, "new", "wn"), hist(mx - 1), tier).action == "recover"
        at = decide_repair(rec(mx + 1, C, RC, "new", "wn"), hist(mx), tier)
        assert at.action == "escalate" and at.reason == "repair_limit"

    def test_contract_override_only_lowers(self) -> None:
        h = [rec(1, L, RC, "a", "w1")]
        assert decide_repair(rec(2, L, RC, "b", "w2"), h, RiskTier.T1, max_loops=1).reason == "repair_limit"
        assert decide_repair(rec(2, L, RC, "b", "w2"), h, RiskTier.T3, max_loops=10).max_loops == 2

    def test_same_root_cause_twice_without_fingerprint_change_escalates(self) -> None:
        d = decide_repair(rec(2, L, RC, "k", "w1"), [rec(1, L, RC, "k", "w1")], RiskTier.T2)
        assert (d.action, d.reason) == ("escalate", "no_progress")
        unknown = decide_repair(rec(2, FailureClass.ENV, RecoveryKind.RESET_ENV, "k"),
                                [rec(1, FailureClass.ENV, RecoveryKind.RESET_ENV, "k")], RiskTier.T2)
        assert unknown.reason == "no_progress"

    def test_two_failed_fixes_per_root_cause(self) -> None:
        h1 = [rec(1, L, RC, "k", "w1")]
        assert decide_repair(rec(2, L, RC, "k", "w2"), h1, RiskTier.T2).action == "recover"
        h2 = [h1[0], rec(2, C, RC, "other", "w2"), rec(3, L, RC, "k", "w3")]
        d = decide_repair(rec(4, L, RC, "k", "w4"), [h2[0], h2[2], h2[1]], RiskTier.T2)
        assert (d.action, d.reason) == ("escalate", "failed_fixes_per_root_cause")

    def test_terminal_plans_pass_through(self) -> None:
        assert decide_repair(rec(1, FailureClass.POLICY, RecoveryKind.STOP, "p"), [], RiskTier.T1).action == "stop"
        assert decide_repair(rec(1, FailureClass.SPEC, RecoveryKind.ASK_HUMAN, "s"), [], RiskTier.T1).action == "ask_human"
        assert decide_repair(rec(1, FailureClass.UNKNOWN, RecoveryKind.ESCALATE, "u"), [], RiskTier.T1).action == "escalate"

    @pytest.mark.parametrize("cls", [FailureClass.ENV, FailureClass.TEST_DEFECT, FailureClass.POLICY, FailureClass.SPEC])
    def test_forged_repair_code_refused(self, cls: FailureClass) -> None:
        d = decide_repair(rec(1, cls, RC, "x", "w"), [], RiskTier.T0)
        assert (d.action, d.reason) == ("escalate", "invariant_violation")

    def test_ignores_other_tasks(self) -> None:
        other = rec(1, L, RC, "k", "w1", task="T-2")
        assert decide_repair(rec(1, L, RC, "k", "w1"), [other], RiskTier.T1).action == "recover"


def test_flaky_detection() -> None:
    mixed = [TestRun("t", "c1", True, "1"), TestRun("t", "c1", False, "2")]
    assert detect_flaky(mixed, "t").mixed_on_same_commit
    flips = [TestRun("t", f"c{i}", i % 2 == 0, str(i)) for i in range(6)]
    v = detect_flaky(flips, "t")
    assert v.flaky and not v.mixed_on_same_commit and v.flip_rate == 1.0
    stable = [TestRun("t", f"c{i}", True, str(i)) for i in range(6)]
    assert not detect_flaky(stable, "t").flaky


def test_signature_normalisation() -> None:
    assert normalize_line("at 2026-01-02T03:04:05Z pid 4242 /home/x/app/src/a.ts:12:5 took 35ms 127.0.0.1:5432") == \
        "at <ts> pid <pid> <path>/a.ts:<l>:<c> took <dur> <ip>:<port>"
    assert normalize_line("C:\\work\\repo\\src\\b.ts(4,9): x 0xdeadbeef") == "<path>/b.ts(<l>,<c>): x <hex>"
    assert normalize_line("import @scope/pkg and 1/2") == "import @scope/pkg and 1/2"
    s = error_signature("noise\nTypeError: x is not a function\n    at foo (a.js:1:2)\nError: second")
    assert s.text == "TypeError: x is not a function | Error: second" and len(s.hash) == 64
    assert signature_similarity("a b c", "a b d") == 0.5


def test_judge_aggregation_abstains_on_ties() -> None:
    assert aggregate_closed_answers({"reproduces_on_clean_env": "no"}) is None  # ENV 0.4 vs TEST_DEFECT 0.4, weak
    v = aggregate_closed_answers({"ac_contradictory": "yes"})
    assert v is not None and v.cls is FailureClass.SPEC and v.confidence <= 0.8
    assert aggregate_closed_answers({"data_state": "yes", "test_matches_spec": "no"}) is None  # tie 0.8 / 0.8


def _service(store: object) -> FailureAttributionService:
    return FailureAttributionService(FailureAttributionEngine(EngineDeps(
        clock=lambda: datetime(2026, 12, 1, tzinfo=UTC))), store)  # type: ignore[arg-type]


def _assert_store_contract(store: object, tenant: str, other: str) -> None:
    svc = _service(store)
    tsc = "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'."
    h1 = svc.handle_failure(FailureInput(tenant, "T-9", 1, "compile", stdout=tsc, workspace_fingerprint="w1"),
                            RiskTier.T2)
    assert h1.decision.action == "recover"
    h2 = svc.handle_failure(FailureInput(tenant, "T-9", 2, "compile", stdout=tsc, workspace_fingerprint="w1"),
                            RiskTier.T2)
    assert (h2.decision.action, h2.decision.reason) == ("escalate", "no_progress")
    rows = svc.store.list_by_task(tenant, "T-9")
    assert [r.attempt for r in rows] == [1, 2]
    assert [r.outcome for r in rows] == ["failed", "escalated"]
    assert rows[0].recovery_plan.kind is RecoveryKind.REPAIR_CODE and rows[0].signals
    got = svc.store.get(tenant, h1.attribution.attribution_id)
    assert got is not None and got.root_cause_key == h1.attribution.root_cause_key
    assert got.created_at == h1.attribution.created_at
    svc.mark_recovered(tenant, h1.attribution.attribution_id)
    assert svc.store.class_counts(tenant)["CODE_COMPILE"]["recovered"] == 1
    # tenant isolation
    assert svc.store.list_by_task(other, "T-9") == []
    assert svc.store.get(other, h1.attribution.attribution_id) is None


def test_in_memory_store_contract() -> None:
    _assert_store_contract(InMemoryAttributionStore(), "t_a", "t_b")


@pytest.fixture
def pg_pool() -> Iterator[object]:
    try:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        pool = ConnectionPool("postgresql://msn:msn_dev_password@localhost:15432/msn", min_size=1, max_size=2,
                              kwargs={"row_factory": dict_row}, open=True, timeout=5)
        with pool.connection() as c:
            c.execute("SELECT 1")
    except Exception as exc:  # noqa: BLE001
        pytest.skip(f"postgres not reachable: {exc}")
    yield pool
    pool.close()


@pytest.mark.integration
def test_pg_store_contract_and_rls(pg_pool: object) -> None:
    from msn_ai.core.db import system_tx, tenant_tx
    from msn_ai.verification import PgAttributionStore

    t, o = f"t_fa_{uuid.uuid4().hex[:8]}", f"t_fa_{uuid.uuid4().hex[:8]}"
    try:
        _assert_store_contract(PgAttributionStore(pg_pool), t, o)  # type: ignore[arg-type]
        # RLS: writing a row for another tenant inside this tenant's transaction is rejected
        with pytest.raises(Exception):  # noqa: B017
            with tenant_tx(t, pg_pool) as conn:  # type: ignore[arg-type]
                conn.execute("INSERT INTO exec.failure_attributions (attribution_id, tenant_id, task_id, attempt, "
                             "class, confidence, decided_by) VALUES ('fa_x', %s, 'T', 0, 'ENV', 0.5, 'rule')", (o,))
    finally:
        with system_tx(pg_pool) as conn:  # type: ignore[arg-type]
            conn.execute("DELETE FROM exec.failure_attributions WHERE tenant_id IN (%s, %s)", (t, o))


@pytest.fixture
def stub() -> Iterator[tuple[ai_pb2_grpc.AttributionServiceStub, InMemoryAttributionStore]]:
    store = InMemoryAttributionStore()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=2))
    assert list(register(server, AttributionDeps(_service(store)))) == ["msn.ai.v1.AttributionService"]
    port = server.add_insecure_port("127.0.0.1:0")
    server.start()
    ch = grpc.insecure_channel(f"127.0.0.1:{port}")
    yield ai_pb2_grpc.AttributionServiceStub(ch), store
    ch.close()
    server.stop(None)


def _struct(d: dict[str, object]) -> struct_pb2.Struct:
    s = struct_pb2.Struct()
    s.update(d)
    return s


def test_grpc_attribute_round_trip(stub: tuple[ai_pb2_grpc.AttributionServiceStub, InMemoryAttributionStore]) -> None:
    client, store = stub
    contract = common_pb2.TaskContract(task_id="T-7", scope=common_pb2.TenantScope(tenant_id="t1"),
                                       risk_tier=common_pb2.RISK_TIER_T2)
    jest = "FAIL a.test.ts\nAssertionError: expected 1 to equal 2"
    req = ai_pb2.AttributionRequest(contract=contract, attempt=1, workspace_fingerprint="w1", check_results=[
        _struct({"kind": "unit_test", "status": "failed", "stdout": jest, "failing_tests": ["a > b"]}),
        _struct({"kind": "lint", "status": "passed"})],
        history=[_struct({"test_id": "a > b", "commit": "c1", "passed": True, "at": "1"}),
                 _struct({"test_id": "a > b", "commit": "c1", "passed": False, "at": "2"})])
    a = client.Attribute(req)
    assert a.failure_class == "TEST_DEFECT" and a.recovery_kind == "quarantine_test" and not a.escalate
    assert a.decided_by == common_pb2.DECIDED_BY_RULE and "flaky_history:a > b" in a.signals
    pol = client.Attribute(ai_pb2.AttributionRequest(contract=contract, attempt=2, error_code="ERROR_CODE_POLICY_DENY",
                                                     error_text="egress denied by policy"))
    assert pol.failure_class == "POLICY" and pol.recovery_kind == "stop" and pol.escalate
    assert [r.attempt for r in store.list_by_task("t1", "T-7")] == [1, 2]
    with pytest.raises(grpc.RpcError) as e:
        client.Attribute(ai_pb2.AttributionRequest(contract=common_pb2.TaskContract(task_id="x")))
    assert e.value.code() == grpc.StatusCode.INVALID_ARGUMENT


def test_grpc_repair_limit_escalates(stub: tuple[ai_pb2_grpc.AttributionServiceStub, InMemoryAttributionStore]) -> None:
    client, _ = stub
    contract = common_pb2.TaskContract(task_id="T-8", scope=common_pb2.TenantScope(tenant_id="t1"),
                                       risk_tier=common_pb2.RISK_TIER_T3)
    outs = []
    for n, ws in enumerate(["w1", "w2", "w3"], start=1):
        tsc = f"src/f{n}.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'."
        outs.append(client.Attribute(ai_pb2.AttributionRequest(
            contract=contract, attempt=n, workspace_fingerprint=ws,
            check_results=[_struct({"kind": "compile", "status": "failed", "exit_code": 2, "stdout": tsc})])))
    assert [o.escalate for o in outs] == [False, False, True]
    assert outs[-1].recovery_kind == "escalate"


def test_failing_test_parse() -> None:
    assert FailingTest("x").test_id == "x"


def test_harness_check_result_field_is_read() -> None:
    """The harness sends {"source": "checks", "check_id", "result"} (no "status"): not_run/skipped are not failures."""
    contract = common_pb2.TaskContract(task_id="T-9", scope=common_pb2.TenantScope(tenant_id="t1"),
                                       risk_tier=common_pb2.RISK_TIER_T1)
    req = ai_pb2.AttributionRequest(contract=contract, attempt=1, check_results=[
        _struct({"source": "checks", "kind": "unit_test", "check_id": "unit", "result": "not_run"}),
        _struct({"source": "checks", "kind": "lint", "check_id": "lint", "result": "skipped"})])
    fi, *_ = failure_input_from_request(req)
    assert fi.source == "command"  # nothing failed (was: "test", every reported check counted as failed)
    failed = ai_pb2.AttributionRequest(contract=contract, attempt=1, check_results=[
        _struct({"source": "checks", "kind": "unit_test", "check_id": "unit", "result": "failed"})])
    assert failure_input_from_request(failed)[0].source == "test"
