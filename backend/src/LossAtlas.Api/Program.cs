using System.Globalization;
using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Threading.RateLimiting;
using Dapper;
using LossAtlas.Api.Endpoints;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Domain;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.IdentityModel.Tokens;
using OpenTelemetry.Trace;

var builder = WebApplication.CreateBuilder(args);

var maxUploadBytes = builder.Configuration.GetValue<long>("Security:MaxUploadBytes", 52_428_800);
builder.WebHost.ConfigureKestrel(options =>
{
    options.AddServerHeader = false;
    options.Limits.MaxRequestBodySize = maxUploadBytes + 1_048_576;
    options.Limits.RequestHeadersTimeout = TimeSpan.FromSeconds(30);
});
builder.Services.Configure<FormOptions>(options =>
{
    options.MultipartBodyLengthLimit = maxUploadBytes + 1_048_576;
    options.MemoryBufferThreshold = 65_536;
});

if (builder.Configuration.GetValue("Security:TrustForwardedHeaders", false))
{
    builder.Services.Configure<ForwardedHeadersOptions>(options =>
    {
        options.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
        options.ForwardLimit = 1;
        options.KnownIPNetworks.Clear();
        options.KnownProxies.Clear();
        var proxies = builder.Configuration.GetSection("Security:KnownProxies").Get<string[]>();
        if (proxies is { Length: > 0 })
        {
            foreach (var p in proxies)
            {
                if (IPAddress.TryParse(p, out var ip))
                    options.KnownProxies.Add(ip);
            }
        }
    });
}

builder.Services.AddOpenTelemetry()
    .WithTracing(tracing => tracing
        .AddAspNetCoreInstrumentation()
        .AddHttpClientInstrumentation());

builder.Services.AddMemoryCache();
builder.Services.AddProblemDetails();
builder.Services.AddOpenApi();
builder.Services.AddResponseCompression(options =>
{
    options.EnableForHttps = false;
    options.MimeTypes = ResponseCompressionDefaults.MimeTypes.Concat(["application/problem+json"]);
});

builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (ctx, ct) =>
    {
        ctx.HttpContext.Response.StatusCode = StatusCodes.Status429TooManyRequests;
        int? retryAfterSec = null;
        if (ctx.Lease.TryGetMetadata(MetadataName.RetryAfter, out var retryAfter))
        {
            retryAfterSec = Math.Max(1, (int)Math.Ceiling(retryAfter.TotalSeconds));
            ctx.HttpContext.Response.Headers.RetryAfter = retryAfterSec.Value.ToString(CultureInfo.InvariantCulture);
        }

        await Results.Problem(
            statusCode: StatusCodes.Status429TooManyRequests,
            type: "https://lossatlas.local/errors/rate-limited",
            title: "Too many requests",
            detail: retryAfterSec.HasValue
                ? $"Rate limit exceeded. Retry after {retryAfterSec.Value} seconds."
                : "Rate limit exceeded. Please retry shortly.",
            instance: ctx.HttpContext.Request.Path.Value,
            extensions: new Dictionary<string, object?>
            {
                ["retryAfterSeconds"] = retryAfterSec,
                ["traceId"] = EndpointHelpers.CurrentTraceId()
            }).ExecuteAsync(ctx.HttpContext);
    };
    options.AddPolicy("auth", ctx => RateLimitPartition.GetFixedWindowLimiter(
        partitionKey: ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        factory: _ => new FixedWindowRateLimiterOptions
        {
            Window = TimeSpan.FromMinutes(1),
            PermitLimit = 20,
            QueueLimit = 0
        }));
    options.AddPolicy("upload", ctx => RateLimitPartition.GetFixedWindowLimiter(
        partitionKey: ctx.User.Identity?.Name ?? ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown",
        factory: _ => new FixedWindowRateLimiterOptions
        {
            Window = TimeSpan.FromMinutes(1),
            PermitLimit = 10,
            QueueLimit = 0
        }));
});

var isDev = builder.Environment.IsDevelopment();
var isTest = builder.Environment.IsEnvironment("Testing");

