"""Language detection by extension, then shebang."""
from __future__ import annotations

import re
from typing import Final, Literal

Language = Literal["typescript", "tsx", "javascript", "python", "php", "go", "java", "kotlin", "ruby", "rust", "csharp",
                   "c", "cpp", "shell", "sql", "json", "yaml", "toml", "markdown", "html", "css", "other"]

#: Languages with a tree-sitter symbol/import/route parser.
PARSED_LANGUAGES: Final[frozenset[str]] = frozenset({"typescript", "tsx", "javascript", "python", "php", "go", "java"})
#: Languages whose files carry prose (docs) for the RAG index.
DOC_LANGUAGES: Final[frozenset[str]] = frozenset({"markdown"})

_BY_EXT: Final[dict[str, Language]] = {
    "ts": "typescript", "mts": "typescript", "cts": "typescript", "tsx": "tsx",
    "js": "javascript", "jsx": "javascript", "mjs": "javascript", "cjs": "javascript",
    "py": "python", "pyi": "python", "php": "php", "go": "go", "java": "java", "kt": "kotlin", "kts": "kotlin",
    "rb": "ruby", "rs": "rust", "cs": "csharp", "c": "c", "h": "c", "cc": "cpp", "cpp": "cpp", "hpp": "cpp",
    "cxx": "cpp", "sh": "shell", "bash": "shell", "zsh": "shell", "sql": "sql", "json": "json", "yml": "yaml",
    "yaml": "yaml", "toml": "toml", "md": "markdown", "mdx": "markdown", "html": "html", "htm": "html", "css": "css",
    "scss": "css", "less": "css",
}


def detect_language(path: str, head: str = "") -> Language:
    base = path.rsplit("/", 1)[-1]
    if base.endswith(".blade.php"):
        return "html"
    if "." in base[1:]:
        lang = _BY_EXT.get(base.rsplit(".", 1)[1].lower())
        if lang:
            return lang
    if head.startswith("#!"):
        line = head.split("\n", 1)[0]
        if re.search(r"\b(node|deno|bun)\b", line):
            return "javascript"
        if re.search(r"\bpython[\d.]*\b", line):
            return "python"
        if re.search(r"\bphp\b", line):
            return "php"
        if re.search(r"\b(ba|z)?sh\b", line):
            return "shell"
    return "other"
