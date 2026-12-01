"""Deterministic analyzers of the Code Review Agent (pure; same input ⇒ same findings). They only pattern-match the
diff (untrusted data) — nothing in it is ever interpreted or executed.

  secret_scan  Rust guard ScanSecrets over every added line (fallback: the same Python rule set)
  sast         rule-based patterns per language on added lines (the guard has no SAST analyzer; see README)
  docs_links   Markdown links added by the change: empty targets, links to files this change deletes
  api_docs_sync  public API surface changed ⇒ README / docs / changelog must change in the same change
  rules        debug leftovers, TODO/FIXME in changed lines, large files, changed source without tests
"""
from __future__ import annotations

import re
from dataclasses import dataclass

from .diff import GuardPort
from .types import DiffFile, Finding, SecurityCheck, Severity

RULES_VERSION = "msn-review-rules@1.0.0"
SAST_VERSION = "msn-sast@1.0.0"
DOCS_VERSION = "msn-docs@1.0.0"

_EXT_LANG = {
    ".ts": "js", ".tsx": "js", ".js": "js", ".jsx": "js", ".mjs": "js", ".cjs": "js",
    ".py": "py", ".go": "go", ".rs": "rs", ".java": "java", ".kt": "java", ".rb": "rb", ".php": "php", ".cs": "cs",
}
DOC_RE = re.compile(r"(^|/)(README[^/]*|CHANGELOG[^/]*|docs?/.+|[^/]+\.(md|mdx|rst|adoc))$", re.IGNORECASE)
TEST_RE = re.compile(r"(^|/)(tests?|__tests__|spec|e2e)/|(_test\.(go|py|rs)$)|(\.(test|spec)\.[cm]?[jt]sx?$)|(^|/)test_[^/]+\.py$|(^|/)conftest\.py$", re.IGNORECASE)


def lang_of(path: str) -> str | None:
    m = re.search(r"\.[A-Za-z0-9]+$", path)
    return _EXT_LANG.get(m.group(0).lower()) if m else None


def is_test(path: str) -> bool:
    return bool(TEST_RE.search(path))


def is_doc(path: str) -> bool:
    return bool(DOC_RE.search(path))


def is_source(path: str) -> bool:
    return lang_of(path) is not None and not is_test(path) and not is_doc(path)


def _comment(line: str, lang: str | None) -> bool:
    s = line.strip()
    return s.startswith(("#",)) if lang in ("py", "rb") else s.startswith(("//", "/*", "*"))


def remove_line_patch(path: str, line_no: int, text: str) -> str:
    """Suggested patch (against the new side) that removes one line."""
    return f"--- a/{path}\n+++ b/{path}\n@@ -{line_no},1 +{line_no},0 @@\n-{text}\n"


# ================================================================== secret scan (guard)
def run_secret_scan(files: list[DiffFile], guard: GuardPort) -> SecurityCheck:
    findings: list[Finding] = []
    examined = 0
    for f in files:
        added = f.added()
        if f.binary or not added:
            continue
        examined += 1
        text = "\n".join(t for _, t in added)
        offsets: list[int] = []
        pos = 0
        for _, t in added:
            offsets.append(pos); pos += len(t) + 1
        for hit in guard.scan_secrets(text):
            idx = max(i for i, o in enumerate(offsets) if o <= hit.start)
            line_no = added[idx][0]
            findings.append(Finding(
                source="security", rule_id=f"secret.{hit.kind}", severity="critical", category="security", file=f.path, line=line_no,
                title=f"Possible secret ({hit.kind}) added", rationale=(
                    "A credential-like value is added in this change. Secrets in source control are exposed to everyone with read "
                    "access and in history forever: remove it, rotate the credential, and load it from the secret store at runtime."),
            ))
    return SecurityCheck(method="secret_scan", result="failed" if findings else "passed", examined=max(examined, 1 if files else 0), total=len(files),
                         findings=tuple(findings), rule_set_version="guard.scan_secrets",
                         summary=f"{examined} file(s) with added lines scanned; {len(findings)} secret(s) found")


# ================================================================== SAST
@dataclass(frozen=True)
class SastRule:
    id: str
    langs: frozenset[str]
    pattern: re.Pattern[str]
    severity: Severity
    title: str
    rationale: str


