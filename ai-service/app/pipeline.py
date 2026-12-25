from __future__ import annotations

import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from app.alignment import align_claims_to_blocks
from app.conformal import apply_conformal_gate, build_verifier
from app.config import Settings
from app.embeddings import build_embedder
from app.extractors import build_extractor
from app.parsing import compute_simhash64, parse_pdf, redact_pii
from app.schemas import ParsedDocument, VerifiedClaim


@dataclass
class PipelineOutput:
    parsed: ParsedDocument
    title: str
    summary_text: str
    incident_date: str | None
    country_code: str | None
    industry_naics: str | None
    facility_type: str | None
    fatalities_count: int | None
    injuries_count: int | None
    simhash_64: int
    extractor_model: str
    verifier_model: str
    embedding_model: str
    calibrator_version: str
    tau_low: float
    tau_high: float
    dropped_unanchored: int
    latency_ms: int
    claims: list[VerifiedClaim]
    block_embeddings: list[list[float]]
    summary_embedding: list[float]
    claim_embeddings: list[list[float]]


def run_ingestion_pipeline(
    pdf_path: Path,
    fallback_title: str,
    cfg: Settings,
    tau_low: float = 0.35,
    tau_high: float = 0.65,
    calibrator_version: str = "conformal-default-v1",
    progress_callback: Callable[[str, int], None] | None = None,
) -> PipelineOutput:
    start = time.perf_counter()

    if progress_callback:
        progress_callback("PARSING", 20)
    parsed = parse_pdf(pdf_path, backend=cfg.parser_backend, max_pages=cfg.max_pdf_pages)
    if cfg.redact_pii:
        for blk in parsed.blocks:
            blk.text_content = redact_pii(blk.text_content)
        parsed.full_text = redact_pii(parsed.full_text)

    simhash = compute_simhash64(parsed.full_text[:15000])

    if progress_callback:
        progress_callback("EXTRACTING", 45)
    extractor = build_extractor(cfg.extractor_backend, cfg.llm_base_url, cfg.llm_model, cfg.llm_api_key)
    extraction = extractor.extract(parsed, fallback_title=fallback_title)

    if progress_callback:
        progress_callback("ALIGNING", 65)
    aligned, dropped = align_claims_to_blocks(extraction.claims, parsed.blocks, min_fuzzy_ratio=90.0)

    if progress_callback:
        progress_callback("VERIFYING", 80)
    verifier = build_verifier(cfg.verifier_backend, cfg.nli_model_name)
    verified_claims = apply_conformal_gate(aligned, verifier=verifier, tau_low=tau_low, tau_high=tau_high)

    if progress_callback:
        progress_callback("EMBEDDING", 90)
    embedder = build_embedder(cfg.embedder_backend, cfg.embed_model_name, cfg.embed_dim)
    batch_texts: list[str] = [f"{extraction.title} {extraction.summary_text}"]
    block_texts = [b.text_content[:1200] for b in parsed.blocks]
    batch_texts.extend(block_texts)
    claim_texts = [
        f"{c.claim.subject_label} {c.claim.predicate} {c.claim.object_label} {c.quote_verbatim}"
        for c in verified_claims
    ]
    batch_texts.extend(claim_texts)

    all_embs = embedder.embed(batch_texts)
    summary_emb = all_embs[0]
    b_end = 1 + len(block_texts)
    block_embs = all_embs[1:b_end]
    claim_embs = all_embs[b_end:]

    elapsed_ms = int((time.perf_counter() - start) * 1000)

    return PipelineOutput(
        parsed=parsed,
        title=extraction.title,
        summary_text=extraction.summary_text,
        incident_date=extraction.incident_date,
        country_code=extraction.country_code,
        industry_naics=extraction.industry_naics,
        facility_type=extraction.facility_type,
        fatalities_count=extraction.fatalities_count,
        injuries_count=extraction.injuries_count,
        simhash_64=simhash,
        extractor_model=extraction.extractor_model,
        verifier_model=verifier.model_name,
        embedding_model=embedder.model_name,
        calibrator_version=calibrator_version,
        tau_low=tau_low,
        tau_high=tau_high,
        dropped_unanchored=dropped,
        latency_ms=elapsed_ms,
        claims=verified_claims,
        block_embeddings=block_embs,
        summary_embedding=summary_emb,
        claim_embeddings=claim_embs,
    )
