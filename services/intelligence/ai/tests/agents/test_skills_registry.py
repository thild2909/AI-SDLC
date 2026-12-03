"""Skill registry: built-in + tenant skill versions, role bindings, context integration, compilers, HTTP admin API."""
from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

from msn_ai.agents.compilers import compile_generic_prompts, compile_workspace
from msn_ai.agents.roles import ROLES
from msn_ai.agents.skills import (
    Actor,
    InMemorySkillStore,
    NewSkillVersion,
    SkillContextSources,
    SkillError,
    SkillRegistry,
)
from msn_ai.agents.sources import AgentSourceError, load_skill
from msn_ai.context.disclosure import route_references
from msn_ai.context.sources import BuiltinContextSources
from msn_ai.core.vocabulary import AgentRole
from msn_ai.memory.types import MemoryActor

T = "t1"
LEAD = Actor(T, "user:lead", frozenset({"lead"}))
ADMIN = Actor(T, "user:admin", frozenset({"admin"}))
MEMBER = Actor(T, "user:dev", frozenset({"member"}))


def _new(skill_id: str = "api-versioning", **kw: Any) -> NewSkillVersion:
    return NewSkillVersion(skill_id=skill_id, title=kw.pop("title", "API versioning"),
                           summary=kw.pop("summary", "Version public APIs; never break existing clients."),
                           body=kw.pop("body", "- Add fields, never rename.\n- Deprecate with a sunset date."), **kw)


@pytest.fixture
def reg() -> SkillRegistry:
    return SkillRegistry(InMemorySkillStore())


# ---------------------------------------------------------------------------------------------- sources
def test_builtin_skill_marker_is_parsed_and_stripped() -> None:
    from msn_ai.agents.sources import agents_dir

    doc = load_skill("terraform", agents_dir())
    assert doc.version == "1.0.0" and "terraform" in doc.keywords and "**/*.tf" in doc.paths
    assert "msn:skill" not in doc.markdown() and doc.summary.startswith("Change infrastructure-as-code")


def test_skill_marker_validation(tmp_path: Path) -> None:
    (tmp_path / "skills").mkdir()
    (tmp_path / "skills" / "x.md").write_text("# X\n<!-- msn:skill version=1.0 -->\n\nSummary.\n", encoding="utf-8")
    with pytest.raises(AgentSourceError, match="semver"):
        load_skill("x", tmp_path)
    (tmp_path / "skills" / "x.md").write_text("# X\n<!-- msn:skill owner=me -->\n\nSummary.\n", encoding="utf-8")
    with pytest.raises(AgentSourceError, match="unknown msn:skill attribute"):
        load_skill("x", tmp_path)


# ---------------------------------------------------------------------------------------------- catalogue + roles
def test_defaults_come_from_role_json(reg: SkillRegistry) -> None:
    dev = next(v for v in reg.role_skills(T) if v.role is AgentRole.DEVELOPER)
    assert dev.skills == ROLES[AgentRole.DEVELOPER].skills == dev.default_skills and dev.binding_version == 0
    tdd = reg.get(T, "tdd")
    assert tdd.effective and tdd.effective.source == "builtin" and tdd.roles == [AgentRole.DEVELOPER, AgentRole.FRONTEND, AgentRole.BACKEND, AgentRole.AI_ENGINEER, AgentRole.INTEGRATION]
    assert AgentRole.ORCHESTRATOR not in {v.role for v in reg.role_skills(T)}


