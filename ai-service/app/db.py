from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from app.canonicalization import resolve_canonical_term
from app.conformal import build_verifier
from app.config import Settings
from app.contradictions import ClaimRecord, detect_contradictions
from app.db_conn import fetchone_dict, transaction
from app.pipeline import PipelineOutput

_VALID_ENTITY_TYPES = frozenset({
    "EQUIPMENT_CLASS", "CHEMICAL", "FAILURE_MECHANISM", "CONTRIBUTING_FACTOR",
    "BARRIER_TYPE", "HAZARD_CLASS", "OPERATION_PHASE", "PREVENTIVE_ACTION_TYPE", "STANDARD_REF",
})
_GRAPH_CLAIM_KINDS = frozenset({"CAUSAL_EDGE", "BARRIER_STATE", "RECOMMENDATION", "ENTITY_MENTION"})


def _vec_literal(vec: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in vec) + "]"


def _edge_weight(status: str) -> float:
    return {"VERIFIED": 1.0, "AI_PROPOSED_HIGH": 0.7, "NEEDS_REVIEW": 0.2}.get(status, 0.0)


@dataclass
class ClaimedJob:
    job_id: str
    document_version_id: str
    document_id: str
    version_no: int
    title: str
    blob_key: str
    attempt_count: int
    max_attempts: int
    trace_id: str | None
    worker_id: str = ""


def _reap_exhausted_stale_leases(cur: Any) -> int:
    cur.execute(
        """
        UPDATE ingestion_jobs
        SET status = 'FAILED_PERMANENT',
            error_code = COALESCE(error_code, 'LEASE_EXPIRED_MAX_ATTEMPTS'),
            error_detail = COALESCE(error_detail, 'Worker lease expired after reaching max_attempts.'),
            lease_expires_at = NULL,
            updated_at = now()
        WHERE status = 'RUNNING'
          AND lease_expires_at < now()
          AND attempt_count >= max_attempts
        RETURNING id, attempt_count, trace_id
        """
    )
    reaped = cur.fetchall()
    for job_id, attempts, trace_id in reaped:
        cur.execute(
            """
            INSERT INTO audit_log (actor_role, action, entity_type, entity_id, after_json, trace_id)
            VALUES ('AI_WORKER', 'INGESTION_FAILED_PERMANENT', 'INGESTION_JOB', %s, %s::jsonb, %s)
            """,
            (str(job_id), json.dumps({"error_code": "LEASE_EXPIRED_MAX_ATTEMPTS", "attempt": int(attempts)}), trace_id),
        )
    return len(reaped)


def claim_next_job(conn: Any, worker_id: str, lease_seconds: int) -> ClaimedJob | None:
    with transaction(conn):
        cur = conn.cursor()
        try:
            _reap_exhausted_stale_leases(cur)
            cur.execute(
                """
                SELECT j.id AS job_id, j.document_version_id, dv.document_id, dv.version_no,
                       d.title, dv.blob_key, j.attempt_count, j.max_attempts, j.trace_id
                FROM ingestion_jobs j
                JOIN document_versions dv ON dv.id = j.document_version_id
                JOIN documents d ON d.id = dv.document_id
                WHERE (
                    (j.status IN ('QUEUED','FAILED_RETRYABLE') AND j.next_run_at <= now())
                    OR (j.status = 'RUNNING' AND j.lease_expires_at < now())
                )
                  AND j.attempt_count < j.max_attempts
                  AND d.deleted_at IS NULL
                ORDER BY j.created_at ASC
                LIMIT 1
                FOR UPDATE OF j SKIP LOCKED
                """
            )
            row = fetchone_dict(cur)
            if row is None:
                return None

            cur.execute(
                """
                UPDATE ingestion_jobs
                SET status = 'RUNNING',
                    worker_id = %s,
                    attempt_count = attempt_count + 1,
                    lease_expires_at = now() + (%s || ' seconds')::interval,
                    heartbeat_at = now(),
                    progress_stage = 'CLAIMED',
                    progress_pct = 10,
                    updated_at = now()
                WHERE id = %s
                """,
                (worker_id, str(lease_seconds), row["job_id"]),
            )
            return ClaimedJob(
                job_id=str(row["job_id"]),
                document_version_id=str(row["document_version_id"]),
                document_id=str(row["document_id"]),
                version_no=int(row["version_no"]),
                title=row["title"],
                blob_key=row["blob_key"],
                attempt_count=int(row["attempt_count"]) + 1,
                max_attempts=int(row["max_attempts"]),
                trace_id=row["trace_id"],
                worker_id=worker_id,
            )
        finally:
            cur.close()


