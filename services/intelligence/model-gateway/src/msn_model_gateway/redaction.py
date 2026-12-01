"""LLM_REQUEST / LLM_RESPONSE redaction (docs/03 §8.1 TRANSFORM verdict, docs/04 §6).

Pure-Python secret/PII scanner (port of @aeip/policy redaction rules). When MSN_GUARD_ADDR is set, each text is
first sent to the Rust guard (`GuardService.ScanSecrets`, redact=true) and the local scanner then runs over the
guard output as defence in depth (idempotent: already-redacted spans are skipped). A guard failure falls back to the
local scanner – LLM_REQUEST is not a fail-closed phase, and local redaction still applies.

Only free-text fields are scanned; ids, roles, types, schemas, signatures and binary payloads stay untouched so the
request remains valid (thinking blocks are never modified: their signature would break).
"""
from __future__ import annotations

import re
from collections import Counter
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

import structlog

log = structlog.get_logger(__name__)


def _luhn(raw: str) -> bool:
    d = re.sub(r"[\s-]", "", raw)
    if not re.fullmatch(r"\d{13,19}", d):
        return False
    total = 0
    for i, ch in enumerate(reversed(d)):
        n = int(ch)
        if i % 2 == 1:
            n *= 2
            if n > 9:
                n -= 9
        total += n
    return total % 10 == 0


@dataclass(frozen=True)
class Rule:
    kind: str
    pattern: re.Pattern[str]
    pii: bool = False
    keep_group: int = 0
    validate: Callable[[str], bool] | None = None


RULES: tuple[Rule, ...] = (
    Rule("private_key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----")),
    Rule("aws_access_key", re.compile(r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b")),
    Rule("aws_secret_key", re.compile(r"(aws_secret_access_key\s*[:=]\s*[\"']?)[A-Za-z0-9/+=]{40}", re.I), keep_group=1),
    Rule("github_token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b")),
    Rule("api_key", re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b|\bAIza[0-9A-Za-z_-]{35}\b|\bglpat-[A-Za-z0-9_-]{20,}\b")),
    Rule("slack_token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b")),
    Rule("jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")),
    Rule("bearer_token", re.compile(r"(\bBearer\s+)[A-Za-z0-9._~+/-]{16,}=*"), keep_group=1),
    Rule("connection_string", re.compile(r"(\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^:\s/]+:)[^@\s]+(?=@)", re.I), keep_group=1),
    Rule("credential_assignment", re.compile(
        r"(\b(?:password|passwd|pwd|secret|client_secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key)\b"
        r"[\"']?\s*[:=]\s*[\"']?)[^\s\"',;]{6,}", re.I), keep_group=1),
    Rule("email", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b"), pii=True),
    Rule("credit_card", re.compile(r"\b(?:\d[ -]?){12,18}\d\b"), pii=True, validate=_luhn),
    Rule("ssn", re.compile(r"\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b"), pii=True),
    Rule("phone", re.compile(r"(?:\+\d{1,3}[\s.-]?)?\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b"), pii=True),
)


def redact_text(s: str, *, secrets: bool = True, pii: bool = True) -> tuple[str, Counter[str]]:
    findings: Counter[str] = Counter()
    out = s
    for r in RULES:
        if (r.pii and not pii) or (not r.pii and not secrets):
            continue

        def repl(m: re.Match[str], r: Rule = r) -> str:
            text = m.group(0)
            if (r.validate and not r.validate(text)) or "[REDACTED:" in text:
                return text
            findings[r.kind] += 1
            keep = m.group(r.keep_group) if r.keep_group else ""
            return f"{keep}[REDACTED:{r.kind}]"

        out = r.pattern.sub(repl, out)
    return out, findings


class GuardScanner(Protocol):
    async def scan(self, text: str, include_pii: bool) -> tuple[str, Counter[str]]: ...


