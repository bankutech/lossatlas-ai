using Dapper;
using LossAtlas.Api.Infrastructure;

namespace LossAtlas.Api.Endpoints;

public static class IncidentEndpoints
{
    public static void MapIncidentEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/incidents", async (
            DbConnectionFactory db,
            string? agency = null,
            string? naics = null,
            string? status = null,
            DateTimeOffset? cursor = null,
            int limit = 25,
            CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<dynamic>(new CommandDefinition(
                """
                SELECT i.id, i.title, i.incident_date, i.country_code, i.industry_naics, i.facility_type,
                       i.summary_text, i.fatalities_count, i.injuries_count, i.verification_status,
                       i.primary_doc_ver_id, i.row_version, i.created_at, d.id AS document_id, d.source_agency, d.license_tag,
                       (SELECT count(*) FROM extracted_claims c WHERE c.incident_id = i.id AND c.verification_status = 'VERIFIED') AS verified_claims_count,
                       (SELECT count(*) FROM extracted_claims c WHERE c.incident_id = i.id AND c.verification_status IN ('AI_PROPOSED_HIGH','NEEDS_REVIEW')) AS proposed_claims_count,
                       (SELECT count(*) FROM contradictions ct
                        JOIN extracted_claims ca ON ca.id = ct.claim_a_id
                        WHERE ca.incident_id = i.id AND ct.resolution_status = 'OPEN') AS open_contradictions_count
                FROM incidents i
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                WHERE (d.id IS NULL OR d.deleted_at IS NULL)
                  AND (CAST(@agency AS text) IS NULL OR d.source_agency = CAST(@agency AS text))
                  AND (CAST(@naics AS text) IS NULL OR i.industry_naics = CAST(@naics AS text))
                  AND (CAST(@status AS text) IS NULL OR i.verification_status = CAST(@status AS text))
                  AND (CAST(@cursor AS timestamptz) IS NULL OR i.created_at < CAST(@cursor AS timestamptz))
                ORDER BY i.created_at DESC
                LIMIT @fetchLimit
                """,
                new { agency = string.IsNullOrWhiteSpace(agency) ? null : agency.Trim().ToUpperInvariant(),
                      naics = string.IsNullOrWhiteSpace(naics) ? null : naics.Trim(),
                      status = string.IsNullOrWhiteSpace(status) ? null : status.Trim().ToUpperInvariant(),
                      cursor,
                      fetchLimit = limit + 1 }, cancellationToken: ct))).ToList();
            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            DateTimeOffset? nextCursor = hasMore ? EndpointHelpers.ToDateTimeOffset(rows[^1].created_at) : null;
            return Results.Ok(new { items = rows, next_cursor = nextCursor });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/incidents/{id:guid}", async (Guid id, DbConnectionFactory db, HttpContext ctx, bool includeAbstained = false, CancellationToken ct = default) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var incident = await conn.QuerySingleOrDefaultAsync(
                """
                SELECT i.id, i.primary_doc_ver_id, i.incident_date, i.country_code, i.industry_naics, i.facility_type,
                       i.title, i.summary_text, i.embedding_model, i.fatalities_count, i.injuries_count,
                       i.verification_status, i.row_version, i.created_at, i.updated_at,
                       d.id AS document_id, d.source_agency, d.title AS document_title, d.license_tag,
                       dv.version_no, dv.doc_stage, dv.page_count, dv.is_ocr_applied
                FROM incidents i
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                WHERE i.id = @id AND (d.id IS NULL OR d.deleted_at IS NULL)
                """,
                new { id });

            if (incident is null)
                return EndpointHelpers.Problem(404, "not-found", "Incident not found", $"Incident '{id}' was not found.", ctx);

            var claims = (await conn.QueryAsync<ClaimWithSpanRow>(
                """
                SELECT c.id, c.claim_kind, c.subject_label, c.predicate, c.object_label, c.polarity,
                       c.numeric_value, c.numeric_unit, c.event_time_iso, c.span_match_score,
                       c.nli_entail_prob, c.nli_contra_prob, c.nonconformity_score, c.conformal_band,
                       c.verification_status, c.row_version, c.created_at,
                       s.document_version_id, s.page_no, s.quote_verbatim, s.bbox_json::text AS bbox_text,
                       s.char_start, s.char_end
                FROM extracted_claims c
                LEFT JOIN LATERAL (
                    SELECT * FROM claim_evidence_spans sp WHERE sp.claim_id = c.id ORDER BY sp.page_no, sp.char_start LIMIT 1
                ) s ON TRUE
                WHERE c.incident_id = @id
                  AND (@includeAbstained OR c.verification_status <> 'ABSTAINED')
                ORDER BY
                    CASE c.verification_status
                        WHEN 'VERIFIED' THEN 1
                        WHEN 'AI_PROPOSED_HIGH' THEN 2
                        WHEN 'NEEDS_REVIEW' THEN 3
                        WHEN 'REJECTED' THEN 4
                        ELSE 5
                    END, s.page_no NULLS LAST
                """,
                new { id, includeAbstained }))
                .Select(c => new
                {
                    c.id, c.claim_kind, c.subject_label, c.predicate, c.object_label, c.polarity,
                    c.numeric_value, c.numeric_unit, c.event_time_iso, c.span_match_score,
                    c.nli_entail_prob, c.nli_contra_prob, c.nonconformity_score, c.conformal_band,
                    c.verification_status, c.row_version, c.created_at,
                    citation = c.document_version_id.HasValue
                        ? new { c.document_version_id, c.page_no, c.quote_verbatim, c.char_start, c.char_end, bbox = EndpointHelpers.ParseJsonOrNull(c.bbox_text) }
                        : null
                });

            var run = await conn.QuerySingleOrDefaultAsync(
                """
                SELECT r.id, r.document_version_id, r.pipeline_version, r.parser_version, r.extractor_model,
                       r.verifier_model, r.embedding_model, r.calibrator_version, r.tau_low, r.tau_high,
                       r.dropped_unanchored, r.status, r.latency_ms, r.started_at, r.finished_at
                FROM extraction_runs r
                JOIN extracted_claims c ON c.extraction_run_id = r.id
                WHERE c.incident_id = @id
                ORDER BY r.started_at DESC LIMIT 1
                """,
                new { id });

            return Results.Ok(new { incident, latest_extraction_run = run, claims });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/incidents/{id:guid}/graph", async (
            Guid id,
            DbConnectionFactory db,
            bool includeProposed = true,
            int maxNodes = 80,
            CancellationToken ct = default) =>
        {
            maxNodes = Math.Clamp(maxNodes, 10, 100);
            await using var conn = await db.OpenAsync(ct);

            var edgeRows = (await conn.QueryAsync<GraphEdgeRow>(
                """
                SELECT ge.id, ge.claim_id, ge.relation_type, ge.edge_weight, ge.verification_status,
                       src.id AS src_id, src.canonical_name AS src_name, src.entity_type AS src_type,
                       dst.id AS dst_id, dst.canonical_name AS dst_name, dst.entity_type AS dst_type,
                       sp.page_no, sp.quote_verbatim
                FROM graph_edges ge
                JOIN incidents i ON i.id = ge.incident_id
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                JOIN canonical_entities src ON src.id = ge.src_entity_id
                JOIN canonical_entities dst ON dst.id = ge.dst_entity_id
                LEFT JOIN LATERAL (
                    SELECT page_no, quote_verbatim FROM claim_evidence_spans s WHERE s.claim_id = ge.claim_id LIMIT 1
                ) sp ON TRUE
                WHERE ge.incident_id = @id
                  AND (d.id IS NULL OR d.deleted_at IS NULL)
                  AND (ge.verification_status = 'VERIFIED'
                       OR (@includeProposed AND ge.verification_status IN ('AI_PROPOSED_HIGH','NEEDS_REVIEW')))
                ORDER BY ge.edge_weight DESC
                LIMIT @edgeLimit
                """,
                new { id, includeProposed, edgeLimit = maxNodes * 2 })).ToList();

            var nodeMap = new Dictionary<Guid, object>();
            foreach (var e in edgeRows)
            {
                if (nodeMap.Count < maxNodes && !nodeMap.ContainsKey(e.src_id))
                    nodeMap[e.src_id] = new { id = e.src_id, label = e.src_name, type = e.src_type };
                if (nodeMap.Count < maxNodes && !nodeMap.ContainsKey(e.dst_id))
                    nodeMap[e.dst_id] = new { id = e.dst_id, label = e.dst_name, type = e.dst_type };
            }

            var edges = edgeRows
                .Where(e => nodeMap.ContainsKey(e.src_id) && nodeMap.ContainsKey(e.dst_id))
                .Select(e => new
                {
                    id = e.id, claim_id = e.claim_id, source = e.src_id, target = e.dst_id,
                    relation = e.relation_type, weight = e.edge_weight, status = e.verification_status,
                    page_no = e.page_no, quote = e.quote_verbatim
                });

            return Results.Ok(new
            {
                incident_id = id,
                epistemic_notice = "Solid edges are human-VERIFIED; dashed edges are AI-proposed and unverified.",
                nodes = nodeMap.Values,
                edges
            });
        }).RequireAuthorization("ViewerOrAbove");
    }

    private sealed record ClaimWithSpanRow(
        Guid id, string claim_kind, string subject_label, string predicate, string object_label, string polarity,
        double? numeric_value, string? numeric_unit, string? event_time_iso, double span_match_score,
        double? nli_entail_prob, double? nli_contra_prob, double? nonconformity_score, string conformal_band,
        string verification_status, int row_version, DateTime created_at,
        Guid? document_version_id, int? page_no, string? quote_verbatim, string? bbox_text, int? char_start, int? char_end);

    private sealed record GraphEdgeRow(
        Guid id, Guid claim_id, string relation_type, double edge_weight, string verification_status,
        Guid src_id, string src_name, string src_type, Guid dst_id, string dst_name, string dst_type,
        int? page_no, string? quote_verbatim);
}
