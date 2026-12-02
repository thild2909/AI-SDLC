"""Capability → vendor tool mapping (ported from aeip/packages/agent-ir/src/capabilities.ts).

Capabilities are the neutral vocabulary; vendor tool names live only here (adding a vendor = adding a column).
"""
from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass


@dataclass(frozen=True)
class ToolMapping:
    claude_code: tuple[str, ...]  # Claude Code permission rule entries (tool names or `Bash(prefix:*)`)
    writes: bool  # writes to the workspace (Codex sandbox_mode decision)
    network: bool  # needs network egress


CAPABILITY_TOOLS: dict[str, ToolMapping] = {
    "fs.read": ToolMapping(("Read", "Glob", "Grep", "LS"), False, False),
    "fs.write": ToolMapping(("Write", "Edit", "MultiEdit", "NotebookEdit"), True, False),
    "fs.edit": ToolMapping(("Edit", "MultiEdit", "NotebookEdit"), True, False),
    "shell.exec": ToolMapping(("Bash",), True, False),
    "git.read": ToolMapping(("Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)",
                             "Bash(git blame:*)"), False, False),
    "git.commit": ToolMapping(("Bash(git add:*)", "Bash(git commit:*)"), True, False),
    "git.push": ToolMapping(("Bash(git push:*)",), True, True),
    "git.reset": ToolMapping(("Bash(git reset:*)", "Bash(git clean:*)", "Bash(git checkout -- :*)"), True, False),
    "git.branch_delete": ToolMapping(("Bash(git branch -D:*)", "Bash(git push --delete:*)"), True, True),
    "test.run": ToolMapping(("Bash(npm test:*)", "Bash(pnpm test:*)", "Bash(npx vitest:*)", "Bash(pytest:*)",
                             "Bash(go test:*)", "Bash(cargo test:*)"), False, False),
    "lint.run": ToolMapping(("Bash(npm run lint:*)", "Bash(pnpm lint:*)", "Bash(npx eslint:*)", "Bash(npx tsc:*)",
                             "Bash(ruff:*)", "Bash(mypy:*)"), False, False),
    "pkg.install": ToolMapping(("Bash(npm install:*)", "Bash(pnpm add:*)", "Bash(pip install:*)"), True, True),
    "web.fetch": ToolMapping(("WebFetch",), False, True),
    "web.search": ToolMapping(("WebSearch",), False, True),
    "agent.spawn": ToolMapping(("Task",), False, False),
    "todo.write": ToolMapping(("TodoWrite",), False, False),
    "scan.run": ToolMapping(("Bash(semgrep:*)", "Bash(osv-scanner:*)", "Bash(gitleaks:*)", "Bash(npm audit:*)",
                             "Bash(trivy fs:*)"), False, False),
    # observability reads (monitoring role): container / cluster logs and metrics queries, never mutations
    "log.read": ToolMapping(("Bash(kubectl logs:*)", "Bash(docker logs:*)", "Bash(journalctl:*)"), False, True),
    "metric.read": ToolMapping(("Bash(kubectl top:*)", "Bash(promtool query:*)"), False, True),
    "deploy.run": ToolMapping(("Bash(kubectl:*)", "Bash(helm:*)", "Bash(terraform apply:*)"), True, True),
    # CI (Tool Gateway tools `ci.gha_dispatch` / `ci.gha_run_status`, gateway capabilities `ci.dispatch` /
    # `ci.run_status`). Vendor column: the GitHub CLI forms. Dispatch mutates the CI target (SE2), not the workspace.
    "ci.gha_dispatch": ToolMapping(("Bash(gh workflow run:*)",), False, True),
    "ci.gha_run_status": ToolMapping(("Bash(gh run view:*)", "Bash(gh run list:*)", "Bash(gh run watch:*)"), False,
                                     True),
}
#: Tool Gateway capability ids → the tool-id capability they map to (same vendor tools)
CAPABILITY_ALIASES: dict[str, str] = {"ci.dispatch": "ci.gha_dispatch", "ci.run_status": "ci.gha_run_status"}
for _alias, _cap in CAPABILITY_ALIASES.items():
    CAPABILITY_TOOLS[_alias] = CAPABILITY_TOOLS[_cap]
KNOWN_CAPABILITIES: tuple[str, ...] = tuple(sorted(CAPABILITY_TOOLS))
CAPABILITY_RE = re.compile(r"^[a-z][a-z0-9_]*(\.([a-z0-9_]+|\*))*$")
_MCP = re.compile(r"^mcp\.([a-z0-9_]+)$")


def mapping_for(cap: str) -> ToolMapping | None:
    m = _MCP.match(cap)
    if m:
        return ToolMapping((f"mcp__{m.group(1)}",), True, True)
    return CAPABILITY_TOOLS.get(cap)


def expand(cap: str) -> list[str]:
    """Expand wildcards (`fs.*`) against the known table; concrete ids pass through."""
    if not cap.endswith(".*"):
        return [cap]
    prefix = cap[:-1]
    return [k for k in KNOWN_CAPABILITIES if k.startswith(prefix)]


def expand_all(caps: Iterable[str]) -> list[str]:
    return sorted({c for cap in caps for c in expand(cap)})


def effective(allowed: Iterable[str], denied: Iterable[str]) -> list[str]:
    """Allowed (expanded) minus anything matched by a denied entry: deny always wins."""
    d = set(expand_all(denied))
    return [c for c in expand_all(allowed) if c not in d]


def unmapped(caps: Iterable[str]) -> list[str]:
    return [c for c in expand_all(caps) if mapping_for(c) is None]
