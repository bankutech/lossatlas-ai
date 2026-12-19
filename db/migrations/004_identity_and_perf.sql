-- LossAtlas AI — Migration 004: Immediate JWT Revocation + Cursor Pagination & Query Indexes

-- 1. Token version for immediate session revocation on role demotion / deactivation / logout-all
ALTER TABLE app_users
    ADD COLUMN IF NOT EXISTS token_version INT NOT NULL DEFAULT 1;

-- 2. Covering / composite indexes for LATERAL document queries, cursor pagination, and graph motif search
CREATE INDEX IF NOT EXISTS idx_doc_versions_doc_ver_desc
    ON document_versions (document_id, version_no DESC);

CREATE INDEX IF NOT EXISTS idx_incidents_cursor
    ON incidents (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_documents_cursor
    ON documents (created_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_edges_status_inc
    ON graph_edges (verification_status, incident_id, src_entity_id, relation_type, dst_entity_id);
