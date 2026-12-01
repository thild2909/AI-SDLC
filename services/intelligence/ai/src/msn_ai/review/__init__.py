"""Code Review Agent (docs/modules/reviews.md): deterministic analyzers (guard ParseDiff/ScanSecrets, rules, SCA, SAST,
docs checks) + one LLM pass with the diff framed as untrusted data; review feedback captured in the Memory Engine."""
from .agent import CodeReviewAgent, build_messages, reviewer_system_prompt
from .diff import GrpcGuard, LocalGuard, ResilientGuard, parse_unified_diff
from .feedback import FindingFeedback, capture_review_feedback
from .sca import Advisory, AffectedRange, affected, extract_dependencies, load_advisories, run_sca
from .types import Finding, ReviewInput, ReviewReport, SecurityCheck

__all__ = [
    "Advisory", "AffectedRange", "CodeReviewAgent", "Finding", "FindingFeedback", "GrpcGuard", "LocalGuard", "ResilientGuard", "ReviewInput",
    "ReviewReport", "SecurityCheck", "affected", "build_messages", "capture_review_feedback", "extract_dependencies", "load_advisories",
    "parse_unified_diff", "reviewer_system_prompt", "run_sca",
]
