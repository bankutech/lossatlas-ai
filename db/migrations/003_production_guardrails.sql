-- LossAtlas AI — Migration 003: Epistemic DB Guardrails, Indexes & Retention Support
-- Enforces at the database layer that AI worker inserts can NEVER directly land as VERIFIED,
-- adds composite operational indexes, and documents least-privilege role setup.

-- 1. Hard DB-level guardrail: INSERT into extracted_claims cannot bypass human review as VERIFIED
--    unless explicitly authored by a human user (created_by_user_id IS NOT NULL).
CREATE OR REPLACE FUNCTION guard_ai_claim_insert() RETURNS trigger AS $$
BEGIN
    IF NEW.verification_status = 'VERIFIED' AND NEW.created_by_user_id IS NULL THEN
        RAISE EXCEPTION 'Security invariant violation: AI-extracted claims cannot be inserted with status VERIFIED';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_guard_ai_claim_insert ON extracted_claims;
CREATE TRIGGER trg_guard_ai_claim_insert
BEFORE INSERT ON extracted_claims
FOR EACH ROW EXECUTE FUNCTION guard_ai_claim_insert();

-- 2. Operational & stale-lease recovery indexes
CREATE INDEX IF NOT EXISTS idx_jobs_stale_lease
    ON ingestion_jobs (lease_expires_at)
    WHERE status = 'RUNNING';

CREATE INDEX IF NOT EXISTS idx_contradictions_open_sev
    ON contradictions (resolution_status, severity, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_docs_not_deleted
    ON documents (created_at DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_claims_incident_status
    ON extracted_claims (incident_id, verification_status);

-- 3. Prevention checklist FK / lookup index
CREATE INDEX IF NOT EXISTS idx_checklist_items_parent
    ON prevention_checklist_items (checklist_id, sort_order);

-- 4. Reference least-privilege roles (provision passwords via secret manager / Key Vault in production):
--    CREATE ROLE lossatlas_api_rw LOGIN PASSWORD '<vault-secret>';
--    CREATE ROLE lossatlas_worker_rw LOGIN PASSWORD '<vault-secret>';
--    GRANT SELECT, INSERT, UPDATE ON documents, document_versions, ingestion_jobs, incidents,
--          canonical_entities, entity_aliases, extracted_claims, claim_evidence_spans,
--          graph_edges, contradictions, review_decisions, prevention_checklists,
--          prevention_checklist_items, app_users TO lossatlas_api_rw;
--    GRANT SELECT, INSERT ON audit_log TO lossatlas_api_rw; -- NO UPDATE/DELETE!
--    GRANT SELECT, UPDATE ON documents, document_versions, ingestion_jobs, incidents TO lossatlas_worker_rw;
--    GRANT SELECT, INSERT, DELETE ON document_blocks TO lossatlas_worker_rw;
--    GRANT SELECT, INSERT ON extraction_runs, canonical_entities, entity_aliases,
--          extracted_claims, claim_evidence_spans, graph_edges, contradictions, audit_log TO lossatlas_worker_rw;
--    REVOKE ALL ON app_users, review_decisions, prevention_checklists, prevention_checklist_items FROM lossatlas_worker_rw;
