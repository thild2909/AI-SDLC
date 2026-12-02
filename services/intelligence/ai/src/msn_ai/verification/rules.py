"""Deterministic rule layer (docs/06 §6.2 step 1). Pure: same input ⇒ same candidates.

Each classifier inspects exit codes, error codes and raw output (untrusted data — only pattern-matched, never
interpreted as instructions) and emits candidates with a confidence and a signal name.
"""
from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass

from .types import Candidate, FailureClass, FailureInput, RuleFacts, SourceLocation

FC = FailureClass

TOOL_CODES = frozenset({"TIMEOUT", "UPSTREAM_TRANSIENT", "UPSTREAM_BROKEN", "NOT_FOUND", "RATE_LIMITED",
                        "PLATFORM_BLOCKED", "BUSY", "NEED_LOGIN", "BAD_INPUT"})
POLICY_CODES = frozenset({"POLICY_DENY", "PERMISSION_DENIED", "APPROVAL_REQUIRED", "CONSENT_REQUIRED"})


def failure_text(i: FailureInput) -> str:
    parts = [i.message, i.stderr, i.stdout, *(t.message for t in i.failing_tests)]
    if i.gate_failure:
        parts += list(i.gate_failure.reasons)
    if i.policy_decision and i.policy_decision.reason:
        parts.append(i.policy_decision.reason)
    return "\n".join(p for p in parts if p)


# ---------------------------------------------------------------- location parsing
_LOC: list[tuple[re.Pattern[str], Callable[[re.Match[str]], SourceLocation]]] = [
    (re.compile(r"^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s*(.+)$", re.MULTILINE),
     lambda m: SourceLocation(m.group(1), m.group(5), int(m.group(2)), int(m.group(3)), m.group(4))),
    (re.compile(r"^(.+?):(\d+):(\d+)\s+-\s+error\s+(TS\d+):\s*(.+)$", re.MULTILINE),
     lambda m: SourceLocation(m.group(1), m.group(5), int(m.group(2)), int(m.group(3)), m.group(4))),
    (re.compile(r"^([^\s:]+\.(?:go|c|cc|cpp|h|rs|kt|swift)):(\d+):(\d+):\s*(?:error:\s*)?(.+)$", re.MULTILINE),
     lambda m: SourceLocation(m.group(1), m.group(4), int(m.group(2)), int(m.group(3)))),
    (re.compile(r"^(.+?\.java):(\d+):\s+error:\s*(.+)$", re.MULTILINE),
     lambda m: SourceLocation(m.group(1), m.group(3), int(m.group(2)))),
    (re.compile(r"^\s*-->\s+(.+?):(\d+):(\d+)$", re.MULTILINE),
     lambda m: SourceLocation(m.group(1), "rustc error", int(m.group(2)), int(m.group(3)))),
    (re.compile(r'File "(.+?)", line (\d+)'), lambda m: SourceLocation(m.group(1), "python error", int(m.group(2)))),
    (re.compile(r"PHP (?:Parse|Fatal) error:\s*(.+?) in (\S+\.php) on line (\d+)"),
     lambda m: SourceLocation(m.group(2), m.group(1), int(m.group(3)))),
]


def parse_locations(text: str, limit: int = 20) -> list[SourceLocation]:
    out: list[SourceLocation] = []
    seen: set[tuple[str, int | None, int | None, str | None]] = set()
    for rx, mk in _LOC:
        for m in rx.finditer(text):
            if len(out) >= limit:
                return out
            loc = mk(m)
            k = (loc.file, loc.line, loc.column, loc.code)
            if k not in seen:
                seen.add(k)
                out.append(SourceLocation(loc.file.strip(), loc.message, loc.line, loc.column, loc.code))
    return out


