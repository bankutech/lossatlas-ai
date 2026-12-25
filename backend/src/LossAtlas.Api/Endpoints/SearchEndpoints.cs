using System.Diagnostics;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;
using Npgsql;

namespace LossAtlas.Api.Endpoints;

public static class SearchEndpoints
{
    public static void MapSearchEndpoints(this RouteGroupBuilder group)
    {
        group.MapPost("/search/similar", async (
            SearchSimilarRequest req,
            DbConnectionFactory db,
            AiServiceClient ai,
            IConfiguration config,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (!req.QueryIncidentId.HasValue && string.IsNullOrWhiteSpace(req.QueryText))
                return EndpointHelpers.Problem(400, "invalid-query", "Query required", "Provide either queryIncidentId or queryText.", ctx);

            if (req.Filters?.DateFrom is { } df && req.Filters?.DateTo is { } dt && df > dt)
                return EndpointHelpers.Problem(400, "invalid-date-range", "Invalid date filter", "dateFrom must be earlier than or equal to dateTo.", ctx);

            var sw = Stopwatch.StartNew();
            var topK = Math.Clamp(req.TopK, 1, 25);
            await using var conn = await db.OpenAsync(ct);

            string? queryText = req.QueryText?.Trim();
            string? queryNaics = null;
            float[]? queryVec = null;
            string embedderModel = "lexical+graph-only";

            if (req.QueryIncidentId.HasValue)
            {
                var anchor = await conn.QuerySingleOrDefaultAsync<AnchorRow>(
                    "SELECT title, summary_text, industry_naics, embedding_model, summary_embedding::text AS emb_text FROM incidents WHERE id = @id",
                    new { id = req.QueryIncidentId.Value });
                if (anchor is null)
                    return EndpointHelpers.Problem(404, "not-found", "Anchor incident not found", $"Incident '{req.QueryIncidentId}' not found.", ctx);

                queryText = string.IsNullOrWhiteSpace(queryText) ? $"{anchor.title} {anchor.summary_text}" : queryText;
                queryNaics = anchor.industry_naics;
                embedderModel = anchor.embedding_model ?? "precomputed";
                if (!string.IsNullOrWhiteSpace(anchor.emb_text))
                    queryVec = EndpointHelpers.ParsePgVector(anchor.emb_text);
            }

            var expectedEmbedDim = config.GetValue("AiService:EmbedDim", 384);
            if (queryVec is null && !string.IsNullOrWhiteSpace(queryText))
            {
                var embed = await ai.EmbedTextAsync(queryText, ct);
                if (embed is not null && embed.Embedding.Length == expectedEmbedDim)
                {
                    queryVec = embed.Embedding;
                    embedderModel = embed.Model;
                }
            }

            var agencies = req.Filters?.Agencies is { Length: > 0 }
                ? req.Filters.Agencies.Where(a => !string.IsNullOrWhiteSpace(a)).Select(a => a.Trim().ToUpperInvariant()).ToArray()
                : null;
            if (agencies is { Length: 0 }) agencies = null;
            var naicsFilter = string.IsNullOrWhiteSpace(req.Filters?.IndustryNaics) ? null : req.Filters.IndustryNaics.Trim();
            var excludeSameNaics = req.Filters?.ExcludeSameNaics ?? false;
            DateTime? dateFromDt = req.Filters?.DateFrom?.ToDateTime(TimeOnly.MinValue);
            DateTime? dateToDt = req.Filters?.DateTo?.ToDateTime(TimeOnly.MinValue);

            var lexRanks = new Dictionary<Guid, (int Rank, double Score)>();
            if (!string.IsNullOrWhiteSpace(queryText))
            {
                var lexRows = await conn.QueryAsync<RankRow>(new CommandDefinition(
                    """
                    SELECT i.id, ts_rank_cd(i.summary_tsv, plainto_tsquery('english', @q))::double precision AS score
                    FROM incidents i
                    LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                    LEFT JOIN documents d ON d.id = dv.document_id
                    WHERE i.summary_tsv @@ plainto_tsquery('english', @q)
                      AND (d.id IS NULL OR d.deleted_at IS NULL)
                      AND (CAST(@excludeId AS uuid) IS NULL OR i.id <> CAST(@excludeId AS uuid))
                      AND (CAST(@agencies AS text[]) IS NULL OR d.source_agency = ANY(CAST(@agencies AS text[])))
                      AND (CAST(@naics AS text) IS NULL OR i.industry_naics = CAST(@naics AS text))
                      AND (NOT @excludeSameNaics OR CAST(@queryNaics AS text) IS NULL OR i.industry_naics IS DISTINCT FROM CAST(@queryNaics AS text))
                      AND (CAST(@dateFrom AS date) IS NULL OR i.incident_date >= CAST(@dateFrom AS date))
                      AND (CAST(@dateTo AS date) IS NULL OR i.incident_date <= CAST(@dateTo AS date))
                    ORDER BY score DESC
                    LIMIT 50
                    """,
                    new
                    {
                        q = queryText,
                        excludeId = req.QueryIncidentId,
                        agencies,
                        naics = naicsFilter,
                        excludeSameNaics,
                        queryNaics,
                        dateFrom = dateFromDt,
                        dateTo = dateToDt
                    }, cancellationToken: ct));
                int r = 1;
                foreach (var row in lexRows) lexRanks[row.id] = (r++, row.score);
            }

            var denseRanks = new Dictionary<Guid, (int Rank, double Cosine)>();
            if (queryVec is not null)
            {
                var vecLiteral = EndpointHelpers.ToPgVectorLiteral(queryVec);
                var denseRows = await conn.QueryAsync<RankRow>(new CommandDefinition(
                    """
                    SELECT i.id, (1.0 - (i.summary_embedding <=> CAST(@vec AS vector)))::double precision AS score
                    FROM incidents i
                    LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                    LEFT JOIN documents d ON d.id = dv.document_id
                    WHERE i.summary_embedding IS NOT NULL
                      AND (d.id IS NULL OR d.deleted_at IS NULL)
                      AND (CAST(@excludeId AS uuid) IS NULL OR i.id <> CAST(@excludeId AS uuid))
                      AND (CAST(@agencies AS text[]) IS NULL OR d.source_agency = ANY(CAST(@agencies AS text[])))
                      AND (CAST(@naics AS text) IS NULL OR i.industry_naics = CAST(@naics AS text))
                      AND (NOT @excludeSameNaics OR CAST(@queryNaics AS text) IS NULL OR i.industry_naics IS DISTINCT FROM CAST(@queryNaics AS text))
                      AND (CAST(@dateFrom AS date) IS NULL OR i.incident_date >= CAST(@dateFrom AS date))
                      AND (CAST(@dateTo AS date) IS NULL OR i.incident_date <= CAST(@dateTo AS date))
                    ORDER BY i.summary_embedding <=> CAST(@vec AS vector)
                    LIMIT 50
                    """,
                    new
                    {
                        vec = vecLiteral,
                        excludeId = req.QueryIncidentId,
                        agencies,
                        naics = naicsFilter,
                        excludeSameNaics,
                        queryNaics,
                        dateFrom = dateFromDt,
                        dateTo = dateToDt
                    }, cancellationToken: ct));
                int r = 1;
                foreach (var row in denseRows) denseRanks[row.id] = (r++, row.score);
            }

            var allowedStatuses = req.IncludeUnverifiedEdges
                ? new[] { VerificationStatus.Verified, VerificationStatus.AiProposedHigh, VerificationStatus.NeedsReview }
                : new[] { VerificationStatus.Verified };

            var queryMotifs = new List<MotifEdgeRow>();
            var graphMatchedIds = new HashSet<Guid>();
            if (req.QueryIncidentId.HasValue)
            {
                queryMotifs = (await LoadMotifsAsync(conn, [req.QueryIncidentId.Value], allowedStatuses, ct)).ToList();
                if (queryMotifs.Count > 0)
                {
                    var srcIds = queryMotifs.Select(m => m.src_entity_id).Distinct().ToArray();
                    var dstIds = queryMotifs.Select(m => m.dst_entity_id).Distinct().ToArray();
                    var matchedRows = await conn.QueryAsync<Guid>(new CommandDefinition(
                        """
                        SELECT DISTINCT ge.incident_id
                        FROM graph_edges ge
                        WHERE ge.incident_id <> @excludeId
                          AND ge.verification_status = ANY(@allowedStatuses)
                          AND ge.src_entity_id = ANY(@srcIds)
                          AND ge.dst_entity_id = ANY(@dstIds)
                        LIMIT 100
                        """,
                        new { excludeId = req.QueryIncidentId.Value, allowedStatuses, srcIds, dstIds }, cancellationToken: ct));
                    graphMatchedIds.UnionWith(matchedRows);
                }
            }

            var pooledIds = new HashSet<Guid>(lexRanks.Keys);
            pooledIds.UnionWith(denseRanks.Keys);
            pooledIds.UnionWith(graphMatchedIds);

            var allIncidents = (await conn.QueryAsync<IncMetaRow>(new CommandDefinition(
                """
                SELECT i.id, i.title, i.industry_naics, i.verification_status, d.source_agency, i.embedding_model
                FROM incidents i
                LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                LEFT JOIN documents d ON d.id = dv.document_id
                WHERE (d.id IS NULL OR d.deleted_at IS NULL)
                  AND (CAST(@excludeId AS uuid) IS NULL OR i.id <> CAST(@excludeId AS uuid))
                  AND (cardinality(@pooledIds) = 0 OR i.id = ANY(@pooledIds))
                  AND (CAST(@agencies AS text[]) IS NULL OR d.source_agency = ANY(CAST(@agencies AS text[])))
                  AND (CAST(@naics AS text) IS NULL OR i.industry_naics = CAST(@naics AS text))
                  AND (NOT @excludeSameNaics OR CAST(@queryNaics AS text) IS NULL OR i.industry_naics IS DISTINCT FROM CAST(@queryNaics AS text))
                  AND (CAST(@dateFrom AS date) IS NULL OR i.incident_date >= CAST(@dateFrom AS date))
                  AND (CAST(@dateTo AS date) IS NULL OR i.incident_date <= CAST(@dateTo AS date))
                ORDER BY i.created_at DESC
                LIMIT 200
                """,
                new
                {
                    excludeId = req.QueryIncidentId,
                    pooledIds = pooledIds.ToArray(),
                    agencies,
                    naics = naicsFilter,
                    excludeSameNaics,
                    queryNaics,
                    dateFrom = dateFromDt,
                    dateTo = dateToDt
                }, cancellationToken: ct))).ToDictionary(x => x.id);

            var targetIds = allIncidents.Keys.ToArray();
            var targetMotifsByInc = (await LoadMotifsAsync(conn, targetIds, allowedStatuses, ct))
                .GroupBy(m => m.incident_id)
                .ToDictionary(g => g.Key, g => g.ToList());

            var graphScores = new Dictionary<Guid, double>();
            if (queryMotifs.Count > 0)
            {
                var qDomain = queryMotifs.Select(m => new CausalMotif(m.src_entity_id, m.relation_type, m.dst_entity_id, m.edge_weight)).ToList();
                var (qMap, qTotal) = HybridRanker.BuildMotifWeightMap(qDomain);
                foreach (var incId in targetIds)
                {
                    if (!targetMotifsByInc.TryGetValue(incId, out var tList)) continue;
                    var tDomain = tList.Select(m => new CausalMotif(m.src_entity_id, m.relation_type, m.dst_entity_id, m.edge_weight)).ToList();
                    var j = HybridRanker.WeightedMotifJaccard(qMap, qTotal, tDomain);
                    if (j > 0) graphScores[incId] = j;
                }
            }

            var graphRanks = graphScores
                .OrderByDescending(kv => kv.Value)
                .Select((kv, idx) => (kv.Key, Rank: idx + 1, Score: kv.Value))
                .ToDictionary(x => x.Key, x => (x.Rank, x.Score));

            var candidateIds = new HashSet<Guid>(lexRanks.Keys.Where(allIncidents.ContainsKey));
            candidateIds.UnionWith(denseRanks.Keys.Where(allIncidents.ContainsKey));
            candidateIds.UnionWith(graphRanks.Keys);
            if (candidateIds.Count == 0) candidateIds.UnionWith(targetIds.Take(topK));

            var hybridCandidates = candidateIds.Select(id => new HybridCandidate(
                id,
                lexRanks.TryGetValue(id, out var l) ? l.Rank : null,
                lexRanks.TryGetValue(id, out var l2) ? l2.Score : null,
                denseRanks.TryGetValue(id, out var d) ? d.Rank : null,
                denseRanks.TryGetValue(id, out var d2) ? d2.Cosine : null,
                graphRanks.TryGetValue(id, out var g) ? g.Rank : null,
                graphRanks.TryGetValue(id, out var g2) ? g2.Score : null));

            var mode = req.Mode.ToUpperInvariant();
            var (wl, wd, wg) = mode switch
            {
                "LEXICAL_ONLY" => (1.0, 0.0, 0.0),
                "DENSE_ONLY" => (0.0, 1.0, 0.0),
                "CLASSIC_RRF" => (1.0, 1.0, 0.0),
                _ => (1.0, 1.0, 1.2)
            };

            var fused = HybridRanker.FuseRrf(hybridCandidates, wl, wd, wg).Take(topK).ToList();

            var qByKey = queryMotifs
                .GroupBy(m => new CausalMotifKey(m.src_entity_id, m.relation_type, m.dst_entity_id))
                .ToDictionary(g => g.Key, g => g.First());

            var distinctModels = allIncidents.Values
                .Select(m => m.embedding_model)
                .Where(m => !string.IsNullOrWhiteSpace(m))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();

            string? embeddingSpaceWarning = null;
            if (distinctModels.Count > 1 ||
                (distinctModels.Count == 1 && queryVec is not null && !embedderModel.Equals("precomputed", StringComparison.OrdinalIgnoreCase) &&
                 !distinctModels[0]!.Equals(embedderModel, StringComparison.OrdinalIgnoreCase)))
            {
                embeddingSpaceWarning = $"Indexed corpus contains mixed or mismatched vector models ({string.Join(", ", distinctModels)} vs query '{embedderModel}'). Queue corpus re-embedding in Admin for uniform cosine scoring.";
            }
            else if (embedderModel.StartsWith("lexical-hash-fallback", StringComparison.OrdinalIgnoreCase))
            {
                embeddingSpaceWarning = $"Dense vectors currently use CPU lexical-hash fallback ({embedderModel}); configure BAAI/bge-small-en-v1.5 for neural semantic recall.";
            }

            var results = fused.Select(f =>
            {
                var meta = allIncidents[f.IncidentId];
                var tList = targetMotifsByInc.GetValueOrDefault(f.IncidentId) ?? [];
                var sharedBarriers = new List<string>();
                var sharedMotifs = new List<SharedMotifDto>();
                var diffs = new List<string>();

                foreach (var tm in tList)
                {
                    var key = new CausalMotifKey(tm.src_entity_id, tm.relation_type, tm.dst_entity_id);
                    if (qByKey.TryGetValue(key, out var qm))
                    {
                        if (tm.relation_type.Contains("BARRIER", StringComparison.OrdinalIgnoreCase))
                            sharedBarriers.Add(tm.dst_name);

                        sharedMotifs.Add(new SharedMotifDto(
                            $"{tm.src_name} --{tm.relation_type}--> {tm.dst_name}",
                            qm.claim_id,
                            qm.page_no.HasValue ? new CitationRef(qm.claim_id, qm.document_version_id, qm.page_no.Value, qm.quote_verbatim ?? "", null) : null,
                            tm.claim_id,
                            tm.page_no.HasValue ? new CitationRef(tm.claim_id, tm.document_version_id, tm.page_no.Value, tm.quote_verbatim ?? "", null) : null));
                    }
                }

                if (!string.IsNullOrWhiteSpace(queryNaics) && meta.industry_naics != queryNaics)
                    diffs.Add($"Cross-sector analogue ({queryNaics} vs {meta.industry_naics ?? "unspecified"})");
                if (sharedMotifs.Count == 0 && !req.IncludeUnverifiedEdges)
                    diffs.Add("No overlapping human-VERIFIED causal motifs (enable 'Include AI-proposed' to inspect unverified links).");

                return new SimilarIncidentResult(
                    f.IncidentId, meta.title, meta.source_agency ?? "OTHER", meta.industry_naics, meta.verification_status,
                    f.FusedRrfScore, f.LexicalRank, f.DenseCosine, f.CausalMotifJaccard,
                    sharedBarriers.Distinct().ToList(), sharedMotifs.Take(5).ToList(), diffs);
            }).ToList();

            sw.Stop();
            var notice = req.IncludeUnverifiedEdges
                ? "Includes AI-proposed unverified graph edges. Verify source PDF spans before engineering reliance."
                : "Causal motif similarity uses human-VERIFIED edges only. Verify applicability to site-specific conditions.";

            return Results.Ok(new SearchSimilarResponse(mode, notice, sw.ElapsedMilliseconds, embedderModel, results, embeddingSpaceWarning));
        }).RequireAuthorization("ViewerOrAbove");
    }

