"""DAST producer: a small, safe probe suite against a change's PREVIEW deployment → `dast` check evidence.

Runs only when the review request carries `preview_url` (http/https). Read-only requests (GET / OPTIONS, no
credentials, ≤ 8 requests, no redirects followed), so it is safe against any preview environment:

  dast.headers.*        missing security headers on the entry page (CSP, nosniff, frame protection, HSTS on https,
                        Referrer-Policy)
  dast.cookie.*         Set-Cookie without Secure (https) / HttpOnly / SameSite
  dast.disclosure       Server / X-Powered-By version disclosure
  dast.tls_redirect     the http:// variant of an https preview does not redirect to https (skipped for localhost)
  dast.reflected_xss    a marker payload in a query parameter is reflected unescaped
  dast.error_leak       a bogus path returns a stack trace / SQL error text
  dast.cors             any Origin echoed with credentials, or `*` with credentials

Result: `failed` when a critical/high finding exists, `passed` otherwise, `not_run` when the preview is unreachable or
the URL is refused (never a pass). This is a baseline probe, not a full scanner (ZAP/Nuclei-class); the limitation
says so. Evidence method `dast` matches the platform gate's watched methods (gates.ts L5_METHODS).
"""
from __future__ import annotations

import ipaddress
import re
import secrets
from collections.abc import Callable
from dataclasses import dataclass, field
from urllib.parse import quote, urlsplit, urlunsplit

from .types import Finding, SecurityCheck, Severity

DAST_VERSION = "msn-dast@1.0.0"


@dataclass
class HttpResponse:
    status: int
    headers: dict[str, list[str]] = field(default_factory=dict)  # lower-case names
    body: str = ""

    def header(self, name: str) -> str:
        return ", ".join(self.headers.get(name.lower(), []))


#: (method, url, request headers) → response; raises on connection failure
Transport = Callable[[str, str, dict[str, str]], HttpResponse]


def _urllib(method: str, url: str, headers: dict[str, str]) -> HttpResponse:
    import urllib.error
    import urllib.request

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a: object, **k: object) -> None:  # type: ignore[override]
            return None

    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(url, method=method, headers={"user-agent": "msn-dast/1", **headers})
    try:
        r = opener.open(req, timeout=10)  # noqa: S310 - preview URL validated by check_url
    except urllib.error.HTTPError as e:
        r = e
    hs: dict[str, list[str]] = {}
    for k, v in r.headers.items():
        hs.setdefault(k.lower(), []).append(v)
    return HttpResponse(int(r.status if hasattr(r, "status") else r.code), hs, r.read(200_000).decode("utf-8", "replace"))


