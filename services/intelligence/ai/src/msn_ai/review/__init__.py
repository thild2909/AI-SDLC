"""Code Review Agent (docs/modules/reviews.md): deterministic analyzers (guard ParseDiff/ScanSecrets, rules, SCA, SAST,
docs checks, IaC scan) + one LLM pass with the diff framed as untrusted data; review feedback captured in the Memory Engine."""
from .adr_conformance import check_adr_conformance, extract_imports, run_adr_conformance
from .agent import CodeReviewAgent, build_messages, reviewer_system_prompt
from .diff import GrpcGuard, LocalGuard, ResilientGuard, parse_unified_diff
from .feedback import FindingFeedback, capture_review_feedback
from .iac import ExternalScanners, iac_kind, is_iac_path, run_iac_scan
from .org_policy import (
    AdrRecord,
    InMemoryPolicySource,
    PgPolicySource,
    PolicyItem,
    PolicySource,
    apply_policies,
    derive_adr_constraints,
)
from .sca import (
    Advisory,
    AffectedRange,
    affected,
    check_org_policy,
    collect_dependencies,
    extract_dependencies,
    load_advisories,
    run_sca,
)
from .types import Finding, ReviewInput, ReviewReport, SecurityCheck

__all__ = [
    "AdrRecord",
    "Advisory",
    "AffectedRange",
    "CodeReviewAgent",
    "ExternalScanners",
    "Finding",
    "FindingFeedback",
    "GrpcGuard",
    "InMemoryPolicySource",
    "LocalGuard",
    "PgPolicySource",
    "PolicyItem",
    "PolicySource",
    "ResilientGuard",
    "ReviewInput",
    "ReviewReport",
    "SecurityCheck",
    "affected",
    "apply_policies",
    "build_messages",
    "capture_review_feedback",
    "check_adr_conformance",
    "check_org_policy",
    "collect_dependencies",
    "derive_adr_constraints",
    "extract_dependencies",
    "extract_imports",
    "iac_kind",
    "is_iac_path",
    "load_advisories",
    "parse_unified_diff",
    "reviewer_system_prompt",
    "run_adr_conformance",
    "run_iac_scan",
    "run_sca",
]
