"""Tokenizer + in-process BM25 (Okapi). The Pg store indexes the SAME token stream into a `simple` tsvector, so
lexical behaviour is consistent across stores."""
from __future__ import annotations

import math
import re
import unicodedata
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass

STOPWORDS = frozenset(["a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "has", "have", "if", "in", "into", "is", "it", "its", "of", "on", "or", "so", "such", "that", "the", "their", "then", "there", "these", "they", "this", "to", "was", "were", "will", "with", "we", "our", "you", "your", "he", "she", "them", "than", "too", "very", "can", "do", "does", "did", "not", "no", "yes", "all", "any", "each", "which", "who", "what", "when", "where", "why", "how", "been", "being", "also", "only", "just", "should", "would", "could", "may", "might", "must", "shall", "about", "after", "before", "over", "under", "again", "via", "per", "use", "used", "using"])

_CAMEL1 = re.compile(r"([a-z0-9])([A-Z])")
_CAMEL2 = re.compile(r"([A-Z]+)([A-Z][a-z])")
_COMBINING = re.compile("[̀-ͯ]")
_SPLIT = re.compile(r"[^a-z0-9]+")
_DIGITS = re.compile(r"^\d+$")
_ES = re.compile(r"(sh|ch|x|ss|z)es$")


def stem(t: str) -> str:
    """Very small suffix stemmer (deterministic, language-agnostic enough for identifiers + English prose)."""
    if len(t) <= 3 or _DIGITS.match(t):
        return t
    if t.endswith("ies") and len(t) > 4:
        return t[:-3] + "y"
    if t.endswith("ing") and len(t) > 5:
        return t[:-3]
    if t.endswith("ed") and len(t) > 4:
        return t[:-2]
    if t.endswith("es") and len(t) > 4 and _ES.search(t):
        return t[:-2]
    if t.endswith("s") and not t.endswith("ss") and len(t) > 3:
        return t[:-1]
    return t


def tokenize(text: str) -> list[str]:
    """Lowercase, strip diacritics, split identifiers (camelCase, snake_case, dotted.paths), drop stopwords, stem."""
    spaced = _CAMEL2.sub(r"\1 \2", _CAMEL1.sub(r"\1 \2", text))
    lowered = _COMBINING.sub("", unicodedata.normalize("NFKD", spaced.lower()))
    out: list[str] = []
    for r in _SPLIT.split(lowered):
        if len(r) < 2 or len(r) > 40 or r in STOPWORDS:
            continue
        out.append(stem(r))
    return out


def unique_tokens(text: str) -> list[str]:
    return list(dict.fromkeys(tokenize(text)))


def term_coverage(query_tokens: Sequence[str], doc_tokens: Iterable[str]) -> float:
    """Fraction of distinct query terms present in the document (0..1)."""
    q = set(query_tokens)
    if not q:
        return 0.0
    d = doc_tokens if isinstance(doc_tokens, (set, frozenset)) else set(doc_tokens)
    return sum(1 for t in q if t in d) / len(q)


@dataclass(frozen=True)
class Bm25Hit:
    id: str
    score: float
    matched: int


class Bm25Index:
    """Okapi BM25 index (k1=1.2, b=0.75 by default)."""

    def __init__(self, k1: float = 1.2, b: float = 0.75) -> None:
        self.k1 = k1
        self.b = b
        self._docs: dict[str, dict[str, int]] = {}
        self._lengths: dict[str, int] = {}
        self._df: dict[str, int] = {}
        self._total = 0

    @property
    def size(self) -> int:
        return len(self._docs)

    def has(self, doc_id: str) -> bool:
        return doc_id in self._docs

    def add(self, doc_id: str, text_or_tokens: str | Sequence[str]) -> None:
        if doc_id in self._docs:
            self.remove(doc_id)
        tokens = tokenize(text_or_tokens) if isinstance(text_or_tokens, str) else list(text_or_tokens)
        tf: dict[str, int] = {}
        for t in tokens:
            tf[t] = tf.get(t, 0) + 1
        self._docs[doc_id] = tf
        self._lengths[doc_id] = len(tokens)
        self._total += len(tokens)
        for t in tf:
            self._df[t] = self._df.get(t, 0) + 1

    def remove(self, doc_id: str) -> None:
        tf = self._docs.get(doc_id)
        if tf is None:
            return
        for t in tf:
            n = self._df.get(t, 1) - 1
            if n <= 0:
                self._df.pop(t, None)
            else:
                self._df[t] = n
        self._total -= self._lengths.get(doc_id, 0)
        del self._docs[doc_id]
        self._lengths.pop(doc_id, None)

    def idf(self, term: str) -> float:
        n = self._df.get(term, 0)
        big_n = len(self._docs)
        return math.log(1 + (big_n - n + 0.5) / (n + 0.5))

    def score(self, doc_id: str, query_tokens: Sequence[str]) -> tuple[float, int]:
        tf = self._docs.get(doc_id)
        if tf is None:
            return 0.0, 0
        avg = self._total / len(self._docs) if self._docs else 0.0
        length = self._lengths.get(doc_id, 0)
        score = 0.0
        matched = 0
        for t in dict.fromkeys(query_tokens):
            f = tf.get(t)
            if not f:
                continue
            matched += 1
            norm = f + self.k1 * (1 - self.b + (self.b * length) / (avg or 1))
            score += self.idf(t) * ((f * (self.k1 + 1)) / norm)
        return score, matched

    def search(self, query: str | Sequence[str], *, limit: int | None = None,
               filter: Callable[[str], bool] | None = None) -> list[Bm25Hit]:
        q = tokenize(query) if isinstance(query, str) else list(query)
        if not q:
            return []
        hits: list[Bm25Hit] = []
        for doc_id in self._docs:
            if filter is not None and not filter(doc_id):
                continue
            s, m = self.score(doc_id, q)
            if m > 0:
                hits.append(Bm25Hit(doc_id, s, m))
        hits.sort(key=lambda h: (-h.score, h.id))
        return hits[: limit if limit is not None else len(hits)]