def check_url(url: str) -> str | None:
    """Reason the URL is refused, or None. Only http(s); never link-local / cloud metadata addresses."""
    p = urlsplit(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        return "preview_url must be an absolute http(s) URL"
    try:
        ip = ipaddress.ip_address(p.hostname)
        if ip.is_link_local or ip.is_multicast or ip.is_unspecified:
            return f"preview_url host {p.hostname} is not allowed"
    except ValueError:
        if p.hostname.lower() in ("metadata.google.internal", "metadata"):
            return f"preview_url host {p.hostname} is not allowed"
    return None


_LOCAL = re.compile(r"^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|.*\.local|.*\.localhost)$", re.I)
_STACK = re.compile(r"Traceback \(most recent call last\)|\bat [\w.$<>]+ \([^)]*:\d+:\d+\)|SQLSTATE\[|"
                    r"\bORA-\d{5}\b|PG::\w+Error|java\.lang\.\w+Exception|Stack trace:|Fatal error</b>|"
                    r"Microsoft OLE DB|You have an error in your SQL syntax", re.I)
_VERSIONED = re.compile(r"[A-Za-z][\w.-]*/\d+(\.\d+)+")


def _f(rule: str, sev: Severity, title: str, why: str, url: str) -> Finding:
    return Finding(source="security", rule_id=f"dast.{rule}", severity=sev, category="security", file=url, line=0,
                   title=title, rationale=why)


def _header_findings(r: HttpResponse, url: str, https: bool) -> list[Finding]:
    out: list[Finding] = []
    csp = r.header("content-security-policy")
    if not csp:
        out.append(_f("headers.csp", "medium", "Content-Security-Policy missing",
                      "No CSP header: injected scripts run with the page's full privileges.", url))
    if r.header("x-content-type-options").lower() != "nosniff":
        out.append(_f("headers.nosniff", "low", "X-Content-Type-Options: nosniff missing",
                      "Browsers may MIME-sniff responses into executable content.", url))
    if not r.header("x-frame-options") and "frame-ancestors" not in csp:
        out.append(_f("headers.framing", "medium", "No clickjacking protection",
                      "Neither X-Frame-Options nor CSP frame-ancestors is set.", url))
    if https and "max-age" not in r.header("strict-transport-security"):
        out.append(_f("headers.hsts", "medium", "Strict-Transport-Security missing",
                      "Without HSTS a network attacker can downgrade the first visit to http.", url))
    if not r.header("referrer-policy"):
        out.append(_f("headers.referrer", "low", "Referrer-Policy missing",
                      "Full URLs (tokens in query strings) may leak to third parties via Referer.", url))
    for h in ("server", "x-powered-by"):
        if _VERSIONED.search(r.header(h)):
            out.append(_f("disclosure", "low", f"{h} discloses a version ({r.header(h)[:60]})",
                          "Version banners help attackers pick known exploits.", url))
    for c in r.headers.get("set-cookie", []):
        name = c.split("=", 1)[0].strip()[:60]
        attrs = c.lower()
        if https and "; secure" not in attrs and not attrs.endswith(";secure"):
            out.append(_f("cookie.secure", "high", f"cookie {name} without Secure",
                          "The cookie is sent over plain http and can be intercepted.", url))
        if "httponly" not in attrs:
            out.append(_f("cookie.httponly", "medium", f"cookie {name} without HttpOnly",
                          "Scripts (e.g. an XSS payload) can read the cookie.", url))
        if "samesite" not in attrs:
            out.append(_f("cookie.samesite", "low", f"cookie {name} without SameSite",
                          "Cross-site requests carry the cookie (CSRF exposure).", url))
    return out


def run_dast(preview_url: str, transport: Transport | None = None, *, nonce: Callable[[], str] = lambda: secrets.token_hex(6)
             ) -> SecurityCheck:
    refused = check_url(preview_url)
    if refused:
        return SecurityCheck(method="dast", result="not_run", summary=refused, rule_set_version=DAST_VERSION)
    send = transport or _urllib
    p = urlsplit(preview_url)
    https = p.scheme == "https"
    base = urlunsplit((p.scheme, p.netloc, p.path or "/", "", ""))
    try:
        home = send("GET", base, {})
    except Exception as exc:  # noqa: BLE001 - unreachable preview: not_run, never a pass
        return SecurityCheck(method="dast", result="not_run", summary=f"preview unreachable: {type(exc).__name__}: {str(exc)[:160]}",
                             rule_set_version=DAST_VERSION)
    findings = _header_findings(home, base, https)
    probes, lims = 1, []

    def probe(method: str, url: str, headers: dict[str, str] | None = None) -> HttpResponse | None:
        nonlocal probes
        probes += 1
        try:
            return send(method, url, headers or {})
        except Exception as exc:  # noqa: BLE001 - one failed probe is a limitation
            lims.append(f"probe {method} {url[:80]} failed: {type(exc).__name__}")
            return None

    if https and not _LOCAL.match(p.hostname or ""):
        r = probe("GET", urlunsplit(("http", p.netloc, p.path or "/", "", "")))
        if r is not None and not (300 <= r.status < 400 and r.header("location").lower().startswith("https://")):
            findings.append(_f("tls_redirect", "medium", "http does not redirect to https",
                               f"GET http://{p.netloc} answered {r.status} without an https redirect.", base))
    marker = f"msn{nonce()}"
    payload = f'"><script>{marker}</script>'
    r = probe("GET", f"{base}?q={quote(payload)}&search={quote(payload)}")
    if r is not None and payload in r.body:
        findings.append(_f("reflected_xss", "high", "query parameter reflected unescaped",
                           f"The payload `{payload}` came back verbatim in the HTML: reflected XSS.", base))
    r = probe("GET", base.rstrip("/") + f"/msn-dast-{marker}/%27%22%3C")
    if r is not None and _STACK.search(r.body):
        findings.append(_f("error_leak", "medium", "error page leaks internals",
                           f"A bogus path returned {r.status} with a stack trace / database error text.", base))
    evil = f"https://{marker}.evil.invalid"
    r = probe("GET", base, {"origin": evil})
    if r is not None:
        acao, cred = r.header("access-control-allow-origin"), r.header("access-control-allow-credentials").lower() == "true"
        if acao == evil and cred:
            findings.append(_f("cors", "high", "CORS reflects any Origin with credentials",
                               "Any website can make authenticated requests and read the responses.", base))
        elif acao == "*" and cred:
            findings.append(_f("cors", "high", "CORS `*` with credentials", "Wildcard origin combined with credentials.", base))
        elif acao == evil:
            findings.append(_f("cors", "medium", "CORS reflects any Origin",
                               "Arbitrary origins can read responses (no credentials).", base))
    blocking = [f for f in findings if f.severity in ("critical", "high")]
    return SecurityCheck(
        method="dast", result="failed" if blocking else "passed", examined=probes, total=probes, findings=tuple(findings),
        rule_set_version=DAST_VERSION,
        summary=f"{probes} probe(s) against {base}: {len(blocking)} critical/high, {len(findings) - len(blocking)} other",
        limitations=("baseline probe suite (headers, cookies, TLS redirect, reflected XSS, error leakage, CORS); "
                     "unauthenticated, entry page only — not a full DAST crawl", *lims))


__all__ = ["DAST_VERSION", "HttpResponse", "check_url", "run_dast"]
