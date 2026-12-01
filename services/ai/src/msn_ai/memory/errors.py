"""Memory errors mapped onto the shared ErrorCode taxonomy (proto msn.common.v1.ErrorCode)."""
from __future__ import annotations

from typing import Literal

MemoryErrorReason = Literal[
    "NOT_FOUND", "VERSION_CONFLICT", "ILLEGAL_TRANSITION", "SECRET_DETECTED", "PII_DETECTED", "MULTI_TENANT_RUN",
    "EVIDENCE_REQUIRED", "UNTRUSTED_PROMOTION", "INSTRUCTION_LIKE_PROMOTION", "APPROVAL_REQUIRES_HUMAN",
    "DOMAIN_NOT_WRITABLE", "IMMUTABLE_FIELD", "IDEMPOTENCY_MISMATCH", "INVALID_INPUT", "FORBIDDEN", "UNKNOWN_PROFILE",
    "CROSS_TENANT",
]

#: reason → ErrorCode name (without the ERROR_CODE_ prefix).
ERROR_CODE: dict[str, str] = {
    "NOT_FOUND": "NOT_FOUND",
    "VERSION_CONFLICT": "CONFLICT",
    "ILLEGAL_TRANSITION": "BAD_INPUT",
    "SECRET_DETECTED": "POLICY_DENY",
    "PII_DETECTED": "POLICY_DENY",
    "MULTI_TENANT_RUN": "POLICY_DENY",
    "EVIDENCE_REQUIRED": "BAD_INPUT",
    "UNTRUSTED_PROMOTION": "POLICY_DENY",
    "INSTRUCTION_LIKE_PROMOTION": "POLICY_DENY",
    "APPROVAL_REQUIRES_HUMAN": "APPROVAL_REQUIRED",
    "DOMAIN_NOT_WRITABLE": "PERMISSION_DENIED",
    "IMMUTABLE_FIELD": "BAD_INPUT",
    "IDEMPOTENCY_MISMATCH": "BAD_INPUT",
    "INVALID_INPUT": "BAD_INPUT",
    "FORBIDDEN": "PERMISSION_DENIED",
    "UNKNOWN_PROFILE": "NOT_FOUND",
    "CROSS_TENANT": "PERMISSION_DENIED",
}


class MemoryError(Exception):
    def __init__(self, reason: MemoryErrorReason, message: str, hint: str | None = None) -> None:
        super().__init__(message)
        self.reason: MemoryErrorReason = reason
        self.code = ERROR_CODE[reason]
        self.message = message
        self.hint = hint

    def __repr__(self) -> str:
        return f"MemoryError({self.reason}: {self.message})"


def is_memory_error(e: BaseException, reason: MemoryErrorReason | None = None) -> bool:
    return isinstance(e, MemoryError) and (reason is None or e.reason == reason)
