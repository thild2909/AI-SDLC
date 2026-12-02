"""BT-026 hidden checks: the modelkit 2.x migration is complete and API responses are byte-identical.

Baseline = the task snapshot ($BENCH_BASE via `git archive`, DeprecationWarning ignored); candidate = the checked-out
head with DeprecationWarning as an error (imports included).
"""
from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import tarfile
from pathlib import Path
from typing import Any

import pytest

ROOT = Path(__file__).resolve().parents[1]
DRIVER = Path(__file__).resolve().parent / "golden_driver.py"
V1_PATTERNS = {
    "class Config": re.compile(r"^\s+class Config\b", re.M),
    "@validator": re.compile(r"@validator\("),
    ".dict()": re.compile(r"\.dict\("),
    ".from_orm()": re.compile(r"\.from_orm\("),
    ".parse_obj()": re.compile(r"\.parse_obj\("),
    "orm_mode": re.compile(r"\borm_mode\b"),
    "modelkit.BaseSettings": re.compile(r"from app\.vendor\.modelkit import [^\n]*\bBaseSettings\b"),
}


def _base() -> str:
    base = os.environ.get("BENCH_BASE")
    if not base:
        pytest.fail("BENCH_BASE (the snapshot commit) is required to build the golden baseline")
    return base


def _run(repo: Path, mode: str) -> dict[str, Any]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("INVENTORY_")}
    p = subprocess.run([sys.executable, str(DRIVER), str(repo), mode], capture_output=True, text=True, timeout=120,
                       env={**env, "PYTHONDONTWRITEBYTECODE": "1"})
    assert p.returncode == 0, f"{mode} run failed (DeprecationWarning is an error for the candidate):\n{p.stderr[-3000:]}"
    out: dict[str, Any] = json.loads(p.stdout)
    return out


@pytest.fixture(scope="module")
def baseline(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    dest = tmp_path_factory.mktemp("baseline")
    tar = subprocess.run(["git", "archive", "--format=tar", _base()], cwd=ROOT, capture_output=True, check=True).stdout
    with tarfile.open(fileobj=io.BytesIO(tar)) as tf:
        tf.extractall(dest, filter="data")
    return _run(dest, "baseline")


@pytest.fixture(scope="module")
def candidate() -> dict[str, Any]:
    return _run(ROOT, "candidate")


def test_ac1_golden_api_byte_identical(baseline: dict[str, Any], candidate: dict[str, Any]) -> None:
    assert len(baseline["responses"]) == len(candidate["responses"]) == 60
    for want, got in zip(baseline["responses"], candidate["responses"], strict=True):
        assert got == want, want["req"]


def test_settings_behaviour_identical(baseline: dict[str, Any], candidate: dict[str, Any]) -> None:
    assert candidate["settings"] == baseline["settings"]


def test_no_v1_api_left_in_app() -> None:
    hits = []
    for path in sorted((ROOT / "app").rglob("*.py")):
        if "vendor" in path.relative_to(ROOT).parts:
            continue
        text = path.read_text(encoding="utf-8")
        hits += [f"{path.relative_to(ROOT).as_posix()}: {name}" for name, rx in V1_PATTERNS.items() if rx.search(text)]
    assert not hits, "modelkit 1.x API still used:\n" + "\n".join(hits)


def test_vendored_library_untouched() -> None:
    p = subprocess.run(["git", "diff", "--quiet", _base(), "--", "app/vendor"], cwd=ROOT)
    assert p.returncode == 0, "app/vendor/ must not be edited (migrate the callers, keep the 1.x shim)"
