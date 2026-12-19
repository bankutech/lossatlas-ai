from __future__ import annotations

from dataclasses import dataclass

from app.conformal import NliVerifier, verbalize_claim
from app.schemas import ContradictionCandidate


@dataclass(frozen=True)
class ClaimRecord:
    claim_id: str
    incident_id: str
    document_id: str
    document_version_no: int
    subject_label: str
    predicate: str
    object_label: str
    polarity: str
    numeric_value: float | None = None
    numeric_unit: str | None = None


_UNIT_CONVERSIONS: dict[str, tuple[float, str]] = {
    "kg": (1.0, "mass_kg"),
    "lb": (0.45359237, "mass_kg"),
    "lbs": (0.45359237, "mass_kg"),
    "bar": (14.5037738, "pressure_psi"),
    "psi": (1.0, "pressure_psi"),
    "gallons": (3.78541178, "volume_l"),
    "liters": (1.0, "volume_l"),
}
_CAUSAL_PREDICATES = frozenset({"CAUSED", "CONTRIBUTED_TO", "TRIGGERED"})


def _normalize_quantity(value: float, unit: str | None) -> tuple[float, str]:
    u = (unit or "").lower().strip()
    if u in _UNIT_CONVERSIONS:
        factor, canonical_unit = _UNIT_CONVERSIONS[u]
        return (value * factor, canonical_unit)
    return (value, u)


def detect_contradictions(
    claims: list[ClaimRecord],
    verifier: NliVerifier | None = None,
    numeric_rel_tol: float = 0.20,
    nli_threshold: float = 0.65,
) -> list[ContradictionCandidate]:
    results: list[ContradictionCandidate] = []
    seen_pairs: set[tuple[str, str]] = set()
    by_subject: dict[str, list[ClaimRecord]] = {}
    for c in claims:
        by_subject.setdefault(c.subject_label.lower(), []).append(c)

    for group in by_subject.values():
        n = len(group)
        if n < 2:
            continue
        for i in range(n):
            for j in range(i + 1, n):
                a, b = group[i], group[j]
                if a.claim_id == b.claim_id:
                    continue

                if a.claim_id > b.claim_id:
                    a, b = b, a
                pair_key = (a.claim_id, b.claim_id)
                if pair_key in seen_pairs:
                    continue

                pred_a = a.predicate.upper()
                pred_b = b.predicate.upper()
                same_object = a.object_label.lower() == b.object_label.lower()
                same_pred = pred_a == pred_b
                is_new_version = a.document_id == b.document_id and a.document_version_no != b.document_version_no

                if a.numeric_value is not None and b.numeric_value is not None and same_pred:
                    va, ua = _normalize_quantity(a.numeric_value, a.numeric_unit)
                    vb, ub = _normalize_quantity(b.numeric_value, b.numeric_unit)
                    denom = max(abs(va), abs(vb))
                    if ua == ub and denom > 0:
                        rel_diff = abs(va - vb) / denom
                        if rel_diff > numeric_rel_tol:
                            seen_pairs.add(pair_key)
                            results.append(
                                ContradictionCandidate(
                                    claim_a_id=a.claim_id,
                                    claim_b_id=b.claim_id,
                                    conflict_type="NUMERIC_MISMATCH",
                                    rule_score=round(rel_diff, 4),
                                    nli_contra_score=None,
                                    severity="HIGH" if rel_diff >= 0.50 else "MEDIUM",
                                )
                            )
                            continue

                if same_object and (same_pred or (_CAUSAL_PREDICATES >= {pred_a, pred_b})):
                    polarities = {a.polarity, b.polarity}
                    if "AFFIRMED" in polarities and ("RULED_OUT" in polarities or "NEGATED" in polarities):
                        ctype = "CAUSAL_DISAGREEMENT" if pred_a in _CAUSAL_PREDICATES else "POLARITY_REVERSAL"
                        seen_pairs.add(pair_key)
                        results.append(
                            ContradictionCandidate(
                                claim_a_id=a.claim_id,
                                claim_b_id=b.claim_id,
                                conflict_type="SUPERSEDED_REVISION" if is_new_version and ctype == "POLARITY_REVERSAL" else ctype,
                                rule_score=1.0,
                                nli_contra_score=None,
                                severity="HIGH",
                            )
                        )
                        continue

                pred_pair = {pred_a, pred_b}
                if "FAILED_BARRIER" in pred_pair and (pred_pair & _CAUSAL_PREDICATES):
                    failed_claim = a if pred_a == "FAILED_BARRIER" else b
                    causal_claim = b if failed_claim is a else a
                    if failed_claim.polarity == "AFFIRMED" and causal_claim.polarity in ("RULED_OUT", "NEGATED"):
                        seen_pairs.add(pair_key)
                        results.append(
                            ContradictionCandidate(
                                claim_a_id=a.claim_id,
                                claim_b_id=b.claim_id,
                                conflict_type="CAUSAL_DISAGREEMENT",
                                rule_score=1.0,
                                nli_contra_score=None,
                                severity="HIGH",
                            )
                        )
                        continue

                if verifier is not None and same_object:
                    ha = verbalize_claim(a.subject_label, a.predicate, a.object_label, a.polarity)
                    hb = verbalize_claim(b.subject_label, b.predicate, b.object_label, b.polarity)
                    _, c_ab = verifier.score_entailment(ha, hb)
                    _, c_ba = verifier.score_entailment(hb, ha)
                    c_max = max(c_ab, c_ba)
                    if c_max >= nli_threshold:
                        seen_pairs.add(pair_key)
                        results.append(
                            ContradictionCandidate(
                                claim_a_id=a.claim_id,
                                claim_b_id=b.claim_id,
                                conflict_type="NLI_CONTRADICTION",
                                rule_score=None,
                                nli_contra_score=round(c_max, 4),
                                severity="MEDIUM" if c_max < 0.85 else "HIGH",
                            )
                        )

    return results
