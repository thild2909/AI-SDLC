"""Emit vendor artifacts built from the Markdown/JSON sources in `agents/`.

    .venv/Scripts/python.exe -m msn_ai.agents.export --out build/agents [--role developer --role qa]

Writes, for the selected roles (default: all):
  .claude/agents/<role>.md, .claude/skills/<skill>/SKILL.md, CLAUDE.md, .claude/settings.json   (Claude Code)
  AGENTS.md                                                                                    (Codex CLI)
  system-prompts/<role>.md                                       (generic: OpenAI / DeepSeek chat models)
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from msn_ai.core.vocabulary import AgentRole

from .compilers import compile_generic_prompts, compile_workspace
from .roles import ROLES, RoleDefinition


def build(roles: list[RoleDefinition]) -> dict[str, str]:
    return {**compile_workspace(roles), **compile_generic_prompts(roles)}


def write(out: Path, files: dict[str, str]) -> list[Path]:
    written: list[Path] = []
    for rel, content in sorted(files.items()):
        p = out / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8", newline="\n")
        written.append(p)
    return written


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--role", action="append", choices=sorted(r.value for r in ROLES), default=None)
    args = ap.parse_args(argv)
    selected = [ROLES[AgentRole(r)] for r in args.role] if args.role else list(ROLES.values())
    for p in write(args.out, build(selected)):
        print(p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
