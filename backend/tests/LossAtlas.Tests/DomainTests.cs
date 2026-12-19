using LossAtlas.Domain;
using Xunit;

namespace LossAtlas.Tests;

public class EpistemicWorkflowTests
{
    [Fact]
    public void Approve_WithValidRationale_TransitionsToVerified()
    {
        var reviewer = Guid.NewGuid();
        var (allowed, next, err) = EpistemicWorkflow.EvaluateDecision(
            VerificationStatus.NeedsReview,
            ReviewDecisions.Approve,
            "Confirmed verbatim causal link on page 2.",
            reviewer,
            claimAuthorUserId: null,
            fourEyesEnabled: true);

        Assert.True(allowed);
        Assert.Equal(VerificationStatus.Verified, next);
        Assert.Null(err);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("ok")]
    public void Decision_WithoutSufficientRationale_IsRejected(string rationale)
    {
        var (allowed, next, err) = EpistemicWorkflow.EvaluateDecision(
            VerificationStatus.NeedsReview,
            ReviewDecisions.Approve,
            rationale,
            Guid.NewGuid(),
            null,
            fourEyesEnabled: false);

        Assert.False(allowed);
        Assert.Null(next);
        Assert.NotNull(err);
    }

    [Fact]
    public void FourEyes_BlocksReviewerFromApprovingOwnClaim()
    {
        var userId = Guid.NewGuid();
        var (allowed, _, err) = EpistemicWorkflow.EvaluateDecision(
            VerificationStatus.AiProposedHigh,
            ReviewDecisions.Approve,
            "Looks right to me.",
            userId,
            claimAuthorUserId: userId,
            fourEyesEnabled: true);

        Assert.False(allowed);
        Assert.Contains("Four-eyes", err);
    }

    [Fact]
    public void SupersededClaim_CannotBeModified()
    {
        var (allowed, _, err) = EpistemicWorkflow.EvaluateDecision(
            VerificationStatus.Superseded,
            ReviewDecisions.Reject,
            "Rejecting old version.",
            Guid.NewGuid(),
            null,
            fourEyesEnabled: false);

        Assert.False(allowed);
        Assert.Contains("Superseded", err);
    }
}

public class PdfUploadValidatorTests
{
    private static readonly byte[] ValidPdfHeader = "%PDF-1.7\n1 0 obj"u8.ToArray();

    [Fact]
    public void ValidPdf_PassesValidation()
    {
        var res = PdfUploadValidator.Validate("csb_report.pdf", "application/pdf", ValidPdfHeader, 1024, 10_000_000);
        Assert.True(res.IsValid);
        Assert.Equal("csb_report.pdf", res.SafeFilename);
    }

    [Fact]
    public void RenamedExecutable_FailsMagicBytesCheck()
    {
        var fakeBytes = "MZ\x90\x00not a pdf"u8.ToArray();
        var res = PdfUploadValidator.Validate("evil.pdf", "application/pdf", fakeBytes, 512, 10_000_000);
        Assert.False(res.IsValid);
        Assert.Equal("INVALID_MAGIC_BYTES", res.ErrorCode);
    }

    [Fact]
    public void OversizedFile_FailsWithFileTooLarge()
    {
        var res = PdfUploadValidator.Validate("big.pdf", "application/pdf", ValidPdfHeader, 60_000_000, 50_000_000);
        Assert.False(res.IsValid);
        Assert.Equal("FILE_TOO_LARGE", res.ErrorCode);
    }

    [Fact]
    public void PathTraversalFilename_IsSanitized()
    {
        var res = PdfUploadValidator.Validate(@"..\..\secret\report (1).pdf", "application/pdf", ValidPdfHeader, 1024, 10_000_000);
        Assert.True(res.IsValid);
        Assert.DoesNotContain("..", res.SafeFilename!);
        Assert.DoesNotContain("\\", res.SafeFilename!);
        Assert.DoesNotContain("/", res.SafeFilename!);
    }

    [Fact]
    public void NonPdfExtension_FailsValidation()
    {
        var res = PdfUploadValidator.Validate("notes.txt", "text/plain", ValidPdfHeader, 128, 10_000_000);
        Assert.False(res.IsValid);
        Assert.Equal("INVALID_EXTENSION", res.ErrorCode);
    }
}

public class HybridRankerTests
{
    [Fact]
    public void WeightedMotifJaccard_ReflectsConfidenceWeights()
    {
        var a = Guid.NewGuid();
        var b = Guid.NewGuid();
        var c = Guid.NewGuid();

        var q = new[]
        {
            new CausalMotif(a, "CAUSED", b, 1.0),
            new CausalMotif(b, "FAILED_BARRIER", c, 1.0),
        };
        var tVerified = new[]
        {
            new CausalMotif(a, "CAUSED", b, 1.0),
        };
        var tProposed = new[]
        {
            new CausalMotif(a, "CAUSED", b, 0.7),
        };

        var sVerified = HybridRanker.WeightedMotifJaccard(q, tVerified);
        var sProposed = HybridRanker.WeightedMotifJaccard(q, tProposed);

        Assert.Equal(0.5, sVerified, precision: 4);
        Assert.True(sVerified > sProposed);
    }

    [Fact]
    public void FuseRrf_OrdersConsistentMultiChannelCandidateFirst()
    {
        var idBoth = Guid.NewGuid();
        var idLexOnly = Guid.NewGuid();
        var idGraphOnly = Guid.NewGuid();

        var ranked = HybridRanker.FuseRrf(
        [
            new HybridCandidate(idLexOnly, 1, 0.9, null, null, null, null),
            new HybridCandidate(idGraphOnly, null, null, null, null, 1, 0.8),
            new HybridCandidate(idBoth, 2, 0.8, 2, 0.85, 2, 0.75),
        ], lexicalWeight: 1.0, denseWeight: 1.0, graphWeight: 1.2, k: 60);

        Assert.Equal(idBoth, ranked[0].IncidentId);
    }
}

public class ConnectionStringNormalizerTests
{
    [Fact]
    public void NormalizesPostgresqlUriWithSslMode()
    {
        var raw = "postgresql://loss_user:p%40ss%231@ep-demo.aws.neon.tech:5432/lossatlas?sslmode=require";
        var normalized = ConnectionStringNormalizer.NormalizePostgres(raw);

        Assert.Contains("Host=ep-demo.aws.neon.tech", normalized);
        Assert.Contains("Port=5432", normalized);
        Assert.Contains("Database=lossatlas", normalized);
        Assert.Contains("Username=loss_user", normalized);
        Assert.Contains("Password=p@ss#1", normalized);
        Assert.Contains("SSL Mode=Require", normalized);
    }

    [Fact]
    public void PreservesStandardNpgsqlKeyValueString()
    {
        var raw = "Host=localhost;Port=5432;Database=lossatlas;Username=lossatlas_admin";
        Assert.Equal(raw, ConnectionStringNormalizer.NormalizePostgres(raw));
    }
}
