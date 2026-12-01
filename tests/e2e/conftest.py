"""E2E fixtures: require the dev stack (scripts/devstack.py). With MSN_E2E_START=1 the stack is started (and built
when MSN_E2E_BUILD=1); otherwise the suite is skipped when the stack is not up."""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))

from stack import AI_HTTP, PLATFORM, Driver, Orchestrator, Platform, up  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line("markers", "e2e: end-to-end test against the local dev stack (scripts/devstack.py)")


def _devstack(*args: str) -> None:
    subprocess.run([sys.executable, str(ROOT / "scripts/devstack.py"), *args], cwd=ROOT, check=True)


@pytest.fixture(scope="session")
def stack() -> None:
    if os.environ.get("MSN_E2E_START") == "1":
        if os.environ.get("MSN_E2E_BUILD") == "1":
            _devstack("build")
        _devstack("start")
    if not (up(f"{PLATFORM}/readyz") and up(f"{AI_HTTP}/healthz")):
        pytest.skip("dev stack is not running (start it with scripts/devstack.py start or MSN_E2E_START=1)")


@pytest.fixture()
def platform(stack: None) -> Platform:
    return Platform()


@pytest.fixture()
def orch(stack: None) -> Orchestrator:
    return Orchestrator()


@pytest.fixture()
def driver(platform: Platform, orch: Orchestrator) -> Driver:
    return Driver(platform, orch)


@pytest.fixture()
def devstack() -> object:
    return _devstack
