"""Unified diff → numbered files/hunks/lines, plus the Rust guard (`GuardService.ParseDiff` / `ScanSecrets`) client.

The guard is the security/parsing core: its ParseDiff file list is authoritative for WHICH files changed (status,
binary); the local parser numbers lines (anchors need new-side line numbers, which the guard's hunk model does not
carry). If the guard is unreachable the local parser is used and the report says so (`guard_used=false`).
"""
from __future__ import annotations

import importlib
import logging
import re
from dataclasses import dataclass
from typing import Any, Protocol

from .types import DiffFile, DiffHunk, DiffLine

log = logging.getLogger("msn_ai.review")

_HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
_GIT = re.compile(r'^diff --git "?a/(.+?)"? "?b/(.+?)"?$')
MAX_DIFF_BYTES = 8 * 1024 * 1024


class DiffError(ValueError):
    pass


def _strip(p: str) -> str | None:
    s = p.split("\t", 1)[0].strip().strip('"')
    if s == "/dev/null":
        return None
    return s[2:] if s.startswith(("a/", "b/")) else s


@dataclass
class _F:
    old_path: str | None
    new_path: str | None
    status: str = "modified"
    binary: bool = False
    hunks: list[DiffHunk] | None = None


def parse_unified_diff(text: str) -> list[DiffFile]:
    """Same grammar as the platform parser (services/control-plane/platform/src/reviews/diff.ts)."""
    if len(text.encode("utf-8")) > MAX_DIFF_BYTES:
        raise DiffError("diff too large")
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    files: list[_F] = []
    cur: _F | None = None
    hunk: list[DiffLine] | None = None
    hdr: tuple[int, int, int, int] = (0, 0, 0, 0)
    old_left = new_left = old_no = new_no = 0

    def close_hunk() -> None:
        nonlocal hunk
        if cur is not None and hunk is not None:
            assert cur.hunks is not None
            cur.hunks.append(DiffHunk(old_start=hdr[0], old_lines=hdr[1], new_start=hdr[2], new_lines=hdr[3], lines=tuple(hunk)))
        hunk = None

    i = 0
    while i < len(lines):
        line = lines[i].rstrip("\r")
        if hunk is not None and (old_left > 0 or new_left > 0):
            c = line[:1]
            if c == " " or (line == "" and old_left > 0 and new_left > 0):
                hunk.append(DiffLine(kind="context", text=line[1:], old_line=old_no, new_line=new_no))
                old_no += 1; new_no += 1; old_left -= 1; new_left -= 1
            elif c == "-" and old_left > 0:
                hunk.append(DiffLine(kind="del", text=line[1:], old_line=old_no)); old_no += 1; old_left -= 1
            elif c == "+" and new_left > 0:
                hunk.append(DiffLine(kind="add", text=line[1:], new_line=new_no)); new_no += 1; new_left -= 1
            elif c != "\\":
                raise DiffError(f"malformed hunk at diff line {i + 1}")
            if old_left == 0 and new_left == 0:
                close_hunk()
            i += 1
            continue
        m = _GIT.match(line)
        if m:
            close_hunk()
            cur = _F(m.group(1), m.group(2), hunks=[]); files.append(cur)
        elif line.startswith("--- ") and i + 1 < len(lines) and lines[i + 1].startswith("+++ "):
            old_p, new_p = _strip(line[4:]), _strip(lines[i + 1].rstrip("\r")[4:])
            if cur is None or (cur.hunks or []):
                cur = _F(old_p, new_p, hunks=[]); files.append(cur)
            cur.old_path, cur.new_path = old_p, new_p
            if old_p is None:
                cur.status = "added"
            if new_p is None:
                cur.status = "deleted"
            i += 1
        elif cur is not None and (hm := _HUNK.match(line)):
            close_hunk()
            hdr = (int(hm.group(1)), int(hm.group(2)) if hm.group(2) is not None else 1,
                   int(hm.group(3)), int(hm.group(4)) if hm.group(4) is not None else 1)
            old_left, new_left, old_no, new_no = hdr[1], hdr[3], hdr[0], hdr[2]
            hunk = []
            if old_left == 0 and new_left == 0:
                close_hunk()
        elif cur is not None:
            if line.startswith("new file mode"):
                cur.status, cur.old_path = "added", None
            elif line.startswith("deleted file mode"):
                cur.status, cur.new_path = "deleted", None
            elif line.startswith("rename from "):
                cur.status, cur.old_path = "renamed", line[12:]
            elif line.startswith("rename to "):
                cur.status, cur.new_path = "renamed", line[10:]
            elif line.startswith("Binary files ") or line == "GIT binary patch":
                cur.binary = True
        i += 1
    if hunk is not None and (old_left > 0 or new_left > 0):
        raise DiffError("truncated hunk")
    close_hunk()
    return [DiffFile(old_path=f.old_path, new_path=f.new_path, status=f.status, binary=f.binary,  # type: ignore[arg-type]
                     hunks=tuple(f.hunks or ())) for f in files]