def test_tenant_skill_lifecycle_and_binding(reg: SkillRegistry) -> None:
    with pytest.raises(SkillError) as e:
        reg.create_version(MEMBER, _new())
    assert e.value.code == "FORBIDDEN"
    v1 = reg.create_version(LEAD, _new())
    assert (v1.version, v1.status) == ("1.0.0", "draft")
    # a draft is not in effect: it cannot be bound and never reaches an agent
    with pytest.raises(SkillError, match="unknown or inactive"):
        reg.set_role_skills(LEAD, AgentRole.DEVELOPER, ["tdd", "api-versioning"])
    with pytest.raises(SkillError) as e:
        reg.activate(LEAD, "api-versioning", "1.0.0")
    assert e.value.code == "FORBIDDEN"  # lead may author, not activate
    reg.activate(ADMIN, "api-versioning", "1.0.0")
    view = reg.set_role_skills(LEAD, AgentRole.DEVELOPER, ["tdd", "debugging", "api-versioning"], expected_version=0)
    assert view.skills == ["tdd", "debugging", "api-versioning"]
    assert (view.added, view.removed, view.binding_version) == (["api-versioning"], ["refactoring"], 1)
    with pytest.raises(SkillError) as e:  # optimistic locking
        reg.set_role_skills(LEAD, AgentRole.DEVELOPER, ["tdd"], expected_version=0)
    assert e.value.code == "CONFLICT"
    # versioning: next minor by default; activation retires the previous active version
    v2 = reg.create_version(LEAD, _new(summary="Version public APIs with semver."))
    assert v2.version == "1.1.0"
    with pytest.raises(SkillError, match="greater than"):
        reg.create_version(LEAD, _new(version="1.0.5"))
    reg.activate(ADMIN, "api-versioning", "1.1.0")
    statuses = {v.version: v.status for v in reg.get(T, "api-versioning").versions}
    assert statuses == {"1.1.0": "active", "1.0.0": "deprecated"}
    assert reg.skills_for_role(T, AgentRole.DEVELOPER)[-1].summary == "Version public APIs with semver."
    # deprecating the only active version removes the skill from the role (no built-in fallback for this id)
    reg.deprecate(ADMIN, "api-versioning", "1.1.0")
    assert [s.skill_id for s in reg.skills_for_role(T, AgentRole.DEVELOPER)] == ["tdd", "debugging"]
    assert len(reg.store.binding_history(T, AgentRole.DEVELOPER)) == 1
    reg.reset_role_skills(LEAD, AgentRole.DEVELOPER)
    assert [s.skill_id for s in reg.skills_for_role(T, AgentRole.DEVELOPER)] == ROLES[AgentRole.DEVELOPER].skills


def test_tenant_version_shadows_builtin_and_falls_back(reg: SkillRegistry) -> None:
    with pytest.raises(SkillError, match="greater than"):
        reg.create_version(LEAD, _new("tdd", version="1.0.0", title="TDD"))
    v = reg.create_version(LEAD, _new("tdd", title="TDD (house rules)"))
    assert v.version == "1.1.0"
    with pytest.raises(SkillError, match="built-in"):
        reg.deprecate(ADMIN, "tdd", "1.0.0")
    reg.activate(ADMIN, "tdd", "1.1.0")
    assert reg.skills_for_role(T, AgentRole.DEVELOPER)[0].title == "TDD (house rules)"
    assert reg.skills_for_role("other-tenant", AgentRole.DEVELOPER)[0].source == "builtin"  # tenant isolation
    reg.deprecate(ADMIN, "tdd", "1.1.0")
    assert reg.skills_for_role(T, AgentRole.DEVELOPER)[0].source == "builtin"


def test_four_eyes_and_input_validation() -> None:
    reg = SkillRegistry(InMemorySkillStore(), four_eyes=True)
    author = Actor(T, "user:a", frozenset({"admin"}))
    reg.create_version(author, _new())
    with pytest.raises(SkillError, match="four-eyes"):
        reg.activate(author, "api-versioning", "1.0.0")
    reg.activate(ADMIN, "api-versioning", "1.0.0")
    with pytest.raises(ValueError):
        _new("Bad_ID")
    with pytest.raises(ValueError):
        _new(summary="x" * 1001)
    with pytest.raises(SkillError, match="repo-relative"):
        reg.create_version(LEAD, _new("other", paths=["../etc/**"]))


# ---------------------------------------------------------------------------------------------- runtime integration
def test_context_sources_supply_role_skills_with_routed_references(reg: SkillRegistry) -> None:
    src = SkillContextSources(BuiltinContextSources(), reg)
    actor = MemoryActor(tenant_id=T, project_id=None, principal="agent:devops", role=AgentRole.DEVOPS)
    bundle = src.collect(actor=actor, role=AgentRole.DEVOPS, contract={})
    assert [s.skill_id for s in bundle.skills] == ROLES[AgentRole.DEVOPS].skills
    assert all(s.roles == [AgentRole.DEVOPS] and s.version for s in bundle.skills)
    routed = route_references(bundle.skills, "Rotate the cache", ["infra/main.tf"], 5)
    assert [r.skill.skill_id for r in routed] == ["terraform"] and routed[0].reason == "path:**/*.tf"


