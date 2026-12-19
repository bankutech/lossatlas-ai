namespace LossAtlas.Domain;

public static class Roles
{
    public const string Viewer = "VIEWER";
    public const string Engineer = "ENGINEER";
    public const string Reviewer = "REVIEWER";
    public const string Admin = "ADMIN";

    public static readonly HashSet<string> All = new(StringComparer.Ordinal)
    {
        Viewer, Engineer, Reviewer, Admin
    };
}

public static class VerificationStatus
{
    public const string AiProposedHigh = "AI_PROPOSED_HIGH";
    public const string NeedsReview = "NEEDS_REVIEW";
    public const string Abstained = "ABSTAINED";
    public const string Verified = "VERIFIED";
    public const string Rejected = "REJECTED";
    public const string Superseded = "SUPERSEDED";

    public static double EdgeWeightFor(string status) => status switch
    {
        Verified => 1.0,
        AiProposedHigh => 0.7,
        NeedsReview => 0.2,
        _ => 0.0
    };
}

public static class ReviewDecisions
{
    public const string Approve = "APPROVE";
    public const string Reject = "REJECT";
    public const string EditAndApprove = "EDIT_AND_APPROVE";
    public const string MarkNeedsDiscussion = "MARK_NEEDS_DISCUSSION";
}

public static class EpistemicWorkflow
{
    public static (bool Allowed, string? NewStatus, string? Error) EvaluateDecision(
        string currentStatus,
        string decision,
        string? rationale,
        Guid reviewerId,
        Guid? claimAuthorUserId,
        bool fourEyesEnabled)
    {
        if (string.IsNullOrWhiteSpace(rationale) || rationale.Trim().Length < 5)
            return (false, null, "A rationale of at least 5 non-whitespace characters is required.");

        if (currentStatus == VerificationStatus.Superseded)
            return (false, null, "Superseded claims cannot be modified directly; review the superseding version.");

        if (fourEyesEnabled && claimAuthorUserId.HasValue && claimAuthorUserId.Value == reviewerId &&
            decision is ReviewDecisions.Approve or ReviewDecisions.EditAndApprove)
        {
            return (false, null, "Four-eyes policy forbids a reviewer from approving their own submitted claim.");
        }

        return decision switch
        {
            ReviewDecisions.Approve => (true, VerificationStatus.Verified, null),
            ReviewDecisions.EditAndApprove => (true, VerificationStatus.Verified, null),
            ReviewDecisions.Reject => (true, VerificationStatus.Rejected, null),
            ReviewDecisions.MarkNeedsDiscussion => (true, VerificationStatus.NeedsReview, null),
            _ => (false, null, $"Unsupported review decision '{decision}'.")
        };
    }
}