# ---------------------------------------------------------------- guard
@dataclass(frozen=True)
class GuardFile:
    old_path: str
    new_path: str
    status: str
    binary: bool
    added: int


@dataclass(frozen=True)
class SecretHit:
    kind: str
    start: int
    end: int


class GuardPort(Protocol):
    def parse_diff(self, unified_diff: str) -> list[GuardFile]: ...
    def scan_secrets(self, text: str) -> list[SecretHit]: ...


class GrpcGuard:
    """`msn.guard.v1.GuardService` over gRPC (ParseDiff, ScanSecrets with include_pii=false: code review scans secrets)."""

    def __init__(self, target: str | None = None, *, stub: Any = None, timeout: float = 5.0) -> None:
        self._target, self._stub, self._timeout = target, stub, timeout

    def _get(self) -> Any:
        if self._stub is None:
            from msn_ai.core.settings import get_settings
            grpc: Any = importlib.import_module("grpc")
            guard_grpc: Any = importlib.import_module("msn.guard.v1.guard_pb2_grpc")
            self._stub = guard_grpc.GuardServiceStub(grpc.insecure_channel(self._target or get_settings().guard_addr))
        return self._stub

    def parse_diff(self, unified_diff: str) -> list[GuardFile]:
        pb: Any = importlib.import_module("msn.guard.v1.guard_pb2")
        r = self._get().ParseDiff(pb.DiffRequest(unified_diff=unified_diff), timeout=self._timeout)
        return [GuardFile(old_path=f.old_path, new_path=f.new_path, status=f.status, binary=f.binary,
                          added=sum(len(h.added) for h in f.hunks)) for f in r.files]

    def scan_secrets(self, text: str) -> list[SecretHit]:
        pb: Any = importlib.import_module("msn.guard.v1.guard_pb2")
        r = self._get().ScanSecrets(pb.ScanRequest(text=text, redact=False, include_pii=False), timeout=self._timeout)
        raw = text.encode("utf-8")
        # guard offsets are UTF-8 byte offsets → character offsets
        return [SecretHit(kind=str(f.kind), start=len(raw[: int(f.start)].decode("utf-8", errors="ignore")),
                          end=len(raw[: int(f.end)].decode("utf-8", errors="ignore"))) for f in r.findings]


class LocalGuard:
    """Fallback when the guard is unreachable: the local parser + the Python secret rules (same rule set as the guard's)."""

    def parse_diff(self, unified_diff: str) -> list[GuardFile]:
        return [GuardFile(old_path=f.old_path or "", new_path=f.new_path or "", status=f.status, binary=f.binary,
                          added=len(f.added())) for f in parse_unified_diff(unified_diff)]

    def scan_secrets(self, text: str) -> list[SecretHit]:
        from msn_ai.memory.governance.scanners import scan_secrets
        return [SecretHit(kind=f.type, start=f.start, end=f.end) for f in scan_secrets(text)]


class ResilientGuard:
    """Guard first, local fallback (counted). `used_guard` is False once any call fell back."""

    def __init__(self, primary: GuardPort, fallback: GuardPort | None = None) -> None:
        self.primary, self.fallback = primary, fallback or LocalGuard()
        self.used_guard = True
        self.errors: list[str] = []

    def _call(self, name: str, *a: Any) -> Any:
        try:
            return getattr(self.primary, name)(*a)
        except Exception as exc:  # noqa: BLE001 - transport/server failure → local analyzer
            self.used_guard = False
            self.errors.append(f"{name}: {type(exc).__name__}")
            log.warning("guard %s unavailable (%s); using local fallback", name, type(exc).__name__)
            return getattr(self.fallback, name)(*a)

    def parse_diff(self, unified_diff: str) -> list[GuardFile]:
        return self._call("parse_diff", unified_diff)  # type: ignore[no-any-return]

    def scan_secrets(self, text: str) -> list[SecretHit]:
        return self._call("scan_secrets", text)  # type: ignore[no-any-return]
