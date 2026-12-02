"""Static check of README / CONTRIBUTING: every referenced make target, `python -m` module, python script, file
path and the stated Python version must match the repository. usage: check_references.py ROOT DOC..."""
from __future__ import annotations

import re
import sys
import tomllib
from pathlib import Path

root = Path(sys.argv[1])
docs = sys.argv[2:]
EXTERNAL_MODULES = {"pytest", "mypy", "pip", "venv", "http.server", "json.tool"}
RUNTIME_PREFIXES = ("var/",)  # created by the setup itself

makefile = (root / "Makefile").read_text(encoding="utf-8") if (root / "Makefile").is_file() else ""
targets = set(re.findall(r"^([A-Za-z0-9_.-]+)\s*:(?!=)", makefile, flags=re.M))
req = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]["requires-python"]
min_minor = int(re.search(r">=\s*3\.(\d+)", req).group(1))  # type: ignore[union-attr]

problems: list[str] = []
for doc in docs:
    text = (root / doc).read_text(encoding="utf-8")
    for t in re.findall(r"\bmake\s+([a-z][\w-]*)", text):
        if t not in targets:
            problems.append(f"{doc}: `make {t}` - no such Makefile target (have: {', '.join(sorted(targets))})")
    for mod in re.findall(r"\bpython3?\s+-m\s+([\w.]+)", text):
        if mod in EXTERNAL_MODULES:
            continue
        rel = Path(*mod.split("."))
        if not ((root / rel).with_suffix(".py").is_file() or (root / rel / "__init__.py").is_file()):
            problems.append(f"{doc}: `python -m {mod}` - no such module")
    for script in re.findall(r"\bpython3?\s+([\w./-]+\.py)\b", text):
        if not (root / script).is_file():
            problems.append(f"{doc}: `python {script}` - no such file")
    for script in re.findall(r"\b(?:bash|sh)\s+([\w./-]+\.sh)\b", text):
        if not (root / script).is_file():
            problems.append(f"{doc}: `{script}` - no such script")
    for req_file in re.findall(r"\s-r\s+([\w./-]+)", text):
        if not (root / req_file).is_file():
            problems.append(f"{doc}: -r {req_file} - no such file")
    for dotfile in re.findall(r"(?<![\w/])(\.env\.[A-Za-z]+)\b", text):
        if not (root / dotfile).is_file():
            problems.append(f"{doc}: {dotfile} - no such file")
    for path in re.findall(r"(?<![\w/.:@-])((?:[A-Za-z_][\w-]*/)+[\w.-]*[\w])", text):
        if "*" in path or "NNNN" in path or path.startswith(RUNTIME_PREFIXES):
            continue
        if not (root / path).exists():
            problems.append(f"{doc}: path {path} does not exist")
    for minor in re.findall(r"\bPython\s+(?:>=\s*)?3\.(\d+)", text, flags=re.I):
        if int(minor) < min_minor:
            problems.append(f"{doc}: mentions Python 3.{minor} but pyproject requires {req}")
for p in problems:
    print(p)
sys.exit(1 if problems else 0)
