"""JSON Schema validation for the repo's JSON sources (agents/roles/*.json, data/**/*.json).

The committed schemas are generated from the Pydantic models (`python -m msn_ai.schemas write`), so JSON Schema and
Pydantic agree; validating with both catches a stale committed schema as well as editor-side mistakes early.
"""
from __future__ import annotations

from typing import Any

from jsonschema import Draft202012Validator


class JsonSchemaError(ValueError):
    """A JSON document does not conform to its JSON Schema."""


def schema_errors(instance: Any, schema: dict[str, Any]) -> list[str]:
    v = Draft202012Validator(schema)
    return [f"{'/'.join(str(p) for p in e.absolute_path) or '<root>'}: {e.message}"
            for e in sorted(v.iter_errors(instance), key=lambda e: list(map(str, e.absolute_path)))]


def validate_json(instance: Any, schema: dict[str, Any], source: str) -> None:
    errors = schema_errors(instance, schema)
    if errors:
        raise JsonSchemaError(f"{source} does not match its JSON Schema:\n  " + "\n  ".join(errors[:20]))
