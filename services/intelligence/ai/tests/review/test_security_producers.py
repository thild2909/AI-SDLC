"""Semgrep SAST adapter, OSV.dev advisory source, DAST probe suite (no network, no real semgrep)."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from msn_ai.review.dast import HttpResponse, check_url, run_dast
from msn_ai.review.diff import parse_unified_diff
from msn_ai.review.osv import OsvSource, merge_advisories, to_advisory
from msn_ai.review.sca import Advisory, collect_dependencies, run_sca
from msn_ai.review.semgrep import SemgrepScanner, builtin_rules_config, run_sast_checked

PY_DIFF = """--- a/app/x.py
+++ b/app/x.py
@@ -1,1 +1,3 @@
 import os
+value = compute()
+run(value)
"""
PKG_DIFF = """--- a/package.json
+++ b/package.json
@@ -1,3 +1,4 @@
 {
   "dependencies": {
+    "lodash": "4.17.15",
     "x": "1.0.0"
"""


# ---------------------------------------------------------------- semgrep
def test_builtin_rules_export_as_semgrep_config() -> None:
    cfg = builtin_rules_config()
    assert cfg["rules"] and all(r["languages"] == ["generic"] and r["pattern-regex"] for r in cfg["rules"])  # type: ignore[index]


def test_semgrep_findings_merge_on_added_lines_only() -> None:
    seen: list[list[str]] = []

    def fake(argv: list[str], timeout: int) -> tuple[int, str, str]:
        seen.append(argv)
        root = Path(argv[-1]).as_posix()
        return 1, json.dumps({"results": [
            {"check_id": "python.lang.security.dangerous-call", "path": f"{root}/app/x.py", "start": {"line": 3},
             "extra": {"severity": "ERROR", "message": "Dangerous call: user data reaches run()"}},
            {"check_id": "python.other", "path": f"{root}/app/x.py", "start": {"line": 1},  # context line: ignored
             "extra": {"severity": "ERROR", "message": "nope"}}]}), ""

    chk = run_sast_checked(parse_unified_diff(PY_DIFF), SemgrepScanner("semgrep", ("p/ci",), fake))
    assert "--config" in seen[0] and "p/ci" in seen[0] and "--metrics=off" in seen[0]
    sg = [f for f in chk.findings if f.rule_id.startswith("semgrep.")]
    assert [(f.line, f.severity) for f in sg] == [(3, "high")]
    assert chk.result == "failed" and chk.rule_set_version.endswith("+semgrep")


def test_semgrep_failure_falls_back_to_builtin_rules() -> None:
    def broken(argv: list[str], timeout: int) -> tuple[int, str, str]:
        return 2, "", "invalid config"

    chk = run_sast_checked(parse_unified_diff(PY_DIFF), SemgrepScanner("semgrep", (), broken))
    assert chk.result == "passed" and any("semgrep exited 2" in x for x in chk.limitations)
    none = run_sast_checked(parse_unified_diff(PY_DIFF), None)
    assert any("semgrep not available" in x for x in none.limitations)


def test_semgrep_detect_respects_env(monkeypatch: Any) -> None:
    monkeypatch.setenv("MSN_SEMGREP", "off")
    assert SemgrepScanner.detect(lambda _: "/usr/bin/semgrep") is None
    monkeypatch.delenv("MSN_SEMGREP")
    monkeypatch.setenv("MSN_SEMGREP_CONFIG", "p/ci, rules.yml")
    s = SemgrepScanner.detect(lambda _: "/usr/bin/semgrep")
    assert s is not None and s.configs == ("p/ci", "rules.yml")
    assert SemgrepScanner.detect(lambda _: None) is None


# ---------------------------------------------------------------- OSV
OSV_REC = {"id": "GHSA-35jh-r3h4-6jhm", "summary": "Command injection in lodash", "aliases": ["CVE-2021-23337"],
           "published": "2021-02-15T00:00:00Z", "database_specific": {"severity": "HIGH"},
           "references": [{"url": "https://github.com/advisories/GHSA-35jh-r3h4-6jhm"}],
           "affected": [{"package": {"ecosystem": "npm", "name": "lodash"},
                         "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}, {"fixed": "4.17.21"}]}]}]}


class FakeOsv:
    def __init__(self, online: bool = True) -> None:
        self.online, self.calls = online, []  # type: ignore[var-annotated]

    def __call__(self, method: str, url: str, body: dict[str, Any] | None, timeout: float) -> tuple[int, Any]:
        self.calls.append((method, url, body))
        if not self.online:
            raise OSError("network down")
        if url.endswith("/querybatch"):
            assert body is not None
            return 200, {"results": [{"vulns": [{"id": OSV_REC["id"]}]} if q["package"]["name"] == "lodash" else {}
                                     for q in body["queries"]]}
        return 200, OSV_REC


def test_osv_record_conversion() -> None:
    a = to_advisory(OSV_REC, "npm", "lodash")
    assert a is not None and a.severity == "high" and a.ranges[0].fixed == "4.17.21" and a.published == "2021-02-15"
    assert to_advisory(OSV_REC, "pypi", "lodash") is None


def test_osv_online_cached_then_offline(tmp_path: Path) -> None:
    deps = collect_dependencies(parse_unified_diff(PKG_DIFF))
    t = FakeOsv()
    src = OsvSource(transport=t, cache_dir=tmp_path, clock=lambda: 1000.0)
    res = src.advisories_for(deps)
    assert res.online and [a.id for a in res.advisories] == ["GHSA-35jh-r3h4-6jhm"]
    q = t.calls[0][2]["queries"]  # type: ignore[index]
    assert {"package": {"ecosystem": "npm", "name": "lodash"}, "version": "4.17.15"} in q
    n = len(t.calls)
    assert src.advisories_for(deps).advisories and len(t.calls) == n  # fresh cache: no network
    stale = OsvSource(transport=FakeOsv(online=False), cache_dir=tmp_path, clock=lambda: 10**9)
    r2 = stale.advisories_for(deps)
    assert not r2.online and r2.stale and r2.advisories  # offline: stale cache
    cold = OsvSource(transport=FakeOsv(online=False), cache_dir=tmp_path / "empty").advisories_for(deps)
    assert not cold.advisories and "offline advisory snapshot only" in cold.limitations[0]


def test_osv_advisories_fail_the_sca_check_and_snapshot_wins_on_duplicates() -> None:
    files = parse_unified_diff(PKG_DIFF)
    online = [to_advisory(OSV_REC, "npm", "lodash")]
    snap = (Advisory(id="CVE-2021-23337", ecosystem="npm", package="lodash", ranges=[{"fixed": "4.17.21"}],  # type: ignore[list-item]
                     severity="critical", summary="snapshot", published="2021-02-15"),)
    merged = merge_advisories(snap, [a for a in online if a])
    assert len(merged) == 1 and merged[0].severity == "critical"
    chk = run_sca(files, merge_advisories((), [a for a in online if a]))
    assert chk.result == "failed" and chk.findings[0].rule_id == "sca.GHSA-35jh-r3h4-6jhm"


def test_review_agent_uses_osv_semgrep_and_dast(tmp_path: Path) -> None:
    from msn_ai.core.llm import FakeLLM
    from msn_ai.review.agent import CodeReviewAgent
    from msn_ai.review.types import ReviewInput

    class NoGuard:
        def parse_diff(self, diff: str) -> list[Any]:
            raise ConnectionError("down")

        def scan_secrets(self, *a: Any, **k: Any) -> Any:
            raise ConnectionError("down")

    agent = CodeReviewAgent(FakeLLM(), NoGuard(), advisories=lambda: (),  # type: ignore[arg-type]
                            osv=OsvSource(transport=FakeOsv(), cache_dir=tmp_path),
                            dast_transport=lambda m, u, h: HttpResponse(200, {"set-cookie": ["sid=1; Path=/"]}, "ok"))
    rep = agent.review(ReviewInput(tenant_id="t", change_set_id="c", unified_diff=PKG_DIFF, skip_llm=True,
                                   preview_url="https://preview.example.test/"))
    by = {c.method: c for c in rep.checks}
    assert by["sca"].result == "failed" and "+osv" in by["sca"].rule_set_version
    assert by["dast"].result == "failed" and any(f.rule_id == "dast.cookie.secure" for f in by["dast"].findings)
    plain = agent.review(ReviewInput(tenant_id="t", change_set_id="c", unified_diff=PKG_DIFF, skip_llm=True))
    assert "dast" not in {c.method for c in plain.checks}  # no preview ⇒ no dast check (never a pass)


# ---------------------------------------------------------------- DAST
SECURE = {"content-security-policy": ["default-src 'self'; frame-ancestors 'none'"], "x-content-type-options": ["nosniff"],
          "strict-transport-security": ["max-age=63072000"], "referrer-policy": ["no-referrer"],
          "set-cookie": ["sid=1; Secure; HttpOnly; SameSite=Lax"]}


def site(reflect: bool = False, cors: str = "", stack: bool = False, redirect: bool = True,
         headers: dict[str, list[str]] | None = None) -> Any:
    calls: list[tuple[str, str, dict[str, str]]] = []

    def send(method: str, url: str, h: dict[str, str]) -> HttpResponse:
        calls.append((method, url, h))
        if url.startswith("http://"):
            return HttpResponse(301, {"location": ["https://app.example.test/"]}) if redirect else HttpResponse(200)
        hs = dict(headers if headers is not None else SECURE)
        if "origin" in h and cors:
            hs = {**hs, "access-control-allow-origin": [h["origin"] if cors == "reflect" else cors],
                  "access-control-allow-credentials": ["true"]}
        if "/msn-dast-" in url:
            return HttpResponse(404, hs, "Traceback (most recent call last):\n  File x" if stack else "not found")
        body = url.split("q=", 1)[1] if reflect and "q=" in url else "<html></html>"
        from urllib.parse import unquote
        return HttpResponse(200, hs, unquote(body.split("&", 1)[0]))

    send.calls = calls  # type: ignore[attr-defined]
    return send


def test_dast_clean_site_passes_with_only_get_requests() -> None:
    s = site()
    chk = run_dast("https://app.example.test/", s)
    assert chk.method == "dast" and chk.result == "passed" and not chk.findings, chk.findings
    assert {m for m, _, _ in s.calls} == {"GET"} and len(s.calls) <= 8


def test_dast_findings() -> None:
    chk = run_dast("https://app.example.test/", site(reflect=True, cors="reflect", stack=True, redirect=False, headers={}))
    ids = {f.rule_id for f in chk.findings}
    assert {"dast.reflected_xss", "dast.cors", "dast.error_leak", "dast.tls_redirect", "dast.headers.csp",
            "dast.headers.hsts"} <= ids
    assert chk.result == "failed"


def test_dast_refuses_bad_urls_and_unreachable_is_not_run() -> None:
    assert check_url("file:///etc/passwd") and check_url("http://169.254.169.254/latest") and check_url("ftp://x")
    assert check_url("http://localhost:3000/") is None
    assert run_dast("http://169.254.169.254/", site()).result == "not_run"

    def down(m: str, u: str, h: dict[str, str]) -> HttpResponse:
        raise ConnectionError("refused")

    assert run_dast("https://app.example.test/", down).result == "not_run"
