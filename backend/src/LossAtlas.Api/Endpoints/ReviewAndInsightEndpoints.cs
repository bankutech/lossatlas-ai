using System.Security.Claims;
using System.Text.Json;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;

namespace LossAtlas.Api.Endpoints;

public static class ReviewAndInsightEndpoints
{
    public static void MapReviewAndInsightEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/reviews/queue", async (DbConnectionFactory db, string status = "NEEDS_REVIEW", int limit = 50, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            var statuses = status.Equals("ALL_OPEN", StringComparison.OrdinalIgnoreCase)
                ? new[] { "NEEDS_REVIEW", "AI_PROPOSED_HIGH" }
                : [status.ToUpperInvariant()];

            await using var conn = await db.OpenAsync(ct);
            var rows = await conn.QueryAsync<QueueRow>(
                """
                SELECT c.id, c.incident_id, i.title AS incident_title, d.source_agency,
                       c.claim_kind, c.subject_label, c.predicate, c.object_label, c.polarity,
                       c.span_match_score, c.nli_entail_prob, c.nli_contra_prob, c.nonconformity_score,
                       c.conformal_band, c.verification_status, c.row_version,
                       s.document_version_id, d.id AS document_id, s.page_no, s.quote_verbatim, s.bbox_json::text AS bbox_text
                FROM extracted_claims c
                JOIN incidents i ON i.id = c.incident_id
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                LEFT JOIN LATERAL (
                    SELECT * FROM claim_evidence_spans sp WHERE sp.claim_id = c.id ORDER BY sp.page_no LIMIT 1
                ) s ON TRUE
                WHERE c.verification_status = ANY(@statuses)
                  AND (d.id IS NULL OR d.deleted_at IS NULL)
                ORDER BY
                    CASE c.conformal_band WHEN 'NEEDS_REVIEW' THEN 1 WHEN 'PROPOSED_HIGH' THEN 2 ELSE 3 END,
                    c.nonconformity_score DESC NULLS LAST
                LIMIT @limit
                """,
                new { statuses, limit });

            var items = rows.Select(r => new
            {
                r.id, r.incident_id, r.incident_title, r.source_agency, r.claim_kind,
                r.subject_label, r.predicate, r.object_label, r.polarity,
                r.span_match_score, r.nli_entail_prob, r.nli_contra_prob, r.nonconformity_score,
                r.conformal_band, r.verification_status, r.row_version,
                etag = $"\"{r.row_version}\"",
                citation = r.document_version_id.HasValue
                    ? new { r.document_id, r.document_version_id, r.page_no, r.quote_verbatim, bbox = EndpointHelpers.ParseJsonOrNull(r.bbox_text) }
                    : null
            });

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

            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var claim = await conn.QuerySingleOrDefaultAsync<ClaimStateRow>(
                "SELECT id, incident_id, subject_label, predicate, object_label, verification_status, created_by_user_id, row_version FROM extracted_claims WHERE id = @id FOR UPDATE",
                new { id }, tx);

            if (claim is null)
                return EndpointHelpers.Problem(404, "not-found", "Claim not found", $"Claim '{id}' does not exist.", ctx);

            if (claim.row_version != expectedVersion)
            {
                return EndpointHelpers.Problem(412, "etag-mismatch", "Concurrent modification detected",
                    $"Claim '{id}' was modified by another reviewer (expected row_version={expectedVersion}, current={claim.row_version}).", ctx);
            }

            var eval = EpistemicWorkflow.EvaluateDecision(
                claim.verification_status, req.Decision.Trim().ToUpperInvariant(),
                req.Rationale, reviewerId, claim.created_by_user_id, fourEyes);

            if (!eval.Allowed)
                return EndpointHelpers.Problem(400, "invalid-decision", "Decision rejected by policy", eval.Error!, ctx);

