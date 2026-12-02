"""Semgrep-compatible SAST adapter for the `sast` check.

When `semgrep` is available (PATH, or `MSN_SEMGREP_BIN`; `MSN_SEMGREP=off` disables) the changed source files are
written to a temp dir and scanned with:
  * the built-in rule set exported as Semgrep `pattern-regex` rules (JSON config — Semgrep reads JSON as YAML), so
    Semgrep and the fallback agree on the baseline, and
  * any extra configs in `MSN_SEMGREP_CONFIG` (comma-separated: local rule files / registry ids such as `p/ci` when the
    sandbox has egress).
Results are normalised to `Finding`s (`semgrep.<check_id>`) on ADDED lines only and merged with the built-in regex
findings. Without Semgrep — or when it fails — the built-in rules alone produce the check and the limitation says so.
The diff stays data: files are written, never executed; Semgrep only parses them.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

from . import analyzers
from .types import DiffFile, Finding, SecurityCheck, Severity

Runner = Callable[[list[str], int], tuple[int, str, str]]
_SEV: dict[str, Severity] = {"ERROR": "high", "WARNING": "medium", "INFO": "low", "CRITICAL": "critical",
                             "HIGH": "high", "MEDIUM": "medium", "LOW": "low"}


def _run(argv: list[str], timeout: int) -> tuple[int, str, str]:
    p = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
                       check=False, shell=False)
    return p.returncode, p.stdout, p.stderr


def builtin_rules_config() -> dict[str, object]:
    """The built-in SAST rules as a Semgrep config (`pattern-regex`, language `generic` scoped by path globs)."""
    rules = []
    for r in analyzers.SAST_RULES:
        exts = sorted({e for e, lang in analyzers._EXT_LANG.items() if lang in r.langs})  # noqa: SLF001 - same package
        sev = {"critical": "ERROR", "high": "ERROR", "medium": "WARNING"}.get(r.severity, "INFO")
        rules.append({"id": r.id.replace(".", "-"), "message": f"{r.title}: {r.rationale}", "severity": sev,
                      "languages": ["generic"], "pattern-regex": r.pattern.pattern,
                      "paths": {"include": [f"*{e}" for e in exts]},
                      "metadata": {"msn_rule": r.id, "msn_severity": r.severity}})
    return {"rules": rules}


@dataclass
class SemgrepScanner:
    exe: str
    configs: tuple[str, ...] = ()
    run: Runner = _run
    timeout_s: int = 180
    version: str = ""

    @classmethod
    def detect(cls, which: Callable[[str], str | None] = shutil.which, *, run: Runner = _run) -> SemgrepScanner | None:
        if os.environ.get("MSN_SEMGREP", "").strip().lower() in ("0", "off", "false", "no"):
            return None
        exe = os.environ.get("MSN_SEMGREP_BIN", "").strip() or which("semgrep")
        if not exe:
            return None
        extra = tuple(c.strip() for c in os.environ.get("MSN_SEMGREP_CONFIG", "").split(",") if c.strip())
        return cls(exe, extra, run)


@dataclass
class SemgrepOutcome:
    findings: list[Finding] = field(default_factory=list)
    ran: bool = False
    limitations: list[str] = field(default_factory=list)
    version: str = ""


def _safe_rel(path: str) -> PurePosixPath | None:
    p = PurePosixPath(path.replace("\\", "/"))
    if p.is_absolute() or not p.parts or any(part in ("..", "") or ":" in part for part in p.parts):
        return None
    return p


def parse_semgrep(out: str) -> list[tuple[str, int, str, Severity, str]]:
    """(path, line, check_id, severity, message) from `semgrep --json`."""
    data = json.loads(out or "null") or {}
    rows: list[tuple[str, int, str, Severity, str]] = []
    for r in data.get("results") or []:
        extra = r.get("extra") or {}
        meta = extra.get("metadata") or {}
        sev = str(meta.get("msn_severity") or extra.get("severity") or "WARNING").upper()
        rows.append((str(r.get("path", "")), int((r.get("start") or {}).get("line") or 0), str(r.get("check_id", "")),
                     _SEV.get(sev, "medium"), str(extra.get("message", ""))[:300]))
    return rows


def scan(scanner: SemgrepScanner, files: list[DiffFile]) -> SemgrepOutcome:
    """Run Semgrep over the new side of the changed source files. Partial files (modified) contain only the hunks'
    new-side lines at their real line numbers (other lines blank), so findings keep the right line numbers."""
    res = SemgrepOutcome()
    src = [f for f in files if not f.binary and f.status != "deleted" and analyzers.lang_of(f.path)]
    if not src:
        return res
    with tempfile.TemporaryDirectory(prefix="msn-semgrep-") as tmp:
        written: dict[str, DiffFile] = {}
        for f in src:
            rel = _safe_rel(f.path)
            if rel is None:
                res.limitations.append(f"{f.path}: unsafe path, not scanned by semgrep")
                continue
            lines: dict[int, str] = {n: t for n, t, _ in f.new_side()}
            text = "\n".join(lines.get(i, "") for i in range(1, (max(lines) if lines else 0) + 1)) + "\n"
            dest = Path(tmp, *rel.parts)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(text, encoding="utf-8")
            written[rel.as_posix()] = f
        cfg = Path(tmp) / ".msn-semgrep-rules.json"
        cfg.write_text(json.dumps(builtin_rules_config()), encoding="utf-8")
        argv = [scanner.exe, "scan", "--json", "--quiet", "--metrics=off", "--disable-version-check", "--config", str(cfg)]
        for c in scanner.configs:
            argv += ["--config", c]
        argv.append(tmp)
        try:
            code, out, err = scanner.run(argv, scanner.timeout_s)
            rows = parse_semgrep(out)
        except subprocess.TimeoutExpired:
            res.limitations.append(f"semgrep timed out after {scanner.timeout_s}s; built-in rules used")
            return res
        except Exception as exc:  # noqa: BLE001 - optional engine: failure falls back to the built-in rules
            res.limitations.append(f"semgrep failed ({type(exc).__name__}: {str(exc)[:160]}); built-in rules used")
            return res
        if code not in (0, 1):  # 1 = findings with --error; anything else is a semgrep error
            res.limitations.append(f"semgrep exited {code} ({err.strip()[:160]}); built-in rules used")
            return res
        res.ran = True
        for path, line, check_id, sev, msg in rows:
            rel = path.replace("\\", "/").removeprefix(Path(tmp).as_posix()).lstrip("/").removeprefix("./")
            f = written.get(rel)
            if f is None or line not in {n for n, _ in f.added()}:
                continue  # only report what the change adds
            builtin = _BUILTIN_IDS().get(check_id.rsplit(".", 1)[-1])
            rid = builtin or f"semgrep.{check_id}"[:120]  # built-in rule matched by semgrep keeps its own id
            res.findings.append(Finding(source="security", rule_id=rid, severity=sev, category="security",
                                        file=f.path, line=line, title=(msg.split(":", 1)[0] or rid)[:300],
                                        rationale=msg or f"semgrep rule {check_id}"))
    return res


def _BUILTIN_IDS() -> dict[str, str]:  # noqa: N802 - constant-like accessor (rules are module data)
    return {r.id.replace(".", "-"): r.id for r in analyzers.SAST_RULES}


def run_sast_checked(files: list[DiffFile], scanner: SemgrepScanner | None) -> SecurityCheck:
    """The `sast` check: built-in rules, plus Semgrep when available (merged, deduplicated by file/line/rule)."""
    base = analyzers.run_sast(files)
    if scanner is None:
        if not base.examined:
            return base
        return base.model_copy(update={"limitations": (*base.limitations, "semgrep not available: built-in regex rules only")})
    sg = scan(scanner, files)
    if not sg.ran:
        return base.model_copy(update={"limitations": (*base.limitations, *sg.limitations)})
    seen = {(f.file, f.line, f.rule_id) for f in base.findings}
    merged = list(base.findings)
    for f in sg.findings:
        if (f.file, f.line, f.rule_id) not in seen:
            seen.add((f.file, f.line, f.rule_id))
            merged.append(f)
    blocking = [x for x in merged if x.severity in ("critical", "high")]
    return SecurityCheck(method="sast", result="failed" if blocking else "passed", examined=base.examined, total=base.total,
                         findings=tuple(merged), rule_set_version=f"{analyzers.SAST_VERSION}+semgrep",
                         summary=f"semgrep + {len(analyzers.SAST_RULES)} built-in rules over {base.examined} source file(s); "
                                 f"{len(blocking)} critical/high, {len(merged) - len(blocking)} other",
                         limitations=(*sg.limitations, "modified files are scanned from their changed hunks only"))


__all__ = ["SemgrepScanner", "builtin_rules_config", "parse_semgrep", "run_sast_checked", "scan"]
