"""Structured data as JSON (repo `data/`), validated by JSON Schema (`data/schema/`) and the Pydantic models.

    data/bench/tasks/<BT-nnn>.json          BenchmarkTask              data/schema/bench-task.schema.json
    data/bench/se-memory/<Mnn>.json         SeMemoryScenario           data/schema/se-memory-scenario.schema.json
    data/bench/configs/<id>.json            BenchConfig                data/schema/bench-config.schema.json
    data/memory-profiles/<name>@<v>.json    RequirementProfile         data/schema/memory-profile.schema.json

The Python models stay the source of truth for shape and invariants; the committed schemas are generated from them
(`python -m msn_ai.schemas write`). Each file may carry a `$schema` pointer (editor support), which is stripped before
model validation. The file name must equal the record's id so a file can be found without parsing all of them.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ValidationError

from .jsonschema import validate_json
from .repo import find_repo_dir
from .settings import get_settings

MARKER = "schema/memory-profile.schema.json"
SCHEMA_BASE = "https://msn.dev/schemas/data/"


class DataSourceError(ValueError):
    """A data/ JSON file is missing, malformed or does not validate."""


def data_dir(explicit: str | Path | None = None) -> Path:
    """`explicit` → MSN_DATA_DIR → walk up to the repo root."""
    return find_repo_dir("data", MARKER, explicit or get_settings().data_dir or None)


def data_schema(model: type[BaseModel], name: str) -> dict[str, Any]:
    """JSON Schema of `model` for `data/schema/<name>.schema.json` (+ an optional `$schema` pointer property)."""
    schema = model.model_json_schema(mode="validation")
    props = {"$schema": {"type": "string", "description": "relative path of this JSON Schema (editor support)"},
             **schema.get("properties", {})}
    return {"$schema": "https://json-schema.org/draft/2020-12/schema", "$id": f"{SCHEMA_BASE}{name}.schema.json",
            **schema, "properties": props}


def load_records[M: BaseModel](subdir: str, model: type[M], schema_name: str, key: Callable[[M], str],
                                root: Path | None = None) -> tuple[M, ...]:
    """All `*.json` under `data/<subdir>` (sorted by file name) → validated models. Empty directory = error."""
    root = root or data_dir()
    schema = data_schema(model, schema_name)
    files = sorted((root / subdir).glob("*.json"))
    if not files:
        raise DataSourceError(f"no JSON records in {root / subdir}")
    out: list[M] = []
    for path in files:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            raise DataSourceError(f"{path}: invalid JSON ({e})") from None
        validate_json(raw, schema, str(path))
        body = {k: v for k, v in raw.items() if k != "$schema"}
        try:
            rec = model.model_validate(body)
        except ValidationError as e:
            raise DataSourceError(f"{path}: {e}") from None
        if key(rec) != path.stem:
            raise DataSourceError(f"{path}: record id {key(rec)!r} does not match the file name")
        out.append(rec)
    return tuple(out)
