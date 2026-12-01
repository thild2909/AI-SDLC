"""Secret + PII scanners for memory admission (docs/07 §6 Classification, §12; docs/03 §10.3).

`Scanner` is the port: production delegates to the Rust guard (`GuardService.ScanSecrets`, `GuardScanner`) and falls
back to the pure-Python rules below (`PythonScanner`) when the guard is unreachable — scanning is never skipped.
Pure, deterministic, regex + validation (Luhn, entropy). Findings carry spans so content can be redacted.
"""
from __future__ import annotations

import importlib
import logging
import math
import re
from collections.abc import Callable, Iterable
from collections.abc import Set as AbstractSet
from dataclasses import dataclass
from typing import Any, Literal, Protocol

log = logging.getLogger(__name__)

FindingCategory = Literal["secret", "pii"]


@dataclass(frozen=True)
class Finding:
    category: FindingCategory
    type: str
    start: int
    end: int


@dataclass(frozen=True)
class PathFinding:
    category: FindingCategory
    type: str
    start: int
    end: int
    path: str


class Scanner(Protocol):
    def scan_text(self, text: str) -> list[Finding]: ...


def shannon_entropy(s: str) -> float:
    """Shannon entropy in bits per character."""
    if not s:
        return 0.0
    freq: dict[str, int] = {}
    for ch in s:
        freq[ch] = freq.get(ch, 0) + 1
    h = 0.0
    for n in freq.values():
        p = n / len(s)
        h -= p * math.log2(p)
    return h


def luhn_valid(s: str) -> bool:
    digits = re.sub(r"\D", "", s)
    if len(digits) < 12:
        return False
    total = 0
    dbl = False
    for ch in reversed(digits):
        d = ord(ch) - 48
        if dbl:
            d *= 2
            if d > 9:
                d -= 9
        total += d
        dbl = not dbl
    return total % 10 == 0


@dataclass(frozen=True)
class _Rule:
    type: str
    category: FindingCategory
    rx: re.Pattern[str]
    group: int | None = None
    validate: Callable[[re.Match[str]], bool] | None = None


_F = re.ASCII
_FI = re.ASCII | re.IGNORECASE
PLACEHOLDER = re.compile(
    r"^(?:\$\{.*\}|<.*>|\{\{.*\}\}|x{4,}|\*{4,}|changeme|redacted|example|placeholder|dummy|your[_-]?\w*"
    r"|process\.env\.\w+|env\[.*\])$", _FI)


def _generic_ok(m: re.Match[str]) -> bool:
    v = m.group(2) or ""
    if PLACEHOLDER.match(v):
        return False
    classes = sum(1 for r in (r"[a-z]", r"[A-Z]", r"\d", r"[^A-Za-z0-9]") if re.search(r, v))
    return len(v) >= 12 and shannon_entropy(v) >= 3.3 and classes >= 2


