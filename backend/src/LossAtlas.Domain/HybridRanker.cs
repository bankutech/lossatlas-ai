namespace LossAtlas.Domain;

public readonly record struct CausalMotifKey(Guid SrcEntityId, string RelationType, Guid DstEntityId);

public sealed record CausalMotif(Guid SrcEntityId, string RelationType, Guid DstEntityId, double Weight)
{
    public string Key => $"{SrcEntityId:N}|{RelationType}|{DstEntityId:N}";
    public CausalMotifKey StructKey => new(SrcEntityId, RelationType, DstEntityId);
}

public sealed record HybridCandidate(
    Guid IncidentId,
    int? LexicalRank,
    double? LexicalScore,
    int? DenseRank,
    double? DenseCosine,
    int? GraphRank,
    double? CausalMotifJaccard);

public sealed record FusedRankResult(
    Guid IncidentId,
    double FusedRrfScore,
    int? LexicalRank,
    double? DenseCosine,
    double? CausalMotifJaccard);

public static class HybridRanker
{
    public const int DefaultRrfK = 60;

    public static (Dictionary<CausalMotifKey, double> Weights, double TotalWeight) BuildMotifWeightMap(
        IReadOnlyCollection<CausalMotif> motifs)
    {
        var map = new Dictionary<CausalMotifKey, double>(motifs.Count);
        foreach (var m in motifs)
        {
            if (m.Weight <= 0) continue;
            var k = m.StructKey;
            if (!map.TryGetValue(k, out var existing) || m.Weight > existing)
                map[k] = m.Weight;
        }
        double total = 0.0;
        foreach (var v in map.Values) total += v;
        return (map, total);
    }

    public static double WeightedMotifJaccard(
        IReadOnlyDictionary<CausalMotifKey, double> queryMap,
        double queryTotalWeight,
        IReadOnlyCollection<CausalMotif> targetMotifs)
    {
        if (queryMap.Count == 0 || queryTotalWeight <= 0.0 || targetMotifs.Count == 0)
            return 0.0;

        var (tMap, tTotal) = BuildMotifWeightMap(targetMotifs);
        if (tMap.Count == 0 || tTotal <= 0.0)
            return 0.0;

        double intersection = 0.0;
        foreach (var (k, tWeight) in tMap)
        {
            if (queryMap.TryGetValue(k, out var qWeight))
                intersection += Math.Min(qWeight, tWeight);
        }

        var union = queryTotalWeight + tTotal - intersection;
        return union <= 0.0 ? 0.0 : intersection / union;
    }

    public static double WeightedMotifJaccard(
        IReadOnlyCollection<CausalMotif> queryMotifs,
        IReadOnlyCollection<CausalMotif> targetMotifs)
    {
        if (queryMotifs.Count == 0 || targetMotifs.Count == 0)
            return 0.0;

        var (qMap, qTotal) = BuildMotifWeightMap(queryMotifs);
        return WeightedMotifJaccard(qMap, qTotal, targetMotifs);
    }

    public static IReadOnlyList<FusedRankResult> FuseRrf(
        IEnumerable<HybridCandidate> candidates,
        double lexicalWeight = 1.0,
        double denseWeight = 1.0,
        double graphWeight = 1.0,
        int k = DefaultRrfK)
    {
        return candidates
            .Select(c =>
            {
                double score = 0.0;
                if (c.LexicalRank is > 0) score += lexicalWeight / (k + c.LexicalRank.Value);
                if (c.DenseRank is > 0) score += denseWeight / (k + c.DenseRank.Value);
                if (c.GraphRank is > 0) score += graphWeight / (k + c.GraphRank.Value);
                return new FusedRankResult(
                    c.IncidentId,
                    Math.Round(score, 6),
                    c.LexicalRank,
                    c.DenseCosine.HasValue ? Math.Round(c.DenseCosine.Value, 4) : null,
                    c.CausalMotifJaccard.HasValue ? Math.Round(c.CausalMotifJaccard.Value, 4) : null);
            })
            .OrderByDescending(x => x.FusedRrfScore)
            .ThenBy(x => x.IncidentId)
            .ToList();
    }
}
