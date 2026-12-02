"""Repository file-system port: local checkout (no symlink following) or in-memory files (tests, incremental diffs)."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


@dataclass(frozen=True)
class DirEntry:
    name: str
    is_dir: bool


class RepoFs(Protocol):
    def list(self, rel_dir: str) -> list[DirEntry]: ...
    def read_bytes(self, rel_path: str) -> bytes: ...
    def size(self, rel_path: str) -> int: ...


class LocalFs:
    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).resolve()

    def _p(self, rel: str) -> Path:
        p = (self.root / rel).resolve() if rel else self.root
        if p != self.root and self.root not in p.parents:
            raise PermissionError(f"path escapes repository root: {rel}")
        return p

    def list(self, rel_dir: str) -> list[DirEntry]:
        out: list[DirEntry] = []
        for c in self._p(rel_dir).iterdir():
            if c.is_symlink():
                continue  # never follow symlinks out of the checkout
            out.append(DirEntry(c.name, c.is_dir()))
        return out

    def read_bytes(self, rel_path: str) -> bytes:
        data = self._p(rel_path).read_bytes()
        # text files are indexed with LF line endings: a CRLF checkout (Windows, core.autocrlf) of the same content must
        # not change file / chunk hashes (it re-indexed every chunk on the next incremental run)
        return data if b"\x00" in data[:8192] else data.replace(b"\r\n", b"\n")

    def size(self, rel_path: str) -> int:
        return self._p(rel_path).stat().st_size


class MemoryFs:
    def __init__(self, files: dict[str, str | bytes]) -> None:
        self.files = {k.strip("/"): (v.encode() if isinstance(v, str) else v) for k, v in files.items()}

    def list(self, rel_dir: str) -> list[DirEntry]:
        prefix = f"{rel_dir}/" if rel_dir else ""
        names: dict[str, bool] = {}
        for p in self.files:
            if not p.startswith(prefix):
                continue
            head, sep, _ = p[len(prefix):].partition("/")
            names[head] = names.get(head, False) or bool(sep)
        if rel_dir and not names:
            raise FileNotFoundError(rel_dir)
        return [DirEntry(n, d) for n, d in names.items()]

    def read_bytes(self, rel_path: str) -> bytes:
        return self.files[rel_path]

    def size(self, rel_path: str) -> int:
        return len(self.files[rel_path])