SECRET_RULES: tuple[_Rule, ...] = (
    _Rule("private_key", "secret", re.compile(
        r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|\Z)", _F)),
    _Rule("aws_access_key_id", "secret", re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b", _F)),
    _Rule("aws_secret_access_key", "secret", re.compile(
        r"\baws[\w.-]{0,30}(?:secret|private)[\w.-]{0,30}\s*[:=]\s*['\"]?([A-Za-z0-9/+=]{40})['\"]?", _FI), group=1),
    _Rule("github_token", "secret", re.compile(
        r"\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b", _F)),
    _Rule("slack_token", "secret", re.compile(r"\bxox[abposr]-[A-Za-z0-9-]{10,}\b", _F)),
    _Rule("slack_webhook", "secret", re.compile(r"https://hooks\.slack\.com/services/[A-Za-z0-9/_-]{20,}", _F)),
    _Rule("openai_style_key", "secret", re.compile(r"\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b", _F)),
    _Rule("stripe_key", "secret", re.compile(r"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b", _F)),
    _Rule("google_api_key", "secret", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b", _F)),
    _Rule("jwt", "secret", re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}", _F)),
    _Rule("connection_string_password", "secret", re.compile(
        r"\b[a-z][a-z0-9+.-]*://[^\s:/@]+:([^\s@/]{6,})@", _FI), group=1,
        validate=lambda m: not PLACEHOLDER.match(m.group(1) or "")),
    _Rule("generic_secret_assignment", "secret", re.compile(
        r"\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key"
        r"|client[_-]?secret|auth[_-]?key|credential)[A-Za-z0-9_.-]*)[\"']?\s*[:=]\s*[\"']?([^\s\"'`,;]{8,})[\"']?",
        _FI), group=2, validate=_generic_ok),
)


def _card_ok(m: re.Match[str]) -> bool:
    d = re.sub(r"\D", "", m.group(0))
    return 13 <= len(d) <= 19 and luhn_valid(d)


def _phone_ok(m: re.Match[str]) -> bool:
    n = len(re.sub(r"\D", "", m.group(0)))
    return 9 <= n <= 15


PII_RULES: tuple[_Rule, ...] = (
    _Rule("email", "pii", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b", _F)),
    _Rule("card_number", "pii", re.compile(r"(?<![\d-])(?:\d[ -]?){12,18}\d(?![\d-])", _F), validate=_card_ok),
    _Rule("us_ssn", "pii", re.compile(r"(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)", _F),
          validate=lambda m: not re.match(r"^(000|666|9)", m.group(0))),
    _Rule("national_id_labeled", "pii", re.compile(
        r"\b(?:ssn|national[ _-]?id|passport(?:[ _-]?no)?|cccd|cmnd|citizen[ _-]?id|nin)\b\s*[:#=]?\s*([A-Z0-9-]{6,20})",
        _FI), group=1),
    _Rule("vn_citizen_id", "pii", re.compile(r"(?<!\d)0\d{2}[0-3]\d{8}(?!\d)", _F)),
    _Rule("phone", "pii", re.compile(
        r"(?<![\w.+-])(?<!\d[ -])(?:\+\d{1,3}[ -]?)?(?:\(\d{2,4}\)[ -]?|\d{2,4}[ -])\d{3,4}[ -]\d{3,4}(?![\w.-]|[ -]\d)",
        _F), validate=_phone_ok),
    _Rule("phone", "pii", re.compile(r"(?<![\w.])(?:\+\d{8,14}|0[1-9]\d{8})(?![\w.])", _F)),
)

GENERIC_TYPES = frozenset({"generic_secret_assignment", "national_id_labeled"})


def _run_rules(text: str, rules: Iterable[_Rule]) -> list[Finding]:
    out: list[Finding] = []
    for rule in rules:
        for m in rule.rx.finditer(text):
            if not m.group(0):
                continue
            if rule.validate is not None and not rule.validate(m):
                continue
            start, end = m.start(), m.end()
            if rule.group is not None and m.group(rule.group) is not None:
                start, end = m.start(rule.group), m.end(rule.group)
            out.append(Finding(rule.category, rule.type, start, end))
    return out


def merge_findings(findings: Iterable[Finding]) -> list[Finding]:
    """Overlapping findings are merged; specific types win over generic ones; secrets win over PII."""
    out: list[Finding] = []
    for f in sorted(findings, key=lambda x: (x.start, -x.end)):
        if out and f.start < out[-1].end:
            last = out[-1]
            end = max(last.end, f.end)
            cat, typ = last.category, last.type
            if f.category == "secret" and last.category != "secret":
                cat, typ = "secret", f.type
            elif f.category == last.category and last.type in GENERIC_TYPES and f.type not in GENERIC_TYPES:
                typ = f.type
            out[-1] = Finding(cat, typ, last.start, end)
            continue
        out.append(f)
    return out


def scan_secrets(text: str) -> list[Finding]:
    return merge_findings(_run_rules(text, SECRET_RULES))


def scan_pii(text: str) -> list[Finding]:
    secrets = _run_rules(text, SECRET_RULES)
    pii = [p for p in _run_rules(text, PII_RULES) if not any(p.start < s.end and p.end > s.start for s in secrets)]
    return merge_findings(pii)


def scan_text(text: str) -> list[Finding]:
    return merge_findings([*_run_rules(text, SECRET_RULES), *_run_rules(text, PII_RULES)])


def redact(text: str, findings: Iterable[Finding], only: FindingCategory | None = None) -> str:
    """Replace finding spans with `[REDACTED:<type>]`."""
    spans = merge_findings(f for f in findings if only is None or f.category == only)
    out: list[str] = []
    pos = 0
    for f in spans:
        out.append(text[pos:f.start] + f"[REDACTED:{f.type}]")
        pos = f.end
    out.append(text[pos:])
    return "".join(out)


class PythonScanner:
    """Pure-Python fallback scanner (same rules as the Rust guard's memory profile)."""

    def scan_text(self, text: str) -> list[Finding]:
        return scan_text(text)


PII_KIND_MARKERS = ("email", "phone", "card", "ssn", "national", "citizen", "passport", "pii", "iban")


class GuardScanner:
    """Delegates to the Rust guard (`msn.guard.v1.GuardService/ScanSecrets`, include_pii=true).

    Byte offsets returned by the guard are converted to character offsets. Any RPC failure falls back to
    `fallback` (default PythonScanner): admission never proceeds unscanned.
    """

    def __init__(self, target: str | None = None, *, stub: Any = None, fallback: Scanner | None = None,
                 timeout: float = 2.0) -> None:
        self._target = target
        self._stub = stub
        self._fallback: Scanner = fallback or PythonScanner()
        self._timeout = timeout
        self.fallbacks = 0

    def _get_stub(self) -> Any:
        if self._stub is None:
            from msn_ai.core.settings import get_settings

            grpc: Any = importlib.import_module("grpc")
            guard_grpc: Any = importlib.import_module("msn.guard.v1.guard_pb2_grpc")
            channel = grpc.insecure_channel(self._target or get_settings().guard_addr)
            self._stub = guard_grpc.GuardServiceStub(channel)
        return self._stub

    def scan_text(self, text: str) -> list[Finding]:
        if not text:
            return []
        try:
            guard_pb2: Any = importlib.import_module("msn.guard.v1.guard_pb2")
            resp = self._get_stub().ScanSecrets(guard_pb2.ScanRequest(text=text, redact=False, include_pii=True),
                                                timeout=self._timeout)
        except Exception as exc:  # noqa: BLE001 - any transport/server failure → local scanning
            self.fallbacks += 1
            log.warning("guard ScanSecrets unavailable (%s); using local scanner", type(exc).__name__)
            return self._fallback.scan_text(text)
        raw = text.encode("utf-8")
        out: list[Finding] = []
        for f in resp.findings:
            kind = str(f.kind)
            cat: FindingCategory = "pii" if any(k in kind.lower() for k in PII_KIND_MARKERS) else "secret"
            start = len(raw[: int(f.start)].decode("utf-8", errors="ignore"))
            end = len(raw[: int(f.end)].decode("utf-8", errors="ignore"))
            if end > start:
                out.append(Finding(cat, kind, start, end))
        return merge_findings(out)


DEFAULT_SCANNER: Scanner = PythonScanner()


def scan_deep(value: Any, path: str = "$", scanner: Scanner = DEFAULT_SCANNER) -> list[PathFinding]:
    """Scan every string leaf of a JSON-like value."""
    findings: list[PathFinding] = []

    def walk(v: Any, p: str) -> None:
        if isinstance(v, str):
            findings.extend(PathFinding(f.category, f.type, f.start, f.end, p) for f in scanner.scan_text(v))
        elif isinstance(v, (list, tuple)):
            for i, x in enumerate(v):
                walk(x, f"{p}[{i}]")
        elif isinstance(v, dict):
            for k, x in v.items():
                walk(x, f"{p}.{k}")

    walk(value, path)
    return findings


def redact_deep(value: Any, categories: AbstractSet[str], scanner: Scanner = DEFAULT_SCANNER) -> Any:
    """Deep copy with string leaves redacted for the selected categories."""
    if isinstance(value, str):
        f = [x for x in scanner.scan_text(value) if x.category in categories]
        return redact(value, f) if f else value
    if isinstance(value, (list, tuple)):
        return [redact_deep(x, categories, scanner) for x in value]
    if isinstance(value, dict):
        return {k: redact_deep(x, categories, scanner) for k, x in value.items()}
    return value


__all__ = [
    "DEFAULT_SCANNER", "Finding", "FindingCategory", "GuardScanner", "PathFinding", "PythonScanner", "Scanner",
    "luhn_valid", "merge_findings", "redact", "redact_deep", "scan_deep", "scan_pii", "scan_secrets",
    "scan_text", "shannon_entropy",
]