var jwtKey = builder.Configuration["Jwt:SigningKey"];
if (string.IsNullOrWhiteSpace(jwtKey) || Encoding.UTF8.GetByteCount(jwtKey) < 32 ||
    (!isDev && !isTest && EndpointHelpers.IsPlaceholderSecret(jwtKey)))
{
    if (isDev || isTest)
    {
        jwtKey = "DEV_ONLY_EPHEMERAL_FALLBACK_KEY_CHANGE_ME_IN_ENV_2026";
        builder.Configuration["Jwt:SigningKey"] = jwtKey;
    }
    else
    {
        throw new InvalidOperationException("Jwt:SigningKey must be configured with at least 32 random non-placeholder bytes in non-development environments.");
    }
}

var internalToken = builder.Configuration["AiService:InternalToken"];
if (!isDev && !isTest &&
    (string.IsNullOrWhiteSpace(internalToken) || internalToken.Length < 16 || EndpointHelpers.IsPlaceholderSecret(internalToken)))
{
    throw new InvalidOperationException("AiService:InternalToken (>=16 random non-placeholder chars) must be configured in non-development environments.");
}

var ipSalt = builder.Configuration["Security:IpHashSalt"];
if (!isDev && !isTest &&
    (string.IsNullOrWhiteSpace(ipSalt) || ipSalt.Length < 16 || EndpointHelpers.IsPlaceholderSecret(ipSalt)))
{
    throw new InvalidOperationException("Security:IpHashSalt (>=16 random non-placeholder chars) must be configured in non-development environments.");
}

var allowedOrigins = builder.Configuration.GetSection("Cors:AllowedOrigins").Get<string[]>()
    ?? ["http://localhost:5173", "http://127.0.0.1:5173"];
builder.Services.AddCors(options =>
{
    options.AddDefaultPolicy(policy =>
        policy.WithOrigins(allowedOrigins)
              .AllowAnyHeader()
              .AllowAnyMethod()
              .AllowCredentials()
              .WithExposedHeaders("ETag", "Location", "X-Sanitized-Actions"));
});

var jwtTokenReader = new JwtSecurityTokenHandler();

builder.Services.AddAuthentication(options =>
{
    options.DefaultAuthenticateScheme = "AdaptiveBearer";
    options.DefaultChallengeScheme = "AdaptiveBearer";
})
.AddPolicyScheme("AdaptiveBearer", "Local JWT or Microsoft Entra ID", options =>
{
    options.ForwardDefaultSelector = ctx =>
    {
        var cfg = ctx.RequestServices.GetRequiredService<IConfiguration>();
        var authMode = (cfg["Auth:Mode"] ?? "Local").Trim();
        if (authMode.Equals("EntraId", StringComparison.OrdinalIgnoreCase))
            return "EntraId";
        if (authMode.Equals("Hybrid", StringComparison.OrdinalIgnoreCase))
        {
            var header = ctx.Request.Headers.Authorization.FirstOrDefault();
            if (header is not null && header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                var rawJwt = header["Bearer ".Length..].Trim();
                if (jwtTokenReader.CanReadToken(rawJwt))
                {
                    var iss = jwtTokenReader.ReadJwtToken(rawJwt).Issuer ?? "";
                    if (iss.Contains("login.microsoftonline.com", StringComparison.OrdinalIgnoreCase) ||
                        iss.Contains("sts.windows.net", StringComparison.OrdinalIgnoreCase))
                    {
                        return "EntraId";
                    }
                }
            }
        }
        return JwtBearerDefaults.AuthenticationScheme;
    };
})
.AddJwtBearer()
.AddJwtBearer("EntraId");

