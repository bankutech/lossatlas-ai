namespace LossAtlas.Api.Models;

public sealed record LoginRequest(string Email, string Password);
public sealed record LoginResponse(string AccessToken, DateTimeOffset ExpiresAt, UserProfile User);
public sealed record UserProfile(Guid Id, string Email, string DisplayName, string Role);

public sealed record DocumentUploadResponse(
    Guid DocumentId,
    Guid DocumentVersionId,
    Guid JobId,
    string Status,
    string Sha256Hex,
    bool NearDuplicateWarning,
    Guid? NearDuplicateDocumentId);

public sealed record SearchSimilarRequest(
    Guid? QueryIncidentId,
    string? QueryText,
    string Mode = "HYBRID_CAUSAL_RRF",
    bool IncludeUnverifiedEdges = false,
    SearchFilters? Filters = null,
    int TopK = 5);

public sealed record SearchFilters(
    string[]? Agencies = null,
    string? IndustryNaics = null,
    bool ExcludeSameNaics = false,
    DateOnly? DateFrom = null,
    DateOnly? DateTo = null);

public sealed record CitationRef(
    Guid ClaimId,
    Guid DocumentVersionId,
    int PageNo,
    string QuoteVerbatim,
    object? Bbox);

public sealed record SharedMotifDto(
    string Motif,
    Guid? QueryClaimId,
    CitationRef? QueryCitation,
    Guid? MatchClaimId,
    CitationRef? MatchCitation);

public sealed record SimilarIncidentResult(
    Guid IncidentId,
    string Title,
    string Agency,
    string? IndustryNaics,
    string VerificationStatus,
    double FusedRrfScore,
    int? LexicalRank,
    double? DenseCosine,
    double? CausalMotifJaccard,
    IReadOnlyList<string> SharedFailedBarriers,
    IReadOnlyList<SharedMotifDto> SharedCausalMotifs,
    IReadOnlyList<string> KeyDifferences);

public sealed record SearchSimilarResponse(
    string QueryMode,
    string EpistemicNotice,
    long LatencyMs,
    string EmbedderModel,
    IReadOnlyList<SimilarIncidentResult> Results);

public sealed record ClaimDecisionRequest(
    string Decision,
    string Rationale,
    string? EditedSubjectLabel = null,
    string? EditedPredicate = null,
    string? EditedObjectLabel = null);

public sealed record ContradictionResolveRequest(
    string ResolutionStatus,
    string ResolutionNote);

public sealed record CreateChecklistRequest(
    string Title,
    string? TargetContext,
    IReadOnlyList<CreateChecklistItemRequest> Items);

public sealed record CreateChecklistItemRequest(Guid SourceClaimId, string ItemText);

public sealed record ApproveChecklistRequest(string Rationale, bool AllowUnverified = false);

public sealed record CreateUserRequest(string Email, string DisplayName, string? Password, string Role, string? ExternalSub = null);

public sealed record UpdateUserRequest(string? Role = null, bool? IsActive = null, string? ExternalSub = null, bool UnlockAccount = false);

public sealed record ApiError(string Type, string Title, int Status, string Detail, string Instance, string TraceId);
