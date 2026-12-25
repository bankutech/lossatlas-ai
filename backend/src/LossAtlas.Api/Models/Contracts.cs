namespace LossAtlas.Api.Models;

public sealed record LoginRequest(string Email, string Password);
public sealed record LoginResponse(string AccessToken, DateTimeOffset ExpiresAt, UserProfile User, bool MustChangePassword = false);
public sealed record UserProfile(Guid Id, string Email, string DisplayName, string Role, bool MustChangePassword = false);

public sealed record AuthConfigResponse(
    string AuthMode,
    bool LocalEnabled,
    bool EntraEnabled,
    string? EntraTenantId,
    string? EntraClientId,
    bool ShowDevSeedHint,
    long MaxUploadBytes,
    int MaxPdfPages,
    IReadOnlyList<string> ValidAgencies,
    IReadOnlyList<string> ValidStages);

public sealed record ChangePasswordRequest(string CurrentPassword, string NewPassword);
public sealed record AdminResetPasswordRequest(string? TemporaryPassword = null);
public sealed record CreateInviteRequest(string Email, string DisplayName, string Role);
public sealed record AcceptInviteRequest(string Token, string DisplayName, string Password);

public sealed record DocumentUploadResponse(
    Guid DocumentId,
    Guid DocumentVersionId,
    Guid JobId,
    string Status,
    string Sha256Hex,
    bool NearDuplicateWarning,
    Guid? NearDuplicateDocumentId,
    int SanitizedActionsCount = 0);

public sealed record DocumentSummaryDto(
    Guid Id,
    string SourceAgency,
    string? ExternalRefId,
    string Title,
    string LicenseTag,
    DateTimeOffset CreatedAt,
    long VersionCount,
    Guid? LatestVersionId,
    int? LatestVersionNo,
    string? LatestStage,
    int? LatestPageCount,
    bool? LatestOcrApplied,
    string? LatestSha256Hex,
    Guid? LatestJobId,
    string? LatestJobStatus,
    string? LatestJobError,
    string? LatestJobErrorDetail,
    string? LatestJobProgressStage,
    int? LatestJobProgressPct,
    Guid? IncidentId);

public sealed record DocumentDetailDto(
    Guid Id,
    string SourceAgency,
    string? ExternalRefId,
    string Title,
    string? CanonicalUrl,
    string LicenseTag,
    Guid CreatedBy,
    DateTimeOffset CreatedAt);

public sealed record DocumentVersionDto(
    Guid Id,
    int VersionNo,
    string DocStage,
    DateTime? PublishedDate,
    string Sha256Hex,
    string OriginalFilename,
    long ByteSize,
    int PageCount,
    bool IsOcrApplied,
    Guid? SupersedesId,
    DateTimeOffset CreatedAt);

public sealed record UpdateDocumentMetadataRequest(
    string? Title = null,
    string? SourceAgency = null,
    string? ExternalRefId = null,
    string? LicenseTag = null,
    DateOnly? IncidentDate = null,
    string? IndustryNaics = null,
    string? FacilityType = null);

public sealed record JobStatusDto(
    Guid Id,
    Guid DocumentVersionId,
    string Status,
    int AttemptCount,
    int MaxAttempts,
    string? WorkerId,
    DateTimeOffset? LeaseExpiresAt,
    DateTimeOffset? NextRunAt,
    DateTimeOffset? HeartbeatAt,
    string? ProgressStage,
    int ProgressPct,
    string? ErrorCode,
    string? ErrorDetail,
    string? TraceId,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    Guid? IncidentId);

public sealed record IncidentSummaryDto(
    Guid Id,
    string Title,
    DateTime? IncidentDate,
    string? CountryCode,
    string? IndustryNaics,
    string? FacilityType,
    string? SummaryText,
    int? FatalitiesCount,
    int? InjuriesCount,
    string VerificationStatus,
    Guid? PrimaryDocVerId,
    int RowVersion,
    DateTimeOffset CreatedAt,
    Guid? DocumentId,
    string? SourceAgency,
    string? LicenseTag,
    string? EmbeddingModel,
    long VerifiedClaimsCount,
    long ProposedClaimsCount,
    long OpenContradictionsCount);

