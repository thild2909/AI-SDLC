from __future__ import annotations

from pathlib import Path

import pytest

from msn_ai.architecture.extractors.reader import RepoReader
from msn_ai.architecture.settings import discover_repo_root


@pytest.fixture(scope="session")
def repo_root() -> Path:
    root = discover_repo_root()
    assert root is not None, "tests run from the monorepo checkout"
    return root


@pytest.fixture()
def repo(repo_root: Path) -> RepoReader:
    return RepoReader(repo_root)