def test_context_entries_fall_back_to_builtin_when_store_fails() -> None:
    class Broken(InMemorySkillStore):
        def versions(self, tenant_id: str) -> list[Any]:
            raise RuntimeError("db down")

    reg = SkillRegistry(Broken())
    assert [e.skill_id for e in reg.context_entries(T, AgentRole.QA)] == ROLES[AgentRole.QA].skills


def test_context_grpc_assembles_skills(reg: SkillRegistry) -> None:
    """The ContextService path now carries the role's skills (it used to assemble with an empty skills slot)."""
    from msn_ai.context.engine import ContextEngine
    from msn_ai.context.types import AcceptanceItem, AssembleInput, TaskSpec

    bundle = SkillContextSources(BuiltinContextSources(), reg).collect(
        actor=MemoryActor(tenant_id=T, project_id=None, principal="agent:developer", role=AgentRole.DEVELOPER),
        role=AgentRole.DEVELOPER, contract={})
    pkg = ContextEngine().assemble(AssembleInput(
        actor=MemoryActor(tenant_id=T, project_id=None, principal="agent:developer", role=AgentRole.DEVELOPER),
        task_contract_ref="t@1", agent_role=AgentRole.DEVELOPER, context_profile="standard", token_budget=16_000,
        adapter_instruction_delivery="per_turn",
        task=TaskSpec(task_id="t", goal="Fix the crash bug in the parser",
                      acceptance=[AcceptanceItem(ac_id="AC-1", statement="Parsing an empty file returns no nodes")]),
        policy=bundle.policy, role=bundle.role,
        skills=bundle.skills))
    refs = {i.source_ref for s in pkg.slots for i in s.items}
    assert {"skill://tdd", "skill://refactoring", "skill://debugging"} <= refs
    assert "skill://debugging@1.0.0/guidance" in refs  # routed by keyword "bug"/"crash"


def test_compilers_use_tenant_skills(reg: SkillRegistry) -> None:
    reg.create_version(LEAD, _new("playbook/db-migration", title="DB migration playbook"))
    reg.activate(ADMIN, "playbook/db-migration", "1.0.0")
    reg.set_role_skills(LEAD, AgentRole.DEVELOPER, ["tdd", "playbook/db-migration"])
    docs = reg.skill_docs(T, [AgentRole.DEVELOPER])
    files = compile_workspace([ROLES[AgentRole.DEVELOPER]], docs)
    assert {k for k in files if k.startswith(".claude/skills/")} == {
        ".claude/skills/tdd/SKILL.md", ".claude/skills/playbook-db-migration/SKILL.md"}
    assert "# msn-skill: playbook/db-migration@1.0.0" in files[".claude/skills/playbook-db-migration/SKILL.md"]
    prompt = compile_generic_prompts([ROLES[AgentRole.DEVELOPER]], docs,
                                     {"developer": ["tdd", "playbook/db-migration"]})["system-prompts/developer.md"]
    assert "- DB migration playbook:" in prompt and "Refactoring" not in prompt.split("## Skills")[1]


# ---------------------------------------------------------------------------------------------- HTTP admin API
@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch, reg: SkillRegistry) -> Any:
    from fastapi.testclient import TestClient

    from msn_ai.http_api import create_app

    monkeypatch.setenv("MSN_ENV", "test")
    monkeypatch.setenv("MSN_AUTH_DEV_TOKENS", "lead=t1:lead:lead,admin=t1:admin:admin,dev=t1:dev:member")

    class Deps:
        memory_manager = None
        skill_registry = reg

    return TestClient(create_app(Deps()))


def _h(tok: str) -> dict[str, str]:
    return {"authorization": f"Bearer {tok}"}


