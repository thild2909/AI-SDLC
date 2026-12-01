"""Embedder protocol + deterministic HashingEmbedder (feature hashing over unigrams + bigrams, signed buckets, log-tf,
L2-normalised) for dev/tests/offline, and GatewayEmbedder (litellm through the MSN Model Gateway) for production.
Dimension MUST match the `vector(N)` column (256, db/postgres/migrations/0006_memory.sql)."""
from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any, Protocol

from msn_ai.core.settings import Settings, get_settings

from .text import tokenize


class Embedder(Protocol):
    @property
    def dimension(self) -> int: ...

    @property
    def model_id(self) -> str: ...

    def embed(self, texts: Sequence[str]) -> list[list[float]]: ...


def fnv1a(s: str, seed: int = 0x811C9DC5) -> int:
    """FNV-1a 32-bit over UTF-16 code units (matches the TypeScript reference for BMP text)."""
    h = seed & 0xFFFFFFFF
    for ch in s:
        h ^= ord(ch) & 0xFFFF
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def l2normalize(v: list[float]) -> list[float]:
    n = math.sqrt(sum(x * x for x in v))
    return v if n == 0 else [x / n for x in v]


def cosine(a: Sequence[float], b: Sequence[float]) -> float:
    dot = na = nb = 0.0
    for x, y in zip(a, b, strict=False):
        dot += x * y
        na += x * x
        nb += y * y
    return 0.0 if na == 0 or nb == 0 else dot / math.sqrt(na * nb)


class HashingEmbedder:
    def __init__(self, dimension: int = 256, *, bigrams: bool = True) -> None:
        if not isinstance(dimension, int) or dimension < 8:
            raise ValueError("HashingEmbedder: dimension must be an integer >= 8")
        self._dim = dimension
        self._bigrams = bigrams

    @property
    def dimension(self) -> int:
        return self._dim

    @property
    def model_id(self) -> str:
        return f"hashing-v1-{self._dim}"

    def embed_one(self, text: str) -> list[float]:
        v = [0.0] * self._dim
        tokens = tokenize(text)
        feats: dict[str, float] = {}
        for t in tokens:
            feats[t] = feats.get(t, 0.0) + 1
        if self._bigrams:
            for i in range(len(tokens) - 1):
                bg = f"{tokens[i]}_{tokens[i + 1]}"
                feats[bg] = feats.get(bg, 0.0) + 0.5
        for f, tf in feats.items():
            idx = fnv1a(f) % self._dim
            sign = 1.0 if (fnv1a(f, 0x9747B28C) & 1) == 0 else -1.0
            v[idx] += sign * (1 + math.log(tf))
        return l2normalize(v)

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        return [self.embed_one(t) for t in texts]


class GatewayEmbedder:
    """Model embeddings via litellm against the MSN Model Gateway (OpenAI-compatible); agents never hold provider keys.

    The returned vectors must have `dimension` entries (the column is vector(256)); mismatches raise ValueError.
    """

    def __init__(self, settings: Settings | None = None, *, dimension: int | None = None, tenant_id: str = "") -> None:
        self._s = settings or get_settings()
        self._dim = dimension or self._s.embedding_dim
        self._tenant = tenant_id

    @property
    def dimension(self) -> int:
        return self._dim

    @property
    def model_id(self) -> str:
        return f"gateway:{self._s.embedding_model}:{self._dim}"

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        if not texts:
            return []
        import litellm

        resp: Any = litellm.embedding(
            model=f"openai/{self._s.embedding_model}",
            api_base=self._s.model_gateway_url.rstrip("/") + "/v1",
            api_key=self._s.model_gateway_token.get_secret_value(),
            input=list(texts),
            dimensions=self._dim,
            extra_headers={"x-msn-tenant-id": self._tenant} if self._tenant else None,
        )
        data = resp["data"] if isinstance(resp, dict) else resp.data
        out: list[list[float]] = []
        for d in data:
            vec = d["embedding"] if isinstance(d, dict) else d.embedding
            if len(vec) != self._dim:
                raise ValueError(f"gateway embedding dimension {len(vec)} != {self._dim}")
            out.append(l2normalize([float(x) for x in vec]))
        return out