def _r(rid: str, langs: str, pat: str, sev: Severity, title: str, why: str, flags: int = 0) -> SastRule:
    return SastRule(rid, frozenset(langs.split(",")), re.compile(pat, flags), sev, title, why)


SAST_RULES: tuple[SastRule, ...] = (
    _r("sast.eval", "js,py,rb,php", r"(?<![\w.])eval\s*\(", "high", "Dynamic code evaluation", "eval() executes attacker-influenced strings as code (code injection, CWE-95)."),
    _r("sast.new_function", "js", r"\bnew\s+Function\s*\(", "high", "new Function()", "Constructing functions from strings is equivalent to eval (CWE-95)."),
    _r("sast.py_exec", "py", r"(?<![\w.])exec\s*\(", "high", "exec() of dynamic code", "exec() runs arbitrary code (CWE-95)."),
    _r("sast.shell_true", "py", r"subprocess\.\w+\([^)]*shell\s*=\s*True", "high", "subprocess with shell=True", "Shell interpretation of arguments enables command injection (CWE-78); pass an argv list."),
    _r("sast.os_system", "py", r"\bos\.(system|popen)\s*\(", "medium", "os.system / os.popen", "Runs a shell command line; prefer subprocess with an argv list (CWE-78)."),
    _r("sast.child_process_exec", "js", r"\b(child_process\.)?exec(Sync)?\s*\(\s*(`[^`]*\$\{|[^,)]*\+)", "high", "Shell command built from data", "exec() with an interpolated command string enables command injection (CWE-78); use execFile/spawn with an argv array."),
    _r("sast.sql_concat", "js,py,go,java,rb,php,cs", r"""(?i)\b(select|insert\s+into|update|delete\s+from)\b[^;]*['"`]\s*(\+|%\s|\.format\(|\$\{)|f['"](?i:select|insert into|update|delete from)\b[^'"]*\{""", "high", "SQL built by string concatenation", "Query text built from data enables SQL injection (CWE-89); use bound parameters."),
    _r("sast.yaml_load", "py", r"\byaml\.load\s*\((?![^)]*(Safe|BaseLoader))", "high", "yaml.load without a safe loader", "yaml.load can construct arbitrary objects (CWE-502); use yaml.safe_load."),
    _r("sast.pickle", "py", r"\b(pickle|cPickle|dill)\.loads?\s*\(", "medium", "Unpickling data", "Unpickling untrusted data executes code (CWE-502)."),
    _r("sast.tls_off", "js,py,go,java,cs", r"(verify\s*=\s*False|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['\"]?0)", "high", "TLS certificate verification disabled", "Disabling certificate checks allows man-in-the-middle attacks (CWE-295)."),
    _r("sast.weak_hash", "js,py,go,java,cs,php,rb", r"(?i)\b(md5|sha1)\b\s*[(.]|createHash\(\s*['\"](md5|sha1)['\"]", "medium", "Weak hash algorithm", "MD5/SHA-1 are broken for security purposes (CWE-328); use SHA-256+ or a password hash (argon2/bcrypt)."),
    _r("sast.insecure_random", "js", r"Math\.random\s*\(\s*\)[^;]*(token|secret|password|key|nonce|salt|otp)|(token|secret|password|nonce|salt|otp)\w*\s*=\s*[^;]*Math\.random", "medium", "Math.random for a security value", "Math.random is not cryptographically secure (CWE-338); use crypto.randomBytes / crypto.getRandomValues.", re.IGNORECASE),
    _r("sast.inner_html", "js", r"(\.innerHTML\s*=|dangerouslySetInnerHTML|document\.write\s*\()", "medium", "Raw HTML injection sink", "Writing unsanitised HTML enables XSS (CWE-79); render text or sanitise."),
    _r("sast.cors_any", "js,py,go", r"(Access-Control-Allow-Origin['\"]?\s*[:,]\s*['\"]\*|allow_origins\s*=\s*\[\s*['\"]\*)", "medium", "CORS allows any origin", "A wildcard origin exposes the API to every site (CWE-942)."),
    _r("sast.jwt_none", "js,py", r"(algorithms?\s*[:=]\s*\[?\s*['\"]none['\"]|verify_signature['\"]?\s*:\s*False)", "critical", "JWT signature verification disabled", "Accepting unsigned tokens lets anyone forge identities (CWE-347)."),
    _r("sast.go_sql_sprintf", "go", r"\b(Query|Exec|QueryRow)(Context)?\s*\([^)]*fmt\.Sprintf", "high", "SQL built with fmt.Sprintf", "Formatting query text with data enables SQL injection (CWE-89); use placeholders."),
    _r("sast.rust_unsafe", "rs", r"\bunsafe\s*\{", "low", "unsafe block", "unsafe disables Rust's memory-safety guarantees; justify and minimise it."),
)


