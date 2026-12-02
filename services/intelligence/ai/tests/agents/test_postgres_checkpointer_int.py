"""Integration: FeatureGraph with the LangGraph Postgres checkpointer against the compose DB (schema `langgraph`).

Run: .venv/Scripts/python.exe -m pytest -m integration services/intelligence/ai/tests/agents -q
"""
from __future__ import annotations

import pathlib
import uuid
from collections.abc import Iterator

import psycopg
import pytest
from msn.harness.v1 import harness_pb2 as hpb
from msn_ai.agents import FeatureGraphRunner, GraphDeps, RunRequest, postgres_checkpointer
from msn_ai.agents.harness import GrpcHarness
from msn_ai.core.settings import get_settings
from msn_ai.core.vocabulary import RiskTier
from msn_ai.decision import default_plane

from .conftest import Env, Orchestrator
from .plans import T2_REQUEST, plan_for

pytestmark = pytest.mark.integration
MIGRATION = pathlib.Path(__file__).resolve().parents[5] / "db" / "postgres" / "migrations" / "0012_agents.sql"


@pytest.fixture(scope="module")
def database_url() -> Iterator[str]:
    url = get_settings().database_url
    try:
        with psycopg.connect(url, connect_timeout=3, autocommit=True) as conn:
            conn.execute(MIGRATION.read_text(encoding="utf-8"))  # type: ignore[arg-type] - idempotent
    except psycopg.OperationalError as exc:
        pytest.skip(f"compose Postgres not reachable: {exc}")
    yield url


def _runner(env: Env, url: str) -> FeatureGraphRunner:
    deps = GraphDeps(harness=GrpcHarness(env.channel), plane=default_plane())
    return FeatureGraphRunner(deps=deps, checkpointer=postgres_checkpointer(url))


def test_tables_live_in_langgraph_schema_owned_by_app_role(database_url: str, env: Env) -> None:
    _runner(env, database_url)  # runs .setup()
    with psycopg.connect(database_url) as conn:
        rows = conn.execute("SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'langgraph'").fetchall()
        public = conn.execute("SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE "
                              "'checkpoint%'").fetchone()
    tables = {r[0]: r[1] for r in rows}
    assert {"checkpoints", "checkpoint_blobs", "checkpoint_writes", "checkpoint_migrations"} <= set(tables)
    assert set(tables.values()) == {"aeip_app"} and public is not None and public[0] == 0


def test_escalation_crash_resume_across_processes(database_url: str, env: Env) -> None:
    env.harness.script["T-01-dev"] = [hpb.OUTCOME_ESCALATED]
    env.harness.crash_once.add("T-02-qa")
    wi = f"WI-int-{uuid.uuid4().hex[:8]}"
    plan, acs = plan_for(T2_REQUEST, RiskTier.T2, wi)
    req = RunRequest(tenant_id="tenant-int", work_item_id=wi, plan=plan, acceptance=tuple(acs))

    first = _runner(env, database_url)
    orch = Orchestrator(first, "tenant-int")
    view = orch.drive(first.start(req))
    assert view.status == "failed" and "INTERNAL" in view.interrupt_reason  # graph worker failed mid-superstep

    second = _runner(env, database_url)  # "new process": state only from Postgres
    orch.runner = second
    view = second.start(req)
    assert view.status == "interrupted"
    view = orch.drive(view)
    assert view.status == "completed", view
    assert len(env.harness.started("T-contract")) == 1  # completed node not re-run
    assert len(env.harness.distinct_attempts("T-01-dev")) == 2  # escalation answered ⇒ rerun under new lease
    assert len(env.harness.distinct_attempts("T-02-qa")) == 1
    third = _runner(env, database_url)
    assert third.get("tenant-int", view.thread_id).status == "completed"
    with psycopg.connect(database_url) as conn:
        n = conn.execute("SELECT count(*) FROM langgraph.checkpoints WHERE thread_id = %s",
                         (view.thread_id,)).fetchone()
    assert n is not None and n[0] > 0