def test_http_skill_admin_flow(client: Any) -> None:
    assert client.get("/v1/skills").status_code == 401
    r = client.get("/v1/skills", headers=_h("dev"))
    assert r.status_code == 200
    tdd = next(s for s in r.json()["items"] if s["skillId"] == "tdd")
    assert tdd["effective"]["source"] == "builtin" and tdd["roles"] == ["developer", "frontend", "backend", "ai_engineer", "integration"]
    body = {"skillId": "api-versioning", "title": "API versioning", "summary": "Never break clients.",
            "body": "- Add, never rename.", "keywords": ["api"]}
    assert client.post("/v1/skills", json=body, headers=_h("dev")).status_code == 403
    assert client.post("/v1/skills", json={**body, "skillId": "Bad"}, headers=_h("lead")).status_code == 400
    r = client.post("/v1/skills", json=body, headers=_h("lead"))
    assert r.status_code == 201 and r.json()["status"] == "draft"
    ref = {"skillId": "api-versioning", "version": "1.0.0"}
    assert client.post("/v1/skills:activate", json=ref, headers=_h("lead")).status_code == 403
    assert client.post("/v1/skills:activate", json=ref, headers=_h("admin")).json()["status"] == "active"
    assert client.post("/v1/skills:activate", json=ref, headers=_h("admin")).status_code == 409
    r = client.put("/v1/agents/roles/qa/skills", json={"skills": ["test-design", "api-versioning"],
                                                       "expectedVersion": 0}, headers=_h("lead"))
    assert r.status_code == 200 and r.json()["skills"] == ["test-design", "api-versioning"]
    assert r.json()["removed"] == ["boundary-analysis", "flaky-test-triage", "humanizer"]
    assert client.put("/v1/agents/roles/qa/skills", json={"skills": ["nope"]}, headers=_h("lead")).status_code == 400
    assert client.put("/v1/agents/roles/orchestrator/skills", json={"skills": []}, headers=_h("lead")).status_code == 404
    roles = client.get("/v1/agents/roles", headers=_h("dev")).json()["items"]
    qa = next(x for x in roles if x["role"] == "qa")
    assert qa["bindingVersion"] == 1 and qa["sideEffectCeiling"] == "SE1"
    assert next(x for x in roles if x["role"] == "reviewer")["canWrite"] is False
    prompt = client.get("/v1/agents/roles/qa/prompt", headers=_h("dev")).json()
    assert prompt["skills"] == ["test-design", "api-versioning"] and "API versioning: Never break clients." in prompt["prompt"]
    hist = client.get("/v1/agents/roles/qa/skills/history", headers=_h("dev")).json()["items"]
    assert [h["version"] for h in hist] == [1] and hist[0]["updatedBy"] == "user:lead"
    assert client.post("/v1/agents/roles/qa/skills:reset", headers=_h("lead")).json()["skills"] == ROLES[AgentRole.QA].skills
    item = client.get("/v1/skills/item", params={"skillId": "api-versioning"}, headers=_h("dev")).json()
    assert item["versions"][0]["activatedBy"] == "user:admin"


def test_required_plugin_skills_are_mandatory_for_coding_agents() -> None:
    """agents/roles/<role>.json required_skills (the Superpowers skills): delivered once active, never removable by a
    tenant binding, and — enforced — a coding task's context is refused while one is still a draft."""
    import pytest

    from msn_ai.agents.skills import InMemorySkillStore, SkillContextSources, SkillRegistry
    from msn_ai.context.budget import ContextError
    from msn_ai.core.vocabulary import AgentRole

    reg = SkillRegistry(InMemorySkillStore(), enforce_required=True)
    required = reg.required_skills(AgentRole.DEVELOPER)
    assert "superpowers/test-driven-development" in required and "superpowers/verification-before-completion" in required
    assert reg.missing_required("t1", AgentRole.DEVELOPER) == required

    class Inner:
        def collect(self, **_: object) -> object:
            raise AssertionError("must not assemble without the required skills")

    class Actor:
        tenant_id = "t1"

    with pytest.raises(ContextError) as e:
        SkillContextSources(Inner(), reg).collect(actor=Actor(), role=AgentRole.DEVELOPER, contract={})
    assert e.value.code == "PLATFORM_BLOCKED" and "superpowers/test-driven-development" in str(e.value)
    # roles without required skills are unaffected
    assert reg.missing_required("t1", AgentRole.ARCHITECT) == []