    private static async Task<IEnumerable<MotifEdgeRow>> LoadMotifsAsync(NpgsqlConnection conn, Guid[] incIds, string[] statuses, CancellationToken ct)
    {
        if (incIds.Length == 0) return [];
        return await conn.QueryAsync<MotifEdgeRow>(new CommandDefinition(
            """
            SELECT ge.incident_id, ge.claim_id, ge.src_entity_id, src.canonical_name AS src_name,
                   ge.relation_type, ge.dst_entity_id, dst.canonical_name AS dst_name, ge.edge_weight,
                   sp.document_version_id, sp.page_no, sp.quote_verbatim
            FROM graph_edges ge
            JOIN incidents i ON i.id = ge.incident_id
            LEFT JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
            LEFT JOIN documents d ON d.id = dv.document_id
            JOIN canonical_entities src ON src.id = ge.src_entity_id
            JOIN canonical_entities dst ON dst.id = ge.dst_entity_id
            LEFT JOIN LATERAL (
                SELECT document_version_id, page_no, quote_verbatim FROM claim_evidence_spans s WHERE s.claim_id = ge.claim_id LIMIT 1
            ) sp ON TRUE
            WHERE ge.incident_id = ANY(@incIds)
              AND ge.verification_status = ANY(@statuses)
              AND (d.id IS NULL OR d.deleted_at IS NULL)
            """,
            new { incIds, statuses }, cancellationToken: ct));
    }

    private sealed record AnchorRow(string title, string? summary_text, string? industry_naics, string? embedding_model, string? emb_text);
    private sealed record RankRow(Guid id, double score);
    private sealed record IncMetaRow(Guid id, string title, string? industry_naics, string verification_status, string? source_agency, string? embedding_model);
    private sealed record MotifEdgeRow(
        Guid incident_id, Guid claim_id, Guid src_entity_id, string src_name, string relation_type,
        Guid dst_entity_id, string dst_name, double edge_weight, Guid document_version_id, int? page_no, string? quote_verbatim);
}