def _get_or_create_entity(
    cur: Any,
    label: str,
    preferred_type: str | None,
    cache: dict[tuple[str, str], str] | None = None,
) -> str:
    resolved = resolve_canonical_term(label, preferred_type=preferred_type)
    if resolved is not None:
        etype, cname = resolved
    else:
        etype = preferred_type if preferred_type in _VALID_ENTITY_TYPES else "CONTRIBUTING_FACTOR"
        cname = label.strip()[:160]

    cache_key = (etype, cname)
    if cache is not None and cache_key in cache:
        return cache[cache_key]

    cur.execute(
        """
        INSERT INTO canonical_entities (entity_type, canonical_name)
        VALUES (%s, %s)
        ON CONFLICT (entity_type, canonical_name) DO UPDATE SET canonical_name = EXCLUDED.canonical_name
        RETURNING id
        """,
        (etype, cname),
    )
    eid = str(cur.fetchone()[0])
    if cache is not None:
        cache[cache_key] = eid
    return eid


def _upsert_blocks_batch(
    cur: Any,
    document_version_id: str,
    blocks: list[Any],
    block_embeddings: list[list[float]],
    embedding_model: str,
) -> list[str]:
    if not blocks:
        return []

    block_map: dict[tuple[int, int], str] = {}
    pairs = list(zip(blocks, block_embeddings))
    for i in range(0, len(pairs), 100):
        chunk = pairs[i : i + 100]
        placeholders = ", ".join(["(%s, %s, %s, %s, %s, %s, %s::jsonb, %s::vector, %s)"] * len(chunk))
        params: list[Any] = []
        for blk, emb in chunk:
            params.extend((
                document_version_id,
                blk.page_no,
                blk.block_order,
                blk.block_type,
                blk.section_path,
                blk.text_content,
                json.dumps(blk.bbox) if blk.bbox is not None else None,
                _vec_literal(emb),
                embedding_model,
            ))
        cur.execute(
            f"""
            INSERT INTO document_blocks (
                document_version_id, page_no, block_order, block_type,
                section_path, text_content, bbox_json, embedding, embedding_model)
            VALUES {placeholders}
            ON CONFLICT (document_version_id, page_no, block_order) DO UPDATE
            SET block_type = EXCLUDED.block_type,
                section_path = EXCLUDED.section_path,
                text_content = EXCLUDED.text_content,
                bbox_json = EXCLUDED.bbox_json,
                embedding = EXCLUDED.embedding,
                embedding_model = EXCLUDED.embedding_model
            RETURNING page_no, block_order, id
            """,
            params,
        )
        for pno, border, bid in cur.fetchall():
            block_map[(int(pno), int(border))] = str(bid)

    return [block_map[(blk.page_no, blk.block_order)] for blk in blocks]


