"""Deterministic text heuristics shared by the rule twins of Product Intelligence."""
from __future__ import annotations

import re
from collections.abc import Iterable

VAGUE = re.compile(r"\b(fast|quick(ly)?|nice|user[- ]friendly|intuitive|robust|better|improve[sd]?|etc\.?|somehow|"
                   r"maybe|probably|various|flexible|seamless|modern|easy|simple|appropriate|reasonable)\b", re.IGNORECASE)
AC_LINE = re.compile(r"^\s*(?:[-*•]|\d+[.)]|AC[-\s]?\d*[:.)]|given\b|when\b|then\b)", re.IGNORECASE)
GWT = re.compile(r"\bgiven\b\s*(?P<given>.+?)[,;]?\s*\bwhen\b\s*(?P<when>.+?)[,;]?\s*\bthen\b\s*(?P<then>.+)", re.IGNORECASE | re.DOTALL)
WHEN_CLAUSE = re.compile(r"^\s*(?:when|if|whenever|once)\s+(?P<cond>.+?)[,;]\s*(?:then\s+)?(?P<rest>.+)$", re.IGNORECASE)
WHEN_NO_COMMA = re.compile(r"^\s*(?:when|if|whenever|once)\s+(?P<cond>.+?)\s+(?:then\s+)?(?P<rest>(?:the|an?|it)\s.+)$",
                           re.IGNORECASE)
ACTORS = re.compile(r"\b(users?|customers?|admins?|administrators?|operators?|developers?|clients?|members?|"
                    r"visitors?|buyers?|sellers?|managers?|staff|tenants?|reviewers?|api consumers?|as an? \w+)\b",
                    re.IGNORECASE)
SCOPE_WORDS = re.compile(r"\b(endpoint|api|page|screen|component|module|service|table|form|button|cli|job|"
                         r"report|dashboard|webhook|queue)\b|[\w-]+/[\w./-]+", re.IGNORECASE)
SCOPE_LIMITS = re.compile(r"\b(out of scope|non-goals?|only|not include|exclud(e|ing)|limited to)\b", re.IGNORECASE)
BEHAVIOUR_WORDS = re.compile(r"\b(when|if|should|must|shall|will|returns?|shows?|displays?|sends?|creates?|"
                             r"rejects?|allows?)\b", re.IGNORECASE)
EDGE_WORDS = re.compile(r"\b(errors?|invalid|fail(s|ure)?|reject(s|ed)?|empty|missing|timeouts?|limits?|duplicates?|"
                        r"denied|unauthori[sz]ed|forbidden|retry|concurren\w*|4\d\d|5\d\d)\b", re.IGNORECASE)
CONSTRAINT_WORDS = re.compile(r"\b\d+(\.\d+)?\s?(ms|s|sec|seconds|minutes|%|mb|gb|kb|rps|req/s|requests)\b|"
                              r"\b(must not|never|within|at most|at least|no more than|compatible|backward|"
                              r"postgres\w*|redis|python|typescript|golang|rust|react|kubernetes|gdpr|wcag)\b", re.IGNORECASE)
RULE_WORDS = re.compile(r"\b(must|must not|never|only|always|shall not|cannot|may not|at most|at least)\b", re.IGNORECASE)
NON_GOAL = re.compile(r"^\s*(?:[-*•]\s*)?(?:non[- ]goals?|out of scope|not in scope)\s*[:\-]\s*(?P<x>.+)$", re.IGNORECASE)
API_WORDS = re.compile(r"\b(api|endpoint|http|request|response|status code|rest|grpc|graphql|4\d\d|5\d\d)\b", re.IGNORECASE)
UI_WORDS = re.compile(r"\b(page|screen|button|click|form|ui|modal|dialog|view|browser|màn hình|giao diện|nút|biểu mẫu|trang)\b", re.IGNORECASE)
DATA_WORDS = re.compile(r"\b(database|db|table|persist\w*|store[sd]?|saved?|queue|cache|migration)\b", re.IGNORECASE)
#: LLM / RAG / agent / AI-workflow work (ai_engineer). "model" only with an AI qualifier ("data model" is the database's).
AI_WORDS = re.compile(r"\b(llms?|rag|embeddings?|prompts?|vector(?:\s+(?:store|db|database|search|index))?|"
                      r"(?:ai|llm|chat|autonomous)\s+agents?|agentic|chat\s?bots?|gpt\w*|openai|anthropic|claude|"
                      r"(?:ai|ml|language|llm|embedding|foundation|generative)\s+models?|fine[- ]tun\w*|"
                      r"semantic\s+search|retrieval[- ]augmented|summari[sz]e[sd]?\s+with\s+ai|generative\s+ai|genai)\b",
                      re.IGNORECASE)
