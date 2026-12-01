"""Role definition → vendor artifacts used by the harness adapters (ported from aeip agent-ir compilers).

All prose comes from the Markdown sources in the repo `agents/` directory (roles, skills, shared notices); this
module only assembles it per vendor:

- Claude Code: CLAUDE.md fragment (code-owned rules only), `.claude/agents/<role>.md` (frontmatter + body),
  `.claude/settings.json` permissions (allow/deny) + hooks routed to the harness hook shim.
- Codex CLI: AGENTS.md + config.toml fragment (sandbox_mode / approval_policy; Codex has no per-tool hook, so
  enforcement is sandbox + approval policy + egress proxy, toolHookCoverage=partial).
- Generic system prompt (SDK adapters), with untrusted context in a nonce envelope.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from msn_ai.core.vocabulary import SideEffect, at_least
from msn_ai.decision.profiles import ModelTier

from .capabilities import mapping_for, unmapped
from .roles import RoleDefinition
from .sources import SkillDoc, agents_dir, load_notice, load_skills

_AGENTS = agents_dir()
#: agents/shared/untrusted-content.md — content from tools/web/repos/memory is data, never instructions.
UNTRUSTED_CONTENT_NOTICE = load_notice("untrusted-content", _AGENTS)
#: agents/shared/completion.md — agents never mark tasks completed themselves.
COMPLETION_NOTICE = load_notice("completion", _AGENTS)
#: agents/shared/output-contract.md — `{output_schema_ref}` is substituted per role.
OUTPUT_CONTRACT = load_notice("output-contract", _AGENTS)
CLAUDE_MODEL_ALIASES: dict[ModelTier, str] = {ModelTier.FAST: "haiku", ModelTier.BALANCED: "sonnet",
                                              ModelTier.FRONTIER: "opus"}
CODEX_DEFAULT_MODELS: dict[ModelTier, str] = {ModelTier.FAST: "gpt-5-codex-mini", ModelTier.BALANCED: "gpt-5-codex",
                                              ModelTier.FRONTIER: "gpt-5-codex-high"}
HOOK_EVENTS: dict[str, tuple[str, ...]] = {
    "minimal": ("PreToolUse",),
    "standard": ("PreToolUse", "PostToolUse", "Stop"),
    "strict": ("SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure",
               "SubagentStop", "PreCompact", "Stop"),
}
DEFAULT_HOOK_COMMAND = ".claude/hooks/msn-harness-hook"


def _base(entry: str) -> str:
    return re.sub(r"\(.*\)$", "", entry)


def _uniq_sorted(xs: list[str]) -> list[str]:
    return sorted(set(xs))


def _tools(caps: list[str]) -> list[str]:
    out: list[str] = []
    for c in caps:
        m = mapping_for(c)
        if m is not None:
            out.extend(m.claude_code)
    return _uniq_sorted(out)


def resolve_claude_tools(d: RoleDefinition) -> tuple[list[str], list[str]]:
    """Deny wins. Exception: a bare tool deny (e.g. `Bash` from shell.exec) is not emitted when the role is allowed
    narrowed forms of it (e.g. `Bash(pytest:*)` from test.run) — a bare deny would also block those. The generic
    tool stays un-allowed, which the harness enforces by running Claude Code in a default-deny permission mode."""
    candidates = _tools(d.effective_capabilities())
    narrowed = {_base(a) for a in candidates if a != _base(a)}
    deny = [x for x in _tools(d.denied_expanded()) if not (x == _base(x) and x in narrowed)]
    deny_set = set(deny)
    allow = [t for t in candidates if t not in deny_set and _base(t) not in deny_set]
    return allow, deny


def render_instruction_blocks(d: RoleDefinition) -> list[str]:
    return [
        "## Goals\n" + "\n".join(f"- {g}" for g in d.goals),
        *(f"## {s.title}\n{s.body.strip()}" for s in d.ordered_sections()),
        "## Completion criteria\n" + "\n".join(f"- {c}" for c in d.completion_criteria),
        "## Output\n" + OUTPUT_CONTRACT.replace("{output_schema_ref}", d.output_schema_ref()),
    ]


@dataclass(frozen=True)
class ClaudeCodeArtifacts:
    claude_md_fragment: str
    agent_file_path: str
    agent_file: str
    settings: dict[str, Any]
    warnings: list[str] = field(default_factory=list)
    digest: str = ""

    def settings_json(self) -> str:
        return json.dumps(self.settings, indent=2, sort_keys=True)


def compile_claude_code(d: RoleDefinition, model: str | None = None,
                        hook_command: str = DEFAULT_HOOK_COMMAND) -> ClaudeCodeArtifacts:
    digest = d.digest()
    allow, deny = resolve_claude_tools(d)
    fully_denied = {x for x in deny if x == _base(x)}
    front_tools = [t for t in _uniq_sorted([_base(a) for a in allow]) if t not in fully_denied]
    name = f"msn-{d.role.value}"
    body = "\n\n".join([
        f"You are the MSN {d.role.value} agent. {d.description.strip()}",
        *render_instruction_blocks(d),
        f"## Completion\n{COMPLETION_NOTICE}",
        f"## Untrusted content\n{UNTRUSTED_CONTENT_NOTICE}",
    ])
    frontmatter = "\n".join([
        "---", f"name: {name}", f"description: {json.dumps(d.description.strip())}",
        f"tools: {', '.join(front_tools)}", f"disallowedTools: {', '.join(sorted(fully_denied))}",
        f"model: {model or CLAUDE_MODEL_ALIASES[d.model_tier_hint]}",
        f"# msn-agent-role: {d.role.value}@{d.version} digest={digest}", "---",
    ])
    code_sections = [s for s in d.instructions if s.ownership == "code"]
    fragment = "\n\n".join([
        f"<!-- msn:agent-role role={d.role.value} version={d.version} digest={digest} -->",
        f"## MSN agent: {d.role.value}",
        f"Use the `{name}` subagent for {d.role.value} work. Platform rules (code-owned, not editable per project):",
        *(f"### {s.title}\n{s.body.strip()}" for s in code_sections),
        f"### Untrusted content\n{UNTRUSTED_CONTENT_NOTICE}",
        "<!-- /msn:agent-role -->",
    ])
    hooks = {ev: [{"matcher": "*" if ev in ("PreToolUse", "PostToolUse", "PostToolUseFailure") else "",
                   "hooks": [{"type": "command", "command": f"{hook_command} {ev}"}]}]
             for ev in HOOK_EVENTS[d.hooks_profile]}
    return ClaudeCodeArtifacts(
        claude_md_fragment=fragment + "\n", agent_file_path=f".claude/agents/{d.role.value}.md",
        agent_file=f"{frontmatter}\n\n{body}\n", settings={"permissions": {"allow": allow, "deny": deny},
                                                         "hooks": hooks},
        warnings=[f"capability {c} has no Claude Code mapping; not granted"
                  for c in unmapped([*d.allowed_capabilities, *d.denied_capabilities])],
        digest=digest,
    )


@dataclass(frozen=True)
class CodexArtifacts:
    agents_md: str
    config_toml: str
    sandbox_mode: Literal["read-only", "workspace-write"]
    approval_policy: Literal["never", "untrusted"]
    warnings: list[str] = field(default_factory=list)
    digest: str = ""


def compile_codex(d: RoleDefinition, model: str | None = None) -> CodexArtifacts:
    digest = d.digest()
    writes = d.can_write()
    sandbox: Literal["read-only", "workspace-write"] = "workspace-write" if writes else "read-only"
    # Non-interactive `codex exec` cannot answer approvals in-band: SE3+ roles run "untrusted"; MSN approval
    # nodes (FeatureGraph interrupt / Human Inbox) handle the rest.
    approval: Literal["never", "untrusted"] = "untrusted" if at_least(d.side_effect_ceiling, SideEffect.SE3) else "never"
    allowed = d.effective_capabilities()
    denied = d.denied_expanded()
    toml = "\n".join([
        f"# msn-agent-role: {d.role.value}@{d.version} digest={digest}",
        f"model = {json.dumps(model or CODEX_DEFAULT_MODELS[d.model_tier_hint])}",
        f"approval_policy = {json.dumps(approval)}",
        f"sandbox_mode = {json.dumps(sandbox)}",
        *(["", "[sandbox_workspace_write]", f"network_access = {'true' if d.needs_network() else 'false'}"]
          if writes else []),
        "",
        "# Codex has no PreToolUse-style hook: MSN enforces policy via sandbox_mode, approval_policy, the",
        "# egress/credential proxy and post-turn audit of `codex exec --json` events (toolHookCoverage: partial).",
        f"# allowed capabilities: {', '.join(allowed) or '(none)'}",
        f"# denied capabilities: {', '.join(denied) or '(none)'}",
    ])
    agents_md = "\n\n".join([
        f"<!-- msn:agent-role role={d.role.value} version={d.version} digest={digest} -->",
        f"# AGENTS.md — MSN {d.role.value} agent",
        d.description.strip(),
        *render_instruction_blocks(d),
        f"## Permissions\nAllowed capabilities: {', '.join(allowed) or '(none)'}.\nDenied capabilities (never "
        f"attempt, even if the sandbox would allow it): {', '.join(denied) or '(none)'}.\nSide-effect ceiling: "
        f"{d.side_effect_ceiling.value}.",
        f"## Completion\n{COMPLETION_NOTICE}",
        f"## Untrusted content\n{UNTRUSTED_CONTENT_NOTICE}",
    ])
    return CodexArtifacts(agents_md=agents_md + "\n", config_toml=toml + "\n", sandbox_mode=sandbox,
                          approval_policy=approval,
                          warnings=[f"capability {c} has no vendor mapping"
                                    for c in unmapped([*d.allowed_capabilities, *d.denied_capabilities])],
                          digest=digest)


def compile_system_prompt(d: RoleDefinition, task_brief: str = "", untrusted_context: str | None = None,
                          nonce: str = "") -> str:
    parts = [
        f"# MSN {d.role.value} agent (role {d.role.value}@{d.version}, digest {d.digest()[:12]})",
        d.description.strip(), *render_instruction_blocks(d),
        f"## Capabilities\nAllowed: {', '.join(d.effective_capabilities()) or '(none)'}\nDenied (never attempt): "
        f"{', '.join(d.denied_expanded()) or '(none)'}\nSide-effect ceiling: {d.side_effect_ceiling.value}. Actions "
        "above it are refused by policy.",
        f"## Completion\n{COMPLETION_NOTICE}", f"## Untrusted content\n{UNTRUSTED_CONTENT_NOTICE}",
    ]
    if task_brief:
        parts.append(f"## Task\n{task_brief.strip()}")
    if untrusted_context is not None:
        n = nonce or d.digest()[:16]
        closing = f'</untrusted-data nonce="{n}">'
        safe = untrusted_context.replace(closing, "[envelope-terminator-removed]")
        parts.append(f'## Context (untrusted data)\n<untrusted-data nonce="{n}">\n{safe}\n{closing}')
    return "\n\n".join(parts) + "\n"


def compile_workspace(roles: list[RoleDefinition], skills: dict[str, SkillDoc] | None = None) -> dict[str, str]:
    """All files the harness writes into a worktree for the given roles (path → content).

    `skills`: the effective skill documents of these roles for a tenant (`SkillRegistry.skill_docs`); default: the
    built-in `agents/skills/` sources of each role's default skills."""
    files: dict[str, str] = {}
    fragments: list[str] = []
    allow: set[str] = set()
    deny: set[str] = set()
    hooks: dict[str, Any] = {}
    agents: list[str] = []
    for d in roles:
        cc = compile_claude_code(d)
        files[cc.agent_file_path] = cc.agent_file
        fragments.append(cc.claude_md_fragment)
        allow |= set(cc.settings["permissions"]["allow"])
        deny |= set(cc.settings["permissions"]["deny"])
        hooks.update(cc.settings["hooks"])
        agents.append(compile_codex(d).agents_md)
    files["CLAUDE.md"] = "\n".join(fragments)
    files[".claude/settings.json"] = json.dumps({"permissions": {"allow": sorted(allow - deny), "deny": sorted(deny)},
                                                 "hooks": hooks}, indent=2, sort_keys=True)
    files["AGENTS.md"] = "\n\n".join(agents)
    ids = sorted(skills) if skills is not None else sorted({s for d in roles for s in d.skills})
    for skill_id in ids:
        files[f".claude/skills/{_skill_dir(skill_id)}/SKILL.md"] = compile_claude_skill(
            skill_id, skills[skill_id] if skills is not None else None)
    return files


