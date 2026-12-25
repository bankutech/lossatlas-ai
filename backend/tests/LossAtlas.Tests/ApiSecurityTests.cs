using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Domain;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.Configuration;
using Xunit;

namespace LossAtlas.Tests;

public class LossAtlasApiFactory : WebApplicationFactory<Program>
{
    public const string TestSigningKey = "UNIT_TEST_SIGNING_KEY_WITH_AT_LEAST_32_BYTES_2026!";

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Testing");
        builder.ConfigureAppConfiguration((_, cfg) =>
        {
            cfg.AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Jwt:SigningKey"] = TestSigningKey,
                ["Jwt:Issuer"] = "https://lossatlas.local",
                ["Jwt:Audience"] = "lossatlas-api",
                ["AiService:InternalToken"] = "test-internal-token-123456"
            });
        });
    }

    public string MintToken(string role)
    {
        var cfg = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Jwt:SigningKey"] = TestSigningKey,
                ["Jwt:Issuer"] = "https://lossatlas.local",
                ["Jwt:Audience"] = "lossatlas-api",
                ["Jwt:ExpiryMinutes"] = "15"
            })
            .Build();
        return new JwtTokenService(cfg).CreateToken(Guid.NewGuid(), $"{role.ToLowerInvariant()}@test.local", role, role).Token;
    }
}