def persist_pipeline_output(
    conn: Any,
    job: ClaimedJob,
    output: PipelineOutput,
    cfg: Settings,
) -> dict[str, Any]:
    with transaction(conn):
        cur = conn.cursor()
        try:
            cur.execute(
                """
                UPDATE document_versions
                SET page_count = %s, is_ocr_applied = %s, simhash_64 = %s
                WHERE id = %s
                """,
                (output.parsed.page_count, output.parsed.is_ocr_applied, output.simhash_64, job.document_version_id),
            )

            block_ids = _upsert_blocks_batch(
                cur,
                job.document_version_id,
                output.parsed.blocks,
                output.block_embeddings,
                output.embedding_model,
            )

            cur.execute(
                """
                UPDATE extracted_claims c
                SET verification_status = 'SUPERSEDED', row_version = row_version + 1
                FROM extraction_runs er
                WHERE c.extraction_run_id = er.id
                  AND er.document_version_id = %s
                  AND c.verification_status IN ('AI_PROPOSED_HIGH', 'NEEDS_REVIEW', 'ABSTAINED')
                RETURNING c.id
                """,
                (job.document_version_id,),
            )
            superseded_ids = [str(r[0]) for r in cur.fetchall()]
            if superseded_ids:
                cur.execute(
                    """
                    UPDATE contradictions
                    SET resolution_status = 'AUTO_CLOSED_SUPERSEDED',
                        resolution_note = COALESCE(resolution_note, 'Automatically closed when referenced claim was superseded by reprocessing.'),
                        resolved_at = now(),
                        row_version = row_version + 1
                    WHERE resolution_status = 'OPEN'
                      AND (claim_a_id = ANY(%s::uuid[]) OR claim_b_id = ANY(%s::uuid[]))
                    """,
                    (superseded_ids, superseded_ids),
                )
            cur.execute(
                """
                UPDATE graph_edges ge
                SET verification_status = 'SUPERSEDED', edge_weight = 0.0
                FROM extracted_claims c
                JOIN extraction_runs er ON er.id = c.extraction_run_id
                WHERE ge.claim_id = c.id
                  AND er.document_version_id = %s
                  AND c.verification_status = 'SUPERSEDED'
                  AND ge.verification_status <> 'SUPERSEDED'
                """,
                (job.document_version_id,),
            )

            cur.execute(
                """
                INSERT INTO extraction_runs (
                    document_version_id, pipeline_version, parser_version, extractor_model,
                    verifier_model, embedding_model, calibrator_version, tau_low, tau_high,
                    dropped_unanchored, status, latency_ms, finished_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'SUCCEEDED', %s, now())
                RETURNING id
                """,
                (
                    job.document_version_id, cfg.pipeline_version, output.parsed.parser_version,
                    output.extractor_model, output.verifier_model, output.embedding_model,
                    output.calibrator_version, output.tau_low, output.tau_high,
                    output.dropped_unanchored, output.latency_ms,
                ),
            )
            run_id = str(cur.fetchone()[0])

            cur.execute(
                """
                SELECT i.id FROM incidents i
                JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                WHERE dv.document_id = %s
                ORDER BY i.created_at ASC LIMIT 1
                """,
                (job.document_id,),
            )
            existing_inc = cur.fetchone()
            inc_status = "NEEDS_REVIEW" if any(c.verification_status == "NEEDS_REVIEW" for c in output.claims) else "AI_PROPOSED_HIGH"
            summary_vec_lit = _vec_literal(output.summary_embedding)

            if existing_inc:
                incident_id = str(existing_inc[0])
                cur.execute(
                    """
                    UPDATE incidents
                    SET primary_doc_ver_id = %s, title = %s, summary_text = %s,
                        summary_embedding = %s::vector, embedding_model = %s,
                        verification_status = %s,
                        row_version = row_version + 1,
                        updated_at = now()
                    WHERE id = %s
                    """,
                    (
                        job.document_version_id, output.title, output.summary_text,
                        summary_vec_lit, output.embedding_model, inc_status, incident_id,
                    ),
                )
            else:
                cur.execute(
                    """
                    INSERT INTO incidents (
                        primary_doc_ver_id, incident_date, country_code, industry_naics,
                        facility_type, title, summary_text, summary_embedding, embedding_model,
                        fatalities_count, injuries_count, verification_status)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s::vector, %s, %s, %s, %s)
                    RETURNING id
                    """,
                    (
                        job.document_version_id, output.incident_date, output.country_code,
                        output.industry_naics, output.facility_type, output.title,
                        output.summary_text, summary_vec_lit,
                        output.embedding_model, output.fatalities_count,
                        output.injuries_count, inc_status,
                    ),
                )
                incident_id = str(cur.fetchone()[0])

            entity_cache: dict[tuple[str, str], str] = {}
            inserted_claim_ids: list[str] = []
            span_params: list[Any] = []
            span_count = 0
            edge_params: list[Any] = []
            edge_count = 0

            for vc, c_emb in zip(output.claims, output.claim_embeddings):
                assert vc.verification_status != "VERIFIED"

                src_id = _get_or_create_entity(cur, vc.claim.subject_label, vc.claim.subject_type, entity_cache)
                dst_id = _get_or_create_entity(cur, vc.claim.object_label, vc.claim.object_type, entity_cache)

                cur.execute(
                    """
                    INSERT INTO extracted_claims (
                        extraction_run_id, incident_id, claim_kind,
                        subject_entity_id, subject_label, predicate,
                        object_entity_id, object_label, polarity,
                        numeric_value, numeric_unit, event_time_iso,
                        span_match_score, nli_entail_prob, nli_contra_prob,
                        nonconformity_score, conformal_band, verification_status,
                        claim_embedding)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::vector)
                    RETURNING id
                    """,
                    (
                        run_id, incident_id, vc.claim.claim_kind,
                        src_id, vc.claim.subject_label, vc.claim.predicate,
                        dst_id, vc.claim.object_label, vc.claim.polarity,
                        vc.claim.numeric_value, vc.claim.numeric_unit, vc.claim.event_time_iso,
                        vc.span_match_score, vc.nli_entail_prob, vc.nli_contra_prob,
                        vc.nonconformity_score, vc.conformal_band, vc.verification_status,
                        _vec_literal(c_emb),
                    ),
                )
                claim_id = str(cur.fetchone()[0])
                inserted_claim_ids.append(claim_id)

                blk_id = block_ids[vc.block_index]
                span_params.extend((
                    claim_id, job.document_version_id, blk_id, vc.claim.page_no,
                    vc.char_start, vc.char_end, vc.quote_verbatim,
                    json.dumps(vc.bbox) if vc.bbox is not None else None,
                ))
                span_count += 1

                if vc.claim.claim_kind in _GRAPH_CLAIM_KINDS and vc.verification_status != "ABSTAINED":
                    edge_params.extend((
                        claim_id, incident_id, src_id, vc.claim.predicate,
                        dst_id, _edge_weight(vc.verification_status), vc.verification_status,
                    ))
                    edge_count += 1

            if span_count > 0:
                span_placeholders = ", ".join(["(%s, %s, %s, %s, %s, %s, %s, %s::jsonb)"] * span_count)
                cur.execute(
                    f"""
                    INSERT INTO claim_evidence_spans (
                        claim_id, document_version_id, block_id, page_no,
                        char_start, char_end, quote_verbatim, bbox_json)
                    VALUES {span_placeholders}
                    """,
                    span_params,
                )

            if edge_count > 0:
                edge_placeholders = ", ".join(["(%s, %s, %s, %s, %s, %s, %s)"] * edge_count)
                cur.execute(
                    f"""
                    INSERT INTO graph_edges (
                        claim_id, incident_id, src_entity_id, relation_type,
                        dst_entity_id, edge_weight, verification_status)
                    VALUES {edge_placeholders}
                    """,
                    edge_params,
                )

            cur.execute(
                """
                SELECT c.id, c.incident_id, dv.document_id, dv.version_no,
                       c.subject_label, c.predicate, c.object_label, c.polarity,
                       c.numeric_value, c.numeric_unit,
                       c.subject_entity_id, c.object_entity_id
                FROM extracted_claims c
                JOIN extraction_runs r ON r.id = c.extraction_run_id
                JOIN document_versions dv ON dv.id = r.document_version_id
                WHERE c.incident_id = %s AND c.verification_status NOT IN ('ABSTAINED', 'REJECTED', 'SUPERSEDED')
                ORDER BY c.created_at DESC
                LIMIT 200
                """,
                (incident_id,),
            )
            claim_records = [
                ClaimRecord(
                    claim_id=str(r[0]), incident_id=str(r[1]), document_id=str(r[2]),
                    document_version_no=int(r[3]), subject_label=r[4], predicate=r[5],
                    object_label=r[6], polarity=r[7], numeric_value=r[8], numeric_unit=r[9],
                    subject_entity_id=str(r[10]) if r[10] else None,
                    object_entity_id=str(r[11]) if r[11] else None,
                )
                for r in cur.fetchall()
            ]
            verifier = build_verifier(cfg.verifier_backend, cfg.nli_model_name)
            conflicts = detect_contradictions(claim_records, verifier=verifier)
            if conflicts:
                cf_placeholders = ", ".join(["(%s, %s, %s, %s, %s, %s)"] * len(conflicts))
                cf_params: list[Any] = []
                for cf in conflicts:
                    cf_params.extend((cf.claim_a_id, cf.claim_b_id, cf.conflict_type, cf.rule_score, cf.nli_contra_score, cf.severity))
                cur.execute(
                    f"""
                    INSERT INTO contradictions (
                        claim_a_id, claim_b_id, conflict_type, rule_score, nli_contra_score, severity)
                    VALUES {cf_placeholders}
                    ON CONFLICT (claim_a_id, claim_b_id) DO NOTHING
                    """,
                    cf_params,
                )

            owner_id = job.worker_id or cfg.worker_id
            cur.execute(
                """
                UPDATE ingestion_jobs
                SET status = 'SUCCEEDED', progress_stage = 'SUCCEEDED', progress_pct = 100,
                    updated_at = now(), lease_expires_at = NULL
                WHERE id = %s AND worker_id = %s AND attempt_count = %s AND status = 'RUNNING'
                """,
                (job.job_id, owner_id, job.attempt_count),
            )
            if cur.rowcount != 1:
                raise RuntimeError(f"Lease lost for job {job.job_id} (attempt {job.attempt_count}); rolling back stale worker writes.")

            cur.execute(
                """
                SELECT dv.document_id, dv.simhash_64 FROM document_versions dv
                JOIN documents d ON d.id = dv.document_id
                WHERE dv.document_id <> %s AND dv.simhash_64 IS NOT NULL AND d.deleted_at IS NULL
                LIMIT 200
                """,
                (job.document_id,),
            )
            near_dup_ids = [
                str(r[0]) for r in cur.fetchall()
                if bin((int(r[1]) ^ output.simhash_64) & ((1 << 64) - 1)).count("1") <= 4
            ]

            cur.execute(
                """
                INSERT INTO audit_log (actor_role, action, entity_type, entity_id, after_json, trace_id)
                VALUES ('AI_WORKER', 'INGESTION_COMPLETED', 'EXTRACTION_RUN', %s, %s::jsonb, %s)
                """,
                (
                    run_id,
                    json.dumps({
                        "incident_id": incident_id,
                        "claims_saved": len(inserted_claim_ids),
                        "dropped_unanchored": output.dropped_unanchored,
                        "contradictions_found": len(conflicts),
                        "near_duplicate_document_ids": near_dup_ids[:5],
                        "extractor": output.extractor_model,
                        "verifier": output.verifier_model,
                        "embedder": output.embedding_model,
                    }),
                    job.trace_id,
                ),
            )
            return {
                "run_id": run_id,
                "incident_id": incident_id,
                "claims_saved": len(inserted_claim_ids),
                "dropped_unanchored": output.dropped_unanchored,
                "contradictions_found": len(conflicts),
                "near_duplicates": len(near_dup_ids),
            }
        finally:
            cur.close()