def run_sast(files: list[DiffFile]) -> SecurityCheck:
    findings: list[Finding] = []
    examined = 0
    for f in files:
        lang = lang_of(f.path)
        if f.binary or lang is None:
            continue
        examined += 1
        for line_no, text in f.added():
            if _comment(text, lang):
                continue
            for rule in SAST_RULES:
                if lang in rule.langs and rule.pattern.search(text):
                    findings.append(Finding(source="security", rule_id=rule.id, severity=rule.severity, category="security", file=f.path,
                                            line=line_no, title=rule.title, rationale=rule.rationale))
    blocking = [x for x in findings if x.severity in ("critical", "high")]
    return SecurityCheck(method="sast", result="failed" if blocking else "passed", examined=max(examined, 1 if files else 0), total=len(files),
                         findings=tuple(findings), rule_set_version=SAST_VERSION,
                         summary=f"{len(SAST_RULES)} rules over {examined} source file(s); {len(blocking)} critical/high, {len(findings) - len(blocking)} other",
                         limitations=("pattern rules on added lines only (no data-flow analysis)",) if examined else ())


# ================================================================== docs
_MD_LINK = re.compile(r"(?<!!)\[[^\]]*\]\(\s*([^)\s]*)\s*(?:\"[^\"]*\")?\)")


def _resolve(base: str, target: str) -> str:
    parts = base.split("/")[:-1]
    for seg in target.split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            if parts:
                parts.pop()
        else:
            parts.append(seg)
    return "/".join(parts)


def run_docs_links(files: list[DiffFile]) -> SecurityCheck:
    deleted = {f.old_path for f in files if f.status == "deleted" and f.old_path} | {f.old_path for f in files if f.status == "renamed" and f.old_path}
    findings: list[Finding] = []
    links = 0
    for f in files:
        if not re.search(r"\.(md|mdx)$", f.path, re.IGNORECASE) or f.status == "deleted":
            continue
        for line_no, text in f.added():
            for m in _MD_LINK.finditer(text):
                target = m.group(1)
                links += 1
                if not target:
                    findings.append(Finding(source="security", rule_id="docs.empty_link", severity="medium", category="correctness", file=f.path, line=line_no,
                                            title="Empty Markdown link", rationale="The link has no target."))
                    continue
                if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.IGNORECASE) or target.startswith("#"):
                    continue
                path = _resolve(f.path, target.split("#", 1)[0])
                if path in deleted:
                    findings.append(Finding(source="security", rule_id="docs.link_to_deleted", severity="medium", category="correctness", file=f.path, line=line_no,
                                            title=f"Link to a file this change deletes ({target})", rationale=f"{path} is deleted or renamed by this change."))
    return SecurityCheck(method="docs_links", result="failed" if findings else "passed", examined=len(files), total=len(files), findings=tuple(findings),
                         rule_set_version=DOCS_VERSION, summary=f"{links} link(s) added in Markdown; {len(findings)} broken",
                         limitations=("targets outside this change and external URLs are not fetched (offline)",) if links else ())


_PUBLIC_API = {
    "js": re.compile(r"^\s*export\s+(default\s+)?(async\s+)?(function|class|const|let|interface|type|enum|\{)"),
    "py": re.compile(r"^(async\s+def|def|class)\s+[A-Za-z]\w*"),
    "go": re.compile(r"^func\s+(\([^)]*\)\s*)?[A-Z]\w*\s*\(|^type\s+[A-Z]\w*\s"),
    "rs": re.compile(r"^\s*pub\s+(async\s+)?(fn|struct|enum|trait|mod|type)\s"),
    "java": re.compile(r"^\s*public\s+[\w<>\[\], ]+\s+\w+\s*\("),
}