public sealed record IncidentDetailDto(
    Guid Id,
    Guid? PrimaryDocVerId,
    DateTime? IncidentDate,
    string? CountryCode,
    string? IndustryNaics,
    string? FacilityType,
    string Title,
    string? SummaryText,
    string? EmbeddingModel,
    int? FatalitiesCount,
    int? InjuriesCount,
    string VerificationStatus,
    int RowVersion,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    Guid? DocumentId,
    string? SourceAgency,
    string? DocumentTitle,
    string? LicenseTag,
    int? VersionNo,
    string? DocStage,
    int? PageCount,
    bool? IsOcrApplied);

public sealed record ClaimCitationDto(
    Guid? DocumentId,
    Guid DocumentVersionId,
    int PageNo,
    string QuoteVerbatim,
    int? CharStart,
    int? CharEnd,
    object? Bbox);

public sealed record ClaimDto(
    Guid Id,
    Guid? IncidentId,
    string? IncidentTitle,
    string? SourceAgency,
    string ClaimKind,
    string SubjectLabel,
    string Predicate,
    string ObjectLabel,
    string Polarity,
    double? NumericValue,
    string? NumericUnit,
    string? EventTimeIso,
    double SpanMatchScore,
    double? NliEntailProb,
    double? NliContraProb,
    double? NonconformityScore,
    string ConformalBand,
    string VerificationStatus,
    int RowVersion,
    string? Etag,
    DateTimeOffset? CreatedAt,
    int CitationCount,
    ClaimCitationDto? Citation);

public sealed record ExtractionRunDto(
    Guid Id,
    Guid DocumentVersionId,
    string PipelineVersion,
    string ParserVersion,
    string ExtractorModel,
    string VerifierModel,
    string EmbeddingModel,
    string CalibratorVersion,
    double? TauLow,
    double? TauHigh,
    int DroppedUnanchored,
    string Status,
    int? LatencyMs,
    DateTimeOffset StartedAt,
    DateTimeOffset? FinishedAt);

public sealed record GraphNodeDto(Guid Id, string Label, string Type);

public sealed record GraphEdgeDto(
    Guid Id,
    Guid ClaimId,
    Guid Source,
    Guid Target,
    string Relation,
    double Weight,
    string Status,
    int? PageNo,
    string? Quote);

public sealed record IncidentGraphDto(
    Guid IncidentId,
    string EpistemicNotice,
    IReadOnlyList<GraphNodeDto> Nodes,
    IReadOnlyList<GraphEdgeDto> Edges);

public sealed record ProvenanceSpanDto(
    Guid Id,
    Guid ClaimId,
    Guid DocumentVersionId,
    Guid BlockId,
    int PageNo,
    int CharStart,
    int CharEnd,
    string QuoteVerbatim,
    object? Bbox);

public sealed record ReviewDecisionHistoryDto(
    Guid Id,
    Guid ClaimId,
    Guid ReviewerId,
    string Decision,
    string PreviousStatus,
    string NewStatus,
    object? EditedPayload,
    string Rationale,
    DateTimeOffset CreatedAt,
    string ReviewerName);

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
    IReadOnlyList<SimilarIncidentResult> Results,
    string? EmbeddingSpaceWarning = null);

public sealed record ClaimDecisionRequest(
    string Decision,
    string Rationale,
    string? EditedSubjectLabel = null,
    string? EditedPredicate = null,
    string? EditedObjectLabel = null);

public sealed record BatchClaimDecisionItem(Guid ClaimId, int ExpectedRowVersion);

public sealed record BatchClaimDecisionRequest(
    IReadOnlyList<BatchClaimDecisionItem> Items,
    string Decision,
    string Rationale);

