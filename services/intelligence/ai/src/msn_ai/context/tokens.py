"""Token estimation (docs/03 §11 "measure context size per call", AX13).

- `TokenizerEstimator`: real BPE counts via LlamaIndex's token-counting utility (`llama_index.core.utils.get_tokenizer`,
  tiktoken cl100k under the hood) when it can be loaded; otherwise it falls back to the heuristic — loading is lazy
  and never fails assembly.
- `HeuristicEstimator`: chars/4 with per-language density factors and non-ASCII weighting; `calibrate()` fits
  chars-per-token against a reference estimator on sample texts.
"""
from __future__ import annotations

import logging
import math
import threading
from collections.abc import Callable, Sequence
from typing import Protocol

log = logging.getLogger(__name__)


class TokenEstimator(Protocol):
    @property
    def name(self) -> str: ...

    def estimate(self, text: str, language: str | None = None) -> int: ...


#: code and structured formats tokenize denser than prose (more symbols, short identifiers)
LANGUAGE_FACTORS: dict[str, float] = {
    "prose": 1, "markdown": 1, "text": 1, "typescript": 1.15, "javascript": 1.15, "python": 1.1, "php": 1.2,
    "go": 1.15, "java": 1.15, "kotlin": 1.15, "rust": 1.2, "csharp": 1.15, "ruby": 1.1, "c": 1.2, "cpp": 1.2,
    "shell": 1.2, "sql": 1.1, "json": 1.3, "yaml": 1.1, "toml": 1.1, "html": 1.25, "css": 1.2,
}


class HeuristicEstimator:
    def __init__(self, chars_per_token: float = 4.0, non_ascii_weight: float = 2.0,
                 factors: dict[str, float] | None = None) -> None:
        self.cpt = chars_per_token
        self.w = non_ascii_weight
        self.factors = {**LANGUAGE_FACTORS, **(factors or {})}

    @property
    def name(self) -> str:
        return f"heuristic(cpt={self.cpt:g})"

    def estimate(self, text: str, language: str | None = None) -> int:
        if not text:
            return 0
        units = sum(1 if ord(c) < 128 else self.w for c in text)
        f = self.factors.get(language or "", 1.0) or 1.0
        return math.ceil((units / self.cpt) * f)


class TokenizerEstimator:
    """BPE token counts through LlamaIndex (tiktoken) with lazy loading and heuristic fallback."""

    def __init__(self, fallback: TokenEstimator | None = None,
                 loader: Callable[[], Callable[[str], Sequence[int]]] | None = None) -> None:
        self.fallback: TokenEstimator = fallback or HeuristicEstimator()
        self._loader = loader or _llama_tokenizer
        self._enc: Callable[[str], Sequence[int]] | None = None
        self._failed = False
        self._lock = threading.Lock()

    def _encoder(self) -> Callable[[str], Sequence[int]] | None:
        if self._enc is None and not self._failed:
            with self._lock:
                if self._enc is None and not self._failed:
                    try:
                        self._enc = self._loader()
                    except Exception as exc:  # noqa: BLE001 - offline / missing tokenizer → heuristic
                        log.warning("tokenizer unavailable (%s); using heuristic estimator", exc)
                        self._failed = True
        return self._enc

    @property
    def name(self) -> str:
        return "tokenizer(llama_index/tiktoken)" if self._encoder() is not None else f"fallback:{self.fallback.name}"

    def estimate(self, text: str, language: str | None = None) -> int:
        if not text:
            return 0
        enc = self._encoder()
        return len(enc(text)) if enc is not None else self.fallback.estimate(text, language)


def _llama_tokenizer() -> Callable[[str], Sequence[int]]:
    from llama_index.core.utils import get_tokenizer

    tok: Callable[[str], Sequence[int]] = get_tokenizer()
    tok("warm-up")
    return tok


def calibrate(reference: TokenEstimator, samples: Sequence[str]) -> HeuristicEstimator:
    """Fit chars-per-token of the heuristic so that, over `samples`, it matches `reference` (ASCII-weighted)."""
    h = HeuristicEstimator()
    units = sum(sum(1 if ord(c) < 128 else h.w for c in s) for s in samples)
    toks = sum(reference.estimate(s) for s in samples)
    return HeuristicEstimator(chars_per_token=units / toks if toks else 4.0)


DEFAULT_HEURISTIC = HeuristicEstimator()
_default: TokenizerEstimator | None = None


def default_estimator() -> TokenEstimator:
    global _default
    if _default is None:
        _default = TokenizerEstimator()
    return _default
