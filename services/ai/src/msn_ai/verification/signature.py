"""Error-signature normalisation (docs/06 §6.2 rule layer).

A signature is stable across worktrees, re-runs and machines: directories, line/column numbers, hex addresses, hashes,
UUIDs, timestamps, durations, ports, IPs and PIDs become placeholders. File basenames are KEPT (they identify the unit).
"""
from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass

_ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
_ISO_TS = re.compile(r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b")
_DATE = re.compile(r"\b\d{4}[-/]\d{2}[-/]\d{2}\b")
_TIME = re.compile(r"\b\d{2}:\d{2}:\d{2}(?:[.,]\d+)?\b")
_UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)
_HEX_ADDR = re.compile(r"\b0x[0-9a-f]+\b", re.IGNORECASE)
_LONG_HEX = re.compile(r"\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,}\b", re.IGNORECASE)
_URL_FILE = re.compile(r"\bfile:///?", re.IGNORECASE)
_WIN_PATH = re.compile(r"\b[A-Za-z]:[\\/](?:[^\\/\s:'\"()<>]+[\\/])*([^\\/\s:'\"()<>]+)")
_POSIX_PATH = re.compile(r"(^|[\s'\"(=\[<])(\.{1,2}/|/|~/)?((?:[\w.@+-]+/)+)([\w.@+-]+)")
_LINE_COL_PAREN = re.compile(r"\((\d+),(\d+)\)")
_LINE_COL = re.compile(r":(\d+)(?::(\d+))?\b")
_LINE_WORD = re.compile(r"\b(line|ln|col|column)\s+\d+", re.IGNORECASE)
_DURATION = re.compile(r"\b\d+(?:\.\d+)?\s?(ms|s|sec|seconds|m|min|h)\b", re.IGNORECASE)
_PORT = re.compile(r"(\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0)|\[::1\]|::1):\d+", re.IGNORECASE)
_IP = re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b")
_PID = re.compile(r"\b(pid|process)\s*[:=#]?\s*\d+", re.IGNORECASE)
_BIG_NUM = re.compile(r"\b\d{4,}\b")
_WS = re.compile(r"[ \t]+")


def _posix(m: re.Match[str]) -> str:
    pre, lead, base = m.group(1), m.group(2), m.group(4)
    # bare `a/b` is a path only when the basename has an extension (keeps `@scope/pkg`, `1/2` intact)
    if lead or re.search(r"\.[A-Za-z0-9]{1,6}$", base):
        return f"{pre}<path>/{base}"
    return m.group(0)


def normalize_line(line: str) -> str:
    s = _ANSI.sub("", line)
    s = _ISO_TS.sub("<ts>", s)
    s = _DATE.sub("<date>", s)
    s = _TIME.sub("<time>", s)
    s = _UUID.sub("<uuid>", s)
    s = _URL_FILE.sub("", s)
    s = _WIN_PATH.sub(r"<path>/\1", s)
    s = _POSIX_PATH.sub(_posix, s)
    s = _PORT.sub(r"\1:<port>", s)
    s = _IP.sub("<ip>", s)
    s = _LINE_COL_PAREN.sub("(<l>,<c>)", s)
    s = _LINE_COL.sub(lambda m: ":<l>:<c>" if m.group(2) is not None else ":<l>", s)
    s = _LINE_WORD.sub(lambda m: f"{m.group(1)} <n>", s)
    s = _HEX_ADDR.sub("<hex>", s)
    s = _LONG_HEX.sub("<hex>", s)
    s = _PID.sub(lambda m: f"{m.group(1)} <pid>", s)
    s = _DURATION.sub("<dur>", s)
    s = _BIG_NUM.sub("<n>", s)
    return _WS.sub(" ", s).strip()


_PRIMARY = (
    re.compile(r"error\s+TS\d{4}", re.IGNORECASE),
    re.compile(r"\b(?:[A-Z][a-zA-Z]*Error|Exception)\b[:\s]"),
    re.compile(r"\bERR_[A-Z_]+\b"),
    re.compile(r"\bE[A-Z]{3,}\b"),
    re.compile(r"\berror(?:\[E\d+\])?:", re.IGNORECASE),
    re.compile(r"\bfatal\b", re.IGNORECASE),
    re.compile(r"\bFAIL(?:ED)?\b"),
    re.compile(r"\bfailed\b", re.IGNORECASE),
    re.compile(r"\bpanic:"),
    re.compile(r"violates|constraint", re.IGNORECASE),
    re.compile(r"denied|refus", re.IGNORECASE),
    re.compile(r"exceeded|exhausted|out of memory|killed", re.IGNORECASE),
)


@dataclass(frozen=True)
class Signature:
    text: str  # normalised primary error lines (≤3) joined by ' | '
    hash: str  # sha256(text)
    lines: tuple[str, ...]  # all normalised non-empty lines (bounded), for similarity lookups


def sha256(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def error_signature(raw: str, max_primary: int = 3) -> Signature:
    lines = [ln for ln in (normalize_line(x) for x in re.split(r"\r?\n", raw))
             if ln and not ln.startswith("at ") and not re.fullmatch(r"[-=~^\s]+", ln)][:400]
    primary: list[str] = []
    for ln in lines:
        if len(primary) >= max_primary:
            break
        if any(rx.search(ln) for rx in _PRIMARY) and ln not in primary:
            primary.append(ln)
    if not primary and lines:
        primary.append(lines[0])
    text = " | ".join(primary)
    return Signature(text, sha256(text), tuple(lines[:50]))


def root_cause_key(cls: str, signature_text: str, discriminator: str = "") -> str:
    """Stable root-cause key: class + normalised signature (+ discriminator)."""
    return sha256(f"{cls}\x00{signature_text}\x00{discriminator}")[:32]


def signature_similarity(a: str, b: str) -> float:
    """Jaccard similarity over normalised token sets."""
    ta = {t for t in re.split(r"[^a-z0-9<>_]+", a.lower()) if t}
    tb = {t for t in re.split(r"[^a-z0-9<>_]+", b.lower()) if t}
    if not ta and not tb:
        return 1.0
    inter = len(ta & tb)
    return inter / (len(ta) + len(tb) - inter)
