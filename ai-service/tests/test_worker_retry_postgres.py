from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlparse, urlunparse

import pg8000.native
import pytest

from app import config, db
from app.db_conn import open_pg_connection, transaction
from app.embeddings import LexicalHashEmbedder
from app.pipeline import PipelineOutput, run_ingestion_pipeline
from app.schemas import CandidateClaim, ParsedBlock, ParsedDocument, VerifiedClaim

REPO_ROOT = Path(__file__).resolve().parents[2]
TEST_DB_NAME = "lossatlas_retry_test"


def _load_dotenv_database_url() -> str:
    env_val = os.getenv("LOSSATLAS_TEST_DATABASE_URL") or os.getenv("DATABASE_URL")
    if env_val:
        return env_val
    dotenv = REPO_ROOT / ".env"
    if dotenv.exists():
        for raw in dotenv.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            if k.strip() == "DATABASE_URL":
                return v.strip().strip('"').strip("'")
    return ""


def _with_dbname(url: str, dbname: str) -> str:
    parsed = urlparse(url)
    return urlunparse(parsed._replace(path=f"/{dbname}"))


def _find_psql() -> str | None:
    bundled = REPO_ROOT / "data" / "pgsql" / "bin" / "psql.exe"
    if bundled.exists():
        return str(bundled)
    return shutil.which("psql")


def _open_native(url: str) -> pg8000.native.Connection:
    p = urlparse(url)
    return pg8000.native.Connection(
        user=p.username or "postgres",
        password=p.password or "",
        host=p.hostname or "127.0.0.1",
        port=p.port or 5432,
        database=(p.path or "/postgres").lstrip("/"),
    )


def _apply_migrations(test_db_url: str) -> None:
    migrations = sorted((REPO_ROOT / "db" / "migrations").glob("*.sql"))
    assert migrations, "No SQL migrations found under db/migrations"
    psql_exe = _find_psql()
    if psql_exe:
        p = urlparse(test_db_url)
        env = dict(os.environ)
        if p.password:
            env["PGPASSWORD"] = p.password
        for mig in migrations:
            cmd = [
                psql_exe,
                "-h",
                p.hostname or "127.0.0.1",
                "-p",
                str(p.port or 5432),
                "-U",
                p.username or "postgres",
                "-d",
                (p.path or "/postgres").lstrip("/"),
                "-v",
                "ON_ERROR_STOP=1",
                "-f",
                str(mig),
            ]
            res = subprocess.run(cmd, env=env, capture_output=True, text=True)
            if res.returncode != 0:
                raise RuntimeError(f"Migration {mig.name} failed:\n{res.stderr}\n{res.stdout}")
    else:
        conn = _open_native(test_db_url)
        try:
            for mig in migrations:
                conn.run(mig.read_text(encoding="utf-8"))
        finally:
            conn.close()


