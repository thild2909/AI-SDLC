"""Safe, read-only access to a repository checkout for the deterministic extractors."""
from __future__ import annotations

import fnmatch
import hashlib
import os
from collections.abc import Iterator
from pathlib import Path, PurePosixPath

SKIP_DIRS = frozenset({".git", "node_modules", "dist", "target", ".venv", "venv", "__pycache__", ".next", ".mypy_cache",
                       ".ruff_cache", ".pytest_cache", ".devstack", "archive", "coverage", ".turbo", "build"})
TEST_DIR_NAMES = frozenset({"test", "tests", "__tests__", "testdata", "e2e"})


class RepoReadError(ValueError):
    pass


class RepoReader:
    """Relative, size-capped reads under `root`. Paths that escape the root (`..`, absolute, symlinks out) are refused."""

    def __init__(self, root: str | Path, max_file_bytes: int = 2_000_000, max_files: int = 50_000) -> None:
        self.root = Path(root).resolve()
        if not self.root.is_dir():
            raise RepoReadError(f"repository root not found: {root}")
        self.max_file_bytes = max_file_bytes
        self.max_files = max_files
        self._read: dict[str, str] = {}

    def _abs(self, rel: str) -> Path:
        p = PurePosixPath(rel.replace("\\", "/"))
        if p.is_absolute() or ".." in p.parts or rel.startswith(("/", "\\")) or (len(rel) > 1 and rel[1] == ":"):
            raise RepoReadError(f"path escapes the repository: {rel}")
        a = (self.root / Path(*p.parts)).resolve() if p.parts else self.root
        if a != self.root and self.root not in a.parents:
            raise RepoReadError(f"path escapes the repository: {rel}")
        return a

    def exists(self, rel: str) -> bool:
        try:
            return self._abs(rel).exists()
        except RepoReadError:
            return False

    def is_dir(self, rel: str) -> bool:
        try:
            return self._abs(rel).is_dir()
        except RepoReadError:
            return False

    def read(self, rel: str) -> str:
        a = self._abs(rel)
        if not a.is_file():
            raise RepoReadError(f"not a file: {rel}")
        if a.stat().st_size > self.max_file_bytes:
            raise RepoReadError(f"file too large: {rel}")
        text = a.read_text(encoding="utf-8", errors="replace")
        self._read[rel] = text
        return text

    def try_read(self, rel: str) -> str | None:
        try:
            return self.read(rel)
        except (RepoReadError, OSError):
            return None

    def listdir(self, rel: str = "") -> list[str]:
        a = self._abs(rel) if rel else self.root
        if not a.is_dir():
            return []
        return sorted(x.name for x in a.iterdir())

    def glob(self, rel_dir: str, pattern: str) -> list[str]:
        """Files under rel_dir (recursive) whose name matches `pattern`, repo-relative POSIX paths, sorted."""
        return [p for p in self.walk(rel_dir) if fnmatch.fnmatch(p.rsplit("/", 1)[-1], pattern)]

    def walk(self, rel_dir: str = "", skip_tests: bool = False) -> Iterator[str]:
        base = self._abs(rel_dir) if rel_dir else self.root
        if not base.is_dir():
            return
        count = 0
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not (skip_tests and d in TEST_DIR_NAMES))
            for f in sorted(filenames):
                count += 1
                if count > self.max_files:
                    return
                full = Path(dirpath) / f
                yield full.relative_to(self.root).as_posix()

    def digest(self) -> str:
        """sha256 over (path, content) of every file read so far (the inputs of a generation)."""
        h = hashlib.sha256()
        for k in sorted(self._read):
            h.update(k.encode())
            h.update(b"\0")
            h.update(hashlib.sha256(self._read[k].encode("utf-8", "replace")).digest())
        return h.hexdigest()

    @property
    def files_read(self) -> list[str]:
        return sorted(self._read)