_I = re.IGNORECASE
RE = {
    "checks_not_run": re.compile(r"required check (\S+) (?:is not_run|has no command|declares a command that proves nothing|could not run)|no \.msn/checks\.json", _I),
    "policy_text": re.compile(r"\bPOLICY_DENY\b|denied by policy|policy (?:violation|denied)|blocked by policy", _I),
    "budget": re.compile(r"\bBUDGET_EXHAUSTED\b|budget (?:exhausted|exceeded)|token budget|(?:usd|cost|spend) "
                         r"(?:limit|budget) (?:reached|exceeded)|wall[- ]?clock (?:limit|budget) (?:reached|exceeded)|"
                         r"max(?:imum)? (?:turns|tool calls) (?:reached|exceeded)", _I),
    "spec_text": re.compile(r"acceptance criteri(?:on|a)\b.*\b(?:contradict\w*|ambiguous|untestable|not testable)|"
                            r"no test (?:maps|mapped) to AC|\bAC-[\w-]+\b.*\bcontradict", _I),
    "context_overflow": re.compile(r"context_length_exceeded|maximum context length|prompt is too long|exceeds? "
                                   r"(?:the )?context window|input is too long for (?:the )?model", _I),
    "refusal": re.compile(r"stop_reason[\"':\s]+refusal|\bcontent_filter\b|I (?:can(?:no|')t|won't|am unable to) "
                          r"(?:help|assist|comply) with", _I),
    "malformed": re.compile(r"invalid JSON in model (?:output|response)|could not parse (?:the )?model "
                            r"(?:output|response)|malformed tool[_ ]call|tool_use input (?:is )?invalid|model output "
                            r"(?:was )?truncated", _I),
    "network": re.compile(r"\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE)\b|"
                          r"getaddrinfo|socket hang up|network is unreachable|Temporary failure in name resolution|"
                          r"Could not resolve host|TLS handshake timeout|certificate has expired", _I),
    "oom": re.compile(r"JavaScript heap out of memory|\bOut of memory\b|OOMKilled|Cannot allocate memory|\bENOMEM\b|"
                      r"MemoryError|java\.lang\.OutOfMemoryError|fatal error: runtime: out of memory", _I),
    "disk": re.compile(r"\bENOSPC\b|no space left on device|disk quota exceeded", _I),
    "infra_timeout": re.compile(r"\bETIMEDOUT\b|deadline exceeded|gateway time-?out|\b504\b.*time-?out|timed out "
                                r"waiting for|connect(?:ion)? timed out|operation timed out|context deadline exceeded",
                                _I),
    "toolchain_missing": re.compile(r"command not found|is not recognized as an internal or external command|No such "
                                    r"file or directory.*\b(?:node|python3?|php|go|java|docker)\b|Cannot connect to the "
                                    r"Docker daemon|sandbox (?:not attested|unavailable)|: not found\b", _I),
    "pkg_resolve": re.compile(r"\bERESOLVE\b|unable to resolve dependency tree|Could not resolve dependencies|"
                              r"ResolutionImpossible|npm ERR! code (?:EINTEGRITY|ECONNRESET|ETARGET)|failed to fetch "
                              r"package|composer.*could not be resolved|go: .*: (?:reading|verifying) .*: "
                              r"(?:dial tcp|410 Gone)", _I),
    "registry404": re.compile(r"npm ERR! (?:code E404|404)[\s\S]*?'?((?:@[\w.-]+/)?[\w.-]+)@?([\w.^~*-]*)'? is not "
                              r"in (?:this|the npm) registry|No matching version found for ((?:@[\w.-]+/)?[\w.-]+)@"
                              r"([\w.^~-]+)|ERROR: No matching distribution found for ([\w.-]+)", _I),
    "pg_unique": re.compile(r"duplicate key value violates unique constraint \"([^\"]+)\"|SQLSTATE\[?23505|UNIQUE "
                            r"constraint failed: ([\w.]+)|Duplicate entry '.*?' for key '([^']+)'", _I),
    "pg_fk": re.compile(r"violates foreign key constraint \"([^\"]+)\"|SQLSTATE\[?23503|FOREIGN KEY constraint "
                        r"failed|Cannot add or update a child row", _I),
    "pg_not_null": re.compile(r"violates not-null constraint|null value in column \"([^\"]+)\"|SQLSTATE\[?23502|NOT "
                              r"NULL constraint failed: ([\w.]+)", _I),
    "pg_check": re.compile(r"violates check constraint \"([^\"]+)\"|SQLSTATE\[?23514|CHECK constraint failed", _I),
    "schema_drift": re.compile(r"relation \"([^\"]+)\" does not exist|column \"([^\"]+)\" (?:of relation \"[^\"]+\" )?"
                               r"does not exist|no such table: ([\w.]+)|Table '([^']+)' doesn't exist|Unknown column "
                               r"'([^']+)'|pending migrations?|migration .* (?:out of order|not applied)", _I),
    "fixture": re.compile(r"fixture ['\"]?[\w./-]+['\"]? (?:not found|missing)|no such fixture|fixture '([^']+)' not "
                          r"found|seed(?:ing|er)? (?:failed|error)|factory .* not (?:found|defined)", _I),
    "ts_error": re.compile(r"error\s+TS(\d{4})"),
    "ts_missing_export": re.compile(r"error\s+TS(?:2305|2724|2614):\s*Module ['\"]+([^'\"]+)['\"]+ has no exported "
                                    r"member ['\"]?([\w$]+)['\"]?"),
    "ts_cannot_find_module": re.compile(r"error\s+TS(?:2307|2792):\s*Cannot find module ['\"]+([^'\"]+)['\"]+"),
    "runtime_module_missing": re.compile(r"Cannot find (?:module|package) ['\"]([^'\"]+)['\"]|ERR_MODULE_NOT_FOUND"
                                         r"[^\n]*['\"]([^'\"]+)['\"]|ModuleNotFoundError: No module named ['\"]"
                                         r"([^'\"]+)['\"]|Class [\"']([\w\\]+)[\"'] not found"),
    "runtime_not_exported": re.compile(r"The requested module ['\"]([^'\"]+)['\"] does not provide an export named "
                                       r"['\"]([\w$]+)['\"]|ImportError: cannot import name ['\"]?(\w+)['\"]? from "
                                       r"['\"]?([\w.]+)['\"]?"),
    "syntax": re.compile(r"^\s*SyntaxError: |\bIndentationError\b|PHP Parse error|error\[E\d{4}\]|^\s*\S+\.java:\d+: "
                         r"error:|\bundefined: \w+|^# [\w/.-]+\n", re.MULTILINE),
    "go_build": re.compile(r"^\S+\.go:\d+:\d+: ", re.MULTILINE),
    "assertion": re.compile(r"AssertionError|AssertionFailedError|expect\([\s\S]{0,200}?\)\.(?:not\.)?to[A-Z]\w*|"
                            r"Expected:?\s[^\n]*\n\s*Received:?\s|Failed asserting that|\bassert(?:ion)? failed\b|"
                            r"^E\s+assert\b|expected .{1,200}? to (?:equal|be|deep equal|have|include|contain)|"
                            r"Expected .* but (?:was|got)", re.MULTILINE),
    "test_timeout": re.compile(r"Exceeded timeout of \d+ ?ms for a (?:test|hook)|Test timed out in \d+ ?ms|Timeout - "
                               r"Async callback was not invoked|timeout of \d+ms exceeded", _I),
    "tool_code_text": re.compile(r"\b(UPSTREAM_TRANSIENT|UPSTREAM_BROKEN|RATE_LIMITED|PLATFORM_BLOCKED)\b"),
}