public class ApiSecurityTests(LossAtlasApiFactory factory) : IClassFixture<LossAtlasApiFactory>
{
    [Fact]
    public async Task HealthLive_IsPublicAndSetsSecurityHeaders()
    {
        using var client = factory.CreateClient();
        var resp = await client.GetAsync("/health/live");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        Assert.Equal("nosniff", resp.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("DENY", resp.Headers.GetValues("X-Frame-Options").Single());
        Assert.Equal("same-origin", resp.Headers.GetValues("Cross-Origin-Opener-Policy").Single());
        Assert.Equal("same-origin", resp.Headers.GetValues("Cross-Origin-Resource-Policy").Single());
        Assert.Equal("none", resp.Headers.GetValues("X-Permitted-Cross-Domain-Policies").Single());
        Assert.True(resp.Headers.Contains("Content-Security-Policy"));
    }

    [Fact]
    public async Task ApiAuthMe_SetsNoStoreCacheControl()
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Viewer));
        var resp = await client.GetAsync("/api/v1/auth/me");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        Assert.True(resp.Headers.CacheControl?.NoStore ?? false);
    }

    [Theory]
    [InlineData("GET", "/api/v1/documents")]
    [InlineData("GET", "/api/v1/incidents")]
    [InlineData("GET", "/api/v1/reviews/queue")]
    [InlineData("GET", "/api/v1/audit")]
    [InlineData("GET", "/api/v1/admin/users")]
    public async Task ProtectedEndpoints_RejectAnonymousWith401(string method, string path)
    {
        using var client = factory.CreateClient();
        using var req = new HttpRequestMessage(new HttpMethod(method), path);
        var resp = await client.SendAsync(req);
        Assert.Equal(HttpStatusCode.Unauthorized, resp.StatusCode);
    }

    [Theory]
    [InlineData(Roles.Viewer, "GET", "/api/v1/reviews/queue")]
    [InlineData(Roles.Engineer, "GET", "/api/v1/reviews/queue")]
    [InlineData(Roles.Viewer, "GET", "/api/v1/audit")]
    [InlineData(Roles.Engineer, "GET", "/api/v1/audit")]
    [InlineData(Roles.Reviewer, "GET", "/api/v1/audit")]
    [InlineData(Roles.Reviewer, "GET", "/api/v1/admin/users")]
    [InlineData(Roles.Viewer, "GET", "/api/v1/jobs/00000000-0000-0000-0000-000000000001")]
    public async Task RbacPolicies_RejectInsufficientRoleWith403(string role, string method, string path)
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(role));
        using var req = new HttpRequestMessage(new HttpMethod(method), path);
        var resp = await client.SendAsync(req);
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
    }

    [Fact]
    public async Task AuthMe_ReturnsClaimsForValidBearerToken()
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Engineer));
        var resp = await client.GetAsync("/api/v1/auth/me");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        var body = await resp.Content.ReadAsStringAsync();
        Assert.Contains("ENGINEER", body);
    }

    [Fact]
    public async Task Login_WithMissingCredentials_Returns400ProblemDetails()
    {
        using var client = factory.CreateClient();
        var resp = await client.PostAsJsonAsync("/api/v1/auth/login", new { email = "", password = "" });
        Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        Assert.Equal("application/problem+json", resp.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task SearchSimilar_WithEmptyQuery_Returns400ProblemDetails()
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Viewer));
        var resp = await client.PostAsJsonAsync("/api/v1/search/similar", new { queryText = "   ", mode = "HYBRID_CAUSAL_RRF" });
        Assert.Equal(HttpStatusCode.BadRequest, resp.StatusCode);
        var body = await resp.Content.ReadAsStringAsync();
        Assert.Contains("invalid-query", body);
    }

    [Fact]
    public async Task UploadDocument_NonMultipart_Returns400_AndViewerGets403()
    {
        using var viewerClient = factory.CreateClient();
        viewerClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Viewer));
        using var viewerContent = new StringContent("{}", Encoding.UTF8, "application/json");
        var viewerResp = await viewerClient.PostAsync("/api/v1/documents", viewerContent);
        Assert.Equal(HttpStatusCode.Forbidden, viewerResp.StatusCode);

        using var engClient = factory.CreateClient();
        engClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Engineer));
        using var engContent = new StringContent("{}", Encoding.UTF8, "application/json");
        var engResp = await engClient.PostAsync("/api/v1/documents", engContent);
        Assert.Equal(HttpStatusCode.BadRequest, engResp.StatusCode);
    }

    [Fact]
    public async Task AdminCreateUser_RejectsWeakPasswordAndInvalidRole_With400()
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Admin));

        var badRole = await client.PostAsJsonAsync("/api/v1/admin/users", new
        {
            email = "test@lossatlas.local",
            displayName = "Test User",
            password = "LongEnoughPassword2026!",
            role = "SUPERUSER"
        });
        Assert.Equal(HttpStatusCode.BadRequest, badRole.StatusCode);

        var weakPw = await client.PostAsJsonAsync("/api/v1/admin/users", new
        {
            email = "test@lossatlas.local",
            displayName = "Test User",
            password = "short",
            role = "ENGINEER"
        });
        Assert.Equal(HttpStatusCode.BadRequest, weakPw.StatusCode);
    }

    [Theory]
    [InlineData(Roles.Viewer)]
    [InlineData(Roles.Engineer)]
    [InlineData(Roles.Reviewer)]
    public async Task SoftDeleteDocument_RejectsNonAdminWith403(string role)
    {
        using var client = factory.CreateClient();
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(role));
        var resp = await client.DeleteAsync("/api/v1/documents/00000000-0000-0000-0000-000000000001");
        Assert.Equal(HttpStatusCode.Forbidden, resp.StatusCode);
    }

    [Fact]
    public async Task Checklists_EnforceRoleBoundaries()
    {
        using var viewer = factory.CreateClient();
        viewer.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Viewer));
        var vResp = await viewer.PostAsJsonAsync("/api/v1/checklists", new { title = "Test", items = Array.Empty<object>() });
        Assert.Equal(HttpStatusCode.Forbidden, vResp.StatusCode);

        var pResp = await viewer.PatchAsJsonAsync("/api/v1/checklists/00000000-0000-0000-0000-000000000001", new { title = "Test", items = Array.Empty<object>() });
        Assert.Equal(HttpStatusCode.Forbidden, pResp.StatusCode);

        using var eng = factory.CreateClient();
        eng.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Engineer));
        var eResp = await eng.PostAsJsonAsync("/api/v1/checklists/00000000-0000-0000-0000-000000000001/approve", new { rationale = "Looks valid" });
        Assert.Equal(HttpStatusCode.Forbidden, eResp.StatusCode);
    }

    [Fact]
    public async Task AuthConfig_IsPublicAndExposesAgenciesWithoutDevHintsOutsideDevelopment()
    {
        using var client = factory.CreateClient();
        var resp = await client.GetAsync("/api/v1/auth/config");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        var body = await resp.Content.ReadAsStringAsync();
        Assert.Contains("EPA_RMP", body);
        Assert.Contains("ARIA", body);
        Assert.Contains("\"showDevSeedHint\":false", body);
    }

    [Fact]
    public async Task NewGovernanceAndBatchEndpoints_EnforceRbacAndValidation()
    {
        using var engClient = factory.CreateClient();
        engClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Engineer));

        var batchForbidden = await engClient.PostAsJsonAsync("/api/v1/claims/batch-decision", new
        {
            items = new[] { new { claimId = Guid.NewGuid(), expectedRowVersion = 1 } },
            decision = "APPROVE",
            rationale = "Verified batch."
        });
        Assert.Equal(HttpStatusCode.Forbidden, batchForbidden.StatusCode);

        var exportForbidden = await engClient.GetAsync("/api/v1/audit/export?format=csv");
        Assert.Equal(HttpStatusCode.Forbidden, exportForbidden.StatusCode);

        var inviteForbidden = await engClient.PostAsJsonAsync("/api/v1/admin/users/invite", new
        {
            email = "new@lossatlas.local",
            displayName = "New User",
            role = "VIEWER"
        });
        Assert.Equal(HttpStatusCode.Forbidden, inviteForbidden.StatusCode);

        using var revClient = factory.CreateClient();
        revClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", factory.MintToken(Roles.Reviewer));
        var badBatch = await revClient.PostAsJsonAsync("/api/v1/claims/batch-decision", new
        {
            items = Array.Empty<object>(),
            decision = "APPROVE",
            rationale = "Verified batch."
        });
        Assert.Equal(HttpStatusCode.BadRequest, badBatch.StatusCode);

        var badDateSearch = await revClient.PostAsJsonAsync("/api/v1/search/similar", new
        {
            queryText = "overpressure",
            filters = new { dateFrom = "2025-05-01", dateTo = "2024-01-01" }
        });
        Assert.Equal(HttpStatusCode.BadRequest, badDateSearch.StatusCode);
    }

    [Fact]
    public async Task AuthRateLimiter_EmitsProblemDetailsAndRetryAfterOn429()
    {
        using var isolated = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Testing");
            b.ConfigureAppConfiguration((_, cfg) =>
            {
                cfg.AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["Jwt:SigningKey"] = LossAtlasApiFactory.TestSigningKey,
                    ["Jwt:Issuer"] = "https://lossatlas.local",
                    ["Jwt:Audience"] = "lossatlas-api",
                    ["AiService:InternalToken"] = "test-internal-token-123456"
                });
            });
        });

        using var client = isolated.CreateClient();
        HttpResponseMessage? throttled = null;
        for (int i = 0; i < 25; i++)
        {
            var resp = await client.PostAsJsonAsync("/api/v1/auth/login", new { email = "", password = "" });
            if (resp.StatusCode == HttpStatusCode.TooManyRequests)
            {
                throttled = resp;
                break;
            }
        }

        Assert.NotNull(throttled);
        Assert.Equal("application/problem+json", throttled!.Content.Headers.ContentType?.MediaType);
        Assert.True(throttled.Headers.Contains("Retry-After"));
        var text = await throttled.Content.ReadAsStringAsync();
        Assert.Contains("rate-limited", text);
    }

    [Fact]
    public void ProductionStartup_RejectsPlaceholderSecrets()
    {
        using var prodFactory = new WebApplicationFactory<Program>().WithWebHostBuilder(b =>
        {
            b.UseEnvironment("Production");
            b.ConfigureAppConfiguration((_, cfg) =>
            {
                cfg.AddInMemoryCollection(new Dictionary<string, string?>
                {
                    ["Jwt:SigningKey"] = "DEV_ONLY_REPLACE_WITH_AT_LEAST_32_RANDOM_BYTES_KEY_2026",
                    ["AiService:InternalToken"] = "DEV_ONLY_INTERNAL_TOKEN_REPLACE_IN_PROD_2026",
                    ["Security:IpHashSalt"] = "DEV_ONLY_IP_SALT_REPLACE_IN_PROD_2026"
                });
            });
        });

        Assert.Throws<InvalidOperationException>(() => prodFactory.CreateClient());
    }
}