@pytest.fixture(scope="module")
def pg_env():
    require_pg = os.getenv("LOSSATLAS_RUN_PG_TESTS") == "1"
    base_url = _load_dotenv_database_url()
    if not base_url:
        if require_pg:
            pytest.fail("LOSSATLAS_RUN_PG_TESTS=1 but DATABASE_URL is not configured.")
        pytest.skip("DATABASE_URL not configured; skipping live PostgreSQL worker retry tests.")

    explicit_test_url = os.getenv("LOSSATLAS_TEST_DATABASE_URL")
    created_db = False
    try:
        probe = open_pg_connection(base_url, timeout=4.0)
        probe.close()
    except Exception as exc:
        if require_pg:
            pytest.fail(f"LOSSATLAS_RUN_PG_TESTS=1 but PostgreSQL is unreachable: {exc}")
        pytest.skip(f"PostgreSQL unreachable ({exc}); skipping live PostgreSQL worker retry tests.")

    if explicit_test_url:
        test_url = explicit_test_url
    else:
        test_url = _with_dbname(base_url, TEST_DB_NAME)
        admin_conn = _open_native(base_url)
        try:
            admin_conn.run(
                f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                f"WHERE datname = '{TEST_DB_NAME}' AND pid <> pg_backend_pid()"
            )
            admin_conn.run(f'DROP DATABASE IF EXISTS "{TEST_DB_NAME}"')
            admin_conn.run(f'CREATE DATABASE "{TEST_DB_NAME}"')
            created_db = True
        finally:
            admin_conn.close()
        _apply_migrations(test_url)

    conn = open_pg_connection(test_url, timeout=5.0)
    try:
        with transaction(conn):
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    INSERT INTO app_users (email, display_name, password_hash, role)
                    VALUES ('retry-tester@lossatlas.local', 'Retry Tester', 'not-used-for-login', 'ADMIN')
                    ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
                    RETURNING id::text
                    """
                )
                user_id = cur.fetchone()[0]
            finally:
                cur.close()
    finally:
        conn.close()

    try:
        yield {"db_url": test_url, "user_id": user_id}
    finally:
        if created_db:
            admin_conn = _open_native(base_url)
            try:
                admin_conn.run(
                    f"SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                    f"WHERE datname = '{TEST_DB_NAME}' AND pid <> pg_backend_pid()"
                )
                admin_conn.run(f'DROP DATABASE IF EXISTS "{TEST_DB_NAME}"')
            finally:
                admin_conn.close()


@pytest.fixture()
def clean_jobs(pg_env):
    conn = open_pg_connection(pg_env["db_url"], timeout=5.0)
    try:
        with transaction(conn):
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    TRUNCATE TABLE
                        claim_evidence_spans,
                        graph_edges,
                        contradictions,
                        review_decisions,
                        prevention_checklist_items,
                        prevention_checklists,
                        extracted_claims,
                        extraction_runs,
                        document_blocks,
                        incidents,
                        ingestion_jobs,
                        document_versions,
                        documents
                    RESTART IDENTITY CASCADE
                    """
                )
            finally:
                cur.close()
    finally:
        conn.close()
    return pg_env


def _seed_job(
    db_url: str,
    user_id: str,
    *,
    title: str = "Reactor Relief Valve Overpressure Report",
    status: str = "QUEUED",
    attempt_count: int = 0,
    max_attempts: int = 3,
    next_run_offset_seconds: float = 0.0,
    worker_id: str | None = None,
    lease_offset_seconds: float | None = None,
    blob_key: str = "pdfs/aa/sample.pdf",
) -> dict[str, str]:
    sha = hashlib.sha256(f"{title}:{uuid.uuid4()}".encode("utf-8")).hexdigest()
    idem = uuid.uuid4().hex
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        with transaction(conn):
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    INSERT INTO documents (source_agency, external_ref_id, title, license_tag, created_by)
                    VALUES ('OTHER', %s, %s, 'US-PUBLIC-DOMAIN', %s)
                    RETURNING id::text
                    """,
                    (f"REF-{uuid.uuid4().hex[:8]}", title, user_id),
                )
                doc_id = cur.fetchone()[0]

                cur.execute(
                    """
                    INSERT INTO document_versions (
                        document_id, version_no, doc_stage, sha256_hex,
                        blob_key, original_filename, mime_type, byte_size, page_count, uploaded_by
                    )
                    VALUES (%s, 1, 'FINAL', %s, %s, 'sample.pdf', 'application/pdf', 2048, 1, %s)
                    RETURNING id::text
                    """,
                    (doc_id, sha, blob_key, user_id),
                )
                dv_id = cur.fetchone()[0]

                cur.execute(
                    """
                    INSERT INTO ingestion_jobs (
                        document_version_id, idempotency_key, status, attempt_count, max_attempts,
                        next_run_at, worker_id, lease_expires_at, trace_id
                    )
                    VALUES (
                        %s, %s, %s, %s, %s,
                        now() + make_interval(secs => %s::double precision),
                        %s,
                        CASE WHEN %s::double precision IS NULL THEN NULL ELSE now() + make_interval(secs => %s::double precision) END,
                        %s
                    )
                    RETURNING id::text
                    """,
                    (
                        dv_id,
                        idem,
                        status,
                        attempt_count,
                        max_attempts,
                        next_run_offset_seconds,
                        worker_id,
                        lease_offset_seconds,
                        lease_offset_seconds,
                        uuid.uuid4().hex,
                    ),
                )
                job_id = cur.fetchone()[0]
            finally:
                cur.close()
    finally:
        conn.close()

    return {"document_id": doc_id, "document_version_id": dv_id, "job_id": job_id}


def _fetch_job_row(db_url: str, job_id: str) -> dict[str, Any]:
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT id::text, document_version_id::text, status, attempt_count, max_attempts,
                   next_run_at, worker_id, lease_expires_at, heartbeat_at, error_code, error_detail,
                   created_at, updated_at
            FROM ingestion_jobs WHERE id = %s
            """,
            (job_id,),
        )
        row = cur.fetchone()
        cols = [d[0] for d in cur.description]
        cur.close()
        conn.rollback()
        return dict(zip(cols, row)) if row else {}
    finally:
        conn.close()


