"""Memory admission (docs/07 §6 Capture/Classification, §12; docs/03 §10.3): secret scan, PII scan (reject or redact
per classification), multi-tenant run refusal, evidence requirement, instruction-like detection, trust clamping."""
from __future__ import annotations

import json
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from msn_ai.core.vocabulary import AgentRole, Trust

from ..errors import MemoryError
from ..types import Classification, MemoryActor, MemoryDomain, MemoryForm
from .injection import detect_instruction_like
from .scanners import DEFAULT_SCANNER, FindingCategory, Scanner, redact, redact_deep, scan_deep

SecretAction = Literal["reject", "redact"]
PiiAction = Literal["reject", "redact", "allow"]


@dataclass(frozen=True)
class AdmissionPolicy:
    secret: dict[Classification, SecretAction]
    pii: dict[Classification, PiiAction]
    evidence_required_domains: frozenset[MemoryDomain]
    evidence_required_forms: frozenset[MemoryForm]


DEFAULT_ADMISSION_POLICY = AdmissionPolicy(
    # Secrets are never stored verbatim: rejected for low classifications, redacted otherwise.
    secret={Classification.PUBLIC: "reject", Classification.INTERNAL: "reject",
            Classification.CONFIDENTIAL: "redact", Classification.RESTRICTED: "redact"},
    # PII: public memory must not contain PII; restricted memory may keep it (handled under restricted controls).
    pii={Classification.PUBLIC: "reject", Classification.INTERNAL: "redact",
         Classification.CONFIDENTIAL: "redact", Classification.RESTRICTED: "allow"},
    evidence_required_domains=frozenset({MemoryDomain.FAILURE, MemoryDomain.LEARNING}),
    evidence_required_forms=frozenset({MemoryForm.EPISODIC}),
)


@dataclass
class Admitted:
    text: str
    content: Any
    sensitivity: list[str]
    flags: list[str]
    findings: list[tuple[str, str, str]] = field(default_factory=list)  # (category, type, path)


def admit_content(text: str, content: Any, classification: Classification, declared: Sequence[str] | None = None, *,
                  policy: AdmissionPolicy = DEFAULT_ADMISSION_POLICY, scanner: Scanner = DEFAULT_SCANNER) -> Admitted:
    """Scan text + content; reject or redact per classification."""
    text_findings = [(f, "$text") for f in scanner.scan_text(text)]
    content_findings = [(f, f.path) for f in scan_deep(content, "$content", scanner)]
    all_f: list[tuple[str, str, str]] = [(str(f.category), f.type, p) for f, p in text_findings]
    all_f += [(str(f.category), f.type, p) for f, p in content_findings]
    has_secret = any(c == "secret" for c, _, _ in all_f)
    has_pii = any(c == "pii" for c, _, _ in all_f)
    secret_action = policy.secret[classification]
    pii_action = policy.pii[classification]

    def types(cat: str) -> str:
        return ", ".join(sorted({t for c, t, _ in all_f if c == cat}))

    if has_secret and secret_action == "reject":
        raise MemoryError("SECRET_DETECTED",
                          f"Memory rejected: secret material detected ({types('secret')}) for classification "
                          f"'{classification.value}'",
                          "Remove the secret, or store a reference to the secret manager instead.")
    if has_pii and pii_action == "reject":
        raise MemoryError("PII_DETECTED",
                          f"Memory rejected: PII detected ({types('pii')}) for classification '{classification.value}'")
    redact_cats: set[FindingCategory] = set()
    if has_secret:
        redact_cats.add("secret")  # reaching here means action = redact
    if has_pii and pii_action == "redact":
        redact_cats.add("pii")
    flags: list[str] = []
    out_text, out_content = text, content
    if redact_cats:
        tf = [f for f, _ in text_findings if f.category in redact_cats]
        out_text = redact(text, tf) if tf else text
        out_content = redact_deep(content, redact_cats, scanner)
        flags.extend(f"redacted_{c}" for c in sorted(redact_cats))
    sens = set(declared or [])
    if has_secret:
        sens.add("secret")
    if has_pii:
        sens.add("pii")
    return Admitted(text=out_text, content=out_content, sensitivity=sorted(sens), flags=flags, findings=all_f)


def assert_single_tenant_run(actor: MemoryActor, run_tenants: Sequence[str] | None) -> None:
    """Refuse memories from runs that touched more than one tenant (docs/07 §6, §12)."""
    if not run_tenants:
        return
    tenants = set(run_tenants)
    if len(tenants) > 1 or actor.tenant_id not in tenants:
        raise MemoryError("MULTI_TENANT_RUN",
                          f"Memory refused: run {actor.agent_run_id or '?'} touched {len(tenants)} tenant(s) "
                          f"[{', '.join(sorted(tenants))}]")


def assert_evidence(form: MemoryForm, domain: MemoryDomain, evidence_count: int,
                    policy: AdmissionPolicy = DEFAULT_ADMISSION_POLICY) -> None:
    if evidence_count > 0:
        return
    if form in policy.evidence_required_forms or domain in policy.evidence_required_domains:
        raise MemoryError("EVIDENCE_REQUIRED",
                          f"Memory of form '{form.value}' / domain '{domain.value}' requires at least one evidence "
                          "reference")