public sealed record BatchClaimDecisionResultItem(
    Guid ClaimId,
    int Status,
    string? NewStatus,
    int? NewRowVersion,
    string? Error);

public sealed record ContradictionResolveRequest(
    string ResolutionStatus,
    string ResolutionNote);

public sealed record ContradictionDto(
    Guid Id,
    string ConflictType,
    double? RuleScore,
    double? NliContraScore,
    string Severity,
    string ResolutionStatus,
    string? ResolutionNote,
    int RowVersion,
    DateTimeOffset CreatedAt,
    Guid ClaimAId,
    Guid ClaimAIncidentId,
    string ASubject,
    string APredicate,
    string AObject,
    string APolarity,
    double? ANum,
    string? AUnit,
    int? APage,
    string? AQuote,
    string AIncident,
    Guid ClaimBId,
    Guid ClaimBIncidentId,
    string BSubject,
    string BPredicate,
    string BObject,
    string BPolarity,
    double? BNum,
    string? BUnit,
    int? BPage,
    string? BQuote,
    string BIncident);

public sealed record PatternDto(
    string CanonicalName,
    string EntityType,
    long VerifiedIncidentCount,
    long ProposedIncidentCount);

public sealed record InsightsSummaryDto(
    long DocumentsCount,
    long IncidentsCount,
    long VerifiedClaimsCount,
    long NeedsReviewClaimsCount,
    long ProposedHighClaimsCount,
    long AbstainedClaimsCount,
    long OpenContradictionsCount,
    long ActiveJobsCount,
    long FailedPermanentJobsCount);

public sealed record CreateChecklistRequest(
    string Title,
    string? TargetContext,
    IReadOnlyList<CreateChecklistItemRequest> Items);

public sealed record UpdateChecklistRequest(
    string Title,
    string? TargetContext,
    IReadOnlyList<CreateChecklistItemRequest> Items);

public sealed record CreateChecklistItemRequest(Guid SourceClaimId, string ItemText);

public sealed record ApproveChecklistRequest(string Rationale, bool AllowUnverified = false);

public sealed record ChecklistSummaryDto(
    Guid Id,
    string Title,
    string? TargetContext,
    string Status,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ApprovedAt,
    long ItemCount);

public sealed record ChecklistItemDetailDto(
    Guid Id,
    Guid SourceClaimId,
    string ItemText,
    int SortOrder,
    string SourceClaimStatus,
    string SubjectLabel,
    string Predicate,
    string ObjectLabel,
    int? PageNo,
    string? QuoteVerbatim);

public sealed record AuditEntryDto(
    long Id,
    DateTimeOffset OccurredAt,
    Guid? ActorUserId,
    string? ActorEmail,
    string? ActorRole,
    string Action,
    string EntityType,
    string EntityId,
    string? BeforeJson,
    string? AfterJson,
    string? TraceId);

public sealed record AdminUserDto(
    Guid Id,
    string Email,
    string DisplayName,
    string Role,
    bool IsActive,
    string? ExternalSub,
    int FailedLoginAttempts,
    DateTimeOffset? LockedUntil,
    bool MustChangePassword,
    DateTimeOffset CreatedAt);

public sealed record CreateUserRequest(
    string Email,
    string DisplayName,
    string? Password,
    string Role,
    string? ExternalSub = null,
    bool MustChangePassword = false);

public sealed record UpdateUserRequest(string? Role = null, bool? IsActive = null, string? ExternalSub = null, bool UnlockAccount = false);

public sealed record SystemStatusResponse(
    string ApiStatus,
    string DatabaseStatus,
    bool AiServiceReachable,
    bool NeuralReady,
    bool DegradedFallback,
    string? EmbedderModel,
    string? VerifierModel,
    bool OcrAvailable,
    long FailedPermanentJobsCount,
    long OpenContradictionsCount,
    long MismatchedEmbedderDocsCount);

public sealed record ApiError(string Type, string Title, int Status, string Detail, string Instance, string TraceId);