def _build_synthetic_output(title: str = "Reactor Relief Valve Overpressure Report") -> PipelineOutput:
    quote = "Deferred maintenance on the pressure relief valve contributed to overpressure inside the ammonia reactor."
    parsed = ParsedDocument(
        page_count=1,
        is_ocr_applied=False,
        parser_version="test-synthetic-v1",
        blocks=[
            ParsedBlock(
                page_no=1,
                block_order=0,
                block_type="PARAGRAPH",
                section_path="1. Findings",
                text_content=quote,
                bbox={"x0": 36.0, "y0": 100.0, "x1": 540.0, "y1": 130.0, "unit": "pt"},
            )
        ],
        full_text=quote,
    )
    claim = VerifiedClaim(
        claim=CandidateClaim(
            claim_kind="CAUSAL_EDGE",
            subject_label="Deferred Maintenance",
            subject_type="CONTRIBUTING_FACTOR",
            predicate="CONTRIBUTED_TO",
            object_label="Overpressure",
            object_type="FAILURE_MECHANISM",
            polarity="AFFIRMED",
            page_no=1,
            block_order=0,
            evidence_quote=quote,
        ),
        block_index=0,
        char_start=0,
        char_end=len(quote),
        quote_verbatim=quote,
        span_match_score=1.0,
        bbox={"x0": 36.0, "y0": 100.0, "x1": 540.0, "y1": 130.0, "unit": "pt"},
        nli_entail_prob=0.92,
        nli_contra_prob=0.03,
        nonconformity_score=0.08,
        conformal_band="PROPOSED_HIGH",
        verification_status="AI_PROPOSED_HIGH",
    )
    embedder = LexicalHashEmbedder(dim=384)
    return PipelineOutput(
        parsed=parsed,
        title=title,
        summary_text=quote,
        incident_date="2025-05-01",
        country_code="US",
        industry_naics="3251",
        facility_type="Chemical Plant",
        fatalities_count=0,
        injuries_count=1,
        simhash_64=123456789,
        extractor_model="test-rule-extractor",
        verifier_model="test-nli-verifier",
        embedding_model=embedder.model_name,
        calibrator_version="conformal-test-v1",
        tau_low=0.35,
        tau_high=0.65,
        dropped_unanchored=0,
        latency_ms=15,
        claims=[claim],
        block_embeddings=embedder.embed([quote]),
        summary_embedding=embedder.embed([f"{title} {quote}"])[0],
        claim_embeddings=embedder.embed([quote]),
    )


def _make_cfg(db_url: str, worker_id: str) -> config.Settings:
    return config.Settings(
        database_url=db_url,
        internal_token="test-internal",
        local_storage_path=str(REPO_ROOT / "storage"),
        parser_backend="pymupdf",
        extractor_backend="rule_schema",
        embedder_backend="lexical_hash",
        embed_model_name="lexical-hash-fallback-384",
        embed_dim=384,
        verifier_backend="heuristic",
        nli_model_name="heuristic",
        llm_base_url="",
        llm_model="",
        llm_api_key="",
        worker_id=worker_id,
        lease_seconds=120,
        poll_interval_seconds=0.5,
        max_pdf_pages=25,
    )


