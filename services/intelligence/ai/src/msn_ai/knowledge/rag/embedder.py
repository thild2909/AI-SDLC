"""Embedders: the `Embedder` protocol, a deterministic hashing embedder (tests/offline) and the Model Gateway embedder,
plus a LlamaIndex `BaseEmbedding` adapter so LlamaIndex indexes use the same embedder."""
from __future__ import annotations

import hashlib
import math
import re
from collections.abc import Sequence
from typing import Any, Protocol

from llama_index.core.embeddings import BaseEmbedding
from pydantic import PrivateAttr

from ...core.settings import Settings, get_settings

_SPLIT = re.compile(r"[A-Za-z][a-z]+|[A-Z]+(?![a-z])|\d+")


def tokenize(text: str) -> list[str]:
    """Code-aware tokens: identifiers split on camelCase / snake_case / punctuation, lowercased; keeps the joined form."""
    out: list[str] = []
    for word in re.findall(r"[A-Za-z_][A-Za-z0-9_]*|\d+", text):
        low = word.lower()
        parts = [p.lower() for p in _SPLIT.findall(word.replace("_", " "))]
        out.append(low)
        if len(parts) > 1:
            out.extend(parts)
    return out


class Embedder(Protocol):
    dim: int

    def embed(self, texts: Sequence[str]) -> list[list[float]]: ...


class HashingEmbedder:
    """Deterministic feature-hashing embedder (signed, L2-normalised). No model, no network: tests and offline dev."""

    def __init__(self, dim: int = 256) -> None:
        self.dim = dim

    def _one(self, text: str) -> list[float]:
        v = [0.0] * self.dim
        toks = tokenize(text)
        grams = toks + [f"{a}_{b}" for a, b in zip(toks, toks[1:], strict=False)]
        for g in grams:
            h = hashlib.blake2b(g.encode(), digest_size=8).digest()
            idx = int.from_bytes(h[:4], "little") % self.dim
            v[idx] += 1.0 if h[4] & 1 else -1.0
        n = math.sqrt(sum(x * x for x in v))
        return [x / n for x in v] if n else v

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        return [self._one(t) for t in texts]


class GatewayEmbedder:
    """Embeddings through the MSN Model Gateway (OpenAI-compatible, LiteLLM). Agents never hold provider keys."""

    def __init__(self, settings: Settings | None = None, tenant_id: str = "", batch: int = 64) -> None:
        self._s = settings or get_settings()
        self.dim = self._s.embedding_dim
        self._tenant = tenant_id
        self._batch = batch

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        import litellm

        out: list[list[float]] = []
        for i in range(0, len(texts), self._batch):
            resp: Any = litellm.embedding(
                model=f"openai/{self._s.embedding_model}", input=list(texts[i:i + self._batch]),
                api_base=self._s.model_gateway_url.rstrip("/") + "/v1",
                api_key=self._s.model_gateway_token.get_secret_value(), dimensions=self.dim,
                extra_headers={"x-msn-tenant-id": self._tenant},
            )
            out.extend([list(map(float, d["embedding"])) for d in resp["data"]])
        return out


class MemoryEmbedderAdapter:
    """Any memory-plane `Embedder` (msn_ai.memory.embedding: `dimension` / `model_id`) as a RAG `Embedder` (`dim`),
    batched. Lets the RAG index use the memory plane's GatewayEmbedder (dimension validation + L2 normalisation +
    tenant header) so code chunks and memory units are embedded by the same model."""

    def __init__(self, inner: Any, batch: int = 64) -> None:
        self._inner = inner
        self.dim = int(inner.dimension)
        self.model_id = str(getattr(inner, "model_id", type(inner).__name__))
        self._batch = max(1, batch)

    def embed(self, texts: Sequence[str]) -> list[list[float]]:
        out: list[list[float]] = []
        for i in range(0, len(texts), self._batch):
            out.extend(self._inner.embed(list(texts[i:i + self._batch])))
        return out


def embedder_from_settings(settings: Settings | None = None, mode: str | None = None) -> Embedder:
    """RAG embedder by configuration: MSN_RAG_EMBEDDER (hashing | gateway), else MSN_EMBEDDING_MODE, else hashing when
    MSN_LLM_MODE=fake and the Model Gateway embedder (memory/embedding.GatewayEmbedder) otherwise."""
    import os

    s = settings or get_settings()
    m = (mode or s.rag_embedder or os.environ.get("MSN_EMBEDDING_MODE") or
         ("hashing" if s.llm_mode == "fake" else "gateway")).lower()
    if m == "hashing":
        return HashingEmbedder(s.embedding_dim)
    if m != "gateway":
        raise ValueError(f"unknown RAG embedder mode {m!r} (hashing | gateway)")
    from ...memory.embedding import GatewayEmbedder as MemoryGatewayEmbedder

    return MemoryEmbedderAdapter(MemoryGatewayEmbedder(s))


class LlamaIndexEmbedding(BaseEmbedding):
    """Adapter: any `Embedder` as a LlamaIndex embed_model."""

    _embedder: Any = PrivateAttr()

    def __init__(self, embedder: Embedder, **kwargs: Any) -> None:
        super().__init__(model_name=type(embedder).__name__, **kwargs)
        self._embedder = embedder

    def _get_query_embedding(self, query: str) -> list[float]:
        return self._embedder.embed([query])[0]  # type: ignore[no-any-return]

    async def _aget_query_embedding(self, query: str) -> list[float]:
        return self._get_query_embedding(query)

    def _get_text_embedding(self, text: str) -> list[float]:
        return self._embedder.embed([text])[0]  # type: ignore[no-any-return]

    def _get_text_embeddings(self, texts: list[str]) -> list[list[float]]:
        return self._embedder.embed(texts)  # type: ignore[no-any-return]
