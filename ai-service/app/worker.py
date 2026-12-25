from __future__ import annotations

import signal
import threading
import time
from typing import Any

import structlog

from app.config import settings
from app.db import claim_next_job, fail_job, heartbeat_job, persist_pipeline_output, update_job_progress
from app.db_conn import open_pg_connection
from app.pipeline import run_ingestion_pipeline
from app.schemas import PermanentIngestionError
from app.storage import open_pdf_for_processing

log = structlog.get_logger()
_shutdown = False


def _handle_stop(signum, _frame):
    global _shutdown
    _shutdown = True
    log.info("worker_shutdown_requested", signal=signum)


def _run_heartbeat(stop_event: threading.Event, job_id: str, worker_id: str, attempt_count: int) -> None:
    interval = max(10.0, settings.lease_seconds / 3.0)
    hb_conn: Any = None
    try:
        while not stop_event.wait(interval):
            try:
                if hb_conn is None:
                    hb_conn = open_pg_connection(settings.database_url)
                still_owned = heartbeat_job(hb_conn, job_id, worker_id, settings.lease_seconds, attempt_count=attempt_count)
                if not still_owned:
                    log.warning("heartbeat_lease_lost", job_id=job_id, attempt=attempt_count)
                    break
            except Exception:
                log.warning("heartbeat_failed", job_id=job_id)
                if hb_conn is not None:
                    try:
                        hb_conn.close()
                    except Exception:
                        pass
                    hb_conn = None
    finally:
        if hb_conn is not None:
            try:
                hb_conn.close()
            except Exception:
                pass


def _persist_job_failure(conn: Any, job: Any, code: str, detail: str, permanent: bool) -> Any:
    try:
        fail_job(conn, job, code, detail, permanent=permanent)
        return conn
    except Exception:
        log.warning("fail_job_reconnect", job_id=job.job_id)
        try:
            conn.close()
        except Exception:
            pass
        fresh = open_pg_connection(settings.database_url)
        fail_job(fresh, job, code, detail, permanent=permanent)
        return fresh


def _classify_exception(exc: Exception) -> tuple[str, str, bool]:
    if isinstance(exc, PermanentIngestionError):
        msg = str(exc)
        code = msg.split(":", 1)[0] if ":" in msg else "PERMANENT_VALIDATION_ERROR"
        return code, msg, True
    if isinstance(exc, ValueError):
        return "TRANSIENT_VALUE_ERROR", f"{type(exc).__name__}: {exc}", False
    return "TRANSIENT_ERROR", f"{type(exc).__name__}: {exc}", False


def run_worker_loop() -> None:
    signal.signal(signal.SIGINT, _handle_stop)
    signal.signal(signal.SIGTERM, _handle_stop)

    log.info(
        "worker_started",
        worker_id=settings.worker_id,
        env=settings.env,
        parser=settings.parser_backend,
        extractor=settings.extractor_backend,
        embedder=settings.embedder_backend,
        verifier=settings.verifier_backend,
    )

    conn: Any = None
    while not _shutdown:
        try:
            if conn is None:
                conn = open_pg_connection(settings.database_url)

            job = claim_next_job(conn, settings.worker_id, settings.lease_seconds)
            if job is None:
                time.sleep(settings.poll_interval_seconds)
                continue

            owner_id = job.worker_id or settings.worker_id
            log.info("job_claimed", job_id=job.job_id, doc_ver=job.document_version_id, attempt=job.attempt_count, worker_id=owner_id, trace_id=job.trace_id)
            stop_hb = threading.Event()
            hb_thread = threading.Thread(target=_run_heartbeat, args=(stop_hb, job.job_id, owner_id, job.attempt_count), daemon=True)
            hb_thread.start()
            try:
                def report_stage(stage: str, pct: int) -> None:
                    update_job_progress(conn, job.job_id, owner_id, job.attempt_count, stage, pct)

                with open_pdf_for_processing(job.blob_key) as pdf_path:
                    output = run_ingestion_pipeline(
                        pdf_path,
                        fallback_title=job.title,
                        cfg=settings,
                        progress_callback=report_stage,
                    )
                    report_stage("PERSISTING", 95)
                    summary = persist_pipeline_output(conn, job, output, settings)
                log.info("job_succeeded", job_id=job.job_id, trace_id=job.trace_id, **summary)
            except Exception as exc:
                code, msg, permanent = _classify_exception(exc)
                conn = _persist_job_failure(conn, job, code, msg, permanent=permanent)
                if permanent:
                    log.warning("job_failed_permanent", job_id=job.job_id, error_code=code, detail=msg)
                else:
                    log.exception("job_failed_retryable", job_id=job.job_id, error_code=code)
            finally:
                stop_hb.set()
                hb_thread.join(timeout=2.0)
        except Exception:
            log.exception("worker_db_loop_error")
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
                conn = None
            time.sleep(min(10.0, settings.poll_interval_seconds * 2))

    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


if __name__ == "__main__":
    run_worker_loop()