def is_agent_actor(a: MemoryActor) -> bool:
    return a.agent_run_id is not None or a.principal.startswith("agent:")


def is_system_principal(a: MemoryActor) -> bool:
    return a.principal.startswith("system:") and a.agent_run_id is None


def is_human_principal(a: MemoryActor) -> bool:
    return not is_agent_actor(a) and not is_system_principal(a)


def resolve_trust(actor: MemoryActor, requested: Trust | None, rule_extracted: bool, instruction_like: bool) -> Trust:
    """Agents may only claim internal/untrusted. `system` is reserved for registered rule extractors and system
    principals; `approved` trust is earned through the lifecycle, never claimed. Instruction-like → untrusted."""
    if instruction_like:
        return Trust.UNTRUSTED
    req = requested or (Trust.SYSTEM if rule_extracted else Trust.INTERNAL)
    if req == Trust.UNTRUSTED:
        return Trust.UNTRUSTED
    if req == Trust.SYSTEM and (rule_extracted or is_system_principal(actor)):
        return Trust.SYSTEM
    return Trust.INTERNAL


def instruction_flags(text: str, content: Any) -> list[str]:
    s = content if isinstance(content, str) else json.dumps(content if content is not None else "", default=str)
    return list(dict.fromkeys([*detect_instruction_like(text), *detect_instruction_like(s)]))


#: Fallback when no profile declares writable domains — docs/07 §7.2 column "Ghi được" (profiles take precedence).
DEFAULT_ROLE_WRITE_DOMAINS: dict[AgentRole, tuple[MemoryDomain, ...]] = {
    AgentRole.PRODUCT: (MemoryDomain.PROJECT, MemoryDomain.GLOSSARY, MemoryDomain.PREFERENCE),
    AgentRole.BA: (MemoryDomain.PROJECT, MemoryDomain.GLOSSARY),
    AgentRole.ARCHITECT: (MemoryDomain.DECISION, MemoryDomain.ARCHITECTURE, MemoryDomain.NEGATIVE),
    AgentRole.DEVELOPER: (MemoryDomain.FAILURE, MemoryDomain.TASK, MemoryDomain.LEARNING, MemoryDomain.NEGATIVE),
    AgentRole.QA: (MemoryDomain.VERIFICATION, MemoryDomain.FAILURE),
    AgentRole.SECURITY: (MemoryDomain.SECURITY, MemoryDomain.FAILURE),
    AgentRole.DEVOPS: (MemoryDomain.ENVIRONMENT, MemoryDomain.TASK, MemoryDomain.FAILURE),
    AgentRole.REVIEWER: (MemoryDomain.VERIFICATION,),
    AgentRole.VERIFIER: (MemoryDomain.VERIFICATION,),
    AgentRole.DOCS: (MemoryDomain.GLOSSARY, MemoryDomain.PROJECT),
    AgentRole.RELEASE: (MemoryDomain.ENVIRONMENT, MemoryDomain.TASK),
    AgentRole.ORCHESTRATOR: (MemoryDomain.TASK, MemoryDomain.LEARNING, MemoryDomain.STRATEGIC),
    AgentRole.PLANNER: (MemoryDomain.TASK,),
    AgentRole.DESIGNER: (MemoryDomain.DECISION, MemoryDomain.ARCHITECTURE, MemoryDomain.NEGATIVE),
    AgentRole.DATABASE: (MemoryDomain.DECISION, MemoryDomain.ARCHITECTURE, MemoryDomain.NEGATIVE),
    AgentRole.FRONTEND: (MemoryDomain.FAILURE, MemoryDomain.TASK, MemoryDomain.LEARNING, MemoryDomain.NEGATIVE),
    AgentRole.BACKEND: (MemoryDomain.FAILURE, MemoryDomain.TASK, MemoryDomain.LEARNING, MemoryDomain.NEGATIVE),
    AgentRole.MONITORING: (MemoryDomain.ENVIRONMENT, MemoryDomain.FAILURE),
    AgentRole.AI_ENGINEER: (MemoryDomain.FAILURE, MemoryDomain.TASK, MemoryDomain.LEARNING, MemoryDomain.NEGATIVE),
    AgentRole.INTEGRATION: (MemoryDomain.FAILURE, MemoryDomain.TASK, MemoryDomain.ENVIRONMENT, MemoryDomain.NEGATIVE),
    AgentRole.COMPLIANCE: (MemoryDomain.SECURITY, MemoryDomain.DECISION),
    AgentRole.TEST_PLANNER: (MemoryDomain.VERIFICATION, MemoryDomain.FAILURE),
    AgentRole.ESTIMATOR: (MemoryDomain.TASK, MemoryDomain.LEARNING),
    AgentRole.SUPERVISOR: (MemoryDomain.VERIFICATION, MemoryDomain.FAILURE, MemoryDomain.DECISION),
}
