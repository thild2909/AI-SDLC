"""Okapi BM25 over code-aware tokens (no extra dependency)."""
from __future__ import annotations

import math
from collections import Counter

from .embedder import tokenize


class BM25:
    def __init__(self, k1: float = 1.2, b: float = 0.75) -> None:
        self.k1, self.b = k1, b
        self._docs: dict[str, Counter[str]] = {}
        self._len: dict[str, int] = {}
        self._df: Counter[str] = Counter()

    def __len__(self) -> int:
        return len(self._docs)

    def add(self, doc_id: str, text: str) -> None:
        self.remove(doc_id)
        tf = Counter(tokenize(text))
        self._docs[doc_id] = tf
        self._len[doc_id] = sum(tf.values())
        self._df.update(tf.keys())

    def remove(self, doc_id: str) -> None:
        tf = self._docs.pop(doc_id, None)
        if tf is not None:
            self._len.pop(doc_id, None)
            self._df.subtract(tf.keys())
            self._df += Counter()  # drop zero counts

    def search(self, query: str, k: int, allowed: set[str] | None = None) -> list[tuple[str, float]]:
        n = len(self._docs)
        if n == 0:
            return []
        avg = sum(self._len.values()) / n
        q = set(tokenize(query))
        scores: list[tuple[str, float]] = []
        for doc_id, tf in self._docs.items():
            if allowed is not None and doc_id not in allowed:
                continue
            s = 0.0
            for t in q:
                f = tf.get(t, 0)
                if not f:
                    continue
                idf = math.log(1 + (n - self._df[t] + 0.5) / (self._df[t] + 0.5))
                s += idf * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * self._len[doc_id] / avg))
            if s > 0:
                scores.append((doc_id, s))
        scores.sort(key=lambda x: (-x[1], x[0]))
        return scores[:k]
