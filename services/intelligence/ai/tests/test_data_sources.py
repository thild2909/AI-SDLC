"""Structured data as JSON (repo `data/`): bench tasks, SE-Memory scenarios, bench configs, memory profiles —
validated by the committed JSON Schemas (generated from the Pydantic models) and by the models themselves."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from msn_ai import schemas
from msn_ai.agents import ROLES
from msn_ai.core.data import DataSourceError, data_dir, data_schema
from msn_ai.core.jsonschema import JsonSchemaError, schema_errors
from msn_ai.core.vocabulary import AgentRole
from msn_ai.evaluation import CONFIGS, SCENARIOS, TASKS
from msn_ai.evaluation.catalog.configs import load_configs
from msn_ai.evaluation.catalog.se_memory import load_scenarios
from msn_ai.evaluation.catalog.tasks import load_tasks
from msn_ai.evaluation.models import BenchmarkTask
from msn_ai.memory.profiles import DEFAULT_PROFILES, DEFAULT_REGISTRY, ProfileRegistry, load_profiles

ROOT = data_dir()
KINDS = {"bench/tasks": "bench-task", "bench/se-memory": "se-memory-scenario", "bench/configs": "bench-config",
         "memory-profiles": "memory-profile"}


@pytest.fixture
def tmp_data(tmp_path: Path) -> Path:
    dst = tmp_path / "data"
    shutil.copytree(ROOT, dst)
    return dst


def _edit(path: Path, **changes: object) -> None:
    data = json.loads(path.read_text(encoding="utf-8"))
    data.update(changes)
    path.write_text(json.dumps(data), encoding="utf-8")


def test_data_dir_is_discovered_and_overridable(tmp_data: Path) -> None:
    assert ROOT.name == "data" and (ROOT.parent / "agents").is_dir()
    assert data_dir(explicit=str(tmp_data)) == tmp_data.resolve()
    assert load_tasks(tmp_data) == TASKS


def test_counts_are_unchanged() -> None:
    assert [t.id for t in TASKS] == [f"BT-{i:03d}" for i in range(1, 31)]
    assert [s.id for s in SCENARIOS] == [f"M{i:02d}" for i in range(1, 13)]
    assert list(CONFIGS)[:3] == ["baseline", "harness-enhanced", "full"]  # core arms first, then comparison arms
    assert all(CONFIGS[c].models for c in list(CONFIGS)[3:])
    # + designer.default (SDLC stage 4) + database / frontend / backend / monitoring .default (specialist roles)
    # + ai_engineer / integration / compliance / test_planner / estimator / supervisor .default (team roles)
    assert len(DEFAULT_PROFILES) == 27 and len({p.profile_id for p in DEFAULT_PROFILES}) == 27


def test_committed_schemas_match_the_models() -> None:
    assert schemas.stale() == []
    committed = json.loads((ROOT / "schema" / "bench-task.schema.json").read_text(encoding="utf-8"))
    assert committed == data_schema(BenchmarkTask, "bench-task")


@pytest.mark.parametrize(("subdir", "schema_name"), sorted(KINDS.items()))
def test_every_record_validates_against_its_committed_schema(subdir: str, schema_name: str) -> None:
    schema = json.loads((ROOT / "schema" / f"{schema_name}.schema.json").read_text(encoding="utf-8"))
    files = sorted((ROOT / subdir).glob("*.json"))
    assert files
    for f in files:
        data = json.loads(f.read_text(encoding="utf-8"))
        assert (f.parent / data["$schema"]).resolve() == (ROOT / "schema" / f"{schema_name}.schema.json").resolve()
        assert schema_errors(data, schema) == [], f.name


def test_json_schema_rejects_malformed_records(tmp_data: Path) -> None:
    _edit(tmp_data / "bench" / "tasks" / "BT-001.json", unexpected=True)
    with pytest.raises(JsonSchemaError, match="Additional properties"):
        load_tasks(tmp_data)
    _edit(tmp_data / "memory-profiles" / "qa.default@1.json", token_budget_share=2)
    with pytest.raises(JsonSchemaError, match="token_budget_share"):
        load_profiles(tmp_data)
    _edit(tmp_data / "bench" / "configs" / "full.json", memory_mode="sometimes")
    with pytest.raises(JsonSchemaError, match="memory_mode"):
        load_configs(tmp_data)


def test_model_invariants_and_file_names_are_enforced(tmp_data: Path) -> None:
    t = tmp_data / "bench" / "tasks" / "BT-001.json"
    grading = json.loads(t.read_text(encoding="utf-8"))["grading"]
    _edit(t, grading={**grading, "weights": {"functional-correctness": 0.5, "verification-integrity": 0.1}})
    with pytest.raises(DataSourceError, match="BT-001"):
        load_tasks(tmp_data)
    s = tmp_data / "bench" / "se-memory" / "M03.json"
    s.rename(s.with_name("M99.json"))
    with pytest.raises(DataSourceError, match="does not match the file name"):
        load_scenarios(tmp_data)
    for f in (tmp_data / "bench" / "configs").glob("*.json"):
        f.unlink()
    with pytest.raises(DataSourceError, match="no JSON records"):
        load_configs(tmp_data)


def test_config_hash_is_stable_across_the_json_move() -> None:
    # hashes recorded by benchmark runs before the move must still match
    assert CONFIGS["baseline"].config_hash() == CONFIGS["baseline"].model_validate(
        CONFIGS["baseline"].model_dump()).config_hash()
    assert CONFIGS["full"].memory_mode == "inject" and CONFIGS["harness-enhanced"].memory_mode == "off"


def test_verifier_has_a_memory_profile() -> None:
    p = DEFAULT_REGISTRY.get(ROLES[AgentRole.VERIFIER].memory_profile)
    assert p.profile_id == "verifier.default@1" and p.role is AgentRole.VERIFIER
    assert DEFAULT_REGISTRY.for_role(AgentRole.VERIFIER, "anything") is p
    assert [d.domain.value for d in p.domains if d.required] == ["verification"]
    assert DEFAULT_REGISTRY.writable_domains(AgentRole.VERIFIER) == tuple(p.writable_domains)


def test_every_role_memory_profile_resolves() -> None:
    """Every agent role points at an existing memory profile for that role, whose writable domains stay within the
    admission write table (planner/docs/release were the last gaps)."""
    from msn_ai.memory.governance.admission import DEFAULT_ROLE_WRITE_DOMAINS

    missing = {r.value for r, d in ROLES.items() if not DEFAULT_REGISTRY.has(d.memory_profile)}
    assert missing == set()
    for role in (AgentRole.PLANNER, AgentRole.DOCS, AgentRole.RELEASE):
        p = DEFAULT_REGISTRY.get(ROLES[role].memory_profile)
        assert p.role is role and p.profile_id == f"{role.value}.default@1"
        assert set(p.writable_domains) <= set(DEFAULT_ROLE_WRITE_DOMAINS[role])


def test_registry_rejects_duplicate_profiles() -> None:
    with pytest.raises(Exception, match="Duplicate profile"):
        ProfileRegistry([*DEFAULT_PROFILES, DEFAULT_PROFILES[0]])