            var newSubject = string.IsNullOrWhiteSpace(req.EditedSubjectLabel) ? claim.subject_label : req.EditedSubjectLabel.Trim();
            var newPred = string.IsNullOrWhiteSpace(req.EditedPredicate) ? claim.predicate : req.EditedPredicate.Trim().ToUpperInvariant();
            var newObj = string.IsNullOrWhiteSpace(req.EditedObjectLabel) ? claim.object_label : req.EditedObjectLabel.Trim();

            await conn.ExecuteAsync(
                """
                UPDATE extracted_claims
                SET verification_status = @newStatus,
                    subject_label = @newSubject,
                    predicate = @newPred,
                    object_label = @newObj,
                    row_version = row_version + 1
                WHERE id = @id
                """,
                new { id, newStatus = eval.NewStatus, newSubject, newPred, newObj }, tx);

            await conn.ExecuteAsync(
                """
                UPDATE graph_edges
                SET verification_status = @newStatus, edge_weight = @edgeWeight, relation_type = @newPred
                WHERE claim_id = @id
                """,
                new { id, newStatus = eval.NewStatus, edgeWeight = VerificationStatus.EdgeWeightFor(eval.NewStatus!), newPred }, tx);

            var editedPayload = req.Decision.Equals(ReviewDecisions.EditAndApprove, StringComparison.OrdinalIgnoreCase)
                ? JsonSerializer.Serialize(new { newSubject, newPred, newObj })
                : null;

            await conn.ExecuteAsync(
                """
                INSERT INTO review_decisions (claim_id, reviewer_id, decision, previous_status, new_status, edited_payload, rationale)
                VALUES (@id, @reviewerId, @decision, @prevStatus, @newStatus, CAST(@editedPayload AS jsonb), @rationale)
                """,
                new
                {
                    id, reviewerId, decision = req.Decision.Trim().ToUpperInvariant(),
                    prevStatus = claim.verification_status, newStatus = eval.NewStatus,
                    editedPayload, rationale = req.Rationale.Trim()
                }, tx);

            await conn.ExecuteAsync(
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
                new { incId = claim.incident_id }, tx);

            var traceId = EndpointHelpers.CurrentTraceId();
            await audit.AppendAsync(conn, tx, reviewerId, role, $"CLAIM_{req.Decision.Trim().ToUpperInvariant()}", "CLAIM", id.ToString(),
                new { claim.verification_status, claim.subject_label, claim.predicate, claim.object_label },
                new { verification_status = eval.NewStatus, subject_label = newSubject, predicate = newPred, object_label = newObj, rationale = req.Rationale.Trim() },
                traceId);

            await tx.CommitAsync(ct);

