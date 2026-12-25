from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field, field_validator


BlockType = Literal["HEADING", "PARAGRAPH", "TABLE", "LIST_ITEM", "CAPTION", "OCR_LINE"]
ClaimKind = Literal["ATTRIBUTE", "ENTITY_MENTION", "CAUSAL_EDGE", "BARRIER_STATE", "RECOMMENDATION", "TIMELINE_EVENT"]
Polarity = Literal["AFFIRMED", "NEGATED", "RULED_OUT", "UNCERTAIN"]
ConformalBand = Literal["PROPOSED_HIGH", "NEEDS_REVIEW", "ABSTAINED"]
ConflictType = Literal[
    "NUMERIC_MISMATCH",
    "POLARITY_REVERSAL",
    "CAUSAL_DISAGREEMENT",
    "TEMPORAL_CONFLICT",
    "NLI_CONTRADICTION",
    "SUPERSEDED_REVISION",
]


class ParsedBlock(BaseModel):
    page_no: int = Field(ge=1)
    block_order: int = Field(ge=0)
    block_type: BlockType = "PARAGRAPH"
    section_path: str | None = None
    text_content: str = Field(min_length=1)
    bbox: dict[str, Any] | None = None


class ParsedDocument(BaseModel):
    page_count: int = Field(ge=1)
    is_ocr_applied: bool = False
    parser_version: str
    blocks: list[ParsedBlock]
    full_text: str


class CandidateClaim(BaseModel):
    claim_kind: ClaimKind
    subject_label: str = Field(min_length=1, max_length=200)
    subject_type: str | None = None
    predicate: str = Field(min_length=1, max_length=80)
    object_label: str = Field(min_length=1, max_length=240)
    object_type: str | None = None
    polarity: Polarity = "AFFIRMED"
    numeric_value: float | None = None
    numeric_unit: str | None = None
    event_time_iso: str | None = None
    page_no: int = Field(ge=1)
    block_order: int = Field(ge=0)
    evidence_quote: str = Field(min_length=8, max_length=1200)

    @field_validator("predicate")
    @classmethod
    def normalize_predicate(cls, value: str) -> str:
        return value.strip().upper().replace(" ", "_")


class ExtractionResult(BaseModel):
    title: str
    summary_text: str
    incident_date: str | None = None
    country_code: str | None = None
    industry_naics: str | None = None
    facility_type: str | None = None
    fatalities_count: int | None = Field(default=None, ge=0)
    injuries_count: int | None = Field(default=None, ge=0)
    claims: list[CandidateClaim] = Field(default_factory=list)
    extractor_model: str


class AlignedClaim(BaseModel):
    claim: CandidateClaim
    block_index: int
    char_start: int = Field(ge=0)
    char_end: int = Field(gt=0)
    quote_verbatim: str
    span_match_score: float = Field(ge=0.0, le=1.0)
    bbox: dict[str, Any] | None = None


class VerifiedClaim(AlignedClaim):
    nli_entail_prob: float = Field(ge=0.0, le=1.0)
    nli_contra_prob: float = Field(ge=0.0, le=1.0)
    nonconformity_score: float
    conformal_band: ConformalBand
    verification_status: Literal["AI_PROPOSED_HIGH", "NEEDS_REVIEW", "ABSTAINED"]


class PermanentIngestionError(ValueError):
    """Terminal ingestion defect (e.g., encrypted, corrupt, missing blob, page cap) ineligible for retry."""


class ContradictionCandidate(BaseModel):
    claim_a_id: str
    claim_b_id: str
    conflict_type: ConflictType
    rule_score: float | None = None
    nli_contra_score: float | None = None
    severity: Literal["LOW", "MEDIUM", "HIGH"]
