from __future__ import annotations

import re

from rapidfuzz import fuzz

from app.schemas import AlignedClaim, CandidateClaim, ParsedBlock

_WS_RE = re.compile(r"\s+")


def _norm(text: str) -> str:
    return _WS_RE.sub(" ", text.lower()).strip()


def align_claims_to_blocks(
    claims: list[CandidateClaim],
    blocks: list[ParsedBlock],
    min_fuzzy_ratio: float = 90.0,
) -> tuple[list[AlignedClaim], int]:
    indexed = [(idx, blk, blk.text_content.lower(), _norm(blk.text_content)) for idx, blk in enumerate(blocks)]
    by_key: dict[tuple[int, int], tuple[int, ParsedBlock, str, str]] = {
        (blk.page_no, blk.block_order): item for item in indexed for blk in [item[1]]
    }
    by_page: dict[int, list[tuple[int, ParsedBlock, str, str]]] = {}
    for item in indexed:
        by_page.setdefault(item[1].page_no, []).append(item)

    aligned: list[AlignedClaim] = []
    dropped = 0

    for claim in claims:
        quote = claim.evidence_quote.strip()
        if len(quote) < 8:
            dropped += 1
            continue

        candidates: list[tuple[int, ParsedBlock, str, str]] = []
        primary = by_key.get((claim.page_no, claim.block_order))
        if primary is not None:
            candidates.append(primary)
        for item in by_page.get(claim.page_no, ()):
            if primary is None or item[0] != primary[0]:
                candidates.append(item)

        matched: AlignedClaim | None = None
        quote_lower = quote.lower()

        for idx, blk, blk_lower, _ in candidates:
            pos = blk_lower.find(quote_lower)
            if pos >= 0:
                matched = AlignedClaim(
                    claim=claim,
                    block_index=idx,
                    char_start=pos,
                    char_end=pos + len(quote),
                    quote_verbatim=blk.text_content[pos : pos + len(quote)],
                    span_match_score=1.0,
                    bbox=blk.bbox,
                )
                break

        if matched is None:
            quote_norm = _norm(quote)
            best_score = 0.0
            for idx, blk, _, blk_norm in candidates:
                res = fuzz.partial_ratio_alignment(quote_norm, blk_norm)
                if res is not None and res.score >= min_fuzzy_ratio and res.score > best_score:
                    best_score = res.score
                    start = min(res.dest_start, max(0, len(blk.text_content) - 1))
                    end = min(len(blk.text_content), max(start + 1, res.dest_end))
                    matched = AlignedClaim(
                        claim=claim,
                        block_index=idx,
                        char_start=start,
                        char_end=end,
                        quote_verbatim=blk.text_content[start:end],
                        span_match_score=round(res.score / 100.0, 4),
                        bbox=blk.bbox,
                    )

        if matched is not None:
            aligned.append(matched)
        else:
            dropped += 1

    return aligned, dropped