            ctx.Response.Headers.ETag = $"\"{claim.row_version + 1}\"";
            return Results.Ok(new { id, verification_status = eval.NewStatus, row_version = claim.row_version + 1 });
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapGet("/claims/{id:guid}/provenance", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var claim = await conn.QuerySingleOrDefaultAsync(
                """
                SELECT id, extraction_run_id, incident_id, claim_kind, subject_entity_id, subject_label,
                       predicate, object_entity_id, object_label, polarity, numeric_value, numeric_unit,
                       event_time_iso, span_match_score, nli_entail_prob, nli_contra_prob,
                       nonconformity_score, conformal_band, verification_status, created_by_user_id,
                       row_version, created_at
                FROM extracted_claims WHERE id = @id
                """,
                new { id });
            if (claim is null)
                return EndpointHelpers.Problem(404, "not-found", "Claim not found", $"Claim '{id}' not found.", ctx);

            var spans = await conn.QueryAsync(
                "SELECT id, claim_id, document_version_id, block_id, page_no, char_start, char_end, quote_verbatim, bbox_json::text AS bbox_json FROM claim_evidence_spans WHERE claim_id = @id",
                new { id });
            var decisions = await conn.QueryAsync(new CommandDefinition(
                """
                SELECT rd.id, rd.claim_id, rd.reviewer_id, rd.decision, rd.previous_status, rd.new_status,
                       rd.edited_payload, rd.rationale, rd.created_at,
                       u.display_name AS reviewer_name
                FROM review_decisions rd JOIN app_users u ON u.id = rd.reviewer_id
                WHERE rd.claim_id = @id ORDER BY rd.created_at DESC
                """,
                new { id }, cancellationToken: ct));
            var run = await conn.QuerySingleOrDefaultAsync(
                """
                SELECT r.id, r.document_version_id, r.pipeline_version, r.parser_version, r.extractor_model,
                       r.verifier_model, r.embedding_model, r.calibrator_version, r.tau_low, r.tau_high,
                       r.dropped_unanchored, r.status, r.latency_ms, r.started_at, r.finished_at
                FROM extraction_runs r JOIN extracted_claims c ON c.extraction_run_id = r.id WHERE c.id = @id
                """,
                new { id });

            return Results.Ok(new { claim, extraction_run = run, evidence_spans = spans, decisions });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/insights/patterns", async (DbConnectionFactory db, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var factors = await conn.QueryAsync(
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
                """);

            var summary = await conn.QuerySingleAsync(
                """
                SELECT
                    (SELECT count(*) FROM documents WHERE deleted_at IS NULL) AS documents_count,
                    (SELECT count(*) FROM incidents i
                     LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                     LEFT JOIN documents d ON d.id = dv.document_id
                     WHERE d.id IS NULL OR d.deleted_at IS NULL) AS incidents_count,
                    (SELECT count(*) FROM extracted_claims c
                     JOIN incidents i ON i.id = c.incident_id
                     LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                     LEFT JOIN documents d ON d.id = dv.document_id
                     WHERE c.verification_status = 'VERIFIED' AND (d.id IS NULL OR d.deleted_at IS NULL)) AS verified_claims_count,
                    (SELECT count(*) FROM extracted_claims c
                     JOIN incidents i ON i.id = c.incident_id
                     LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                     LEFT JOIN documents d ON d.id = dv.document_id
                     WHERE c.verification_status = 'NEEDS_REVIEW' AND (d.id IS NULL OR d.deleted_at IS NULL)) AS needs_review_claims_count,
                    (SELECT count(*) FROM extracted_claims c
                     JOIN incidents i ON i.id = c.incident_id
                     LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                     LEFT JOIN documents d ON d.id = dv.document_id
                     WHERE c.verification_status = 'AI_PROPOSED_HIGH' AND (d.id IS NULL OR d.deleted_at IS NULL)) AS proposed_high_claims_count,
                    (SELECT count(*) FROM extracted_claims c
                     JOIN incidents i ON i.id = c.incident_id
                     LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                     LEFT JOIN documents d ON d.id = dv.document_id
                     WHERE c.verification_status = 'ABSTAINED' AND (d.id IS NULL OR d.deleted_at IS NULL)) AS abstained_claims_count,
                    (SELECT count(*) FROM contradictions ct
                     JOIN extracted_claims ca ON ca.id = ct.claim_a_id
                     JOIN incidents ia ON ia.id = ca.incident_id
                     LEFT JOIN document_versions dva ON dva.id = ia.primary_doc_ver_id
                     LEFT JOIN documents da ON da.id = dva.document_id
                     JOIN extracted_claims cb ON cb.id = ct.claim_b_id
                     JOIN incidents ib ON ib.id = cb.incident_id
                     LEFT JOIN document_versions dvb ON dvb.id = ib.primary_doc_ver_id
                     LEFT JOIN documents db ON db.id = dvb.document_id
                     WHERE ct.resolution_status = 'OPEN'
                       AND (da.id IS NULL OR da.deleted_at IS NULL)
                       AND (db.id IS NULL OR db.deleted_at IS NULL)) AS open_contradictions_count,
                    (SELECT count(*) FROM ingestion_jobs j
                     JOIN document_versions dv ON dv.id = j.document_version_id
                     JOIN documents d ON d.id = dv.document_id
                     WHERE j.status IN ('QUEUED','RUNNING') AND d.deleted_at IS NULL) AS active_jobs_count
                """);

            return Results.Ok(new
            {
                epistemic_notice = "Counts strictly separate human-VERIFIED findings from AI-proposed unverified assertions.",
                summary,
                patterns = factors
            });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/contradictions", async (DbConnectionFactory db, string? status = null, int limit = 50, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            await using var conn = await db.OpenAsync(ct);
            var rows = await conn.QueryAsync(
                """
                SELECT ct.id, ct.conflict_type, ct.rule_score, ct.nli_contra_score, ct.severity,
                       ct.resolution_status, ct.resolution_note, ct.row_version, ct.created_at,
                       ca.id AS claim_a_id, ca.subject_label AS a_subject, ca.predicate AS a_predicate,
                       ca.object_label AS a_object, ca.polarity AS a_polarity, ca.numeric_value AS a_num, ca.numeric_unit AS a_unit,
                       spa.page_no AS a_page, spa.quote_verbatim AS a_quote, ia.title AS a_incident,
                       cb.id AS claim_b_id, cb.subject_label AS b_subject, cb.predicate AS b_predicate,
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
                WHERE (CAST(@status AS text) IS NULL OR ct.resolution_status = CAST(@status AS text))
                  AND (da.id IS NULL OR da.deleted_at IS NULL)
                  AND (db.id IS NULL OR db.deleted_at IS NULL)
                ORDER BY CASE ct.severity WHEN 'HIGH' THEN 1 WHEN 'MEDIUM' THEN 2 ELSE 3 END, ct.created_at DESC
                LIMIT @limit
                """,
                new { status = string.IsNullOrWhiteSpace(status) ? null : status.Trim().ToUpperInvariant(), limit });
            return Results.Ok(new { items = rows });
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

            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var cur = await conn.QuerySingleOrDefaultAsync<ContraRow>(
                "SELECT id, resolution_status, row_version FROM contradictions WHERE id = @id FOR UPDATE",
                new { id }, tx);
            if (cur is null)
                return EndpointHelpers.Problem(404, "not-found", "Contradiction not found", $"Contradiction '{id}' does not exist.", ctx);

            if (cur.row_version != expectedVersion)
                return EndpointHelpers.Problem(412, "etag-mismatch", "Concurrent modification detected", "Refresh contradiction before resolving.", ctx);

            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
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
                new { cur.resolution_status }, new { resolution_status = statusUpper, note = req.ResolutionNote.Trim() }, EndpointHelpers.CurrentTraceId());
            await tx.CommitAsync(ct);

            return Results.Ok(new { id, resolution_status = statusUpper, row_version = cur.row_version + 1 });
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapPost("/checklists", async (
            CreateChecklistRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Title) || req.Items.Count == 0)
                return EndpointHelpers.Problem(400, "invalid-checklist", "Invalid checklist", "Title and at least one evidence-linked item are required.", ctx);

            var userId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var requestedIds = req.Items.Select(x => x.SourceClaimId).Distinct().ToArray();
            var existingIds = (await conn.QueryAsync<Guid>(
                "SELECT id FROM extracted_claims WHERE id = ANY(@requestedIds)",
                new { requestedIds }, tx)).ToHashSet();

            var missing = req.Items.FirstOrDefault(x => !existingIds.Contains(x.SourceClaimId));
            if (missing is not null)
            {
                await tx.RollbackAsync(ct);
                return EndpointHelpers.Problem(400, "missing-source-claim", "Invalid source_claim_id", $"Claim '{missing.SourceClaimId}' does not exist.", ctx);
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

            await audit.AppendAsync(conn, tx, userId, role, "CHECKLIST_CREATED", "CHECKLIST", checklistId.ToString(), null, new { req.Title, count = req.Items.Count }, EndpointHelpers.CurrentTraceId());
            await tx.CommitAsync(ct);
            return Results.Created($"/api/v1/checklists/{checklistId}", new { id = checklistId, status = "DRAFT" });
        }).RequireAuthorization("EngineerOrAbove");

        group.MapGet("/checklists", async (DbConnectionFactory db, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var rows = await conn.QueryAsync(
                """
                SELECT pc.id, pc.title, pc.target_context, pc.status, pc.created_at, pc.approved_at,
                       (SELECT count(*) FROM prevention_checklist_items pci WHERE pci.checklist_id = pc.id) AS item_count
                FROM prevention_checklists pc
                ORDER BY pc.created_at DESC
                LIMIT 50
                """);
            return Results.Ok(new { items = rows });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/checklists/{id:guid}", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var checklist = await conn.QuerySingleOrDefaultAsync(
                "SELECT id, title, target_context, status, created_by, approved_by, approved_at, created_at FROM prevention_checklists WHERE id = @id",
                new { id });
            if (checklist is null)
                return EndpointHelpers.Problem(404, "not-found", "Checklist not found", $"Checklist '{id}' not found.", ctx);

            var items = await conn.QueryAsync(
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
                new { id });
            return Results.Ok(new { checklist, items });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/checklists/{id:guid}/approve", async (
            Guid id, ApproveChecklistRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Rationale) || req.Rationale.Trim().Length < 5)
                return EndpointHelpers.Problem(400, "missing-rationale", "Rationale required", "Provide at least 5 characters explaining approval.", ctx);

            await using var conn = await db.OpenAsync(ct);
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

            var reviewerId = EndpointHelpers.GetUserId(user);
            var role = EndpointHelpers.GetUserRole(user);
            await conn.ExecuteAsync(
                "UPDATE prevention_checklists SET status = 'APPROVED', approved_by = @reviewerId, approved_at = now() WHERE id = @id",
                new { id, reviewerId }, tx);

            await audit.AppendAsync(conn, tx, reviewerId, role, "CHECKLIST_APPROVED", "CHECKLIST", id.ToString(),
                null, new { status = "APPROVED", unverifiedCount, req.AllowUnverified, rationale = req.Rationale.Trim() },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            await tx.CommitAsync(ct);
            return Results.Ok(new { id, status = "APPROVED", unverified_items = unverifiedCount });
        }).RequireAuthorization("ReviewerOrAbove");

        group.MapGet("/audit", async (DbConnectionFactory db, string? action = null, string? entityType = null, long? beforeId = null, int limit = 100, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 250);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<dynamic>(new CommandDefinition(
                """
                SELECT al.id, al.occurred_at, al.actor_user_id, u.email AS actor_email, al.actor_role,
                       al.action, al.entity_type, al.entity_id, al.before_json, al.after_json, al.trace_id
                FROM audit_log al
                LEFT JOIN app_users u ON u.id = al.actor_user_id
                WHERE (CAST(@action AS text) IS NULL OR al.action = CAST(@action AS text))
                  AND (CAST(@entityType AS text) IS NULL OR al.entity_type = CAST(@entityType AS text))
                  AND (CAST(@beforeId AS bigint) IS NULL OR al.id < CAST(@beforeId AS bigint))
                ORDER BY al.id DESC
                LIMIT @fetchLimit
                """,
                new { action = string.IsNullOrWhiteSpace(action) ? null : action.Trim().ToUpperInvariant(),
                      entityType = string.IsNullOrWhiteSpace(entityType) ? null : entityType.Trim().ToUpperInvariant(),
                      beforeId,
                      fetchLimit = limit + 1 }, cancellationToken: ct))).ToList();
            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            long? nextCursor = hasMore ? (long)rows[^1].id : null;
            return Results.Ok(new { items = rows, next_cursor = nextCursor });
        }).RequireAuthorization("AdminOnly");
    }

    private sealed record QueueRow(
        Guid id, Guid incident_id, string incident_title, string? source_agency, string claim_kind,
        string subject_label, string predicate, string object_label, string polarity,
        double span_match_score, double? nli_entail_prob, double? nli_contra_prob, double? nonconformity_score,
        string conformal_band, string verification_status, int row_version,
        Guid? document_version_id, Guid? document_id, int? page_no, string? quote_verbatim, string? bbox_text);

    private sealed record ClaimStateRow(Guid id, Guid incident_id, string subject_label, string predicate, string object_label, string verification_status, Guid? created_by_user_id, int row_version);
    private sealed record ContraRow(Guid id, string resolution_status, int row_version);
}
