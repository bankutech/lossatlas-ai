from __future__ import annotations

import hashlib
import math
import re
from functools import lru_cache
from typing import Protocol

_TOKEN_RE = re.compile(r"[a-z0-9]+")


class TextEmbedder(Protocol):
    model_name: str
    dim: int

    def embed(self, texts: list[str]) -> list[list[float]]: ...


@lru_cache(maxsize=16384)
def _hash_feature(feat: str, dim: int) -> tuple[int, float]:
    digest = hashlib.blake2b(feat.encode("utf-8"), digest_size=8).digest()
    idx = int.from_bytes(digest[:4], "big") % dim
    sign = 1.0 if (digest[4] & 1) == 0 else -1.0
    return idx, sign


class LexicalHashEmbedder:
    def __init__(self, dim: int = 384) -> None:
        self.dim = dim
        self.model_name = f"lexical-hash-fallback-{dim}"

    def _embed_one(self, text: str) -> list[float]:
        vec = [0.0] * self.dim
        tokens = _TOKEN_RE.findall(text.lower())
        if not tokens:
            return vec

        features: list[str] = list(tokens)
        features.extend(f"{tokens[i]}_{tokens[i + 1]}" for i in range(len(tokens) - 1))
        for tok in tokens[:80]:
            if len(tok) >= 4:
                features.extend(tok[i : i + 3] for i in range(len(tok) - 2))

        for feat in features:
            idx, sign = _hash_feature(feat, self.dim)
            vec[idx] += sign

        norm = math.sqrt(sum(x * x for x in vec))
        if norm > 0:
            inv = 1.0 / norm
            vec = [round(x * inv, 6) for x in vec]
        return vec

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [self._embed_one(t) for t in texts]


class SentenceTransformerEmbedder:
    def __init__(self, model_name: str, expected_dim: int) -> None:
        from sentence_transformers import SentenceTransformer

        self._model = SentenceTransformer(model_name)
        self.model_name = model_name
        self.dim = expected_dim

    def embed(self, texts: list[str]) -> list[list[float]]:
        vectors = self._model.encode(texts, normalize_embeddings=True)
        return [[float(x) for x in row[: self.dim]] for row in vectors]


@lru_cache(maxsize=4)
def build_embedder(backend: str, model_name: str, dim: int) -> TextEmbedder:
    if backend == "lexical_hash":
        return LexicalHashEmbedder(dim=dim)
    if backend in ("bge", "auto"):
        try:
            return SentenceTransformerEmbedder(model_name=model_name, expected_dim=dim)
        except Exception:
            return LexicalHashEmbedder(dim=dim)
    return LexicalHashEmbedder(dim=dim)