def _api_change(f: DiffFile) -> list[tuple[int, str]]:
    if f.path.endswith(".proto") or re.search(r"(^|/)openapi[^/]*\.(json|ya?ml)$", f.path, re.IGNORECASE):
        return [(ln, t) for ln, t in [*f.added(), *f.removed()] if t.strip()][:1] or [(0, f.path)]
    lang = lang_of(f.path)
    if not is_source(f.path) or lang not in _PUBLIC_API:
        return []
    pat = _PUBLIC_API[lang]
    hits = [(ln, t) for ln, t in f.added() if pat.search(t)]
    hits += [(0, t) for _, t in f.removed() if pat.search(t)]
    return hits


def run_api_docs_sync(files: list[DiffFile]) -> SecurityCheck:
    api = [(f, h) for f in files for h in _api_change(f)[:1]]
    docs = [f for f in files if is_doc(f.path)]
    findings: list[Finding] = []
    if api and not docs:
        for f, (ln, text) in api[:20]:
            findings.append(Finding(source="security", rule_id="docs.api_without_docs", severity="medium", category="correctness", file=f.path, line=ln,
                                    title="Public API changed without documentation", rationale=(
                                        f"`{text.strip()[:120]}` changes the public surface, but no README / docs / changelog is updated in this change.")))
    return SecurityCheck(method="api_docs_sync", result="failed" if findings else "passed", examined=len(files), total=len(files), findings=tuple(findings),
                         rule_set_version=DOCS_VERSION,
                         summary=f"{len(api)} file(s) change a public API; {len(docs)} doc file(s) changed" + ("" if api else " (no public API change: docs not required)"))


# ================================================================== rule checks (findings only)
_DEBUG = {
    "js": re.compile(r"^\s*(console\.(log|debug|trace)\s*\(|debugger\s*;?\s*$)"),
    "py": re.compile(r"^\s*(print\s*\(|breakpoint\s*\(\s*\)|import\s+pdb|pdb\.set_trace\s*\()"),
    "go": re.compile(r"^\s*(fmt\.Print(ln|f)?\s*\(|spew\.Dump\s*\()"),
    "rs": re.compile(r"^\s*(dbg!\s*\(|println!\s*\()"),
    "java": re.compile(r"^\s*(System\.out\.print(ln)?\s*\(|e\.printStackTrace\s*\(\s*\))"),
}
_TODO = re.compile(r"\b(TODO|FIXME|XXX|HACK)\b")
LARGE_FILE_ADDED = 400


def run_rules(files: list[DiffFile]) -> list[Finding]:
    out: list[Finding] = []
    for f in files:
        lang = lang_of(f.path)
        if f.binary:
            continue
        added = f.added()
        if is_source(f.path) and lang in _DEBUG:
            for ln, text in added:
                if _DEBUG[lang].search(text) and not (lang == "go" and f.path.endswith("main.go")):
                    out.append(Finding(source="analyzer", rule_id="debug.leftover", severity="low", category="style", file=f.path, line=ln,
                                       title="Debug output left in changed code", rationale="Debug output/breakpoints in production code leak data and add noise; use the logger or remove it.",
                                       suggested_patch=remove_line_patch(f.path, ln, text)))
        for ln, text in added:
            if _TODO.search(text):
                out.append(Finding(source="analyzer", rule_id="todo.in_change", severity="info", category="style", file=f.path, line=ln,
                                   title="TODO/FIXME added", rationale="Unfinished work marker in changed lines; track it as a work item or resolve it before merge."))
        if len(added) > LARGE_FILE_ADDED:
            out.append(Finding(source="analyzer", rule_id="size.large_file", severity="medium", category="style", file=f.path, line=0,
                               title=f"Large change ({len(added)} added lines)", rationale="Very large single-file changes are hard to review well; consider splitting them."))
    src = [f for f in files if is_source(f.path) and f.status != "deleted"]
    tests = [f for f in files if is_test(f.path)]
    if src and not tests:
        out.append(Finding(source="analyzer", rule_id="test.missing", severity="medium", category="test", file=src[0].path, line=0,
                           title="Source changed without tests", rationale=f"{len(src)} source file(s) changed and no test file changed; add or update tests that prove the behaviour."))
    return out
