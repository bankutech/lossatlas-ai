from __future__ import annotations

import math
import re
from functools import lru_cache
from typing import Protocol

import numpy as np

from app.schemas import AlignedClaim, VerifiedClaim

_TOKEN_RE = re.compile(r"[a-z0-9]+")
_PRED_MAP = {
    "CAUSED": "caused",
    "CONTRIBUTED_TO": "contributed to",
    "TRIGGERED": "triggered",
    "FAILED_BARRIER": "involved a failed barrier:",
    "MITIGATED_BY": "mitigated",
    "RECOMMENDED_FOR": "is recommended to prevent",
    "MEASURED_QUANTITY": "involved a measured quantity of",
    "INVOLVED_IN": "was involved in",
}
_STOP_WORDS = frozenset({"the", "and", "for", "was", "were", "that", "with", "from", "into", "involved", "prevent", "having"})
_NEG_CUES = ("did not ", "ruled out", "no evidence", "not a contributing", "failed to", "inoperable", "bypassed", "disabled")


class NliVerifier(Protocol):
    model_name: str

    def score_entailment(self, premise: str, hypothesis: str) -> tuple[float, float]:
        ...


def verbalize_claim(subject: str, predicate: str, obj: str, polarity: str) -> str:
    verb = _PRED_MAP.get(predicate, predicate.lower().replace("_", " "))
    if polarity == "RULED_OUT":
        return f"{subject} was ruled out as having {verb} {obj}."
    if polarity == "NEGATED":
        return f"{subject} did not {verb} {obj}."
    return f"{subject} {verb} {obj}."


class HeuristicEntailmentVerifier:
    model_name = "heuristic-nli-v1"

    def score_entailment(self, premise: str, hypothesis: str) -> tuple[float, float]:
        p = premise.lower()
        h = hypothesis.lower()
        p_tokens = set(_TOKEN_RE.findall(p))
        content = [t for t in _TOKEN_RE.findall(h) if len(t) > 2 and t not in _STOP_WORDS]
        if not content:
            return (0.3, 0.1)

        overlap = sum(1 for t in content if t in p_tokens) / len(content)

        hyp_neg = any(k in h for k in ("did not ", "ruled out", "not a "))
        prem_neg = any(k in p for k in _NEG_CUES)
        if hyp_neg != prem_neg and any(k in h for k in ("did not ", "ruled out")):
            return (round(max(0.05, overlap * 0.35), 4), round(min(0.92, 0.55 + overlap * 0.3), 4))

        entail = min(0.96, 0.25 + 0.7 * overlap)
        contra = max(0.01, (1.0 - entail) * 0.25)
        return (round(entail, 4), round(contra, 4))


class DebertaNliVerifier:
    def __init__(self, model_name: str) -> None:
        from transformers import pipeline

        self.model_name = model_name
        self._pipe = pipeline("text-classification", model=model_name, top_k=None, truncation=True)

    def score_entailment(self, premise: str, hypothesis: str) -> tuple[float, float]:
        outputs = self._pipe({"text": premise, "text_pair": hypothesis})
        scores = {item["label"].lower(): float(item["score"]) for item in outputs}
        entail = scores.get("entailment", 0.0)
        contra = scores.get("contradiction", 0.0)
        return (round(entail, 4), round(contra, 4))


@lru_cache(maxsize=4)
def build_verifier(backend: str, model_name: str) -> NliVerifier:
    if backend in ("deberta_nli", "auto"):
        try:
            return DebertaNliVerifier(model_name)
        except Exception:
            return HeuristicEntailmentVerifier()
    return HeuristicEntailmentVerifier()


def compute_nonconformity_score(span_match_score: float, entail_prob: float, contra_prob: float) -> float:
    return round(
        0.65 * (1.0 - entail_prob) + 0.20 * contra_prob + 0.15 * (1.0 - span_match_score),
        6,
    )


def fit_split_conformal_threshold(calibration_scores: list[float], alpha: float = 0.10) -> float:
    if not (0.0 < alpha < 1.0):
        raise ValueError("alpha must be strictly between 0 and 1.")
    if not calibration_scores:
        raise ValueError("calibration_scores must be non-empty.")

    arr = np.sort(np.asarray(calibration_scores, dtype=np.float64))
    n = len(arr)
    rank = math.ceil((n + 1) * (1.0 - alpha))
    idx = min(n - 1, max(0, rank - 1))
    return float(arr[idx])


def apply_conformal_gate(
    aligned: list[AlignedClaim],
    verifier: NliVerifier,
    tau_low: float = 0.35,
    tau_high: float = 0.65,
) -> list[VerifiedClaim]:
    results: list[VerifiedClaim] = []
    for item in aligned:
        hyp = verbalize_claim(item.claim.subject_label, item.claim.predicate, item.claim.object_label, item.claim.polarity)
        entail, contra = verifier.score_entailment(item.quote_verbatim, hyp)
        score = compute_nonconformity_score(item.span_match_score, entail, contra)

        if score <= tau_low and contra < 0.45:
            band = "PROPOSED_HIGH"
            status = "AI_PROPOSED_HIGH"
        elif score <= tau_high:
            band = "NEEDS_REVIEW"
            status = "NEEDS_REVIEW"
        else:
            band = "ABSTAINED"
            status = "ABSTAINED"

        results.append(
            VerifiedClaim(
                claim=item.claim,
                block_index=item.block_index,
                char_start=item.char_start,
                char_end=item.char_end,
                quote_verbatim=item.quote_verbatim,
                span_match_score=item.span_match_score,
                bbox=item.bbox,
                nli_entail_prob=entail,
                nli_contra_prob=contra,
                nonconformity_score=score,
                conformal_band=band,
                verification_status=status,
            )
        )
    return results