class GrpcGuardScanner:
    """Delegates to the Rust guard (`msn.guard.v1.GuardService/ScanSecrets`)."""

    def __init__(self, addr: str, timeout_s: float = 2.0) -> None:
        self.addr, self._timeout = addr, timeout_s
        self._channel: Any = None
        self._stub: Any = None

    def _ensure(self) -> None:
        if self._stub is None:
            import grpc  # lazy: only when the guard is configured (channel created inside the running loop)

            from msn.guard.v1 import guard_pb2, guard_pb2_grpc

            self._pb = guard_pb2
            self._channel = grpc.aio.insecure_channel(self.addr)
            self._stub = guard_pb2_grpc.GuardServiceStub(self._channel)

    async def scan(self, text: str, include_pii: bool) -> tuple[str, Counter[str]]:
        self._ensure()
        resp = await self._stub.ScanSecrets(self._pb.ScanRequest(text=text, redact=True, include_pii=include_pii), timeout=self._timeout)
        return resp.redacted or text, Counter(f.kind for f in resp.findings)

    async def close(self) -> None:
        if self._channel is not None:
            await self._channel.close()


_TEXT_KEYS = frozenset({"content", "text", "system", "arguments", "input", "partial_json", "description"})
_SKIP_KEYS = frozenset({"id", "tool_use_id", "tool_call_id", "type", "role", "name", "model", "media_type", "data", "url",
                        "input_schema", "parameters", "cache_control", "signature", "image_url", "source"})
_SKIP_BLOCK_TYPES = frozenset({"thinking", "redacted_thinking", "image", "document", "input_audio", "file"})


@dataclass
class RedactionReport:
    findings: Counter[str] = field(default_factory=Counter)
    guard_used: bool = False
    guard_errors: int = 0

    @property
    def total(self) -> int:
        return sum(self.findings.values())


class Redactor:
    def __init__(self, guard: GuardScanner | None = None) -> None:
        self.guard = guard

    async def _scan(self, s: str, secrets: bool, pii: bool, report: RedactionReport) -> str:
        if not s:
            return s
        text = s
        if self.guard is not None and secrets:
            try:
                text, f = await self.guard.scan(text, include_pii=pii)
                report.findings.update(f)
                report.guard_used = True
            except Exception as exc:  # noqa: BLE001 – guard outage falls back to the local scanner
                report.guard_errors += 1
                log.warning("guard ScanSecrets failed; using local scanner", error=str(exc)[:200])
        text, f = redact_text(text, secrets=secrets, pii=pii)
        report.findings.update(f)
        return text

    async def _walk(self, v: Any, in_text: bool, depth: int, secrets: bool, pii: bool, report: RedactionReport) -> Any:
        if depth > 40:
            return v
        if isinstance(v, str):
            return await self._scan(v, secrets, pii, report) if in_text else v
        if isinstance(v, list):
            return [await self._walk(x, in_text, depth + 1, secrets, pii, report) for x in v]
        if isinstance(v, dict):
            if v.get("type") in _SKIP_BLOCK_TYPES:
                return v
            return {k: (x if k in _SKIP_KEYS else await self._walk(x, in_text or k in _TEXT_KEYS, depth + 1, secrets, pii, report))
                    for k, x in v.items()}
        return v

    async def redact_request(self, body: dict[str, Any], *, secrets: bool, pii: bool,
                             fields: tuple[str, ...] = ("messages", "system")) -> tuple[dict[str, Any], RedactionReport]:
        """LLM_REQUEST: returns a redacted copy of `body` (top-level `system`/`input` are text themselves)."""
        report = RedactionReport()
        if not secrets and not pii:
            return body, report
        out = dict(body)
        for k in fields:
            if k in body:
                out[k] = await self._walk(body[k], k in ("system", "input"), 0, secrets, pii, report)
        return out, report

    async def redact_texts(self, texts: list[str], *, secrets: bool, pii: bool) -> tuple[list[str], RedactionReport]:
        report = RedactionReport()
        return [await self._scan(t, secrets, pii, report) for t in texts], report
