-- LossAtlas AI — Migration 001: Core Relational + pgvector + Provenance Graph + Audit Schema
-- Target: PostgreSQL 16 + pgvector
-- Note: Default embedding dimension is 384 (BAAI/bge-small-en-v1.5, ARM64 CPU-friendly).
-- To switch to BAAI/bge-m3 (1024-dim) in GPU/Colab environments, alter embedding columns & rebuild HNSW indexes.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- Schema migration tracking table (used by API migration runner)
CREATE TABLE IF NOT EXISTS schema_migrations (
    filename    TEXT PRIMARY KEY,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1. Users & RBAC
CREATE TABLE IF NOT EXISTS app_users (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_sub    TEXT UNIQUE,
    email           TEXT NOT NULL UNIQUE,
    display_name    TEXT NOT NULL,
    password_hash   TEXT,
    role            TEXT NOT NULL CHECK (role IN ('VIEWER','ENGINEER','REVIEWER','ADMIN')),
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Documents & Immutable Content-Addressed Versions
CREATE TABLE IF NOT EXISTS documents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_agency   TEXT NOT NULL CHECK (source_agency IN ('CSB','NTSB','OSHA','PHMSA','EPA_RMP','ARIA','SYNTHETIC_DEMO','OTHER')),
    external_ref_id TEXT,
    title           TEXT NOT NULL,
    canonical_url   TEXT,
    license_tag     TEXT NOT NULL,
    created_by      UUID NOT NULL REFERENCES app_users(id),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at      TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS document_versions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id         UUID NOT NULL REFERENCES documents(id),
    version_no          INT NOT NULL CHECK (version_no >= 1),
    doc_stage           TEXT NOT NULL CHECK (doc_stage IN ('PRELIMINARY','UPDATE','FINAL','CASE_STUDY','BULLETIN','OTHER')),
    published_date      DATE,
    sha256_hex          CHAR(64) NOT NULL,
    simhash_64          BIGINT,
    blob_key            TEXT NOT NULL,
    original_filename   TEXT NOT NULL,
    mime_type           TEXT NOT NULL,
    byte_size           BIGINT NOT NULL CHECK (byte_size > 0),
    page_count          INT NOT NULL CHECK (page_count > 0),
    is_ocr_applied      BOOLEAN NOT NULL DEFAULT FALSE,
    supersedes_id       UUID REFERENCES document_versions(id),
    uploaded_by         UUID NOT NULL REFERENCES app_users(id),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (document_id, version_no),
    UNIQUE (sha256_hex)
);
CREATE INDEX IF NOT EXISTS idx_doc_versions_simhash ON document_versions (simhash_64);
CREATE INDEX IF NOT EXISTS idx_doc_versions_doc ON document_versions (document_id);

-- 3. Parsed Layout Blocks (anchor targets for PDF.js bounding boxes + hybrid retrieval)
CREATE TABLE IF NOT EXISTS document_blocks (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_version_id UUID NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
    page_no             INT NOT NULL CHECK (page_no >= 1),
    block_order         INT NOT NULL,
    block_type          TEXT NOT NULL CHECK (block_type IN ('HEADING','PARAGRAPH','TABLE','LIST_ITEM','CAPTION','OCR_LINE')),
    section_path        TEXT,
    text_content        TEXT NOT NULL,
    bbox_json           JSONB,
    text_tsv            TSVECTOR GENERATED ALWAYS AS (
                            to_tsvector('english', coalesce(section_path, '') || ' ' || text_content)
                        ) STORED,
    embedding           VECTOR(384),
    embedding_model     TEXT,
    UNIQUE (document_version_id, page_no, block_order)
);
CREATE INDEX IF NOT EXISTS idx_blocks_tsv ON document_blocks USING GIN (text_tsv);
CREATE INDEX IF NOT EXISTS idx_blocks_emb_hnsw ON document_blocks USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

-- 4. Model & Extraction Run Versioning
CREATE TABLE IF NOT EXISTS extraction_runs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_version_id UUID NOT NULL REFERENCES document_versions(id),
    pipeline_version    TEXT NOT NULL,
    parser_version      TEXT NOT NULL,
    extractor_model     TEXT NOT NULL,
    verifier_model      TEXT NOT NULL,
    embedding_model     TEXT NOT NULL,
    calibrator_version  TEXT NOT NULL,
    tau_low             DOUBLE PRECISION,
    tau_high            DOUBLE PRECISION,
    dropped_unanchored  INT NOT NULL DEFAULT 0,
    status              TEXT NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','FAILED')),
    latency_ms          INT,
    started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_runs_docver ON extraction_runs (document_version_id, started_at DESC);

-- 5. Durable Async Job Queue (PostgreSQL SKIP LOCKED — no Redis required)
CREATE TABLE IF NOT EXISTS ingestion_jobs (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_version_id UUID NOT NULL REFERENCES document_versions(id),
    idempotency_key     TEXT UNIQUE,
    status              TEXT NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED_RETRYABLE','FAILED_PERMANENT','CANCELLED')),
    attempt_count       INT NOT NULL DEFAULT 0,
    max_attempts        INT NOT NULL DEFAULT 3,
    next_run_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    worker_id           TEXT,
    lease_expires_at    TIMESTAMPTZ,
    heartbeat_at        TIMESTAMPTZ,
    error_code          TEXT,
    error_detail        TEXT,
    trace_id            CHAR(32),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_jobs_claim ON ingestion_jobs (status, next_run_at) WHERE status IN ('QUEUED','FAILED_RETRYABLE');
CREATE INDEX IF NOT EXISTS idx_jobs_docver ON ingestion_jobs (document_version_id, created_at DESC);

-- 6. Incidents (core aggregate)
CREATE TABLE IF NOT EXISTS incidents (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    primary_doc_ver_id  UUID REFERENCES document_versions(id),
    incident_date       DATE,
    country_code        CHAR(2),
    industry_naics      TEXT,
    facility_type       TEXT,
    title               TEXT NOT NULL,
    summary_text        TEXT,
    summary_tsv         TSVECTOR GENERATED ALWAYS AS (
                            to_tsvector('english', coalesce(title, '') || ' ' || coalesce(summary_text, ''))
                        ) STORED,
    summary_embedding   VECTOR(384),
    embedding_model     TEXT,
    fatalities_count    INT CHECK (fatalities_count >= 0),
    injuries_count      INT CHECK (injuries_count >= 0),
    verification_status TEXT NOT NULL DEFAULT 'AI_PROPOSED_HIGH'
        CHECK (verification_status IN ('AI_PROPOSED_HIGH','NEEDS_REVIEW','VERIFIED','REJECTED')),
    row_version         INT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_incidents_tsv ON incidents USING GIN (summary_tsv);
CREATE INDEX IF NOT EXISTS idx_incidents_emb_hnsw ON incidents USING hnsw (summary_embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);
CREATE INDEX IF NOT EXISTS idx_incidents_filter ON incidents (incident_date, industry_naics, verification_status);

-- 7. Canonical Knowledge Graph Entities & Alias Resolution
CREATE TABLE IF NOT EXISTS canonical_entities (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type     TEXT NOT NULL CHECK (entity_type IN (
                        'EQUIPMENT_CLASS','CHEMICAL','FAILURE_MECHANISM',
                        'CONTRIBUTING_FACTOR','BARRIER_TYPE','HAZARD_CLASS',
                        'OPERATION_PHASE','PREVENTIVE_ACTION_TYPE','STANDARD_REF'
                    )),
    canonical_name  TEXT NOT NULL,
    external_code   TEXT,
    description     TEXT,
    UNIQUE (entity_type, canonical_name)
);

CREATE TABLE IF NOT EXISTS entity_aliases (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_id       UUID NOT NULL REFERENCES canonical_entities(id) ON DELETE CASCADE,
    alias_norm      TEXT NOT NULL,
    source          TEXT NOT NULL CHECK (source IN ('SEED_TAXONOMY','AUTO_MATCHED','HUMAN_MERGED')),
    UNIQUE (alias_norm, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_aliases_trgm ON entity_aliases USING GIN (alias_norm gin_trgm_ops);

-- 8. Provenance-Reified Claims (NEVER destructively overwrite conflicting assertions)
CREATE TABLE IF NOT EXISTS extracted_claims (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    extraction_run_id   UUID NOT NULL REFERENCES extraction_runs(id),
    incident_id         UUID NOT NULL REFERENCES incidents(id),
    claim_kind          TEXT NOT NULL CHECK (claim_kind IN ('ATTRIBUTE','ENTITY_MENTION','CAUSAL_EDGE','BARRIER_STATE','RECOMMENDATION','TIMELINE_EVENT')),
    subject_entity_id   UUID REFERENCES canonical_entities(id),
    subject_label       TEXT NOT NULL,
    predicate           TEXT NOT NULL,
    object_entity_id    UUID REFERENCES canonical_entities(id),
    object_label        TEXT NOT NULL,
    polarity            TEXT NOT NULL DEFAULT 'AFFIRMED' CHECK (polarity IN ('AFFIRMED','NEGATED','RULED_OUT','UNCERTAIN')),
    numeric_value       DOUBLE PRECISION,
    numeric_unit        TEXT,
    event_time_iso      TEXT,
    span_match_score    DOUBLE PRECISION NOT NULL CHECK (span_match_score BETWEEN 0 AND 1),
    nli_entail_prob     DOUBLE PRECISION CHECK (nli_entail_prob BETWEEN 0 AND 1),
    nli_contra_prob     DOUBLE PRECISION CHECK (nli_contra_prob BETWEEN 0 AND 1),
    nonconformity_score DOUBLE PRECISION,
    conformal_band      TEXT NOT NULL CHECK (conformal_band IN ('PROPOSED_HIGH','NEEDS_REVIEW','ABSTAINED')),
    verification_status TEXT NOT NULL DEFAULT 'NEEDS_REVIEW'
        CHECK (verification_status IN ('AI_PROPOSED_HIGH','NEEDS_REVIEW','ABSTAINED','VERIFIED','REJECTED','SUPERSEDED')),
    claim_embedding     VECTOR(384),
    created_by_user_id  UUID REFERENCES app_users(id),
    row_version         INT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_claims_queue ON extracted_claims (verification_status, conformal_band, nonconformity_score DESC);
CREATE INDEX IF NOT EXISTS idx_claims_incident ON extracted_claims (incident_id, claim_kind);
CREATE INDEX IF NOT EXISTS idx_claims_entities ON extracted_claims (subject_entity_id, predicate, object_entity_id);
CREATE INDEX IF NOT EXISTS idx_claims_emb_hnsw ON extracted_claims USING hnsw (claim_embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

-- 9. Mandatory Evidence Anchors
CREATE TABLE IF NOT EXISTS claim_evidence_spans (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_id            UUID NOT NULL REFERENCES extracted_claims(id) ON DELETE CASCADE,
    document_version_id UUID NOT NULL REFERENCES document_versions(id),
    block_id            UUID NOT NULL REFERENCES document_blocks(id),
    page_no             INT NOT NULL CHECK (page_no >= 1),
    char_start          INT NOT NULL CHECK (char_start >= 0),
    char_end            INT NOT NULL CHECK (char_end > char_start),
    quote_verbatim      TEXT NOT NULL,
    bbox_json           JSONB
);
CREATE INDEX IF NOT EXISTS idx_spans_claim ON claim_evidence_spans (claim_id);

-- 10. Query-Optimized Materialized Graph Edges
CREATE TABLE IF NOT EXISTS graph_edges (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_id            UUID NOT NULL UNIQUE REFERENCES extracted_claims(id) ON DELETE CASCADE,
    incident_id         UUID NOT NULL REFERENCES incidents(id),
    src_entity_id       UUID NOT NULL REFERENCES canonical_entities(id),
    relation_type       TEXT NOT NULL,
    dst_entity_id       UUID NOT NULL REFERENCES canonical_entities(id),
    edge_weight         DOUBLE PRECISION NOT NULL CHECK (edge_weight BETWEEN 0 AND 1),
    verification_status TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_src ON graph_edges (src_entity_id, relation_type, verification_status);
CREATE INDEX IF NOT EXISTS idx_edges_dst ON graph_edges (dst_entity_id, relation_type, verification_status);
CREATE INDEX IF NOT EXISTS idx_edges_incident ON graph_edges (incident_id);

-- 11. Inter-Report Contradictions & Version Conflicts
CREATE TABLE IF NOT EXISTS contradictions (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_a_id          UUID NOT NULL REFERENCES extracted_claims(id),
    claim_b_id          UUID NOT NULL REFERENCES extracted_claims(id),
    conflict_type       TEXT NOT NULL CHECK (conflict_type IN ('NUMERIC_MISMATCH','POLARITY_REVERSAL','CAUSAL_DISAGREEMENT','TEMPORAL_CONFLICT','NLI_CONTRADICTION','SUPERSEDED_REVISION')),
    rule_score          DOUBLE PRECISION,
    nli_contra_score    DOUBLE PRECISION,
    severity            TEXT NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH')),
    resolution_status   TEXT NOT NULL DEFAULT 'OPEN' CHECK (resolution_status IN ('OPEN','CONFIRMED_CONFLICT','FALSE_POSITIVE','RESOLVED_A_WINS','RESOLVED_B_WINS','QUALIFIED_COEXIST')),
    resolution_note     TEXT,
    resolved_by         UUID REFERENCES app_users(id),
    resolved_at         TIMESTAMPTZ,
    row_version         INT NOT NULL DEFAULT 1,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (claim_a_id < claim_b_id),
    UNIQUE (claim_a_id, claim_b_id)
);

-- 12. Append-Only HITL Review Decisions
CREATE TABLE IF NOT EXISTS review_decisions (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_id        UUID NOT NULL REFERENCES extracted_claims(id),
    reviewer_id     UUID NOT NULL REFERENCES app_users(id),
    decision        TEXT NOT NULL CHECK (decision IN ('APPROVE','REJECT','EDIT_AND_APPROVE','MARK_NEEDS_DISCUSSION')),
    previous_status TEXT NOT NULL,
    new_status      TEXT NOT NULL,
    edited_payload  JSONB,
    rationale       TEXT NOT NULL CHECK (length(trim(rationale)) >= 5),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_decisions_claim ON review_decisions (claim_id, created_at DESC);

-- 13. Evidence-Linked Prevention Checklists
CREATE TABLE IF NOT EXISTS prevention_checklists (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title           TEXT NOT NULL,
    target_context  TEXT,
    status          TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','UNDER_REVIEW','APPROVED','ARCHIVED')),
    created_by      UUID NOT NULL REFERENCES app_users(id),
    approved_by     UUID REFERENCES app_users(id),
    approved_at     TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS prevention_checklist_items (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    checklist_id    UUID NOT NULL REFERENCES prevention_checklists(id) ON DELETE CASCADE,
    source_claim_id UUID NOT NULL REFERENCES extracted_claims(id),
    item_text       TEXT NOT NULL,
    sort_order      INT NOT NULL
);

-- 14. Immutable Audit Log (enforced by database trigger)
CREATE TABLE IF NOT EXISTS audit_log (
    id              BIGSERIAL PRIMARY KEY,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor_user_id   UUID REFERENCES app_users(id),
    actor_role      TEXT,
    action          TEXT NOT NULL,
    entity_type     TEXT NOT NULL,
    entity_id       TEXT NOT NULL,
    before_json     JSONB,
    after_json      JSONB,
    trace_id        CHAR(32),
    ip_hash         TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log (occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log (entity_type, entity_id);

CREATE OR REPLACE FUNCTION deny_audit_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'audit_log is append-only; % is forbidden', TG_OP;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_immutable ON audit_log;
CREATE TRIGGER trg_audit_immutable
BEFORE UPDATE OR DELETE ON audit_log
FOR EACH ROW EXECUTE FUNCTION deny_audit_mutation();

-- 15. Reproducible Experiment Registry
CREATE TABLE IF NOT EXISTS experiment_runs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_name TEXT NOT NULL,
    git_sha         TEXT NOT NULL,
    dataset_hash    TEXT NOT NULL,
    config_json     JSONB NOT NULL,
    metrics_json    JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
