"""Deterministic text features shared by the RAG reranker / evidence check (knowledge/rag/rerank.py) and the
groundedness rule twin (verification/groundedness.py): content terms, code-like symbols, numbers, negations.

No model, no network: these are the rule twins' only inputs, so they must stay pure and stable.
"""
from __future__ import annotations

import re

_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?")
_HUMPS = re.compile(r"[A-Za-z][a-z]+|[A-Z]+(?![a-z])|\d+")
_BACKTICK = re.compile(r"`([^`\n]{1,120})`")
_DOTTED = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*(?:(?:\.|::|->|#)[A-Za-z_][A-Za-z0-9_]*)+\b")
_CALL = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]*)\(\)")
_SNAKE = re.compile(r"\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+\b")
_CAMEL = re.compile(r"\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b")
_PASCAL = re.compile(r"\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+\b")
_NUMBER = re.compile(r"(?<![\w.])\d+(?:\.\d+)?%?(?![\w])")
_NEGATION = frozenset({"not", "no", "never", "none", "cannot", "without", "neither", "nor", "isn", "doesn", "don",
                       "didn", "aren", "wasn", "weren", "won", "shouldn", "mustn"})

STOPWORDS = frozenset("""
a an the and or but if then else of to in on at by for from with into onto over under about as is are was were be
been being do does did done has have had having it its this that these those there here what which who whom whose
when where why how all any each every some such than too very can could should would may might must will shall just
also only so not no nor own same other more most less few both either neither i we you he she they them our your
their his her my me us via per use uses used using make makes made get gets got one two s t
""".split())  # noqa: SIM905 - readable word list


def split_identifier(word: str) -> list[str]:
    return [p.lower() for p in _HUMPS.findall(word.replace("_", " "))]


def terms(text: str) -> list[str]:
    """Lowercased words + camelCase/snake_case parts (code-aware), in order, duplicates kept."""
    out: list[str] = []
    for w in _WORD.findall(text):
        low = w.lower()
        out.append(low)
        parts = split_identifier(w)
        if len(parts) > 1:
            out.extend(parts)
    return out


def content_terms(text: str) -> set[str]:
    """Distinct non-stopword terms of length ≥ 2 (digits kept)."""
    return {t for t in terms(text) if t not in STOPWORDS and (len(t) > 1 or t.isdigit())}


def code_symbols(text: str) -> set[str]:
    """Code-like identifiers mentioned in prose: `backticked`, dotted/`::` paths, calls `f()`, snake_case, camelCase,
    PascalCase with ≥ 2 humps. Returned as written (case kept; parentheses stripped)."""
    out: set[str] = set()
    for m in _BACKTICK.findall(text):
        s = m.strip().rstrip("()").strip()
        if s and len(s) <= 80 and re.fullmatch(r"[\w.:#/\-<>@$]+", s):
            out.add(s)
    for rx in (_DOTTED, _SNAKE, _CAMEL, _PASCAL):
        out.update(rx.findall(text))
    out.update(_CALL.findall(text))
    # dotted file names / versions are paths, not symbols: drop pure numerics like 1.2.3
    return {s for s in out if not re.fullmatch(r"[\d.]+", s)}


def symbol_present(symbol: str, haystack_lower: str) -> bool:
    """A symbol is present when its full form, or (for dotted paths) its last segment, occurs case-insensitively."""
    s = symbol.lower()
    if s in haystack_lower:
        return True
    last = re.split(r"\.|::|->|#", s)[-1]
    return bool(last) and last != s and len(last) > 2 and re.search(rf"\b{re.escape(last)}\b", haystack_lower) is not None


def numbers(text: str) -> set[str]:
    return set(_NUMBER.findall(text))


def has_negation(text: str) -> bool:
    return any(t in _NEGATION for t in (w.lower() for w in re.findall(r"[A-Za-z]+", text)))
