from __future__ import annotations

import importlib
import os

from fastapi.testclient import TestClient

from app.contradictions import ClaimRecord, detect_contradictions
from app.db_conn import parse_database_url


def test_parse_database_url_handles_ssl_and_encoded_password():
    p = parse_database_url("postgresql://user_1:p%40ss%23word@db.example.com:6432/lossatlas?sslmode=require")
    assert p.host == "db.example.com"
    assert p.port == 6432
    assert p.database == "lossatlas"
    assert p.user == "user_1"
    assert p.password == "p@ss#word"
    assert p.sslmode == "require"


def test_internal_health_and_readiness_ok():
    os.environ["LOSSATLAS_ENV"] = "development"
    os.environ["INTERNAL_SERVICE_TOKEN"] = "test-internal-secret-token-12345"
    import app.config as cfg
    import app.main as main_mod

    importlib.reload(cfg)
    importlib.reload(main_mod)

    client = TestClient(main_mod.app)
    r = client.get("/internal/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"

    rr = client.get("/internal/health/ready")
    assert rr.status_code == 200
    assert rr.json()["status"] == "ready"


def test_internal_embed_rejects_missing_or_wrong_token():
    os.environ["LOSSATLAS_ENV"] = "development"
    os.environ["INTERNAL_SERVICE_TOKEN"] = "test-internal-secret-token-12345"
    import app.config as cfg
    import app.main as main_mod

    importlib.reload(cfg)
    importlib.reload(main_mod)

    client = TestClient(main_mod.app)
    assert client.post("/internal/embed", json={"text": "test"}).status_code == 401
    assert client.post("/internal/embed", json={"text": "test"}, headers={"X-Internal-Token": "wrong"}).status_code == 401

    ok = client.post(
        "/internal/embed",
        json={"text": "ammonia reactor pressure relief valve"},
        headers={"X-Internal-Token": "test-internal-secret-token-12345"},
    )
    assert ok.status_code == 200
    body = ok.json()
    assert body["dim"] == 384
    assert len(body["embedding"]) == 384


def test_internal_embed_rejects_empty_text_422():
    os.environ["INTERNAL_SERVICE_TOKEN"] = "test-internal-secret-token-12345"
    import app.config as cfg
    import app.main as main_mod

    importlib.reload(cfg)
    importlib.reload(main_mod)

    client = TestClient(main_mod.app)
    resp = client.post(
        "/internal/embed",
        json={"text": ""},
        headers={"X-Internal-Token": "test-internal-secret-token-12345"},
    )
    assert resp.status_code == 422


def test_pressure_unit_conversion_avoids_false_positive_and_catches_real_mismatch():
    no_conflict = [
        ClaimRecord("a", "inc-p", "d1", 1, "Pipeline", "MEASURED_QUANTITY", "10 bar", "AFFIRMED", 10.0, "bar"),
        ClaimRecord("b", "inc-p", "d2", 1, "Pipeline", "MEASURED_QUANTITY", "145 psi", "AFFIRMED", 145.0, "psi"),
    ]
    assert len(detect_contradictions(no_conflict)) == 0

    real_conflict = [
        ClaimRecord("a", "inc-p", "d1", 1, "Pipeline", "MEASURED_QUANTITY", "10 bar", "AFFIRMED", 10.0, "bar"),
        ClaimRecord("b", "inc-p", "d2", 1, "Pipeline", "MEASURED_QUANTITY", "300 psi", "AFFIRMED", 300.0, "psi"),
    ]
    found = detect_contradictions(real_conflict)
    assert len(found) == 1
    assert found[0].conflict_type == "NUMERIC_MISMATCH"


def test_internal_embed_rejects_whitespace_422():
    os.environ["INTERNAL_SERVICE_TOKEN"] = "test-internal-secret-token-12345"
    import app.config as cfg
    import app.main as main_mod

    importlib.reload(cfg)
    importlib.reload(main_mod)

    client = TestClient(main_mod.app)
    resp = client.post(
        "/internal/embed",
        json={"text": "    \t\n  "},
        headers={"X-Internal-Token": "test-internal-secret-token-12345"},
    )
    assert resp.status_code == 422


def test_internal_health_ready_checks_db_when_enabled(monkeypatch):
    os.environ["LOSSATLAS_ENV"] = "development"
    os.environ["LOSSATLAS_CHECK_DB_READY"] = "true"
    os.environ["INTERNAL_SERVICE_TOKEN"] = "test-internal-secret-token-12345"
    import app.config as cfg
    import app.main as main_mod

    importlib.reload(cfg)
    importlib.reload(main_mod)
    monkeypatch.setattr(main_mod, "open_pg_connection", lambda *_args, **_kw: (_ for _ in ()).throw(RuntimeError("db down")))

    try:
        client = TestClient(main_mod.app)
        resp = client.get("/internal/health/ready")
        assert resp.status_code == 503
        assert resp.json()["status"] == "not_ready"
    finally:
        os.environ.pop("LOSSATLAS_CHECK_DB_READY", None)


def test_title_extraction_skips_generic_headings():
    from app.extractors import RuleSchemaExtractor
    from app.schemas import ParsedBlock, ParsedDocument

    doc = ParsedDocument(
        page_count=1,
        is_ocr_applied=False,
        parser_version="test",
        full_text="1. Executive Summary\nSYNTHETIC DEMO REPORT: Ammonia Valve Failure\nAmmonia valve failed due to deferred maintenance in the compressor room.",
        blocks=[
            ParsedBlock(page_no=1, block_order=0, block_type="HEADING", section_path="1. Executive Summary", text_content="1. Executive Summary"),
            ParsedBlock(page_no=1, block_order=1, block_type="HEADING", section_path="SYNTHETIC DEMO REPORT: Ammonia Valve Failure", text_content="SYNTHETIC DEMO REPORT: Ammonia Valve Failure"),
            ParsedBlock(page_no=1, block_order=2, block_type="PARAGRAPH", section_path=None, text_content="Ammonia valve failed due to deferred maintenance in the compressor room."),
        ],
    )
    ext = RuleSchemaExtractor().extract(doc, fallback_title="synthetic_01_raw_slug")
    assert ext.title == "SYNTHETIC DEMO REPORT: Ammonia Valve Failure"

    explicit_ext = RuleSchemaExtractor().extract(doc, fallback_title="Custom Engineering Title")
    assert explicit_ext.title == "Custom Engineering Title"


def test_worker_persist_job_failure_reconnects(monkeypatch):
    import app.worker as worker_mod
    from app.db import ClaimedJob

    calls: list[str] = []
    job = ClaimedJob("j1", "dv1", "d1", 1, "t", "k", 1, 3, "tr1")

    def fake_fail(conn, j, code, detail, permanent):
        calls.append(f"{conn}:{code}:{permanent}")
        if conn == "stale-conn":
            raise RuntimeError("socket closed")

    monkeypatch.setattr(worker_mod, "fail_job", fake_fail)
    monkeypatch.setattr(worker_mod, "open_pg_connection", lambda *_a, **_kw: "fresh-conn")

    new_conn = worker_mod._persist_job_failure("stale-conn", job, "TRANSIENT_ERROR", "boom", permanent=False)
    assert new_conn == "fresh-conn"
    assert calls == ["stale-conn:TRANSIENT_ERROR:False", "fresh-conn:TRANSIENT_ERROR:False"]


def test_worker_exception_classification_distinguishes_permanent_vs_retryable():
    import app.worker as worker_mod
    from app.schemas import PermanentIngestionError

    code_p, _, is_perm_p = worker_mod._classify_exception(PermanentIngestionError("PDF_ENCRYPTED: Locked"))
    assert code_p == "PDF_ENCRYPTED"
    assert is_perm_p is True

    code_v, _, is_perm_v = worker_mod._classify_exception(ValueError("Unexpected LLM JSON shape"))
    assert code_v == "TRANSIENT_VALUE_ERROR"
    assert is_perm_v is False


def test_sanitize_pdf_and_redact_pii():
    import pymupdf as fitz
    from app.parsing import redact_pii, sanitize_pdf_active_content

    redacted = redact_pii("Operator jane.doe@plant.example (Badge ID: EMP-4421, tel 713-555-0199) called supervisor.")
    assert "[REDACTED_EMAIL]" in redacted
    assert "[REDACTED_ID]" in redacted
    assert "[REDACTED_PHONE]" in redacted

    doc = fitz.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Safe plant report content.")
    doc.xref_set_key(doc.pdf_catalog(), "OpenAction", "<< /S /JavaScript /JS (app.alert('xss')) >>")
    raw = doc.tobytes()
    doc.close()

    clean_bytes, stripped = sanitize_pdf_active_content(raw)
    assert stripped >= 1
    assert b"/JavaScript" not in clean_bytes


def test_contradictions_matches_asset_tag_and_canonical_aliases():
    claims = [
        ClaimRecord("a", "inc-alias", "d1", 1, "Tank T-101", "MEASURED_QUANTITY", "500 lb", "AFFIRMED", 500.0, "lb"),
        ClaimRecord("b", "inc-alias", "d2", 1, "T-101 Atmospheric Storage Tank", "MEASURED_QUANTITY", "1500 lb", "AFFIRMED", 1500.0, "lb"),
    ]
    found = detect_contradictions(claims)
    assert len(found) == 1
    assert found[0].conflict_type == "NUMERIC_MISMATCH"

