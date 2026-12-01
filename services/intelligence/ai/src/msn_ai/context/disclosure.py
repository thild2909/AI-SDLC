"""Progressive disclosure (router skill, docs/03 §11 M7) and directory-triggered injection (OM11).

- Skill entries (router summaries) are always loaded for the role; references load only when routed by the task text
  (keywords) or touched paths (globs).
- Directory rules / READMEs load only when the task touches a file inside their directory (root rules always).
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from msn_ai.core.vocabulary import AgentRole

from .types import DirectoryRule, SkillEntry, SkillReference, TaskSpec


def glob_to_regex(glob: str) -> re.Pattern[str]:
    out: list[str] = []
    i = 0
    while i < len(glob):
        c = glob[i]
        if c == "*":
            if i + 1 < len(glob) and glob[i + 1] == "*":
                i += 1
                if i + 1 < len(glob) and glob[i + 1] == "/":
                    i += 1
                    out.append("(?:.*/)?")
                else:
                    out.append(".*")
            else:
                out.append("[^/]*")
        elif c == "?":
            out.append("[^/]")
        else:
            out.append(re.escape(c))
        i += 1
    return re.compile("^" + "".join(out) + "$")


def norm_path(p: str) -> str:
    return re.sub(r"/+$", "", re.sub(r"^\.?/+", "", p.replace("\\", "/")))


def task_text(task: TaskSpec) -> str:
    return "\n".join([task.goal, *(a.statement for a in task.acceptance), *task.non_goals])


def _word_re(k: str) -> re.Pattern[str]:
    body = r"\s+".join(re.escape(x) for x in k.strip().split())
    return re.compile(rf"(?:^|[^\w]){body}(?=$|[^\w])", re.IGNORECASE)


@dataclass(frozen=True)
class RoutedReference:
    skill: SkillEntry
    reference: SkillReference
    reason: str


def skills_for_role(skills: list[SkillEntry], role: AgentRole) -> list[SkillEntry]:
    return sorted((s for s in skills if not s.roles or role in s.roles), key=lambda s: s.skill_id)


def route_references(skills: list[SkillEntry], text: str, touched_paths: list[str], max_refs: int) -> list[RoutedReference]:
    """Route skill references: keyword match on the task text or glob match on touched paths. Deterministic order."""
    paths = [norm_path(p) for p in touched_paths]
    out: list[RoutedReference] = []
    for skill in skills:
        for ref in sorted(skill.references, key=lambda r: r.ref):
            kw = next((k for k in ref.triggers.keywords if k.strip() and _word_re(k).search(text)), None)
            pg = None if kw else next((g for g in ref.triggers.paths
                                       if any(glob_to_regex(norm_path(g)).match(p) for p in paths)), None)
            if kw or pg:
                out.append(RoutedReference(skill, ref, f"keyword:{kw}" if kw else f"path:{pg}"))
    return out[: max(0, max_refs)]


def _depth(d: str) -> int:
    return 0 if d in ("", ".") else len(d.split("/"))


def rules_for_paths(rules: list[DirectoryRule], touched_paths: list[str]) -> list[DirectoryRule]:
    """Directory rules that apply to the touched paths, shallowest first. Root rules ('' or '.') always apply."""
    paths = [norm_path(p) for p in touched_paths]
    hit = [r for r in rules
           if (d := norm_path(r.dir)) in ("", ".") or any(p == d or p.startswith(d + "/") for p in paths)]
    return sorted(hit, key=lambda r: (_depth(norm_path(r.dir)), norm_path(r.dir), r.ref))
