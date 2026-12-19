-- LossAtlas AI — Migration 005: Account Lockout Security & Soft-Delete Filtering Indexes

ALTER TABLE app_users
    ADD COLUMN IF NOT EXISTS failed_login_attempts INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_graph_edges_entity_incident
    ON graph_edges (incident_id, verification_status);

CREATE INDEX IF NOT EXISTS idx_documents_active_id
    ON documents (id)
    WHERE deleted_at IS NULL;