builder.Services.AddOptions<JwtBearerOptions>("EntraId")
    .Configure<IConfiguration, IHostEnvironment>((options, cfg, env) =>
    {
        var entraTenantId = cfg["Auth:EntraId:TenantId"];
        var entraClientId = cfg["Auth:EntraId:ClientId"];
        if (string.IsNullOrWhiteSpace(entraTenantId) || string.IsNullOrWhiteSpace(entraClientId))
            return;

        options.RequireHttpsMetadata = !env.IsDevelopment() && !env.IsEnvironment("Testing");
        options.Authority = $"https://login.microsoftonline.com/{entraTenantId}/v2.0";
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidAudiences = [entraClientId, $"api://{entraClientId}"],
            RoleClaimType = "roles",
            NameClaimType = "name",
        };
        options.Events = new JwtBearerEvents
        {
            OnTokenValidated = async ctx =>
            {
                var oid = ctx.Principal?.FindFirst("oid")?.Value
                    ?? ctx.Principal?.FindFirst("http://schemas.microsoft.com/identity/claims/objectidentifier")?.Value
                    ?? ctx.Principal?.FindFirst(ClaimTypes.NameIdentifier)?.Value;
                if (string.IsNullOrWhiteSpace(oid))
                {
                    ctx.Fail("Entra token missing oid/sub claim.");
                    return;
                }

                var db = ctx.HttpContext.RequestServices.GetRequiredService<DbConnectionFactory>();
                await using var conn = await db.OpenAsync(ctx.HttpContext.RequestAborted);
                var dbUser = await conn.QuerySingleOrDefaultAsync<(Guid id, string email, string display_name, string role, bool is_active)?>(
                    new CommandDefinition(
                        "SELECT id, email, display_name, role, is_active FROM app_users WHERE external_sub = @oid",
                        new { oid }, cancellationToken: ctx.HttpContext.RequestAborted));

                if (dbUser is null || !dbUser.Value.is_active)
                {
                    ctx.Fail("Entra user is not provisioned or is inactive in LossAtlas.");
                    return;
                }

                var identity = (ClaimsIdentity)ctx.Principal!.Identity!;
                identity.AddClaim(new Claim(ClaimTypes.NameIdentifier, dbUser.Value.id.ToString()));
                identity.AddClaim(new Claim(ClaimTypes.Role, dbUser.Value.role));
                if (!identity.HasClaim(c => c.Type == ClaimTypes.Email || c.Type == "email"))
                    identity.AddClaim(new Claim(ClaimTypes.Email, dbUser.Value.email));
                if (!identity.HasClaim(c => c.Type == ClaimTypes.Name))
                    identity.AddClaim(new Claim(ClaimTypes.Name, dbUser.Value.display_name));
            }
        };
    });

builder.Services.AddOptions<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme)
    .Configure<IConfiguration>((options, cfg) =>
    {
        var activeKey = cfg["Jwt:SigningKey"]
            ?? throw new InvalidOperationException("Jwt:SigningKey is missing.");
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = cfg["Jwt:Issuer"] ?? "https://lossatlas.local",
            ValidateAudience = true,
            ValidAudience = cfg["Jwt:Audience"] ?? "lossatlas-api",
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(activeKey)),
            ValidateLifetime = true,
            ClockSkew = TimeSpan.FromSeconds(30)
        };
        options.Events = new JwtBearerEvents
        {
            OnMessageReceived = ctx =>
            {
                var authHeader = ctx.Request.Headers.Authorization.FirstOrDefault();
                if (string.IsNullOrWhiteSpace(authHeader) &&
                    ctx.Request.Cookies.TryGetValue(EndpointHelpers.AccessCookieName, out var cookieJwt) &&
                    !string.IsNullOrWhiteSpace(cookieJwt))
                {
                    ctx.Token = cookieJwt;
                }
                return Task.CompletedTask;
            },
            OnTokenValidated = async ctx =>
            {
                var env = ctx.HttpContext.RequestServices.GetRequiredService<IHostEnvironment>();
                if (env.IsEnvironment("Testing") && !cfg.GetValue("Security:EnforceTokenVersionInTesting", false))
                    return;

                var sub = ctx.Principal?.FindFirst(ClaimTypes.NameIdentifier)?.Value;
                var tvRaw = ctx.Principal?.FindFirst("tv")?.Value;
                if (!Guid.TryParse(sub, out var userId) || !int.TryParse(tvRaw, out var tokenVersion))
                {
                    ctx.Fail("Invalid token subject or version claim.");
                    return;
                }

                var cache = ctx.HttpContext.RequestServices.GetRequiredService<IMemoryCache>();
                var cacheKey = $"token-state:{userId}";
                if (!cache.TryGetValue(cacheKey, out CachedTokenUserState? state))
                {
                    var db = ctx.HttpContext.RequestServices.GetRequiredService<DbConnectionFactory>();
                    await using var conn = await db.OpenAsync(ctx.HttpContext.RequestAborted);
                    var current = await conn.QuerySingleOrDefaultAsync<(bool is_active, int token_version)?>(
                        new CommandDefinition(
                            "SELECT is_active, token_version FROM app_users WHERE id = @userId",
                            new { userId },
                            cancellationToken: ctx.HttpContext.RequestAborted));

                    state = current is null ? null : new CachedTokenUserState(current.Value.is_active, current.Value.token_version);
                    if (state is not null)
                        cache.Set(cacheKey, state, TimeSpan.FromSeconds(10));
                }

                if (state is null || !state.IsActive || state.TokenVersion != tokenVersion)
                {
                    ctx.Fail("Session has been revoked or account deactivated.");
                }
            }
        };
    });

