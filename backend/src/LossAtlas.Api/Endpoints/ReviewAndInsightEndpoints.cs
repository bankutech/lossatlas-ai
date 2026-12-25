using System.Globalization;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;
using Npgsql;

namespace LossAtlas.Api.Endpoints;

public static class ReviewAndInsightEndpoints
{
    private static readonly string[] CanonicalAuditActions =
    [
        "USER_LOGIN", "USER_LOGIN_FAILED", "USER_LOGIN_LOCKED", "USER_SESSIONS_REVOKED",
        "USER_PASSWORD_CHANGED", "USER_PASSWORD_RESET", "USER_CREATED", "USER_UPDATED",
        "USER_INVITE_CREATED", "USER_INVITE_ACCEPTED",
        "DOCUMENT_UPLOADED", "DOCUMENT_METADATA_UPDATED", "DOCUMENT_REPROCESS_QUEUED", "DOCUMENT_SOFT_DELETED",
        "JOB_RETRIED", "INGESTION_COMPLETED", "INGESTION_FAILED_PERMANENT",
        "CLAIM_APPROVED", "CLAIM_REJECTED", "CLAIM_EDITED_AND_APPROVED", "CLAIM_MARKED_FOR_DISCUSSION",
        "CONTRADICTION_RESOLVED", "CONTRADICTION_AUTO_CLOSED",
        "CHECKLIST_CREATED", "CHECKLIST_UPDATED", "CHECKLIST_DELETED", "CHECKLIST_APPROVED",
        "CORPUS_REEMBED_QUEUED"
    ];

    public static void MapReviewAndInsightEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/reviews/queue", async (DbConnectionFactory db, string status = "NEEDS_REVIEW", int limit = 50, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            var normalized = status.Trim().ToUpperInvariant();
            var filterDiscuss = normalized == "DISCUSS";
            var statuses = normalized == "ALL_OPEN"
                ? new[] { "NEEDS_REVIEW", "AI_PROPOSED_HIGH" }
                : filterDiscuss
                    ? new[] { "NEEDS_REVIEW" }
                    : [normalized];

            await using var conn = await db.OpenAsync(ct);
            var rows = await conn.QueryAsync<QueueRow>(new CommandDefinition(
                """
                SELECT c.id, c.incident_id, i.title AS incident_title, d.source_agency,
                       c.claim_kind, c.subject_label, c.predicate, c.object_label, c.polarity,
                       c.span_match_score, c.nli_entail_prob, c.nli_contra_prob, c.nonconformity_score,
                       c.conformal_band, c.verification_status, c.row_version, c.created_at,
                       (SELECT count(*)::int FROM claim_evidence_spans sp2 WHERE sp2.claim_id = c.id) AS citation_count,
                       s.document_version_id, d.id AS document_id, s.page_no, s.quote_verbatim,
                       s.char_start, s.char_end, s.bbox_json::text AS bbox_text
                FROM extracted_claims c
                JOIN incidents i ON i.id = c.incident_id
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                LEFT JOIN LATERAL (
                    SELECT * FROM claim_evidence_spans sp WHERE sp.claim_id = c.id ORDER BY sp.page_no, sp.char_start LIMIT 1
                ) s ON TRUE
                WHERE c.verification_status = ANY(@statuses)
                  AND (d.id IS NULL OR d.deleted_at IS NULL)
                  AND (NOT @filterDiscuss OR EXISTS (
                      SELECT 1 FROM review_decisions rd
                      WHERE rd.claim_id = c.id AND rd.decision = 'MARK_NEEDS_DISCUSSION'
                  ))
                ORDER BY
                    CASE c.conformal_band WHEN 'NEEDS_REVIEW' THEN 1 WHEN 'PROPOSED_HIGH' THEN 2 ELSE 3 END,
                    c.nonconformity_score DESC NULLS LAST
                LIMIT @limit
                """,
                new { statuses, filterDiscuss, limit }, cancellationToken: ct));

            var items = rows.Select(r => new ClaimDto(
                r.id, r.incident_id, r.incident_title, r.source_agency, r.claim_kind,
                r.subject_label, r.predicate, r.object_label, r.polarity,
                null, null, null, r.span_match_score, r.nli_entail_prob, r.nli_contra_prob,
                r.nonconformity_score, r.conformal_band, r.verification_status, r.row_version,
                $"\"{r.row_version}\"", EndpointHelpers.ToDateTimeOffset(r.created_at), r.citation_count,
                r.document_version_id.HasValue
                    ? new ClaimCitationDto(
                        r.document_id, r.document_version_id.Value, r.page_no ?? 1,
                        r.quote_verbatim ?? "", r.char_start, r.char_end,
                        EndpointHelpers.ParseJsonOrNull(r.bbox_text))
                    : null)).ToList();