def test_01_failed_job_becomes_retry_eligible(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids = _seed_job(db_url, clean_jobs["user_id"], max_attempts=3)

    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        claimed_1 = db.claim_next_job(conn, "worker-a", lease_seconds=60)
        assert claimed_1 is not None and claimed_1.job_id == ids["job_id"]
        assert db.fail_job(conn, claimed_1, "TRANSIENT_IO", "temporary network hiccup", permanent=False) is True

        mid = _fetch_job_row(db_url, ids["job_id"])
        assert mid["status"] == "FAILED_RETRYABLE"
        assert mid["attempt_count"] == 1
        assert mid["worker_id"] == "worker-a"
        assert mid["lease_expires_at"] is None
        assert mid["error_code"] == "TRANSIENT_IO"

        with transaction(conn):
            cur = conn.cursor()
            cur.execute("UPDATE ingestion_jobs SET next_run_at = now() - interval '1 second' WHERE id = %s", (ids["job_id"],))
            cur.close()

        claimed_2 = db.claim_next_job(conn, "worker-b", lease_seconds=60)
        assert claimed_2 is not None
        assert claimed_2.job_id == ids["job_id"]
        assert claimed_2.attempt_count == 2
        assert claimed_2.worker_id == "worker-b"
    finally:
        conn.close()


def test_02_worker_picks_up_retried_job_without_fk_violation(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids = _seed_job(db_url, clean_jobs["user_id"], max_attempts=3)
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        c1 = db.claim_next_job(conn, "worker-1", 60)
        assert c1 is not None
        db.persist_pipeline_output(conn, c1, _build_synthetic_output(), _make_cfg(db_url, "worker-1"))

        with transaction(conn):
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET status = 'FAILED_PERMANENT', attempt_count = 3, max_attempts = 3,
                        error_code = 'SIMULATED_EXHAUSTION', error_detail = 'retry test'
                    WHERE id = %s
                    """,
                    (ids["job_id"],),
                )
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET status = 'QUEUED', attempt_count = 0, next_run_at = now(),
                        worker_id = NULL, lease_expires_at = NULL, error_code = NULL, error_detail = NULL,
                        updated_at = now()
                    WHERE id = %s
                    """,
                    (ids["job_id"],),
                )
            finally:
                cur.close()

        c2 = db.claim_next_job(conn, "worker-2", 60)
        assert c2 is not None and c2.attempt_count == 1
        result = db.persist_pipeline_output(conn, c2, _build_synthetic_output(), _make_cfg(db_url, "worker-2"))
        assert result.get("incident_id") is not None

        row = _fetch_job_row(db_url, ids["job_id"])
        assert row["status"] == "SUCCEEDED"
        assert row["attempt_count"] == 1

        cur = conn.cursor()
        cur.execute(
            "SELECT verification_status, count(*) FROM extracted_claims GROUP BY verification_status"
        )
        counts = dict(cur.fetchall())
        cur.close()
        conn.rollback()
        assert counts.get("SUPERSEDED") == 1
        assert counts.get("AI_PROPOSED_HIGH") == 1
        assert "VERIFIED" not in counts
    finally:
        conn.close()


def test_03_successful_retry_marks_job_completed(clean_jobs, tmp_path):
    db_url = clean_jobs["db_url"]
    sample_pdf = REPO_ROOT / "samples" / "generated" / "synthetic_01_reactor_overpressure_prelim.pdf"
    if not sample_pdf.exists():
        import fitz

        sample_pdf = tmp_path / "retry_real_test.pdf"
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((72, 72), "Deferred maintenance on the pressure relief valve contributed to overpressure.")
        doc.save(str(sample_pdf))
        doc.close()

    ids = _seed_job(
        db_url,
        clean_jobs["user_id"],
        status="FAILED_RETRYABLE",
        attempt_count=1,
        max_attempts=3,
        next_run_offset_seconds=-1.0,
    )
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        claimed = db.claim_next_job(conn, "worker-real", lease_seconds=60)
        assert claimed is not None and claimed.attempt_count == 2

        cfg = _make_cfg(db_url, "worker-real")
        output = run_ingestion_pipeline(sample_pdf, claimed.title, cfg)
        db.persist_pipeline_output(conn, claimed, output, cfg)

        row = _fetch_job_row(db_url, ids["job_id"])
        assert row["status"] == "SUCCEEDED"
        assert row["attempt_count"] == 2
        assert row["worker_id"] == "worker-real"
        assert row["lease_expires_at"] is None
        assert row["error_code"] is None
        assert row["error_detail"] is None

        cur = conn.cursor()
        cur.execute("SELECT verification_status FROM incidents WHERE primary_doc_ver_id = %s", (ids["document_version_id"],))
        inc_row = cur.fetchone()
        cur.close()
        conn.rollback()
        assert inc_row is not None
        assert inc_row[0] != "VERIFIED"
    finally:
        conn.close()


def test_04_retry_counter_increments_correctly(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids = _seed_job(db_url, clean_jobs["user_id"], max_attempts=3)
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        for expected_attempt in (1, 2, 3):
            claimed = db.claim_next_job(conn, f"worker-{expected_attempt}", 60)
            assert claimed is not None
            assert claimed.attempt_count == expected_attempt
            assert _fetch_job_row(db_url, ids["job_id"])["attempt_count"] == expected_attempt

            assert db.fail_job(conn, claimed, f"ERR_{expected_attempt}", "simulated fail", permanent=False) is True
            after = _fetch_job_row(db_url, ids["job_id"])
            assert after["attempt_count"] == expected_attempt
            if expected_attempt < 3:
                assert after["status"] == "FAILED_RETRYABLE"
                with transaction(conn):
                    cur = conn.cursor()
                    cur.execute("UPDATE ingestion_jobs SET next_run_at = now() - interval '1 second' WHERE id = %s", (ids["job_id"],))
                    cur.close()
            else:
                assert after["status"] == "FAILED_PERMANENT"
    finally:
        conn.close()


def test_05_maximum_retry_limit_is_respected(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids = _seed_job(
        db_url,
        clean_jobs["user_id"],
        status="FAILED_RETRYABLE",
        attempt_count=3,
        max_attempts=3,
        next_run_offset_seconds=-10.0,
    )
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        assert db.claim_next_job(conn, "worker-limit", 60) is None
        row = _fetch_job_row(db_url, ids["job_id"])
        assert row["attempt_count"] == 3
        assert row["status"] == "FAILED_RETRYABLE"
    finally:
        conn.close()


def test_06_exhausted_jobs_enter_terminal_failed_permanent_state(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids_a = _seed_job(db_url, clean_jobs["user_id"], max_attempts=3)
    ids_b = _seed_job(
        db_url,
        clean_jobs["user_id"],
        status="RUNNING",
        attempt_count=3,
        max_attempts=3,
        worker_id="crashed-worker",
        lease_offset_seconds=-10.0,
    )

    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        c_a = db.claim_next_job(conn, "worker-a", 60)
        assert c_a is not None and c_a.job_id == ids_a["job_id"]
        assert db.fail_job(conn, c_a, "BLOB_MISSING", "PDF object missing", permanent=True) is True

        row_a = _fetch_job_row(db_url, ids_a["job_id"])
        row_b = _fetch_job_row(db_url, ids_b["job_id"])
        assert row_a["status"] == "FAILED_PERMANENT"
        assert row_a["worker_id"] == "worker-a"
        assert row_a["lease_expires_at"] is None
        assert row_b["status"] == "FAILED_PERMANENT"
        assert row_b["error_code"] == "LEASE_EXPIRED_MAX_ATTEMPTS"
        assert row_b["worker_id"] == "crashed-worker"
        assert row_b["lease_expires_at"] is None

        cur = conn.cursor()
        cur.execute(
            """
            SELECT entity_id, action, after_json->>'error_code'
            FROM audit_log
            WHERE entity_type = 'INGESTION_JOB' AND entity_id IN (%s, %s)
            """,
            (ids_a["job_id"], ids_b["job_id"]),
        )
        audits = {r[0]: (r[1], r[2]) for r in cur.fetchall()}
        cur.close()
        conn.rollback()
        assert audits.get(ids_a["job_id"]) == ("INGESTION_FAILED_PERMANENT", "BLOB_MISSING")
        assert audits.get(ids_b["job_id"]) == ("INGESTION_FAILED_PERMANENT", "LEASE_EXPIRED_MAX_ATTEMPTS")
    finally:
        conn.close()


def test_07_stale_processing_locks_recovered_safely(clean_jobs):
    db_url = clean_jobs["db_url"]
    ids = _seed_job(db_url, clean_jobs["user_id"], max_attempts=3)
    conn_a = open_pg_connection(db_url, timeout=5.0)
    conn_b = open_pg_connection(db_url, timeout=5.0)
    try:
        stale_job = db.claim_next_job(conn_a, "worker-a-stale", lease_seconds=5)
        assert stale_job is not None and stale_job.attempt_count == 1

        with transaction(conn_b):
            cur = conn_b.cursor()
            cur.execute("UPDATE ingestion_jobs SET lease_expires_at = now() - interval '5 seconds' WHERE id = %s", (ids["job_id"],))
            cur.close()

        recovered = db.claim_next_job(conn_b, "worker-b-healthy", lease_seconds=60)
        assert recovered is not None
        assert recovered.job_id == ids["job_id"]
        assert recovered.attempt_count == 2
        assert recovered.worker_id == "worker-b-healthy"

        assert db.heartbeat_job(conn_a, stale_job.job_id, stale_job.worker_id, 60, stale_job.attempt_count) is False
        assert db.fail_job(conn_a, stale_job, "LATE_FAIL", "stale fail should be ignored", permanent=True) is False
        with pytest.raises(RuntimeError, match="Lease lost"):
            db.persist_pipeline_output(conn_a, stale_job, _build_synthetic_output(), _make_cfg(db_url, "worker-a-stale"))

        mid = _fetch_job_row(db_url, ids["job_id"])
        assert mid["status"] == "RUNNING"
        assert mid["worker_id"] == "worker-b-healthy"
        assert mid["attempt_count"] == 2

        db.persist_pipeline_output(conn_b, recovered, _build_synthetic_output(), _make_cfg(db_url, "worker-b-healthy"))
        done = _fetch_job_row(db_url, ids["job_id"])
        assert done["status"] == "SUCCEEDED"
        assert done["attempt_count"] == 2
    finally:
        conn_a.close()
        conn_b.close()


def test_08_concurrent_workers_cannot_claim_same_job(clean_jobs):
    db_url = clean_jobs["db_url"]
    user_id = clean_jobs["user_id"]

    single = _seed_job(db_url, user_id, title="Single Contention Job")
    barrier_1 = threading.Barrier(8)

    def _race_claim(idx: int) -> str | None:
        conn = open_pg_connection(db_url, timeout=5.0)
        try:
            barrier_1.wait(timeout=5.0)
            claimed = db.claim_next_job(conn, f"concurrent-worker-{idx}", lease_seconds=60)
            return claimed.job_id if claimed else None
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=8) as pool:
        winners = [r for r in pool.map(_race_claim, range(8)) if r is not None]

    assert winners == [single["job_id"]]

    batch_ids = {_seed_job(db_url, user_id, title=f"Batch Job {i}")["job_id"] for i in range(6)}
    barrier_2 = threading.Barrier(8)

    def _drain_claims(idx: int) -> list[str]:
        conn = open_pg_connection(db_url, timeout=5.0)
        mine: list[str] = []
        try:
            barrier_2.wait(timeout=5.0)
            while True:
                c = db.claim_next_job(conn, f"batch-worker-{idx}", lease_seconds=60)
                if c is None:
                    break
                mine.append(c.job_id)
            return mine
        finally:
            conn.close()

    with ThreadPoolExecutor(max_workers=8) as pool:
        per_worker = list(pool.map(_drain_claims, range(8)))

    all_claimed = [jid for sub in per_worker for jid in sub]
    assert len(all_claimed) == 6
    assert set(all_claimed) == batch_ids
    assert len(set(all_claimed)) == len(all_claimed)


def test_09_future_scheduled_retries_not_picked_up_prematurely(clean_jobs):
    db_url = clean_jobs["db_url"]
    far_ids = _seed_job(
        db_url,
        clean_jobs["user_id"],
        title="Far Future Backoff",
        status="FAILED_RETRYABLE",
        attempt_count=1,
        max_attempts=3,
        next_run_offset_seconds=20.0,
    )
    soon_ids = _seed_job(
        db_url,
        clean_jobs["user_id"],
        title="Short Backoff",
        status="FAILED_RETRYABLE",
        attempt_count=1,
        max_attempts=3,
        next_run_offset_seconds=1.1,
    )
    conn = open_pg_connection(db_url, timeout=5.0)
    try:
        assert db.claim_next_job(conn, "worker-clock", 60) is None

        time.sleep(1.3)
        claimed = db.claim_next_job(conn, "worker-clock", 60)
        assert claimed is not None
        assert claimed.job_id == soon_ids["job_id"]
        assert claimed.attempt_count == 2

        assert db.claim_next_job(conn, "worker-clock", 60) is None
        assert _fetch_job_row(db_url, far_ids["job_id"])["status"] == "FAILED_RETRYABLE"
    finally:
        conn.close()


def test_10_worker_restarts_do_not_lose_pending_jobs(clean_jobs, monkeypatch):
    db_url = clean_jobs["db_url"]
    monkeypatch.delenv("WORKER_ID", raising=False)
    monkeypatch.setenv("DATABASE_URL", db_url)

    s1 = _make_cfg(db_url, config._default_worker_id())
    s2 = _make_cfg(db_url, config._default_worker_id())
    assert s1.worker_id != s2.worker_id

    j_crashed = _seed_job(db_url, clean_jobs["user_id"], title="In-Flight During Crash")

    conn1 = open_pg_connection(db_url, timeout=5.0)
    try:
        in_flight = db.claim_next_job(conn1, s1.worker_id, lease_seconds=1)
        assert in_flight is not None and in_flight.job_id == j_crashed["job_id"]
    finally:
        conn1.close()

    j_queued = _seed_job(db_url, clean_jobs["user_id"], title="Pending After Restart")
    j_retry = _seed_job(
        db_url,
        clean_jobs["user_id"],
        title="Due Retry After Restart",
        status="FAILED_RETRYABLE",
        attempt_count=1,
        next_run_offset_seconds=-1.0,
    )

    time.sleep(1.2)
    conn2 = open_pg_connection(db_url, timeout=5.0)
    try:
        recovered_ids: set[str] = set()
        while True:
            nxt = db.claim_next_job(conn2, s2.worker_id, lease_seconds=60)
            if nxt is None:
                break
            recovered_ids.add(nxt.job_id)
            db.persist_pipeline_output(conn2, nxt, _build_synthetic_output(nxt.title), s2)

        assert recovered_ids == {j_queued["job_id"], j_retry["job_id"], j_crashed["job_id"]}
        for jid in recovered_ids:
            assert _fetch_job_row(db_url, jid)["status"] == "SUCCEEDED"

        assert db.heartbeat_job(conn2, in_flight.job_id, s1.worker_id, 60, in_flight.attempt_count) is False
    finally:
        conn2.close()