builder.Services.AddAuthorization(options =>
{
    options.AddPolicy("ViewerOrAbove", p => p.RequireRole(Roles.Viewer, Roles.Engineer, Roles.Reviewer, Roles.Admin));
    options.AddPolicy("EngineerOrAbove", p => p.RequireRole(Roles.Engineer, Roles.Reviewer, Roles.Admin));
    options.AddPolicy("ReviewerOrAbove", p => p.RequireRole(Roles.Reviewer, Roles.Admin));
    options.AddPolicy("AdminOnly", p => p.RequireRole(Roles.Admin));
});

builder.Services.AddSingleton<DbConnectionFactory>();
builder.Services.AddSingleton<IBlobStorage>(sp =>
{
    var cfg = sp.GetRequiredService<IConfiguration>();
    var storageProvider = (cfg["Storage:Provider"] ?? cfg["STORAGE_PROVIDER"] ?? "Local").Trim();
    return storageProvider.Equals("AzureBlob", StringComparison.OrdinalIgnoreCase) ||
           storageProvider.Equals("azure_blob", StringComparison.OrdinalIgnoreCase)
        ? new AzureBlobStorage(cfg)
        : new LocalBlobStorage(cfg);
});
builder.Services.AddSingleton<MigrationAndSeedService>();
builder.Services.AddSingleton<AuditService>();
builder.Services.AddSingleton<JwtTokenService>();
builder.Services.AddHostedService<OrphanBlobReaperHostedService>();

builder.Services.AddHttpClient<AiServiceClient>((sp, client) =>
{
    var cfg = sp.GetRequiredService<IConfiguration>();
    client.BaseAddress = new Uri(cfg["AiService:BaseUrl"] ?? "http://localhost:8000");
    client.Timeout = TimeSpan.FromSeconds(30);
});

var app = builder.Build();

var configuredAuthMode = (app.Configuration["Auth:Mode"] ?? "Local").Trim();
if (configuredAuthMode.Equals("EntraId", StringComparison.OrdinalIgnoreCase) ||
    configuredAuthMode.Equals("Hybrid", StringComparison.OrdinalIgnoreCase))
{
    if (string.IsNullOrWhiteSpace(app.Configuration["Auth:EntraId:TenantId"]) ||
        string.IsNullOrWhiteSpace(app.Configuration["Auth:EntraId:ClientId"]))
    {
        throw new InvalidOperationException("Auth:EntraId:TenantId and Auth:EntraId:ClientId are required when Auth:Mode is EntraId or Hybrid.");
    }
}

if (app.Configuration.GetValue("Security:TrustForwardedHeaders", false))
{
    app.UseForwardedHeaders();
}
app.UseExceptionHandler();
app.UseStatusCodePages();
app.UseResponseCompression();

if (!isDev && !isTest)
{
    app.UseHsts();
}

app.Use(async (ctx, next) =>
{
    ctx.Response.Headers.XContentTypeOptions = "nosniff";
    ctx.Response.Headers.XFrameOptions = "DENY";
    ctx.Response.Headers["Referrer-Policy"] = "strict-origin-when-cross-origin";
    ctx.Response.Headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
    ctx.Response.Headers["Cross-Origin-Opener-Policy"] = "same-origin";
    ctx.Response.Headers["Cross-Origin-Resource-Policy"] = "same-origin";
    ctx.Response.Headers["X-Permitted-Cross-Domain-Policies"] = "none";
    var isApi = ctx.Request.Path.StartsWithSegments("/api");
    if (isApi)
    {
        ctx.Response.Headers.CacheControl = "no-store, no-cache";
        ctx.Response.Headers.Pragma = "no-cache";
    }
    ctx.Response.Headers["Content-Security-Policy"] = isApi
        ? "default-src 'none'; frame-ancestors 'none'"
        : "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'";
    await next();
});

