"""Agent catalogue sources: agents/roles/*.md (prose) + *.json (typed metadata, JSON Schema), agents/skills/*.md,
agents/shared/*.md → RoleDefinition → Claude Code / Codex / generic prompts."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from msn_ai import schemas
from msn_ai.agents import ROLES
from msn_ai.agents.compilers import (
    COMPLETION_NOTICE,
    UNTRUSTED_CONTENT_NOTICE,
    compile_claude_code,
    compile_codex,
    compile_generic_prompts,
    compile_system_prompt,
    compile_workspace,
)
from msn_ai.agents.export import main as export_main
from msn_ai.agents.roles import load_role, load_roles, role_json_schema
from msn_ai.agents.sources import AgentSourceError, agents_dir, load_skills, parse_role_markdown, role_files
from msn_ai.core.jsonschema import JsonSchemaError, schema_errors
from msn_ai.core.repo import RepoDirNotFound, find_repo_dir
from msn_ai.core.vocabulary import AgentRole

ROOT = agents_dir()


@pytest.fixture
def tmp_agents(tmp_path: Path) -> Path:
    dst = tmp_path / "agents"
    shutil.copytree(ROOT, dst)
    load_skills.cache_clear()
    yield dst
    load_skills.cache_clear()


def _edit_json(root: Path, name: str, **changes: object) -> None:
    p = root / "roles" / f"{name}.json"
    data = json.loads(p.read_text(encoding="utf-8"))
    data.update(changes)
    p.write_text(json.dumps(data), encoding="utf-8")


# ---------------------------------------------------------------------------------------------- discovery + loading
def test_agents_dir_is_discovered_at_repo_root() -> None:
    assert ROOT.name == "agents" and (ROOT.parent / "api" / "proto").is_dir()
    assert find_repo_dir("agents", "schema/role.schema.json", explicit=str(ROOT)) == ROOT
    with pytest.raises(RepoDirNotFound):
        find_repo_dir("agents", "schema/role.schema.json", explicit=str(ROOT / "roles"))


def test_every_role_has_md_and_json_and_loads(tmp_agents: Path) -> None:
    names = role_files(ROOT)
    assert names == sorted(r.value for r in AgentRole if r is not AgentRole.ORCHESTRATOR)
    assert load_roles(tmp_agents) == ROLES  # loading is deterministic and independent of the location
    (tmp_agents / "roles" / "qa.md").unlink()
    with pytest.raises(AgentSourceError, match="both .md and .json"):
        role_files(tmp_agents)


def test_prose_comes_from_markdown(tmp_agents: Path) -> None:
    md = tmp_agents / "roles" / "developer.md"
    md.write_text(md.read_text(encoding="utf-8").replace("Prefer small pure functions", "Prefer tiny pure functions"),
                  encoding="utf-8")
    d = load_role("developer", tmp_agents)
    assert "Prefer tiny pure functions" in next(s for s in d.instructions if s.id == "code-style").body
    assert d.instructions[0].id == "platform-rules" and d.instructions[0].ownership == "code"  # shared, prepended
    assert d.digest() != ROLES[AgentRole.DEVELOPER].digest()


def test_markdown_structure_is_enforced() -> None:
    with pytest.raises(AgentSourceError, match="H1"):
        parse_role_markdown("no title\n\n## Goals\n- g\n")
    with pytest.raises(AgentSourceError, match="msn:section"):
        parse_role_markdown("# X\n\nDesc.\n\n## Goals\n- g\n\n## Rules\nno marker\n\n## Completion criteria\n- c\n")
    with pytest.raises(AgentSourceError, match="Completion criteria"):
        parse_role_markdown("# X\n\nDesc.\n\n## Goals\n- g\n")
    with pytest.raises(AgentSourceError, match="bullet list"):
        parse_role_markdown("# X\n\nDesc.\n\n## Goals\nprose\n\n## Completion criteria\n- c\n")
    ok = parse_role_markdown("# X\r\n\r\nDesc.\r\n\r\n## Goals\r\n- g\r\n\r\n## Rules\r\n"
                             "<!-- msn:section id=rules ownership=code -->\r\n- r\r\n\r\n## Completion criteria\r\n- c\r\n")
    assert ok["instructions"] == [{"id": "rules", "title": "Rules", "body": "- r", "ownership": "code"}]


# ---------------------------------------------------------------------------------------------- JSON Schema
def test_committed_schema_is_generated_from_the_model() -> None:
    assert schemas.stale() == []
    committed = json.loads((ROOT / "schema" / "role.schema.json").read_text(encoding="utf-8"))
    assert committed == role_json_schema()


def test_every_role_json_validates_against_the_committed_schema() -> None:
    schema = json.loads((ROOT / "schema" / "role.schema.json").read_text(encoding="utf-8"))
    for name in role_files(ROOT):
        data = json.loads((ROOT / "roles" / f"{name}.json").read_text(encoding="utf-8"))
        assert data["$schema"] == "../schema/role.schema.json"
        assert schema_errors(data, schema) == [], name


@pytest.mark.parametrize(("changes", "match"), [
    ({"unexpected": 1}, "Additional properties"),
    ({"allowed_capabilities": ["Rm -rf"]}, "does not match"),
    ({"model_tier_hint": "huge"}, "is not one of"),
    ({"output_schema": "nope@1"}, "is not one of"),
    ({"version": "1"}, "does not match"),
])
def test_invalid_role_json_is_rejected_by_json_schema(tmp_agents: Path, changes: dict[str, object], match: str) -> None:
    _edit_json(tmp_agents, "developer", **changes)
    with pytest.raises(JsonSchemaError, match=match):
        load_role("developer", tmp_agents)


def test_semantic_invariants_still_apply_to_file_sources(tmp_agents: Path) -> None:
    _edit_json(tmp_agents, "verifier", allowed_capabilities=["fs.read", "fs.write"],
               denied_capabilities=["git.push"])
    with pytest.raises(AgentSourceError, match="read-only"):
        load_role("verifier", tmp_agents)
    _edit_json(tmp_agents, "qa", skills=["test-design", "no-such-skill"])
    with pytest.raises(AgentSourceError, match="unknown skill"):
        load_role("qa", tmp_agents)
    _edit_json(tmp_agents, "docs", role="orchestrator")
    with pytest.raises(AgentSourceError, match="not an LLM agent"):
        load_role("docs", tmp_agents)
    _edit_json(tmp_agents, "ba", role="qa")
    with pytest.raises(AgentSourceError, match="does not match the file name"):
        load_role("ba", tmp_agents)


def test_skills_are_markdown_with_summary() -> None:
    skills = load_skills(ROOT)
    referenced = {s for d in ROLES.values() for s in d.skills}
    assert referenced == set(skills)  # no orphan or missing skill files
    for doc in skills.values():
        assert doc.title and doc.summary and doc.body.startswith("## Guidance")


# ---------------------------------------------------------------------------------------------- compile outputs
def test_compiled_artifacts_are_built_from_markdown() -> None:
    d = ROLES[AgentRole.VERIFIER]
    md = (ROOT / "roles" / "verifier.md").read_text(encoding="utf-8")
    cc = compile_claude_code(d)
    for line in ("- Re-run required checks yourself; a check you could not run is not_run, and not_run is never passed.",
                 "- Every acceptance criterion has a verdict with evidence ids.",
                 ("Independent verifier. Re-runs checks and judges claims against evidence; it can never write or "
                  "edit files.")):
        assert line in md and line in cc.agent_file and line in compile_codex(d).agents_md
    shared = (ROOT / "shared")
    assert COMPLETION_NOTICE in shared.joinpath("completion.md").read_text(encoding="utf-8")
    assert UNTRUSTED_CONTENT_NOTICE in shared.joinpath("untrusted-content.md").read_text(encoding="utf-8")
    assert COMPLETION_NOTICE in cc.agent_file and UNTRUSTED_CONTENT_NOTICE in cc.agent_file
    assert "## Output\nYour final output must be JSON conforming to schema `msn://schemas/agents/check-result@1`." \
        in compile_system_prompt(d)


def test_workspace_and_generic_prompts_cover_every_target() -> None:
    roles = list(ROLES.values())
    files = compile_workspace(roles)
    assert {f".claude/agents/{r.value}.md" for r in ROLES} <= set(files)
    skill = files[".claude/skills/tdd/SKILL.md"]
    assert skill.startswith("---\nname: tdd\ndescription: ") and "# Test-driven development" in skill
    assert files["AGENTS.md"].count("<!-- msn:agent-role role=") == len(ROLES)
    prompts = compile_generic_prompts(roles)
    dev = prompts["system-prompts/developer.md"]
    assert dev.startswith("# MSN developer agent") and "## Skills\n- Test-driven development: " in dev
    assert "## Capabilities" in dev and "## Context (untrusted data)" not in dev


def test_export_cli_writes_all_vendor_artifacts(tmp_path: Path) -> None:
    assert export_main(["--out", str(tmp_path), "--role", "developer", "--role", "verifier"]) == 0
    written = {p.relative_to(tmp_path).as_posix() for p in tmp_path.rglob("*") if p.is_file()}
    assert {".claude/agents/developer.md", ".claude/agents/verifier.md", ".claude/settings.json", "CLAUDE.md",
            "AGENTS.md", "system-prompts/developer.md", "system-prompts/verifier.md",
            ".claude/skills/evidence-evaluation/SKILL.md"} <= written
    assert ".claude/agents/qa.md" not in written
