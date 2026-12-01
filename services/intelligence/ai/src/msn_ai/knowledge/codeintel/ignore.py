""".gitignore semantics (comments, `!`, dir-only `/`, anchoring, `*`, `?`, `[]`, `**`), nested files, sane defaults."""
from __future__ import annotations

import re
from dataclasses import dataclass

DEFAULT_IGNORES = (
    ".git/", "node_modules/", "vendor/", "dist/", "build/", "out/", "coverage/", ".next/", ".nuxt/", "target/",
    "__pycache__/", ".venv/", "venv/", ".tox/", ".mypy_cache/", ".pytest_cache/", ".idea/", ".vscode/", ".turbo/",
    ".cache/", "*.min.js", "*.map", "*.lock.json", "*.pyc",
)


def glob_to_regex(glob: str, anchored: bool) -> re.Pattern[str]:
    out = ""
    i = 0
    while i < len(glob):
        c = glob[i]
        if c == "*":
            if i + 1 < len(glob) and glob[i + 1] == "*":
                prev_slash = i == 0 or glob[i - 1] == "/"
                next_slash = i + 2 == len(glob) or glob[i + 2] == "/"
                if prev_slash and next_slash:
                    if i + 2 >= len(glob):
                        out += ".*"
                    else:
                        out += "(?:.*/)?"
                    i += 3
                    continue
            out += "[^/]*"
        elif c == "?":
            out += "[^/]"
        elif c == "[":
            end = glob.find("]", i + 1)
            if end == -1:
                out += r"\["
            else:
                cls = glob[i + 1:end].replace("\\", "\\\\")
                if cls.startswith("!"):
                    cls = "^" + cls[1:]
                out += f"[{cls}]"
                i = end
        elif c == "\\" and i + 1 < len(glob):
            i += 1
            out += re.escape(glob[i])
        else:
            out += re.escape(c)
        i += 1
    return re.compile(f"^{'' if anchored else '(?:.*/)?'}{out}(?:/.*)?$")


@dataclass(frozen=True)
class _Rule:
    base: str
    negate: bool
    dir_only: bool
    rx: re.Pattern[str]


class IgnoreMatcher:
    def __init__(self, defaults: tuple[str, ...] = DEFAULT_IGNORES) -> None:
        self._rules: list[_Rule] = []
        self.add("", "\n".join(defaults))

    def add(self, base: str, content: str) -> None:
        for raw in content.splitlines():
            line = re.sub(r"(?<!\\)\s+$", "", raw)
            if not line or line.startswith("#"):
                continue
            negate = line.startswith("!")
            if negate:
                line = line[1:]
            if line.startswith(("\\#", "\\!")):
                line = line[1:]
            dir_only = line.endswith("/")
            line = line.rstrip("/")
            anchored = line.startswith("/") or "/" in line[:-1]
            line = line.lstrip("/")
            if line:
                self._rules.append(_Rule(base, negate, dir_only, glob_to_regex(line, anchored)))

    def ignores(self, path: str, is_dir: bool) -> bool:
        ignored = False
        for r in self._rules:
            if r.base and not (path == r.base or path.startswith(r.base + "/")):
                continue
            rel = path[len(r.base) + 1:] if r.base else path
            if not rel or not r.rx.match(rel):
                continue
            if r.dir_only and not is_dir:
                parts = rel.split("/")
                if not any(r.rx.match("/".join(parts[:k])) for k in range(1, len(parts))):
                    continue
            ignored = not r.negate
        return ignored