app.UseCors();
app.UseRateLimiter();

app.Use(async (ctx, next) =>
{
    var method = ctx.Request.Method;
    var isMutation = !HttpMethods.IsGet(method) && !HttpMethods.IsHead(method) && !HttpMethods.IsOptions(method);
    if (isMutation && ctx.Request.Path.StartsWithSegments("/api"))
    {
        var path = ctx.Request.Path.Value ?? "";
        var exempt = path.Equals("/api/v1/auth/login", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/api/v1/auth/logout", StringComparison.OrdinalIgnoreCase)
            || path.Equals("/api/v1/auth/accept-invite", StringComparison.OrdinalIgnoreCase);

        var hasBearer = ctx.Request.Headers.Authorization.Any(h => h?.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) == true);
        if (!exempt && !hasBearer && ctx.Request.Cookies.ContainsKey(EndpointHelpers.AccessCookieName))
        {
            var csrfCookie = ctx.Request.Cookies[EndpointHelpers.CsrfCookieName];
            var csrfHeader = ctx.Request.Headers[EndpointHelpers.CsrfHeaderName].FirstOrDefault();
            var cookieBytes = Encoding.UTF8.GetBytes(csrfCookie ?? "");
            var headerBytes = Encoding.UTF8.GetBytes(csrfHeader ?? "");
            if (cookieBytes.Length == 0 || cookieBytes.Length != headerBytes.Length ||
                !CryptographicOperations.FixedTimeEquals(cookieBytes, headerBytes))
            {
                await EndpointHelpers.Problem(403, "csrf-invalid", "CSRF validation failed",
                    "Missing or mismatched X-CSRF-Token header for cookie-authenticated request.", ctx)
                    .ExecuteAsync(ctx);
                return;
            }
        }
    }
    await next();
});

app.UseAuthentication();
app.UseAuthorization();

if (isDev)
{
    app.MapOpenApi();
}

if (Directory.Exists(Path.Combine(app.Environment.ContentRootPath, "wwwroot")))
{
    app.UseDefaultFiles();
    app.UseStaticFiles();
}

app.MapGet("/health/live", () => Results.Ok(new { status = "alive", utc = DateTimeOffset.UtcNow }));
app.MapGet("/health/ready", async (DbConnectionFactory db, AiServiceClient ai, ILoggerFactory loggers, CancellationToken ct) =>
{
    try
    {
        await using var conn = await db.OpenAsync(ct);
        await conn.ExecuteScalarAsync<int>("SELECT 1");
        var aiHealth = await ai.GetHealthAsync(ct);
        var aiState = aiHealth is null ? "unavailable" : (aiHealth.DegradedFallback ? "degraded" : "ready");
        return Results.Ok(new { status = "ready", database = "ok", aiService = aiState });
    }
    catch (Exception ex)
    {
        loggers.CreateLogger("HealthReady").LogError(ex, "Database readiness probe failed.");
        return Results.Problem(statusCode: 503, title: "Service unavailable", detail: "Database readiness check failed.");
    }
});

var v1 = app.MapGroup("/api/v1");
v1.MapAuthEndpoints();
v1.MapDocumentEndpoints();
v1.MapIncidentEndpoints();
v1.MapSearchEndpoints();
v1.MapReviewAndInsightEndpoints();
v1.MapAdminEndpoints();

if (File.Exists(Path.Combine(app.Environment.ContentRootPath, "wwwroot", "index.html")))
{
    app.MapFallbackToFile("index.html");
}

if (!isTest)
{
    using var scope = app.Services.CreateScope();
    var migrator = scope.ServiceProvider.GetRequiredService<MigrationAndSeedService>();
    await migrator.RunAsync();
}

app.Run();

internal sealed record CachedTokenUserState(bool IsActive, int TokenVersion);
public partial class Program { }
