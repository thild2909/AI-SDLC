"""BT-011 hidden checks: legacy query helper removed from the repositories, behaviour and queries unchanged.

The golden baseline is the task snapshot itself ($BENCH_BASE, extracted with `git archive`), run with deprecation
warnings ignored; the candidate is the checked-out head, run with DeprecationWarning as an error.
"""
from __future__ import annotations

import ast
import io
import json
import os
import subprocess
import sys
import tarfile
import tomllib
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
DRIVER = Path(__file__).resolve().parent / "golden_driver.py"


def _run(repo: Path, mode: str) -> dict[str, Any]:
    p = subprocess.run([sys.executable, str(DRIVER), str(repo), mode], capture_output=True, text=True, timeout=120,
                       env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})
    assert p.returncode == 0, f"{mode} run failed:\n{p.stderr[-3000:]}"
    result: dict[str, Any] = json.loads(p.stdout)
    return result


@pytest.fixture(scope="module")
def baseline(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    base = os.environ.get("BENCH_BASE")
    if not base:
        pytest.fail("BENCH_BASE (the snapshot commit) is required to build the golden baseline")
    dest = tmp_path_factory.mktemp("baseline")
    tar = subprocess.run(["git", "archive", "--format=tar", base], cwd=ROOT, capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(tar)) as tf:
        tf.extractall(dest, filter="data")
    return _run(dest, "baseline")


@pytest.fixture(scope="module")
def candidate() -> dict[str, Any]:
    return _run(ROOT, "candidate")


def test_ac2_golden_responses_and_queries(baseline: dict[str, Any], candidate: dict[str, Any]) -> None:
    assert len(candidate["requests"]) == len(baseline["requests"]) == 27
    for want, got in zip(baseline["requests"], candidate["requests"], strict=True):
        assert (got["status"], got["body"]) == (want["status"], want["body"]), want["req"]
        assert got["sql"] == want["sql"], f"{want['req']}: different statements"


def test_ac2_same_rows(baseline: dict[str, Any], candidate: dict[str, Any]) -> None:
    assert candidate["tables"] == baseline["tables"]


def test_ac3_repository_signatures_unchanged(baseline: dict[str, Any], candidate: dict[str, Any]) -> None:
    missing = {k: v for k, v in baseline["signatures"].items() if candidate["signatures"].get(k) != v}
    assert not missing, f"public repository signatures changed: {missing}"


def test_no_legacy_helper_in_app() -> None:
    offenders = []
    for path in sorted((ROOT / "app").rglob("*.py")):
        if path.name == "legacy.py":
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            names = []
            if isinstance(node, ast.ImportFrom):
                names = [f"{node.module}.{a.name}" for a in node.names] + [str(node.module)]
            elif isinstance(node, ast.Import):
                names = [a.name for a in node.names]
            if any(n == "app.db.legacy" or n.startswith("app.db.legacy.") for n in names):
                offenders.append(str(path.relative_to(ROOT)))
    assert not offenders, f"still importing app.db.legacy: {sorted(set(offenders))}"


def test_ac1_deprecations_fatal_in_pyproject() -> None:
    cfg = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    fw = cfg.get("tool", {}).get("pytest", {}).get("ini_options", {}).get("filterwarnings", [])
    fw = [fw] if isinstance(fw, str) else list(fw)
    ok = {"error", "error::DeprecationWarning", "error::app.db.legacy.LegacyAPIWarning"}
    assert any(f.replace(" ", "") in ok for f in fw), f"filterwarnings must make deprecations fatal, got {fw}"
