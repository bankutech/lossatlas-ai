-- LossAtlas AI — Migration 006: Production Hardening, Idempotency, Orphan Tracking, Invites & Contradiction Lifecycle

-- 1. Job stage/progress tracking for live ingestion visibility
ALTER TABLE ingestion_jobs
    ADD COLUMN IF NOT EXISTS progress_stage TEXT,
    ADD COLUMN IF NOT EXISTS progress_pct INT NOT NULL DEFAULT 0;

-- 2. User onboarding / forced password rotation & single-use invite tokens
ALTER TABLE app_users
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS user_invites (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email        TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role         TEXT NOT NULL CHECK (role IN ('VIEWER','ENGINEER','REVIEWER','ADMIN')),
    token_hash   TEXT NOT NULL UNIQUE,
    invited_by   UUID REFERENCES app_users(id),
    expires_at   TIMESTAMPTZ NOT NULL,
    accepted_at  TIMESTAMPTZ,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_user_invites_email ON user_invites (lower(email));

-- 3. Storage upload staging ledger (for orphan blob reclamation after mid-upload crashes)
CREATE TABLE IF NOT EXISTS upload_blobs (
    blob_key    TEXT PRIMARY KEY,
    status      TEXT NOT NULL CHECK (status IN ('PENDING','COMMITTED','DELETED')),
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_upload_blobs_pending ON upload_blobs (status, created_at) WHERE status = 'PENDING';

-- 4. Mutating REST endpoint idempotency ledger
CREATE TABLE IF NOT EXISTS api_idempotency (
    idempotency_key TEXT NOT NULL,
    endpoint        TEXT NOT NULL,
    actor_user_id   UUID NOT NULL,
    status_code     INT NOT NULL,
    response_json   JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (idempotency_key, endpoint, actor_user_id)
);

-- 5. Allow automated terminal states when source claims are rejected or superseded
DO $$
DECLARE
    cname TEXT;
BEGIN
    SELECT conname INTO cname
    FROM pg_constraint
    WHERE conrelid = 'contradictions'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%resolution_status%';
    IF cname IS NOT NULL THEN
        EXECUTE format('ALTER TABLE contradictions DROP CONSTRAINT %I', cname);
    END IF;
END $$;

ALTER TABLE contradictions
    ADD CONSTRAINT chk_contradictions_resolution_status
    CHECK (resolution_status IN (
        'OPEN', 'CONFIRMED_CONFLICT', 'FALSE_POSITIVE',
        'RESOLVED_A_WINS', 'RESOLVED_B_WINS', 'QUALIFIED_COEXIST',
        'AUTO_CLOSED_CLAIM_REJECTED', 'AUTO_CLOSED_SUPERSEDED'
    ));

-- 6. Supporting indexes for filtered search and open contradiction reconciliation
CREATE INDEX IF NOT EXISTS idx_contradictions_open_claims
    ON contradictions (claim_a_id, claim_b_id)
    WHERE resolution_status = 'OPEN';

CREATE INDEX IF NOT EXISTS idx_incidents_date
    ON incidents (incident_date DESC)
    WHERE incident_date IS NOT NULL;
