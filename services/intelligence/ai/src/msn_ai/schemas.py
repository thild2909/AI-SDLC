"""Committed JSON Schemas, generated from the Pydantic models (single source of truth = the models).

    .venv/Scripts/python.exe -m msn_ai.schemas write   # regenerate after changing a model
    .venv/Scripts/python.exe -m msn_ai.schemas check   # exit 1 if a committed schema is stale (tests run this too)
"""
from __future__ import annotations

import json
import sys
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

SchemaGen = Callable[[], dict[str, Any]]


def registry() -> dict[Path, SchemaGen]:
    """Absolute schema path → generator."""
    from msn_ai.agents.roles import role_json_schema
    from msn_ai.context import templates as context_templates
    from msn_ai.agents.sources import agents_dir
    from msn_ai.core.data import data_dir, data_schema
    from msn_ai.evaluation.catalog import configs, se_memory, tasks
    from msn_ai.evaluation.models import BenchmarkTask, SeMemoryScenario
    from msn_ai.memory import profiles
    from msn_ai.review import sca as review_sca

    schemas: dict[str, tuple[type[Any], str]] = {
        tasks.SCHEMA: (BenchmarkTask, tasks.SCHEMA),
        se_memory.SCHEMA: (SeMemoryScenario, se_memory.SCHEMA),
        configs.SCHEMA: (configs.BenchConfig, configs.SCHEMA),
        profiles.SCHEMA: (profiles.RequirementProfile, profiles.SCHEMA),
        review_sca.SCHEMA: (review_sca.Advisory, review_sca.SCHEMA),
        context_templates.SCHEMA: (context_templates.ContextTemplate, context_templates.SCHEMA),
    }
    out: dict[Path, SchemaGen] = {agents_dir() / "schema" / "role.schema.json": role_json_schema}
    for name, (model, schema_name) in schemas.items():
        out[data_dir() / "schema" / f"{name}.schema.json"] = partial(data_schema, model, schema_name)
    return out


def render(schema: dict[str, Any]) -> str:
    return json.dumps(schema, indent=2, ensure_ascii=False) + "\n"


def stale() -> list[Path]:
    out: list[Path] = []
    for path, gen in registry().items():
        current = path.read_text(encoding="utf-8").replace("\r\n", "\n") if path.exists() else None
        if current != render(gen()):
            out.append(path)
    return out


def write() -> list[Path]:
    paths: list[Path] = []
    for path, gen in registry().items():
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(render(gen()), encoding="utf-8", newline="\n")
        paths.append(path)
    return paths


def main(argv: list[str] | None = None) -> int:
    cmd = (argv if argv is not None else sys.argv[1:] or ["check"])[0]
    if cmd == "write":
        for p in write():
            print(f"wrote {p}")
        return 0
    if cmd == "check":
        bad = stale()
        for p in bad:
            print(f"stale: {p} (run python -m msn_ai.schemas write)")
        return 1 if bad else 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