            return Results.Ok(new { items });
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapPost("/claims/{id:guid}/decision", async (
            Guid id,
            ClaimDecisionRequest req,
            DbConnectionFactory db,
            AuditService audit,
            IConfiguration config,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            var fourEyes = config.GetValue("Security:FourEyesReviewEnabled", true);

            if (!EndpointHelpers.TryParseIfMatchVersion(ctx.Request, out var expectedVersion))
                return EndpointHelpers.Problem(428, "missing-if-match", "Missing If-Match header", "Include If-Match: \"<row_version>\" for optimistic concurrency.", ctx);

            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();
            await using var conn = await db.OpenAsync(ct);

            var replay = await EndpointHelpers.TryGetIdempotentResponseAsync(conn, idemKey, $"POST:/claims/{id}/decision", reviewerId, ct);
            if (replay is not null)
                return EndpointHelpers.ReplayJsonResult(replay.Value.StatusCode, replay.Value.ResponseJson);

            await using var tx = await conn.BeginTransactionAsync(ct);

            var claim = await conn.QuerySingleOrDefaultAsync<ClaimStateRow>(
                "SELECT id, incident_id, subject_label, predicate, object_label, verification_status, created_by_user_id, row_version FROM extracted_claims WHERE id = @id FOR UPDATE",
                new { id }, tx);

            if (claim is null)
                return EndpointHelpers.Problem(404, "not-found", "Claim not found", $"Claim '{id}' does not exist.", ctx);

            if (claim.row_version != expectedVersion)
            {
                return Results.Problem(
                    statusCode: 412,
                    title: "Concurrent modification detected",
                    detail: $"Claim '{id}' was modified by another reviewer (expected row_version={expectedVersion}, current={claim.row_version}).",
                    type: "https://lossatlas.local/errors/etag-mismatch",
                    instance: ctx.Request.Path,
                    extensions: new Dictionary<string, object?>
                    {
                        ["traceId"] = EndpointHelpers.CurrentTraceId(),
                        ["currentClaim"] = new
                        {
                            claim.id,
                            subjectLabel = claim.subject_label,
                            predicate = claim.predicate,
                            objectLabel = claim.object_label,
                            verificationStatus = claim.verification_status,
                            rowVersion = claim.row_version
                        }
                    });
            }

            var decisionUpper = req.Decision.Trim().ToUpperInvariant();
            var eval = EpistemicWorkflow.EvaluateDecision(
                claim.verification_status, decisionUpper,
                req.Rationale, reviewerId, claim.created_by_user_id, fourEyes);

            if (!eval.Allowed)
                return EndpointHelpers.Problem(400, "invalid-decision", "Decision rejected by policy", eval.Error!, ctx);

            var newSubject = string.IsNullOrWhiteSpace(req.EditedSubjectLabel) ? claim.subject_label : req.EditedSubjectLabel.Trim();
            var newPred = string.IsNullOrWhiteSpace(req.EditedPredicate) ? claim.predicate : req.EditedPredicate.Trim().ToUpperInvariant();
            var newObj = string.IsNullOrWhiteSpace(req.EditedObjectLabel) ? claim.object_label : req.EditedObjectLabel.Trim();

            var traceId = EndpointHelpers.CurrentTraceId();
            var autoClosed = await ApplySingleClaimTransitionAsync(
                conn, tx, claim, decisionUpper, eval.NewStatus!, req.Rationale.Trim(),
                newSubject, newPred, newObj, reviewerId, role, traceId, audit, ct);

            var responsePayload = new
            {
                id,
                verificationStatus = eval.NewStatus,
                rowVersion = claim.row_version + 1,
                autoClosedContradictions = autoClosed
            };
            await EndpointHelpers.SaveIdempotentResponseAsync(conn, tx, idemKey, $"POST:/claims/{id}/decision", reviewerId, 200, responsePayload, ct);
            await tx.CommitAsync(ct);

            ctx.Response.Headers.ETag = $"\"{claim.row_version + 1}\"";
            return Results.Ok(responsePayload);
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapPost("/claims/batch-decision", async (
            BatchClaimDecisionRequest req,
            DbConnectionFactory db,
            AuditService audit,
            IConfiguration config,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (req.Items is null || req.Items.Count == 0 || req.Items.Count > 50)
                return EndpointHelpers.Problem(400, "invalid-batch", "Invalid batch size", "Batch decisions must contain between 1 and 50 claims.", ctx);

            var decisionUpper = (req.Decision ?? "").Trim().ToUpperInvariant();
            if (decisionUpper is not (ReviewDecisions.Approve or ReviewDecisions.Reject or ReviewDecisions.MarkNeedsDiscussion))
                return EndpointHelpers.Problem(400, "invalid-decision", "Unsupported batch decision", "Batch review supports APPROVE, REJECT, or MARK_NEEDS_DISCUSSION.", ctx);

            if (string.IsNullOrWhiteSpace(req.Rationale) || req.Rationale.Trim().Length < 5)
                return EndpointHelpers.Problem(400, "missing-rationale", "Rationale required", "Provide at least 5 characters of rationale.", ctx);

            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            var fourEyes = config.GetValue("Security:FourEyesReviewEnabled", true);
            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();

            await using var conn = await db.OpenAsync(ct);
            var replay = await EndpointHelpers.TryGetIdempotentResponseAsync(conn, idemKey, "POST:/claims/batch-decision", reviewerId, ct);
            if (replay is not null)
                return EndpointHelpers.ReplayJsonResult(replay.Value.StatusCode, replay.Value.ResponseJson);

            var traceId = EndpointHelpers.CurrentTraceId();
            var results = new List<BatchClaimDecisionResultItem>(req.Items.Count);
            await using var tx = await conn.BeginTransactionAsync(ct);

            foreach (var item in req.Items)
            {
                var claim = await conn.QuerySingleOrDefaultAsync<ClaimStateRow>(
                    "SELECT id, incident_id, subject_label, predicate, object_label, verification_status, created_by_user_id, row_version FROM extracted_claims WHERE id = @id FOR UPDATE",
                    new { id = item.ClaimId }, tx);

                if (claim is null)
                {
                    results.Add(new BatchClaimDecisionResultItem(item.ClaimId, 404, null, null, "Claim not found."));
                    continue;
                }
                if (claim.row_version != item.ExpectedRowVersion)
                {
                    results.Add(new BatchClaimDecisionResultItem(item.ClaimId, 412, claim.verification_status, claim.row_version,
                        $"Version mismatch (expected {item.ExpectedRowVersion}, actual {claim.row_version})."));
                    continue;
                }

                var eval = EpistemicWorkflow.EvaluateDecision(
                    claim.verification_status, decisionUpper, req.Rationale, reviewerId, claim.created_by_user_id, fourEyes);
                if (!eval.Allowed)
                {
                    results.Add(new BatchClaimDecisionResultItem(item.ClaimId, 400, claim.verification_status, claim.row_version, eval.Error));
                    continue;
                }

                await ApplySingleClaimTransitionAsync(
                    conn, tx, claim, decisionUpper, eval.NewStatus!, req.Rationale.Trim(),
                    claim.subject_label, claim.predicate, claim.object_label, reviewerId, role, traceId, audit, ct);

                results.Add(new BatchClaimDecisionResultItem(item.ClaimId, 200, eval.NewStatus, claim.row_version + 1, null));
            }

            var payload = new
            {
                succeededCount = results.Count(r => r.Status == 200),
                failedCount = results.Count(r => r.Status != 200),
                results
            };
            await EndpointHelpers.SaveIdempotentResponseAsync(conn, tx, idemKey, "POST:/claims/batch-decision", reviewerId, 200, payload, ct);
            await tx.CommitAsync(ct);

            return Results.Ok(payload);
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapGet("/claims/{id:guid}/provenance", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var claim = await conn.QuerySingleOrDefaultAsync<ClaimProvenanceDbRow>(
                """
                SELECT c.id, c.extraction_run_id, c.incident_id, c.claim_kind, c.subject_entity_id, c.subject_label,
                       c.predicate, c.object_entity_id, c.object_label, c.polarity, c.numeric_value, c.numeric_unit,
                       c.event_time_iso, c.span_match_score, c.nli_entail_prob, c.nli_contra_prob,
                       c.nonconformity_score, c.conformal_band, c.verification_status, c.created_by_user_id,
                       c.row_version, c.created_at, d.id AS document_id
                FROM extracted_claims c
                JOIN incidents i ON i.id = c.incident_id
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                WHERE c.id = @id
                """,
                new { id });
            if (claim is null)
                return EndpointHelpers.Problem(404, "not-found", "Claim not found", $"Claim '{id}' not found.", ctx);

            var spans = (await conn.QueryAsync<SpanDbRow>(
                """
                SELECT id, claim_id, document_version_id, block_id, page_no, char_start, char_end,
                       quote_verbatim, bbox_json::text AS bbox_text
                FROM claim_evidence_spans
                WHERE claim_id = @id
                ORDER BY page_no, char_start
                """,
                new { id }))
                .Select(s => new ProvenanceSpanDto(
                    s.id, s.claim_id, s.document_version_id, s.block_id,
                    s.page_no, s.char_start, s.char_end, s.quote_verbatim,
                    EndpointHelpers.ParseJsonOrNull(s.bbox_text)))
                .ToList();

            var decisions = (await conn.QueryAsync<DecisionDbRow>(new CommandDefinition(
                """
                SELECT rd.id, rd.claim_id, rd.reviewer_id, rd.decision, rd.previous_status, rd.new_status,
                       rd.edited_payload::text AS edited_payload_text, rd.rationale, rd.created_at,
                       u.display_name AS reviewer_name
                FROM review_decisions rd JOIN app_users u ON u.id = rd.reviewer_id
                WHERE rd.claim_id = @id ORDER BY rd.created_at DESC
                """,
                new { id }, cancellationToken: ct)))
                .Select(d => new ReviewDecisionHistoryDto(
                    d.id, d.claim_id, d.reviewer_id, d.decision, d.previous_status, d.new_status,
                    EndpointHelpers.ParseJsonOrNull(d.edited_payload_text), d.rationale,
                    EndpointHelpers.ToDateTimeOffset(d.created_at), d.reviewer_name))
                .ToList();

            var runRow = await conn.QuerySingleOrDefaultAsync<RunDbRow>(
                """
                SELECT r.id, r.document_version_id, r.pipeline_version, r.parser_version, r.extractor_model,
                       r.verifier_model, r.embedding_model, r.calibrator_version, r.tau_low, r.tau_high,
                       r.dropped_unanchored, r.status, r.latency_ms, r.started_at, r.finished_at
                FROM extraction_runs r JOIN extracted_claims c ON c.extraction_run_id = r.id WHERE c.id = @id
                """,
                new { id });

            var runDto = runRow is null ? null : new ExtractionRunDto(
                runRow.id, runRow.document_version_id, runRow.pipeline_version, runRow.parser_version,
                runRow.extractor_model, runRow.verifier_model, runRow.embedding_model, runRow.calibrator_version,
                runRow.tau_low, runRow.tau_high, runRow.dropped_unanchored, runRow.status, runRow.latency_ms,
                EndpointHelpers.ToDateTimeOffset(runRow.started_at), EndpointHelpers.ToNullableDateTimeOffset(runRow.finished_at));

            var claimDto = new ClaimDto(
                claim.id, claim.incident_id, null, null, claim.claim_kind,
                claim.subject_label, claim.predicate, claim.object_label, claim.polarity,
                claim.numeric_value, claim.numeric_unit, claim.event_time_iso, claim.span_match_score,
                claim.nli_entail_prob, claim.nli_contra_prob, claim.nonconformity_score, claim.conformal_band,
                claim.verification_status, claim.row_version, $"\"{claim.row_version}\"",
                EndpointHelpers.ToDateTimeOffset(claim.created_at), spans.Count,
                spans.Count > 0
                    ? new ClaimCitationDto(claim.document_id, spans[0].DocumentVersionId, spans[0].PageNo,
                        spans[0].QuoteVerbatim, spans[0].CharStart, spans[0].CharEnd, spans[0].Bbox)
                    : null);

            return Results.Ok(new
            {
                claim = claimDto,
                documentId = claim.document_id,
                extractionRun = runDto,
                evidenceSpans = spans,
                decisions
            });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/insights/patterns", async (DbConnectionFactory db, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var factors = (await conn.QueryAsync<PatternDbRow>(
                """
                SELECT e.canonical_name, e.entity_type,
                       count(DISTINCT ge.incident_id) FILTER (WHERE ge.verification_status = 'VERIFIED') AS verified_incident_count,
                       count(DISTINCT ge.incident_id) FILTER (WHERE ge.verification_status IN ('AI_PROPOSED_HIGH','NEEDS_REVIEW')) AS proposed_incident_count
                FROM graph_edges ge
                JOIN incidents i ON i.id = ge.incident_id
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                JOIN canonical_entities e ON e.id = ge.dst_entity_id OR e.id = ge.src_entity_id
                WHERE (d.id IS NULL OR d.deleted_at IS NULL)
                  AND e.entity_type IN ('CONTRIBUTING_FACTOR','BARRIER_TYPE','FAILURE_MECHANISM')
                GROUP BY e.canonical_name, e.entity_type
                ORDER BY verified_incident_count DESC, proposed_incident_count DESC
                LIMIT 25
                """))
                .Select(p => new PatternDto(p.canonical_name, p.entity_type, p.verified_incident_count, p.proposed_incident_count))
                .ToList();

            var sumRow = await conn.QuerySingleAsync<SummaryDbRow>(
                """
                WITH active_docs AS (
                    SELECT id FROM documents WHERE deleted_at IS NULL
                ),
                active_incidents AS (
                    SELECT i.id
                    FROM incidents i
                    LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                    WHERE dv.id IS NULL OR dv.document_id IN (SELECT id FROM active_docs)
                ),
                claim_counts AS (
                    SELECT
                        count(*) FILTER (WHERE verification_status = 'VERIFIED') AS verified_claims_count,
                        count(*) FILTER (WHERE verification_status = 'NEEDS_REVIEW') AS needs_review_claims_count,
                        count(*) FILTER (WHERE verification_status = 'AI_PROPOSED_HIGH') AS proposed_high_claims_count,
                        count(*) FILTER (WHERE verification_status = 'ABSTAINED') AS abstained_claims_count
                    FROM extracted_claims
                    WHERE incident_id IN (SELECT id FROM active_incidents)
                ),
                job_counts AS (
                    SELECT
                        count(*) FILTER (WHERE j.status IN ('QUEUED','RUNNING')) AS active_jobs_count,
                        count(*) FILTER (WHERE j.status = 'FAILED_PERMANENT') AS failed_permanent_jobs_count
                    FROM ingestion_jobs j
                    JOIN document_versions dv ON dv.id = j.document_version_id
                    WHERE dv.document_id IN (SELECT id FROM active_docs)
                ),
                open_conflicts AS (
                    SELECT count(*) AS open_contradictions_count
                    FROM contradictions ct
                    JOIN extracted_claims ca ON ca.id = ct.claim_a_id
                    JOIN extracted_claims cb ON cb.id = ct.claim_b_id
                    WHERE ct.resolution_status = 'OPEN'
                      AND ca.incident_id IN (SELECT id FROM active_incidents)
                      AND cb.incident_id IN (SELECT id FROM active_incidents)
                )
                SELECT
                    (SELECT count(*) FROM active_docs) AS documents_count,
                    (SELECT count(*) FROM active_incidents) AS incidents_count,
                    cc.verified_claims_count,
                    cc.needs_review_claims_count,
                    cc.proposed_high_claims_count,
                    cc.abstained_claims_count,
                    oc.open_contradictions_count,
                    jc.active_jobs_count,
                    jc.failed_permanent_jobs_count
                FROM claim_counts cc, job_counts jc, open_conflicts oc
                """);

            var summaryDto = new InsightsSummaryDto(
                sumRow.documents_count,
                sumRow.incidents_count,
                sumRow.verified_claims_count,
                sumRow.needs_review_claims_count,
                sumRow.proposed_high_claims_count,
                sumRow.abstained_claims_count,
                sumRow.open_contradictions_count,
                sumRow.active_jobs_count,
                sumRow.failed_permanent_jobs_count);

            return Results.Ok(new
            {
                epistemicNotice = "Counts strictly separate human-VERIFIED findings from AI-proposed unverified assertions.",
                summary = summaryDto,
                patterns = factors
            });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/contradictions", async (DbConnectionFactory db, string? status = null, int limit = 50, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            var statusFilter = string.IsNullOrWhiteSpace(status) || status.Equals("ALL", StringComparison.OrdinalIgnoreCase)
                ? null
                : status.Trim().ToUpperInvariant();

            await using var conn = await db.OpenAsync(ct);
            var rows = await conn.QueryAsync<ContradictionDbRow>(
                """
                SELECT ct.id, ct.conflict_type, ct.rule_score, ct.nli_contra_score, ct.severity,
                       ct.resolution_status, ct.resolution_note, ct.row_version, ct.created_at,
                       ca.id AS claim_a_id, ca.incident_id AS claim_a_incident_id, ca.subject_label AS a_subject, ca.predicate AS a_predicate,
                       ca.object_label AS a_object, ca.polarity AS a_polarity, ca.numeric_value AS a_num, ca.numeric_unit AS a_unit,
                       spa.page_no AS a_page, spa.quote_verbatim AS a_quote, ia.title AS a_incident,
                       cb.id AS claim_b_id, cb.incident_id AS claim_b_incident_id, cb.subject_label AS b_subject, cb.predicate AS b_predicate,
                       cb.object_label AS b_object, cb.polarity AS b_polarity, cb.numeric_value AS b_num, cb.numeric_unit AS b_unit,
                       spb.page_no AS b_page, spb.quote_verbatim AS b_quote, ib.title AS b_incident
                FROM contradictions ct
                JOIN extracted_claims ca ON ca.id = ct.claim_a_id
                JOIN incidents ia ON ia.id = ca.incident_id
                LEFT JOIN document_versions dva ON dva.id = ia.primary_doc_ver_id
                LEFT JOIN documents da ON da.id = dva.document_id
                LEFT JOIN LATERAL (SELECT page_no, quote_verbatim FROM claim_evidence_spans WHERE claim_id = ca.id LIMIT 1) spa ON TRUE
                JOIN extracted_claims cb ON cb.id = ct.claim_b_id
                JOIN incidents ib ON ib.id = cb.incident_id
                LEFT JOIN document_versions dvb ON dvb.id = ib.primary_doc_ver_id
                LEFT JOIN documents db ON db.id = dvb.document_id
                LEFT JOIN LATERAL (SELECT page_no, quote_verbatim FROM claim_evidence_spans WHERE claim_id = cb.id LIMIT 1) spb ON TRUE
                WHERE (CAST(@statusFilter AS text) IS NULL OR ct.resolution_status = CAST(@statusFilter AS text))
                  AND (da.id IS NULL OR da.deleted_at IS NULL)
                  AND (db.id IS NULL OR db.deleted_at IS NULL)
                ORDER BY
                    CASE WHEN ct.resolution_status = 'OPEN' THEN 0 ELSE 1 END,
                    CASE ct.severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END,
                    ct.created_at DESC
                LIMIT @limit
                """,
                new { statusFilter, limit });

            var items = rows.Select(c => new ContradictionDto(
                c.id, c.conflict_type, c.rule_score, c.nli_contra_score, c.severity,
                c.resolution_status, c.resolution_note, c.row_version, EndpointHelpers.ToDateTimeOffset(c.created_at),
                c.claim_a_id, c.claim_a_incident_id, c.a_subject, c.a_predicate, c.a_object, c.a_polarity,
                c.a_num, c.a_unit, c.a_page, c.a_quote, c.a_incident,
                c.claim_b_id, c.claim_b_incident_id, c.b_subject, c.b_predicate, c.b_object, c.b_polarity,
                c.b_num, c.b_unit, c.b_page, c.b_quote, c.b_incident)).ToList();

            return Results.Ok(new { items });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/contradictions/{id:guid}/resolve", async (
            Guid id, ContradictionResolveRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (!EndpointHelpers.TryParseIfMatchVersion(ctx.Request, out var expectedVersion))
                return EndpointHelpers.Problem(428, "missing-if-match", "Missing If-Match header", "Include If-Match: \"<row_version>\".", ctx);

            var validResolutions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
                { "CONFIRMED_CONFLICT", "FALSE_POSITIVE", "RESOLVED_A_WINS", "RESOLVED_B_WINS", "QUALIFIED_COEXIST" };

            if (!validResolutions.Contains(req.ResolutionStatus))
                return EndpointHelpers.Problem(400, "invalid-resolution", "Invalid resolutionStatus", "Unsupported resolution status.", ctx);

            if (string.IsNullOrWhiteSpace(req.ResolutionNote) || req.ResolutionNote.Trim().Length < 5)
                return EndpointHelpers.Problem(400, "missing-note", "Resolution note required", "Provide at least 5 characters explaining the decision.", ctx);

            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();

            await using var conn = await db.OpenAsync(ct);
            var replay = await EndpointHelpers.TryGetIdempotentResponseAsync(conn, idemKey, $"POST:/contradictions/{id}/resolve", reviewerId, ct);
            if (replay is not null)
                return EndpointHelpers.ReplayJsonResult(replay.Value.StatusCode, replay.Value.ResponseJson);

            await using var tx = await conn.BeginTransactionAsync(ct);

            var cur = await conn.QuerySingleOrDefaultAsync<ContraRow>(
                "SELECT id, resolution_status, row_version FROM contradictions WHERE id = @id FOR UPDATE",
                new { id }, tx);
            if (cur is null)
                return EndpointHelpers.Problem(404, "not-found", "Contradiction not found", $"Contradiction '{id}' does not exist.", ctx);

            if (cur.row_version != expectedVersion)
                return EndpointHelpers.Problem(412, "etag-mismatch", "Concurrent modification detected", "Refresh contradiction before resolving.", ctx);

            var statusUpper = req.ResolutionStatus.Trim().ToUpperInvariant();
            await conn.ExecuteAsync(
                """
                UPDATE contradictions
                SET resolution_status = @statusUpper, resolution_note = @note,
                    resolved_by = @reviewerId, resolved_at = now(), row_version = row_version + 1
                WHERE id = @id
                """,
                new { id, statusUpper, note = req.ResolutionNote.Trim(), reviewerId }, tx);

            await audit.AppendAsync(conn, tx, reviewerId, role, "CONTRADICTION_RESOLVED", "CONTRADICTION", id.ToString(),
                new { resolutionStatus = cur.resolution_status },
                new { resolutionStatus = statusUpper, note = req.ResolutionNote.Trim() },
                EndpointHelpers.CurrentTraceId());

            var payload = new { id, resolutionStatus = statusUpper, rowVersion = cur.row_version + 1 };
            await EndpointHelpers.SaveIdempotentResponseAsync(conn, tx, idemKey, $"POST:/contradictions/{id}/resolve", reviewerId, 200, payload, ct);
            await tx.CommitAsync(ct);

            return Results.Ok(payload);
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapPost("/checklists", async (
            CreateChecklistRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Title) || req.Title.Trim().Length < 3 || req.Items.Count == 0)
                return EndpointHelpers.Problem(400, "invalid-checklist", "Invalid checklist", "Title (>=3 chars) and at least one evidence-linked item are required.", ctx);

            var userId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();
            await using var conn = await db.OpenAsync(ct);

            var replay = await EndpointHelpers.TryGetIdempotentResponseAsync(conn, idemKey, "POST:/checklists", userId, ct);
            if (replay is not null)
                return EndpointHelpers.ReplayJsonResult(replay.Value.StatusCode, replay.Value.ResponseJson);

            await using var tx = await conn.BeginTransactionAsync(ct);

            var requestedIds = req.Items.Select(x => x.SourceClaimId).Distinct().ToArray();
            var existingIds = (await conn.QueryAsync<Guid>(
                "SELECT id FROM extracted_claims WHERE id = ANY(@requestedIds)",
                new { requestedIds }, tx)).ToHashSet();

            var missing = req.Items.FirstOrDefault(x => !existingIds.Contains(x.SourceClaimId));
            if (missing is not null)
            {
                await tx.RollbackAsync(ct);
                return EndpointHelpers.Problem(400, "missing-source-claim", "Invalid sourceClaimId", $"Claim '{missing.SourceClaimId}' does not exist.", ctx);
            }

            var checklistId = await conn.ExecuteScalarAsync<Guid>(
                """
                INSERT INTO prevention_checklists (title, target_context, status, created_by)
                VALUES (@title, @ctx, 'DRAFT', @userId) RETURNING id
                """,
                new { title = req.Title.Trim(), ctx = req.TargetContext?.Trim(), userId }, tx);

            await conn.ExecuteAsync(
                """
                INSERT INTO prevention_checklist_items (checklist_id, source_claim_id, item_text, sort_order)
                SELECT @checklistId, u.source_claim_id, u.item_text, u.sort_order
                FROM unnest(@sourceClaimIds, @itemTexts, @sortOrders) AS u(source_claim_id, item_text, sort_order)
                """,
                new
                {
                    checklistId,
                    sourceClaimIds = req.Items.Select(x => x.SourceClaimId).ToArray(),
                    itemTexts = req.Items.Select(x => x.ItemText.Trim()).ToArray(),
                    sortOrders = Enumerable.Range(1, req.Items.Count).ToArray()
                }, tx);

            await audit.AppendAsync(conn, tx, userId, role, "CHECKLIST_CREATED", "CHECKLIST", checklistId.ToString(), null,
                new { title = req.Title.Trim(), count = req.Items.Count }, EndpointHelpers.CurrentTraceId());

            var createdPayload = new { id = checklistId, status = "DRAFT" };
            await EndpointHelpers.SaveIdempotentResponseAsync(conn, tx, idemKey, "POST:/checklists", userId, 201, createdPayload, ct);
            await tx.CommitAsync(ct);
            return Results.Created($"/api/v1/checklists/{checklistId}", createdPayload);
        }).RequireAuthorization("EngineerOrAbove");

        group.MapPatch("/checklists/{id:guid}", async (
            Guid id, UpdateChecklistRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Title) || req.Title.Trim().Length < 3 || req.Items.Count == 0)
                return EndpointHelpers.Problem(400, "invalid-checklist", "Invalid checklist", "Title (>=3 chars) and at least one item are required.", ctx);

            var userId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var existing = await conn.QuerySingleOrDefaultAsync<(Guid id, string status, Guid created_by, string title)?>(
                "SELECT id, status, created_by, title FROM prevention_checklists WHERE id = @id FOR UPDATE",
                new { id }, tx);
            if (existing is null)
                return EndpointHelpers.Problem(404, "not-found", "Checklist not found", $"Checklist '{id}' not found.", ctx);
            if (!existing.Value.status.Equals("DRAFT", StringComparison.OrdinalIgnoreCase))
                return EndpointHelpers.Problem(409, "not-draft", "Checklist is locked", "Only DRAFT checklists can be edited.", ctx);
            if (existing.Value.created_by != userId && role != Roles.Admin)
                return EndpointHelpers.Problem(403, "forbidden", "Edit restricted", "Only the checklist author or an administrator can modify this draft.", ctx);

            var requestedIds = req.Items.Select(x => x.SourceClaimId).Distinct().ToArray();
            var validIds = (await conn.QueryAsync<Guid>(
                "SELECT id FROM extracted_claims WHERE id = ANY(@requestedIds)",
                new { requestedIds }, tx)).ToHashSet();
            var missing = req.Items.FirstOrDefault(x => !validIds.Contains(x.SourceClaimId));
            if (missing is not null)
                return EndpointHelpers.Problem(400, "missing-source-claim", "Invalid sourceClaimId", $"Claim '{missing.SourceClaimId}' does not exist.", ctx);

            await conn.ExecuteAsync(
                "UPDATE prevention_checklists SET title = @title, target_context = @ctx WHERE id = @id",
                new { id, title = req.Title.Trim(), ctx = req.TargetContext?.Trim() }, tx);
            await conn.ExecuteAsync("DELETE FROM prevention_checklist_items WHERE checklist_id = @id", new { id }, tx);
            await conn.ExecuteAsync(
                """
                INSERT INTO prevention_checklist_items (checklist_id, source_claim_id, item_text, sort_order)
                SELECT @checklistId, u.source_claim_id, u.item_text, u.sort_order
                FROM unnest(@sourceClaimIds, @itemTexts, @sortOrders) AS u(source_claim_id, item_text, sort_order)
                """,
                new
                {
                    checklistId = id,
                    sourceClaimIds = req.Items.Select(x => x.SourceClaimId).ToArray(),
                    itemTexts = req.Items.Select(x => x.ItemText.Trim()).ToArray(),
                    sortOrders = Enumerable.Range(1, req.Items.Count).ToArray()
                }, tx);

            await audit.AppendAsync(conn, tx, userId, role, "CHECKLIST_UPDATED", "CHECKLIST", id.ToString(),
                new { title = existing.Value.title }, new { title = req.Title.Trim(), count = req.Items.Count }, EndpointHelpers.CurrentTraceId());
            await tx.CommitAsync(ct);

            return Results.Ok(new { id, status = "DRAFT", itemCount = req.Items.Count });
        }).RequireAuthorization("EngineerOrAbove");

        group.MapDelete("/checklists/{id:guid}", async (
            Guid id, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            var userId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var existing = await conn.QuerySingleOrDefaultAsync<(Guid id, string status, Guid created_by, string title)?>(
                "SELECT id, status, created_by, title FROM prevention_checklists WHERE id = @id FOR UPDATE",
                new { id }, tx);
            if (existing is null)
                return EndpointHelpers.Problem(404, "not-found", "Checklist not found", $"Checklist '{id}' not found.", ctx);
            if (!existing.Value.status.Equals("DRAFT", StringComparison.OrdinalIgnoreCase))
                return EndpointHelpers.Problem(409, "not-draft", "Checklist cannot be deleted", "Approved checklists cannot be deleted from audit compliance records.", ctx);
            if (existing.Value.created_by != userId && role != Roles.Admin)
                return EndpointHelpers.Problem(403, "forbidden", "Delete restricted", "Only the checklist author or an administrator can delete this draft.", ctx);

            await conn.ExecuteAsync("DELETE FROM prevention_checklists WHERE id = @id", new { id }, tx);
            await audit.AppendAsync(conn, tx, userId, role, "CHECKLIST_DELETED", "CHECKLIST", id.ToString(),
                new { title = existing.Value.title }, null, EndpointHelpers.CurrentTraceId());
            await tx.CommitAsync(ct);
            return Results.NoContent();
        }).RequireAuthorization("EngineerOrAbove");

        group.MapGet("/checklists", async (DbConnectionFactory db, int limit = 50, DateTimeOffset? cursor = null, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<ChecklistSummaryDbRow>(
                """
                SELECT pc.id, pc.title, pc.target_context, pc.status, pc.created_at, pc.approved_at,
                       (SELECT count(*) FROM prevention_checklist_items pci WHERE pci.checklist_id = pc.id) AS item_count
                FROM prevention_checklists pc
                WHERE (CAST(@cursor AS timestamptz) IS NULL OR pc.created_at < CAST(@cursor AS timestamptz))
                ORDER BY pc.created_at DESC
                LIMIT @fetchLimit
                """,
                new { cursor, fetchLimit = limit + 1 })).ToList();
            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            DateTimeOffset? nextCursor = hasMore ? EndpointHelpers.ToDateTimeOffset(rows[^1].created_at) : null;

            var items = rows.Select(r => new ChecklistSummaryDto(
                r.id, r.title, r.target_context, r.status,
                EndpointHelpers.ToDateTimeOffset(r.created_at),
                EndpointHelpers.ToNullableDateTimeOffset(r.approved_at),
                r.item_count)).ToList();

            return Results.Ok(new { items, nextCursor });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/checklists/{id:guid}", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var chk = await conn.QuerySingleOrDefaultAsync<ChecklistSummaryDbRow>(
                """
                SELECT pc.id, pc.title, pc.target_context, pc.status, pc.created_at, pc.approved_at,
                       (SELECT count(*) FROM prevention_checklist_items pci WHERE pci.checklist_id = pc.id) AS item_count
                FROM prevention_checklists pc WHERE pc.id = @id
                """,
                new { id });
            if (chk is null)
                return EndpointHelpers.Problem(404, "not-found", "Checklist not found", $"Checklist '{id}' not found.", ctx);

            var items = (await conn.QueryAsync<ChecklistItemDbRow>(
                """
                SELECT pci.id, pci.source_claim_id, pci.item_text, pci.sort_order,
                       c.verification_status AS source_claim_status, c.subject_label, c.predicate, c.object_label,
                       sp.page_no, sp.quote_verbatim
                FROM prevention_checklist_items pci
                JOIN extracted_claims c ON c.id = pci.source_claim_id
                LEFT JOIN LATERAL (SELECT page_no, quote_verbatim FROM claim_evidence_spans s WHERE s.claim_id = c.id LIMIT 1) sp ON TRUE
                WHERE pci.checklist_id = @id
                ORDER BY pci.sort_order
                """,
                new { id }))
                .Select(it => new ChecklistItemDetailDto(
                    it.id, it.source_claim_id, it.item_text, it.sort_order,
                    it.source_claim_status, it.subject_label, it.predicate, it.object_label,
                    it.page_no, it.quote_verbatim))
                .ToList();

            var summaryDto = new ChecklistSummaryDto(
                chk.id, chk.title, chk.target_context, chk.status,
                EndpointHelpers.ToDateTimeOffset(chk.created_at),
                EndpointHelpers.ToNullableDateTimeOffset(chk.approved_at),
                chk.item_count);

            return Results.Ok(new { checklist = summaryDto, items });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/checklists/{id:guid}/approve", async (
            Guid id, ApproveChecklistRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Rationale) || req.Rationale.Trim().Length < 5)
                return EndpointHelpers.Problem(400, "missing-rationale", "Rationale required", "Provide at least 5 characters explaining approval.", ctx);

            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();

            await using var conn = await db.OpenAsync(ct);
            var replay = await EndpointHelpers.TryGetIdempotentResponseAsync(conn, idemKey, $"POST:/checklists/{id}/approve", reviewerId, ct);
            if (replay is not null)
                return EndpointHelpers.ReplayJsonResult(replay.Value.StatusCode, replay.Value.ResponseJson);

            await using var tx = await conn.BeginTransactionAsync(ct);
            var exists = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM prevention_checklists WHERE id = @id", new { id }, tx);
            if (exists == 0)
                return EndpointHelpers.Problem(404, "not-found", "Checklist not found", $"Checklist '{id}' not found.", ctx);

            var unverifiedCount = await conn.ExecuteScalarAsync<int>(
                """
                SELECT count(*) FROM prevention_checklist_items pci
                JOIN extracted_claims c ON c.id = pci.source_claim_id
                WHERE pci.checklist_id = @id AND c.verification_status <> 'VERIFIED'
                """,
                new { id }, tx);

            if (unverifiedCount > 0 && !req.AllowUnverified)
                return EndpointHelpers.Problem(409, "unverified-citations", "Unverified source claims",
                    $"{unverifiedCount} checklist item(s) cite unverified claims. Verify claims first or explicitly set allowUnverified=true with rationale.", ctx);

            await conn.ExecuteAsync(
                "UPDATE prevention_checklists SET status = 'APPROVED', approved_by = @reviewerId, approved_at = now() WHERE id = @id",
                new { id, reviewerId }, tx);

            await audit.AppendAsync(conn, tx, reviewerId, role, "CHECKLIST_APPROVED", "CHECKLIST", id.ToString(),
                null, new { status = "APPROVED", unverifiedCount, allowUnverified = req.AllowUnverified, rationale = req.Rationale.Trim() },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            var payload = new { id, status = "APPROVED", unverifiedItems = unverifiedCount };
            await EndpointHelpers.SaveIdempotentResponseAsync(conn, tx, idemKey, $"POST:/checklists/{id}/approve", reviewerId, 200, payload, ct);
            await tx.CommitAsync(ct);
            return Results.Ok(payload);
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapGet("/audit/meta", async (DbConnectionFactory db, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var observedActions = (await conn.QueryAsync<string>("SELECT DISTINCT action FROM audit_log ORDER BY action")).ToList();
            var observedEntities = (await conn.QueryAsync<string>("SELECT DISTINCT entity_type FROM audit_log ORDER BY entity_type")).ToList();
            var actions = CanonicalAuditActions.Union(observedActions, StringComparer.OrdinalIgnoreCase).OrderBy(x => x).ToList();
            var entities = new[] { "USER", "DOCUMENT", "DOCUMENT_VERSION", "INGESTION_JOB", "EXTRACTION_RUN", "CLAIM", "CONTRADICTION", "CHECKLIST" }
                .Union(observedEntities, StringComparer.OrdinalIgnoreCase).OrderBy(x => x).ToList();
            return Results.Ok(new { actions, entityTypes = entities });
        }).RequireAuthorization("AdminOnly");

        group.MapGet("/audit", async (DbConnectionFactory db, string? action = null, string? entityType = null, long? beforeId = null, int limit = 100, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 250);
            var actionFilters = ExpandAuditActionAliases(action);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<AuditDbRow>(new CommandDefinition(
                """
                SELECT al.id, al.occurred_at, al.actor_user_id, u.email AS actor_email, al.actor_role,
                       al.action, al.entity_type, al.entity_id,
                       al.before_json::text AS before_json, al.after_json::text AS after_json, al.trace_id
                FROM audit_log al
                LEFT JOIN app_users u ON u.id = al.actor_user_id
                WHERE (CAST(@actionFilters AS text[]) IS NULL OR al.action = ANY(CAST(@actionFilters AS text[])))
                  AND (CAST(@entityType AS text) IS NULL OR al.entity_type = CAST(@entityType AS text))
                  AND (CAST(@beforeId AS bigint) IS NULL OR al.id < CAST(@beforeId AS bigint))
                ORDER BY al.id DESC
                LIMIT @fetchLimit
                """,
                new
                {
                    actionFilters,
                    entityType = string.IsNullOrWhiteSpace(entityType) ? null : entityType.Trim().ToUpperInvariant(),
                    beforeId,
                    fetchLimit = limit + 1
                }, cancellationToken: ct))).ToList();

            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            long? nextCursor = hasMore ? rows[^1].id : null;

            var items = rows.Select(r => new AuditEntryDto(
                r.id, EndpointHelpers.ToDateTimeOffset(r.occurred_at), r.actor_user_id,
                r.actor_email, r.actor_role, r.action, r.entity_type, r.entity_id,
                r.before_json, r.after_json, r.trace_id?.Trim())).ToList();

            return Results.Ok(new { items, nextCursor });
        }).RequireAuthorization("AdminOnly");

        group.MapGet("/audit/export", async (
            DbConnectionFactory db,
            string format = "csv",
            string? action = null,
            string? entityType = null,
            CancellationToken ct = default) =>
        {
            var fmt = (format ?? "csv").Trim().ToLowerInvariant();
            var actionFilters = ExpandAuditActionAliases(action);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<AuditDbRow>(new CommandDefinition(
                """
                SELECT al.id, al.occurred_at, al.actor_user_id, u.email AS actor_email, al.actor_role,
                       al.action, al.entity_type, al.entity_id,
                       al.before_json::text AS before_json, al.after_json::text AS after_json, al.trace_id
                FROM audit_log al
                LEFT JOIN app_users u ON u.id = al.actor_user_id
                WHERE (CAST(@actionFilters AS text[]) IS NULL OR al.action = ANY(CAST(@actionFilters AS text[])))
                  AND (CAST(@entityType AS text) IS NULL OR al.entity_type = CAST(@entityType AS text))
                ORDER BY al.id DESC
                LIMIT 5000
                """,
                new
                {
                    actionFilters,
                    entityType = string.IsNullOrWhiteSpace(entityType) ? null : entityType.Trim().ToUpperInvariant()
                }, cancellationToken: ct))).ToList();

            if (fmt == "jsonl")
            {
                var sb = new StringBuilder();
                var opts = new JsonSerializerOptions(JsonSerializerDefaults.Web);
                foreach (var r in rows)
                {
                    var dto = new AuditEntryDto(
                        r.id, EndpointHelpers.ToDateTimeOffset(r.occurred_at), r.actor_user_id,
                        r.actor_email, r.actor_role, r.action, r.entity_type, r.entity_id,
                        r.before_json, r.after_json, r.trace_id?.Trim());
                    sb.AppendLine(JsonSerializer.Serialize(dto, opts));
                }
                return Results.File(Encoding.UTF8.GetBytes(sb.ToString()), "application/x-ndjson; charset=utf-8", "lossatlas-audit.jsonl");
            }

            var csv = new StringBuilder();
            csv.AppendLine("id,occurred_at_utc,actor_email,actor_role,action,entity_type,entity_id,trace_id,after_json");
            foreach (var r in rows)
            {
                var ts = EndpointHelpers.ToDateTimeOffset(r.occurred_at).ToString("O", CultureInfo.InvariantCulture);
                csv.AppendLine(string.Join(",",
                    r.id.ToString(CultureInfo.InvariantCulture),
                    CsvCell(ts),
                    CsvCell(r.actor_email ?? ""),
                    CsvCell(r.actor_role ?? ""),
                    CsvCell(r.action),
                    CsvCell(r.entity_type),
                    CsvCell(r.entity_id),
                    CsvCell(r.trace_id?.Trim() ?? ""),
                    CsvCell(r.after_json ?? "")));
            }
            return Results.File(Encoding.UTF8.GetBytes(csv.ToString()), "text/csv; charset=utf-8", "lossatlas-audit.csv");
        }).RequireAuthorization("AdminOnly");
    }

    private static string[]? ExpandAuditActionAliases(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var norm = raw.Trim().ToUpperInvariant();
        return norm switch
        {
            "CLAIM_APPROVE" or "CLAIM_APPROVED" => ["CLAIM_APPROVED", "CLAIM_APPROVE"],
            "CLAIM_REJECT" or "CLAIM_REJECTED" => ["CLAIM_REJECTED", "CLAIM_REJECT"],
            "CLAIM_EDIT_AND_APPROVE" or "CLAIM_EDITED_AND_APPROVED" => ["CLAIM_EDITED_AND_APPROVED", "CLAIM_EDIT_AND_APPROVE"],
            "CLAIM_MARK_NEEDS_DISCUSSION" or "CLAIM_MARKED_FOR_DISCUSSION" => ["CLAIM_MARKED_FOR_DISCUSSION", "CLAIM_MARK_NEEDS_DISCUSSION"],
            _ => [norm]
        };
    }

    private static string CanonicalAuditActionForDecision(string decision) => decision switch
    {
        ReviewDecisions.Approve => "CLAIM_APPROVED",
        ReviewDecisions.Reject => "CLAIM_REJECTED",
        ReviewDecisions.EditAndApprove => "CLAIM_EDITED_AND_APPROVED",
        ReviewDecisions.MarkNeedsDiscussion => "CLAIM_MARKED_FOR_DISCUSSION",
        _ => $"CLAIM_{decision}"
    };

    private static string CsvCell(string val)
    {
        var safe = val;
        if (safe.Length > 0 && (safe[0] is '=' or '+' or '-' or '@' or '\t' or '\r'))
            safe = "'" + safe;
        return $"\"{safe.Replace("\"", "\"\"", StringComparison.Ordinal)}\"";
    }

    private static async Task<int> ApplySingleClaimTransitionAsync(
        NpgsqlConnection conn,
        NpgsqlTransaction tx,
        ClaimStateRow claim,
        string decisionUpper,
        string newStatus,
        string rationale,
        string newSubject,
        string newPred,
        string newObj,
        Guid reviewerId,
        string role,
        string traceId,
        AuditService audit,
        CancellationToken ct)
    {
        await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE extracted_claims
            SET verification_status = @newStatus,
                subject_label = @newSubject,
                predicate = @newPred,
                object_label = @newObj,
                row_version = row_version + 1
            WHERE id = @id
            """,
            new { id = claim.id, newStatus, newSubject, newPred, newObj }, tx, cancellationToken: ct));

        await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE graph_edges
            SET verification_status = @newStatus, edge_weight = @edgeWeight, relation_type = @newPred
            WHERE claim_id = @id
            """,
            new { id = claim.id, newStatus, edgeWeight = VerificationStatus.EdgeWeightFor(newStatus), newPred }, tx, cancellationToken: ct));

        var editedPayload = decisionUpper == ReviewDecisions.EditAndApprove
            ? JsonSerializer.Serialize(new { newSubject, newPred, newObj })
            : null;

        await conn.ExecuteAsync(new CommandDefinition(
            """
            INSERT INTO review_decisions (claim_id, reviewer_id, decision, previous_status, new_status, edited_payload, rationale)
            VALUES (@id, @reviewerId, @decision, @prevStatus, @newStatus, CAST(@editedPayload AS jsonb), @rationale)
            """,
            new
            {
                id = claim.id,
                reviewerId,
                decision = decisionUpper,
                prevStatus = claim.verification_status,
                newStatus,
                editedPayload,
                rationale
            }, tx, cancellationToken: ct));

        int autoClosedCount = 0;
        if (newStatus is VerificationStatus.Rejected or VerificationStatus.Superseded)
        {
            var closedIds = (await conn.QueryAsync<Guid>(new CommandDefinition(
                """
                UPDATE contradictions
                SET resolution_status = @autoStatus,
                    resolution_note = COALESCE(resolution_note, @autoNote),
                    resolved_by = @reviewerId,
                    resolved_at = now(),
                    row_version = row_version + 1
                WHERE resolution_status = 'OPEN'
                  AND (claim_a_id = @claimId OR claim_b_id = @claimId)
                RETURNING id
                """,
                new
                {
                    claimId = claim.id,
                    reviewerId,
                    autoStatus = newStatus == VerificationStatus.Rejected ? "AUTO_CLOSED_CLAIM_REJECTED" : "AUTO_CLOSED_SUPERSEDED",
                    autoNote = $"Automatically closed after reviewer rejected referenced claim {claim.id}."
                }, tx, cancellationToken: ct))).ToList();
            autoClosedCount = closedIds.Count;
            foreach (var cid in closedIds)
            {
                await audit.AppendAsync(conn, tx, reviewerId, role, "CONTRADICTION_AUTO_CLOSED", "CONTRADICTION", cid.ToString(),
                    new { resolutionStatus = "OPEN" },
                    new { resolutionStatus = "AUTO_CLOSED_CLAIM_REJECTED", triggerClaimId = claim.id },
                    traceId);
            }
        }

        await conn.ExecuteAsync(new CommandDefinition(
            """
            UPDATE incidents i
            SET verification_status = CASE
                WHEN EXISTS (SELECT 1 FROM extracted_claims c WHERE c.incident_id = i.id AND c.verification_status = 'VERIFIED')
                     AND NOT EXISTS (SELECT 1 FROM extracted_claims c WHERE c.incident_id = i.id AND c.verification_status = 'NEEDS_REVIEW')
                THEN 'VERIFIED'
                WHEN EXISTS (SELECT 1 FROM extracted_claims c WHERE c.incident_id = i.id AND c.verification_status = 'NEEDS_REVIEW')
                THEN 'NEEDS_REVIEW'
                ELSE i.verification_status
            END,
            updated_at = now()
            WHERE i.id = @incId
            """,
            new { incId = claim.incident_id }, tx, cancellationToken: ct));

        await audit.AppendAsync(conn, tx, reviewerId, role, CanonicalAuditActionForDecision(decisionUpper), "CLAIM", claim.id.ToString(),
            new { verificationStatus = claim.verification_status, subjectLabel = claim.subject_label, predicate = claim.predicate, objectLabel = claim.object_label },
            new { verificationStatus = newStatus, subjectLabel = newSubject, predicate = newPred, objectLabel = newObj, rationale },
            traceId);

        return autoClosedCount;
    }

    private sealed record QueueRow(
        Guid id, Guid incident_id, string incident_title, string? source_agency, string claim_kind,
        string subject_label, string predicate, string object_label, string polarity,
        double span_match_score, double? nli_entail_prob, double? nli_contra_prob, double? nonconformity_score,
        string conformal_band, string verification_status, int row_version, DateTime created_at, int citation_count,
        Guid? document_version_id, Guid? document_id, int? page_no, string? quote_verbatim,
        int? char_start, int? char_end, string? bbox_text);

    private sealed record ClaimStateRow(Guid id, Guid incident_id, string subject_label, string predicate, string object_label, string verification_status, Guid? created_by_user_id, int row_version);
    private sealed record ContraRow(Guid id, string resolution_status, int row_version);

    private sealed record ClaimProvenanceDbRow(
        Guid id, Guid extraction_run_id, Guid incident_id, string claim_kind, Guid? subject_entity_id, string subject_label,
        string predicate, Guid? object_entity_id, string object_label, string polarity, double? numeric_value, string? numeric_unit,
        string? event_time_iso, double span_match_score, double? nli_entail_prob, double? nli_contra_prob,
        double? nonconformity_score, string conformal_band, string verification_status, Guid? created_by_user_id,
        int row_version, DateTime created_at, Guid? document_id);

    private sealed record SpanDbRow(
        Guid id, Guid claim_id, Guid document_version_id, Guid block_id, int page_no,
        int char_start, int char_end, string quote_verbatim, string? bbox_text);

    private sealed record DecisionDbRow(
        Guid id, Guid claim_id, Guid reviewer_id, string decision, string previous_status,
        string new_status, string? edited_payload_text, string rationale, DateTime created_at, string reviewer_name);

    private sealed record RunDbRow(
        Guid id, Guid document_version_id, string pipeline_version, string parser_version, string extractor_model,
        string verifier_model, string embedding_model, string calibrator_version, double? tau_low, double? tau_high,
        int dropped_unanchored, string status, int? latency_ms, DateTime started_at, DateTime? finished_at);

    private sealed record PatternDbRow(string canonical_name, string entity_type, long verified_incident_count, long proposed_incident_count);

    private sealed record SummaryDbRow(
        long documents_count, long incidents_count, long verified_claims_count, long needs_review_claims_count,
        long proposed_high_claims_count, long abstained_claims_count, long open_contradictions_count,
        long active_jobs_count, long failed_permanent_jobs_count);

    private sealed record ContradictionDbRow(
        Guid id, string conflict_type, double? rule_score, double? nli_contra_score, string severity,
        string resolution_status, string? resolution_note, int row_version, DateTime created_at,
        Guid claim_a_id, Guid claim_a_incident_id, string a_subject, string a_predicate, string a_object, string a_polarity,
        double? a_num, string? a_unit, int? a_page, string? a_quote, string a_incident,
        Guid claim_b_id, Guid claim_b_incident_id, string b_subject, string b_predicate, string b_object, string b_polarity,
        double? b_num, string? b_unit, int? b_page, string? b_quote, string b_incident);

    private sealed record ChecklistSummaryDbRow(
        Guid id, string title, string? target_context, string status,
        DateTime created_at, DateTime? approved_at, long item_count);

    private sealed record ChecklistItemDbRow(
        Guid id, Guid source_claim_id, string item_text, int sort_order,
        string source_claim_status, string subject_label, string predicate, string object_label,
        int? page_no, string? quote_verbatim);

    private sealed record AuditDbRow(
        long id, DateTime occurred_at, Guid? actor_user_id, string? actor_email, string? actor_role,
        string action, string entity_type, string entity_id, string? before_json, string? after_json, string? trace_id);
}