#: third-party integrations (integration role)
INTEGRATION_WORDS = re.compile(r"\b(webhooks?|oauth2?|openid(?:\s+connect)?|sso|payment\s+gateways?|stripe|paypal|"
                               r"braintree|adyen|third[- ]party|external\s+(?:apis?|services?|systems?|providers?)|"
                               r"sdks?|sync(?:s|ing|hroni[sz]\w*)?|twilio|sendgrid|salesforce|hubspot|slack|zapier|"
                               r"connectors?)\b", re.IGNORECASE)
#: privacy / personal data / access control / audit (compliance review)
COMPLIANCE_WORDS = re.compile(r"\b(personal\s+(?:data|information)|pii|gdpr|ccpa|hipaa|consent|retention|permissions?|"
                              r"audit\w*|privacy|data\s+subjects?|right\s+to\s+(?:be\s+forgotten|erasure)|"
                              r"anonymi[sz]\w*|pseudonymi[sz]\w*|rbac|access\s+control|role[- ]based)\b", re.IGNORECASE)
#: measurable non-functional targets (performance scenarios in the test plan)
PERF_WORDS = re.compile(r"\b(latency|throughput|p9\d|response\s+time|load|concurrent\s+users|rps|req/s|"
                        r"\d+(?:\.\d+)?\s?(?:ms|s|seconds|rps))\b", re.IGNORECASE)

_STOP = frozenset(["a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "from", "as", "is", "are", "be", "been", "being", "it", "this", "that", "these", "those", "then", "than", "when", "while", "if", "where", "shall", "should", "must", "will", "can", "may", "system", "user", "users", "given", "into", "onto", "via", "not", "no"])


def lines(text: str) -> list[str]:
    return [ln.strip() for ln in text.splitlines() if ln.strip()]


def sentences(text: str) -> list[str]:
    parts = re.split(r"(?<=[.!?])\s+|\n+", text)
    return [p.strip(" -*•\t") for p in parts if len(p.strip(" -*•\t")) > 3]


def vague_terms(text: str) -> list[str]:
    seen: list[str] = []
    for m in VAGUE.finditer(text):
        w = m.group(0).lower()
        if w not in seen:
            seen.append(w)
    return seen


def extract_ac_statements(text: str) -> list[str]:
    """Acceptance-criteria statements from free text (bullets / numbered / AC: / Given-When-Then lines)."""
    out: list[str] = []
    for ln in text.splitlines():
        if not AC_LINE.match(ln):
            continue
        s = re.sub(r"^\s*(?:[-*•]|\d+[.)]|AC[-\s]?\d*[:.)])\s*", "", ln).strip()
        if len(s) > 6 and s not in out:
            out.append(s)
    return out


def tokens(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", text.lower()) if len(w) > 2 and w not in _STOP}


def containment(a: str, b: str) -> float:
    """|A∩B| / min(|A|,|B|) over content words (robust to paraphrase length)."""
    ta, tb = tokens(a), tokens(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / min(len(ta), len(tb))


def best_match(item: str, candidates: Iterable[str]) -> tuple[float, str]:
    best = (0.0, "")
    for c in candidates:
        s = containment(item, c)
        if s > best[0]:
            best = (s, c)
    return best


def slug(text: str, words: int = 3) -> str:
    ws = [w for w in re.findall(r"[a-z0-9]+", text.lower()) if w not in _STOP][:words]
    return "-".join(ws) or "slice"


# ------------------------------------------------------------------ human-facing statement hygiene
#: traceability ids a model echoes from the request into statements: AC-19, AC 1, BR-1, FR-2, NFR-3, BHV-1, OQ-2, ASM-1,
#: US-4, R11, B01 (B/R need digits right after the letter, so "B2B sales" or "Reports" never match).
_REF_ID = r"(?:(?:AC|BR|FR|NFR|BHV|OQ|ASM|US|UC|REQ)[-\s]?\d+[a-z]?|[BR]-?\d+[a-z]?)"
_REF_PREFIX = re.compile(
    rf"^\s*(?:\[?{_REF_ID}(?:\s*[,/&]\s*{_REF_ID})*\]?\s*(?:\(\s*{_REF_ID}(?:\s*[,/;]\s*{_REF_ID})*\s*\))?"
    r"\s*(?:[:.)]|\s[-\u2013\u2014])\s*)+", re.IGNORECASE)


def strip_ref_prefix(text: str) -> str:
    """Drop leaked traceability prefixes from a human-facing statement ("AC-19 (B19, R11): Destructive actions …",
    "R12: …", "B3 - …", "BR-1: …"); ids belong in their own fields, never in the prose. Text without one is unchanged
    (only surrounding whitespace is trimmed)."""
    s = (text or "").strip()
    out = _REF_PREFIX.sub("", s, count=1).strip()
    return out or s


def lower_first(text: str) -> str:
    """Lower-case the first letter for use inside a sentence, unless the first word is an acronym / code (GET, API)."""
    s = text.strip()
    if not s or (len(s) > 1 and (s[1].isupper() or s[1].isdigit())):
        return s
    return s[0].lower() + s[1:]