def update_job_progress(
    conn: Any,
    job_id: str,
    worker_id: str,
    attempt_count: int,
    stage: str,
    pct: int,
) -> bool:
    try:
        with transaction(conn):
            cur = conn.cursor()
            try:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET progress_stage = %s, progress_pct = %s, updated_at = now()
                    WHERE id = %s AND worker_id = %s AND attempt_count = %s AND status = 'RUNNING'
                    """,
                    (stage[:48], max(0, min(100, int(pct))), job_id, worker_id, attempt_count),
                )
                return cur.rowcount == 1
            finally:
                cur.close()
    except Exception:
        return False


def heartbeat_job(
    conn: Any,
    job_id: str,
    worker_id: str,
    lease_seconds: int,
    attempt_count: int | None = None,
) -> bool:
    with transaction(conn):
        cur = conn.cursor()
        try:
            if attempt_count is not None:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET heartbeat_at = now(), lease_expires_at = now() + (%s || ' seconds')::interval
                    WHERE id = %s AND worker_id = %s AND attempt_count = %s AND status = 'RUNNING'
                    """,
                    (str(lease_seconds), job_id, worker_id, attempt_count),
                )
            else:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET heartbeat_at = now(), lease_expires_at = now() + (%s || ' seconds')::interval
                    WHERE id = %s AND worker_id = %s AND status = 'RUNNING'
                    """,
                    (str(lease_seconds), job_id, worker_id),
                )
            return cur.rowcount == 1
        finally:
            cur.close()


def fail_job(
    conn: Any,
    job: ClaimedJob,
    error_code: str,
    error_detail: str,
    permanent: bool,
) -> bool:
    is_terminal = permanent or job.attempt_count >= job.max_attempts
    new_status = "FAILED_PERMANENT" if is_terminal else "FAILED_RETRYABLE"
    backoff_seconds = min(300, 10 * (2 ** job.attempt_count))
    with transaction(conn):
        cur = conn.cursor()
        try:
            if job.worker_id:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET status = %s,
                        error_code = %s,
                        error_detail = %s,
                        lease_expires_at = NULL,
                        next_run_at = CASE WHEN %s = 'FAILED_PERMANENT' THEN now() ELSE now() + (%s || ' seconds')::interval END,
                        updated_at = now()
                    WHERE id = %s AND worker_id = %s AND attempt_count = %s AND status = 'RUNNING'
                    """,
                    (new_status, error_code[:64], error_detail[:1000], new_status, str(backoff_seconds), job.job_id, job.worker_id, job.attempt_count),
                )
            else:
                cur.execute(
                    """
                    UPDATE ingestion_jobs
                    SET status = %s,
                        error_code = %s,
                        error_detail = %s,
                        lease_expires_at = NULL,
                        next_run_at = CASE WHEN %s = 'FAILED_PERMANENT' THEN now() ELSE now() + (%s || ' seconds')::interval END,
                        updated_at = now()
                    WHERE id = %s AND status = 'RUNNING'
                    """,
                    (new_status, error_code[:64], error_detail[:1000], new_status, str(backoff_seconds), job.job_id),
                )
            updated = cur.rowcount == 1
            if updated and is_terminal:
                cur.execute(
                    """
                    INSERT INTO audit_log (actor_role, action, entity_type, entity_id, after_json, trace_id)
                    VALUES ('AI_WORKER', 'INGESTION_FAILED_PERMANENT', 'INGESTION_JOB', %s, %s::jsonb, %s)
                    """,
                    (job.job_id, json.dumps({"error_code": error_code[:64], "attempt": job.attempt_count}), job.trace_id),
                )
            return updated
        finally:
            cur.close()