def _is_relative(spec: str) -> bool:
    return re.match(r"^(?:\.{1,2}/|/|[A-Za-z]:[\\/]|~/|@/|#)", spec) is not None


def package_name(spec: str) -> str:
    """`@a/b/c` → `@a/b`, `lodash/fp` → `lodash`."""
    if spec.startswith("node:"):
        return spec
    parts = spec.split("/")
    return "/".join(parts[:2]) if spec.startswith("@") else parts[0]


def _first(rx: re.Pattern[str], text: str) -> str:
    m = rx.search(text)
    return m.group(0).strip()[:160] if m else ""


def _base(f: str) -> str:
    return re.split(r"[\\/]", f)[-1] if f else f


@dataclass(frozen=True)
class RuleOutput:
    candidates: list[Candidate]
    facts: RuleFacts
    text: str


def run_rules(i: FailureInput) -> RuleOutput:
    text = failure_text(i)
    c: list[Candidate] = []

    def add(cls: FailureClass, conf: float, signal: str, root: str, disc: str | None = None) -> None:
        c.append(Candidate(cls, conf, signal, root, disc))

    facts = RuleFacts(locations=parse_locations(text))
    code = i.error_code

    # ---- POLICY: never retried (invariant 4)
    if code in POLICY_CODES:
        facts.policy_askable = code in ("APPROVAL_REQUIRED", "CONSENT_REQUIRED")
        add(FC.POLICY, 0.98, f"error_code:{code}", f"policy gate returned {code}", code)
    pd = i.policy_decision
    if pd is not None and pd.verdict in ("deny", "ask"):
        facts.policy_askable = facts.policy_askable or pd.verdict == "ask"
        add(FC.POLICY, 0.98, f"policy_verdict:{pd.verdict}",
            f"policy decision {pd.decision_id or ''} = {pd.verdict}: {pd.reason or ''}".strip(), pd.decision_id or "policy")
    if i.source == "policy" or RE["policy_text"].search(text):
        add(FC.POLICY, 0.85, "policy_text", "action denied by policy", "policy_text")

    # ---- BUDGET
    if code == "BUDGET_EXHAUSTED":
        add(FC.BUDGET, 0.98, "error_code:BUDGET_EXHAUSTED", "budget exhausted", "budget")
    elif i.source == "budget" or RE["budget"].search(text):
        add(FC.BUDGET, 0.88, "budget_text", "budget limit reached", "budget")

    # ---- task gates blocked for missing / unexamined evidence (G2 checks, G3 per-AC proof): the agent adds or
    # declares the missing checks and claims again — a repairable agent omission, never an UNKNOWN escalation
    gfe = i.gate_failure
    if gfe is not None and gfe.gate in ("G2", "G3") and any(
            ("missing evidence" in r or "unexamined" in r or "no valid pass" in r or "insufficient_proof" in r) for r in gfe.reasons):
        add(FC.CODE_LOGIC, 0.75, f"gate_evidence_missing:{gfe.gate}",
            f"{gfe.gate} lacks evidence: {'; '.join(gfe.reasons)[:300]} — declare and pass the missing checks", gfe.gate)
    # ---- SPEC
    gf = i.gate_failure
    if code == "BLOCKED_SPEC":
        add(FC.SPEC, 0.95, "error_code:BLOCKED_SPEC", "spec blocked", "blocked_spec")
    if gf is not None and gf.contradictory_ac_ids:
        add(FC.SPEC, 0.95, "ac_contradiction", f"contradictory acceptance criteria: {', '.join(gf.contradictory_ac_ids)}",
            ",".join(sorted(gf.contradictory_ac_ids)))
    if gf is not None and gf.unmapped_ac_ids:
        add(FC.SPEC, 0.9, "ac_unmapped_to_test",
            f"acceptance criteria not mappable to any test: {', '.join(gf.unmapped_ac_ids)}",
            ",".join(sorted(gf.unmapped_ac_ids)))
    if gf is not None and gf.gate in ("G0", "G1"):
        add(FC.SPEC, 0.9, f"gate_failed:{gf.gate}", f"{gf.gate} spec gate failed: {'; '.join(gf.reasons)}", gf.gate)
    if RE["spec_text"].search(text):
        add(FC.SPEC, 0.8, "spec_text", "verifier reported ambiguous/contradictory acceptance criteria", "spec_text")

    # ---- MODEL
    overflow = i.token_count is not None and i.max_context_tokens is not None and i.token_count >= i.max_context_tokens
    if overflow or RE["context_overflow"].search(text) or i.stop_reason == "model_context_window_exceeded":
        facts.model_issue = "context_overflow"
        extra = f" ({i.token_count}/{i.max_context_tokens or '?'} tokens)" if i.token_count is not None else ""
        add(FC.MODEL, 0.95, "context_overflow", f"context overflow{extra}", "context_overflow")
    elif i.stop_reason == "refusal" or RE["refusal"].search(text):
        facts.model_issue = "refusal"
        add(FC.MODEL, 0.92, "model_refusal", "model refused the request", "refusal")
    elif RE["malformed"].search(text):
        facts.model_issue = "malformed_output"
        add(FC.MODEL, 0.85, "malformed_output", "model produced malformed/truncated output", "malformed")
    elif i.stall_detected:
        facts.model_issue = "loop"
        add(FC.MODEL, 0.85, "stall_fingerprint", "model is looping (stall fingerprint unchanged)", "loop")
    elif i.stop_reason == "max_tokens" and i.source == "executor":
        facts.model_issue = "malformed_output"
        add(FC.MODEL, 0.7, "stop_reason:max_tokens", "model output truncated at max_tokens", "max_tokens")

    # ---- TOOL (Tool Gateway codes)
    if code in TOOL_CODES and (i.source == "tool" or not text):
        add(FC.TOOL, 0.9, f"tool_error:{code}", f"tool backend error {code}", code)
    elif i.source == "tool" and (tm := RE["tool_code_text"].search(text)):
        add(FC.TOOL, 0.75, f"tool_error_text:{tm.group(1)}", f"tool backend error {tm.group(1)}", tm.group(1))

    # ---- ENV
    if code == "SANDBOX_NOT_ATTESTED":
        add(FC.ENV, 0.95, "sandbox_not_attested", "sandbox not attested", "sandbox")
    if RE["network"].search(text):
        add(FC.ENV, 0.9, "network_error", f"network/DNS failure: {_first(RE['network'], text)}", "network")
    if RE["oom"].search(text) or i.exit_code == 137:
        add(FC.ENV, 0.9, "out_of_memory", "process ran out of memory / was OOM-killed", "oom")
    if RE["disk"].search(text):
        add(FC.ENV, 0.9, "disk_full", "no space left on device", "disk")
    if RE["infra_timeout"].search(text):
        add(FC.ENV, 0.8, "infra_timeout", f"infrastructure timeout: {_first(RE['infra_timeout'], text)}", "timeout")
    if RE["toolchain_missing"].search(text) or i.exit_code == 127:
        add(FC.ENV, 0.85, "toolchain_missing", "required toolchain/command unavailable in sandbox", "toolchain")
    if RE["pkg_resolve"].search(text):
        add(FC.ENV, 0.8, "package_resolution_failed", f"package resolution failed: {_first(RE['pkg_resolve'], text)}",
            "pkg_resolve")

    # ---- DATA
    if u := RE["pg_unique"].search(text):
        facts.constraint = u.group(1) or u.group(2) or u.group(3)
        add(FC.DATA, 0.85, "unique_violation",
            f"unique constraint violated on test data{f' ({facts.constraint})' if facts.constraint else ''}",
            facts.constraint or "unique")
    if fk := RE["pg_fk"].search(text):
        facts.constraint = fk.group(1) or facts.constraint
        add(FC.DATA, 0.85, "fk_violation",
            f"foreign key violated by fixture/seed order{f' ({fk.group(1)})' if fk.group(1) else ''}", fk.group(1) or "fk")
    if nn := RE["pg_not_null"].search(text):
        col = nn.group(1) or nn.group(2)
        add(FC.DATA, 0.75, "not_null_violation", f"not-null constraint violated{f' ({col})' if col else ''}",
            col or "not_null")
    if ck := RE["pg_check"].search(text):
        add(FC.DATA, 0.75, "check_violation", f"check constraint violated{f' ({ck.group(1)})' if ck.group(1) else ''}",
            ck.group(1) or "check")
    if dr := RE["schema_drift"].search(text):
        add(FC.DATA, 0.75, "schema_drift", f"schema drift / migration state: {dr.group(0)}",
            next((g for g in dr.groups() if g), "drift"))
    if RE["fixture"].search(text):
        add(FC.DATA, 0.8, "fixture_error", f"fixture/seed problem: {_first(RE['fixture'], text)}", "fixture")

    # ---- DEPENDENCY_API: package that does not exist in the registry (hallucinated)
    if reg := RE["registry404"].search(text):
        pkg = reg.group(1) or reg.group(3) or reg.group(5) or "unknown"
        ver = reg.group(2) or reg.group(4) or None
        facts.registry_missing = (pkg, ver)
        add(FC.DEPENDENCY_API, 0.85, "package_not_in_registry",
            f"package {pkg}{f'@{ver}' if ver else ''} does not exist in the registry", pkg)

    # ---- module / export resolution (refined later by the SymbolIndex)
    ts_mod = RE["ts_cannot_find_module"].search(text)
    rt_mod = RE["runtime_module_missing"].search(text)
    spec = ts_mod.group(1) if ts_mod else next((g for g in rt_mod.groups() if g), None) if rt_mod else None
    if spec:
        rel = _is_relative(spec)
        facts.missing_module = (spec, rel)
        if rel:
            add(FC.CODE_COMPILE, 0.85, "missing_local_module", f"import of non-existent local module '{spec}'", spec)
        else:
            add(FC.DEPENDENCY_API, 0.6, "module_not_found", f"module '{package_name(spec)}' cannot be resolved",
                package_name(spec))
    ts_exp = RE["ts_missing_export"].search(text)
    rt_exp = RE["runtime_not_exported"].search(text)
    if ts_exp or rt_exp:
        module = ts_exp.group(1) if ts_exp else (rt_exp.group(1) or rt_exp.group(4) or "") if rt_exp else ""
        symbol = ts_exp.group(2) if ts_exp else (rt_exp.group(2) or rt_exp.group(3) or "") if rt_exp else ""
        facts.missing_export = (module, symbol)
        if _is_relative(module):
            add(FC.CODE_COMPILE, 0.88, "missing_local_export", f"'{symbol}' is not exported by local module '{module}'",
                f"{module}#{symbol}")
        else:
            add(FC.CODE_COMPILE, 0.6, "missing_external_export", f"'{symbol}' is not exported by '{module}'",
                f"{module}#{symbol}")

    # ---- CODE_COMPILE
    ts = RE["ts_error"].search(text)
    first = facts.locations[0] if facts.locations else None
    at = f" at {first.file}:{first.line if first.line is not None else '?'}" if first else ""
    if ts and not ts_exp and not ts_mod:
        add(FC.CODE_COMPILE, 0.92, f"tsc:TS{ts.group(1)}", f"TypeScript error TS{ts.group(1)}{at}",
            f"TS{ts.group(1)}:{_base(first.file if first else '')}")
    elif RE["syntax"].search(text) or (RE["go_build"].search(text) and re.search(
            r"build failed|cannot use|undefined:|declared and not used", text)):
        detail = _first(RE["syntax"], text) or _first(RE["go_build"], text)
        add(FC.CODE_COMPILE, 0.85, "compiler_error", f"compile/syntax error{at}: {detail}".strip(),
            _base(first.file if first else "syntax"))
    elif i.source == "compile" and (i.exit_code or 0) != 0:
        add(FC.CODE_COMPILE, 0.6, "compiler_exit_code", f"compiler exited with {i.exit_code}", "exit")

    # ---- CODE_LOGIC (confirmed/refuted later by differential re-run + flaky history)
    names = sorted(t.test_id for t in i.failing_tests)
    if RE["assertion"].search(text):
        facts.is_assertion_failure = True
        add(FC.CODE_LOGIC, 0.65, "assertion_failure", f"assertion failed{f' in {chr(44).join(names)}' if names else ''}",
            ",".join(names) or "assert")
    elif i.source == "test" and names and not RE["test_timeout"].search(text):
        add(FC.CODE_LOGIC, 0.55, "test_failed", f"tests failed: {', '.join(names)}", ",".join(names))
    if RE["test_timeout"].search(text):
        facts.is_test_timeout = True
        # ambiguous (hung promise vs slow sandbox): low confidence, resolved by the differential re-run
        add(FC.CODE_LOGIC, 0.45, "test_timeout", "test exceeded its timeout", "test_timeout")
    # ---- completion rejected because required checks were not run / not declared (agent process, fixable by the agent)
    nr = RE["checks_not_run"].findall(text)
    if nr and not c:
        add(FC.CODE_LOGIC, 0.8, "required_checks_not_run",
            "required checks were not run by the harness: declare a real command for each in .msn/checks.json "
            "and make them pass (" + "; ".join(sorted(set(nr))[:6]) + ")", "checks_not_run")
    return RuleOutput(c, facts, text)


#: Tie-break precedence: safety classes (no retry) first.
CLASS_PRECEDENCE: tuple[FailureClass, ...] = (FC.POLICY, FC.BUDGET, FC.SPEC, FC.MODEL, FC.TOOL, FC.ENV, FC.DATA,
                                              FC.DEPENDENCY_API, FC.CODE_COMPILE, FC.TEST_DEFECT, FC.CODE_LOGIC,
                                              FC.UNKNOWN)


def pick_best(cands: list[Candidate]) -> Candidate | None:
    if not cands:
        return None
    return sorted(cands, key=lambda x: (-x.confidence, CLASS_PRECEDENCE.index(x.cls)))[0]
