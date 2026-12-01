"""Agents: role catalogue (Markdown + JSON sources in the repo `agents/`), Claude Code / Codex / generic compilers,
LangGraph FeatureGraph, AgentGraphService.

`register(server, deps)` mounts AgentGraphService. deps may carry `settings`, `harness` (HarnessGateway),
`checkpointer`, `decision_plane`, `graph_config`, `graph_wait` or a prebuilt
`graph_runner`; missing ones are built from settings (harness_addr, database_url). Leases are claimed by the orchestrator
and delivered through ResumeGraph (see graph.py).
"""
from __future__ import annotations

from typing import Any

from .compilers import (
    compile_claude_code,
    compile_codex,
    compile_generic_prompts,
    compile_system_prompt,
    compile_workspace,
)
from .graph import FeatureState, GraphConfig, GraphDeps, build_feature_graph
from .roles import ROLES, RoleDefinition, RoleOverlay, apply_overlay, load_role, load_roles, role_definition
from .runner import FeatureGraphRunner, GraphRunError, RunRequest, RunView, postgres_checkpointer, thread_id_for


def register(server: Any, deps: Any) -> list[str]:
    from .service import register as _register

    return _register(server, deps)


__all__ = [
    "ROLES", "FeatureGraphRunner", "FeatureState", "GraphConfig", "GraphDeps", "GraphRunError", "RoleDefinition",
    "RoleOverlay", "RunRequest", "RunView", "apply_overlay", "build_feature_graph", "compile_claude_code",
    "compile_codex", "compile_generic_prompts", "compile_system_prompt", "compile_workspace", "postgres_checkpointer",
    "register",
    "load_role", "load_roles", "role_definition", "thread_id_for",
]