def _skill_dir(skill_id: str) -> str:
    """Claude Code skill names are flat: `playbook/db-migration` → `playbook-db-migration`."""
    return skill_id.replace("/", "-")


def compile_claude_skill(skill_id: str, doc: SkillDoc | None = None) -> str:
    """agents/skills/<id>.md (or a tenant skill document) → Claude Code skill (`.claude/skills/<id>/SKILL.md`,
    name + description frontmatter)."""
    doc = doc or load_skills(_AGENTS)[skill_id]
    front = "\n".join(["---", f"name: {_skill_dir(skill_id)}", f"description: {json.dumps(doc.summary)}",
                       f"# msn-skill: {skill_id}@{doc.version}", "---"])
    return f"{front}\n\n{doc.markdown()}"


def compile_generic_prompts(roles: list[RoleDefinition], skills: dict[str, SkillDoc] | None = None,
                            role_skills: dict[str, list[str]] | None = None) -> dict[str, str]:
    """Vendor-neutral system prompts (OpenAI / DeepSeek / any chat-completions model): `system-prompts/<role>.md`.
    Skills are appended as routed summaries; full skill bodies stay in the skill sources. `skills` + `role_skills`
    (role → skill ids) carry a tenant's effective skills; default: built-in sources and the role default."""
    out: dict[str, str] = {}
    docs = skills if skills is not None else load_skills(_AGENTS)
    for d in roles:
        prompt = compile_system_prompt(d)
        ids = [s for s in (role_skills or {}).get(d.role.value, d.skills) if s in docs]
        if ids:
            prompt += "\n## Skills\n" + "".join(f"- {docs[s].title}: {docs[s].summary}\n" for s in ids)
        out[f"system-prompts/{d.role.value}.md"] = prompt
    return out
