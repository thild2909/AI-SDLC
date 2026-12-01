"""Deliver: render a ContextPackage into {system, prefix, messages} adapted to the adapter's instruction delivery
capability (docs/03 §7.2):

- per_turn          → static prefix in the system prompt, re-sent (and cached) every turn
- session_snapshot  → same, but snapshotted at session start: a new static_prefix_digest needs a new session
- startup_additive  → static prefix appended to the adapter's own built-in system prompt at startup
- first_user_prefix → no system channel: the static prefix becomes the cacheable prefix of the first user message
"""
from __future__ import annotations

from .budget import ContextError
from .trust import TRUST_PREAMBLE, data_preface
from .types import ContextPackage, InstructionDelivery, RenderedPrompt

SECTION_TITLES: dict[str, str] = {
    "policy": "Platform policy", "role": "Role instructions", "project": "Project baseline",
    "skills": "Available skills (entry summaries; references load when routed)", "rules": "Directory rules",
    "references": "Skill references", "code": "Code", "graph": "Knowledge graph facts", "memory": "Relevant memory",
    "tools": "Recent tool results", "task": "Task contract",
}


def render(pkg: ContextPackage) -> RenderedPrompt:
    if pkg.instruction_delivery == InstructionDelivery.NOT_DELIVERED:
        raise ContextError("POLICY_DENY", "adapter cannot deliver instructions")
    static_parts = [TRUST_PREAMBLE]
    dynamic_parts: list[str] = []
    has_data = False
    for s in pkg.slots:
        if not s.items:
            continue
        has_data = has_data or any(i.framing == "data" for i in s.items)
        section = f"## {SECTION_TITLES.get(s.slot, s.slot)}\n\n" + "\n\n".join(i.text for i in s.items)
        (static_parts if s.static else dynamic_parts).append(section)
    if has_data:
        dynamic_parts.insert(0, data_preface(pkg.nonce))
    static_text = "\n\n".join(static_parts)
    dynamic_text = "\n\n".join(dynamic_parts)
    d = pkg.instruction_delivery
    dg = pkg.static_prefix_digest
    if d == InstructionDelivery.PER_TURN:
        return RenderedPrompt(system=static_text, prefix="", messages=[{"role": "user", "content": dynamic_text}],
                              cache_breakpoint="system", session_snapshot=False, additive=False, delivery=d, static_prefix_digest=dg)
    if d == InstructionDelivery.SESSION_SNAPSHOT:
        return RenderedPrompt(system=static_text, prefix="", messages=[{"role": "user", "content": dynamic_text}],
                              cache_breakpoint="system", session_snapshot=True, additive=False, delivery=d, static_prefix_digest=dg)
    if d == InstructionDelivery.STARTUP_ADDITIVE:
        return RenderedPrompt(
            system=f"# Additional platform instructions (appended to the agent's built-in system prompt)\n\n{static_text}",
            prefix="", messages=[{"role": "user", "content": dynamic_text}], cache_breakpoint="system",
            session_snapshot=True, additive=True, delivery=d, static_prefix_digest=dg)
    prefix = f"<platform-context>\n{static_text}\n</platform-context>"
    return RenderedPrompt(system="", prefix=prefix, messages=[{"role": "user", "content": f"{prefix}\n\n{dynamic_text}"}],
                          cache_breakpoint="prefix", session_snapshot=False, additive=False, delivery=d, static_prefix_digest=dg)
