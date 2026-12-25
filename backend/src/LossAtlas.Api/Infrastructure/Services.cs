using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Azure.Identity;
using Azure.Storage.Blobs;
using Azure.Storage.Blobs.Models;
using Dapper;
using LossAtlas.Domain;
using Microsoft.AspNetCore.Identity;
using Microsoft.IdentityModel.Tokens;
using Npgsql;

namespace LossAtlas.Api.Infrastructure;

public interface IBlobStorage
{
    Task SaveAsync(string blobKey, Stream content, CancellationToken ct);
    Task<Stream?> OpenReadAsync(string blobKey, CancellationToken ct);
    Task DeleteIfExistsAsync(string blobKey, CancellationToken ct);
}

public sealed class LocalBlobStorage : IBlobStorage
{
    private readonly string _root;

    public LocalBlobStorage(IConfiguration config)
    {
        _root = Path.GetFullPath(config["Storage:LocalPath"] ?? "./storage");
        Directory.CreateDirectory(_root);
    }

    private string ResolveSafePath(string blobKey)
    {
        if (string.IsNullOrWhiteSpace(blobKey) || blobKey.Contains("..", StringComparison.Ordinal))
            throw new ArgumentException("Invalid blob key.", nameof(blobKey));

        var full = Path.GetFullPath(Path.Combine(_root, blobKey.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(_root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
            throw new UnauthorizedAccessException("Attempted path traversal outside storage root.");
        return full;
    }

    public async Task SaveAsync(string blobKey, Stream content, CancellationToken ct)
    {
        var path = ResolveSafePath(blobKey);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmpPath = $"{path}.{Guid.NewGuid():N}.tmp";
        try
        {
            if (content.CanSeek) content.Position = 0;
            await using (var fs = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true))
            {
                await content.CopyToAsync(fs, ct);
                await fs.FlushAsync(ct);
            }
            File.Move(tmpPath, path, overwrite: true);
        }
        catch
        {
            if (File.Exists(tmpPath)) File.Delete(tmpPath);
            throw;
        }
    }

    public Task<Stream?> OpenReadAsync(string blobKey, CancellationToken ct)
    {
        var path = ResolveSafePath(blobKey);
        if (!File.Exists(path)) return Task.FromResult<Stream?>(null);
        Stream fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true);
        return Task.FromResult<Stream?>(fs);
    }

    public Task DeleteIfExistsAsync(string blobKey, CancellationToken ct)
    {
        var path = ResolveSafePath(blobKey);
        if (File.Exists(path)) File.Delete(path);
        return Task.CompletedTask;
    }
}

public sealed class AzureBlobStorage : IBlobStorage
{
    private readonly BlobContainerClient _container;

    public AzureBlobStorage(IConfiguration config)
    {
        var containerName = config["Storage:ContainerName"] ?? config["AZURE_BLOB_CONTAINER"] ?? "incident-pdfs";
        var connStr = config["Storage:ConnectionString"] ?? config["AZURE_BLOB_CONNECTION_STRING"];
        var accountUrl = config["Storage:AccountUrl"] ?? config["AZURE_STORAGE_ACCOUNT_URL"];

        if (!string.IsNullOrWhiteSpace(connStr))
        {
            _container = new BlobServiceClient(connStr).GetBlobContainerClient(containerName);
        }
        else if (!string.IsNullOrWhiteSpace(accountUrl) && Uri.TryCreate(accountUrl, UriKind.Absolute, out var uri))
        {
            _container = new BlobServiceClient(uri, new DefaultAzureCredential()).GetBlobContainerClient(containerName);
        }
        else
        {
            throw new InvalidOperationException("Storage:Provider is AzureBlob but neither Storage:ConnectionString nor Storage:AccountUrl is configured.");
        }
    }

    private static string NormalizeKey(string blobKey)
    {
        if (string.IsNullOrWhiteSpace(blobKey) || blobKey.Contains("..", StringComparison.Ordinal) || blobKey.StartsWith('/'))
            throw new ArgumentException("Invalid blob key.", nameof(blobKey));
        return blobKey.Trim();
    }

    public async Task SaveAsync(string blobKey, Stream content, CancellationToken ct)
    {
        await _container.CreateIfNotExistsAsync(PublicAccessType.None, cancellationToken: ct);
        var client = _container.GetBlobClient(NormalizeKey(blobKey));
        if (content.CanSeek) content.Position = 0;
        await client.UploadAsync(content, new BlobUploadOptions
        {
            HttpHeaders = new BlobHttpHeaders { ContentType = "application/pdf" }
        }, ct);
    }

    public async Task<Stream?> OpenReadAsync(string blobKey, CancellationToken ct)
    {
        var client = _container.GetBlobClient(NormalizeKey(blobKey));
        if (!await client.ExistsAsync(ct)) return null;
        return await client.OpenReadAsync(cancellationToken: ct);
    }

    public Task DeleteIfExistsAsync(string blobKey, CancellationToken ct)
    {
        var client = _container.GetBlobClient(NormalizeKey(blobKey));
        return client.DeleteIfExistsAsync(DeleteSnapshotsOption.IncludeSnapshots, cancellationToken: ct);
    }
}

public sealed class DbConnectionFactory
{
    private readonly NpgsqlDataSource _dataSource;

    public DbConnectionFactory(IConfiguration config)
    {
        var raw = config["DATABASE_URL"];
        if (string.IsNullOrWhiteSpace(raw))
            raw = config.GetConnectionString("DefaultConnection");
        if (string.IsNullOrWhiteSpace(raw))
            throw new InvalidOperationException("Missing DATABASE_URL or ConnectionStrings:DefaultConnection.");

        var connStr = ConnectionStringNormalizer.NormalizePostgres(raw);
        var dsb = new NpgsqlDataSourceBuilder(connStr);
        dsb.ConnectionStringBuilder.Timeout = 15;
        dsb.ConnectionStringBuilder.CommandTimeout = 30;
        dsb.ConnectionStringBuilder.MaxPoolSize = config.GetValue("Database:MaxPoolSize", 30);
        dsb.ConnectionStringBuilder.MinPoolSize = config.GetValue("Database:MinPoolSize", 1);
        _dataSource = dsb.Build();
    }

    public NpgsqlConnection Create() => _dataSource.CreateConnection();
    public Task<NpgsqlConnection> OpenAsync(CancellationToken ct = default) => _dataSource.OpenConnectionAsync(ct).AsTask();
}

public sealed class MigrationAndSeedService(
    DbConnectionFactory db,
    IConfiguration config,
    IHostEnvironment env,
    ILogger<MigrationAndSeedService> logger)
{
    private const long MigrationAdvisoryLockKey = 72481920451L;

    public async Task RunAsync(CancellationToken ct = default)
    {
        var migrationsPath = Path.GetFullPath(config["Migrations:Path"] ?? "../../db/migrations");
        if (!Directory.Exists(migrationsPath))
        {
            logger.LogWarning("Migrations directory not found at {Path}; skipping automatic migrations.", migrationsPath);
            return;
        }

        await using var conn = await db.OpenAsync(ct);
        await conn.ExecuteAsync(new CommandDefinition(
            "SELECT pg_advisory_lock(@lockKey)",
            new { lockKey = MigrationAdvisoryLockKey },
            cancellationToken: ct));

        try
        {
            var files = Directory.GetFiles(migrationsPath, "*.sql").OrderBy(f => f, StringComparer.Ordinal).ToList();

            foreach (var file in files)
            {
                var name = Path.GetFileName(file);
                var alreadyApplied = false;
                try
                {
                    alreadyApplied = await conn.ExecuteScalarAsync<int>(
                        "SELECT count(*) FROM schema_migrations WHERE filename = @name",
                        new { name }) > 0;
                }
                catch (PostgresException ex) when (ex.SqlState == "42P01")
                {
                    alreadyApplied = false;
                }

                if (alreadyApplied) continue;

                var sql = await File.ReadAllTextAsync(file, ct);
                logger.LogInformation("Applying database migration {Migration}", name);
                await using var tx = await conn.BeginTransactionAsync(ct);
                await conn.ExecuteAsync(sql, transaction: tx);
                await conn.ExecuteAsync(
                    "INSERT INTO schema_migrations (filename) VALUES (@name) ON CONFLICT DO NOTHING",
                    new { name }, transaction: tx);
                await tx.CommitAsync(ct);
            }

            if (env.IsDevelopment() && config.GetValue<bool>("Seed:DemoUsers"))
            {
                await SeedDemoUsersAsync(conn, ct);
            }
        }
        finally
        {
            try
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    "SELECT pg_advisory_unlock(@lockKey)",
                    new { lockKey = MigrationAdvisoryLockKey },
                    cancellationToken: CancellationToken.None));
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Failed to release migration advisory lock cleanly; closing connection will release it.");
            }
        }
    }

    private async Task SeedDemoUsersAsync(NpgsqlConnection conn, CancellationToken ct)
    {
        var password = config["Seed:DemoPassword"];
        if (string.IsNullOrWhiteSpace(password))
        {
            logger.LogWarning("Seed:DemoUsers is true but Seed:DemoPassword is empty; skipping user seed.");
            return;
        }

        var hasher = new PasswordHasher<string>();
        var users = new[]
        {
            ("viewer@lossatlas.local", "Riley Viewer", Roles.Viewer),
            ("engineer@lossatlas.local", "Morgan Engineer", Roles.Engineer),
            ("reviewer@lossatlas.local", "Jordan Reviewer (PE)", Roles.Reviewer),
            ("admin@lossatlas.local", "Alex Admin", Roles.Admin),
        };

        foreach (var (email, name, role) in users)
        {
            var exists = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM app_users WHERE email = @email", new { email });
            if (exists > 0) continue;

            var hash = hasher.HashPassword(email, password);
            await conn.ExecuteAsync(
                """
                INSERT INTO app_users (email, display_name, password_hash, role)
                VALUES (@email, @name, @hash, @role)
                ON CONFLICT (email) DO NOTHING
                """,
                new { email, name, hash, role });
            logger.LogInformation("Seeded development account {Email} ({Role})", email, role);
        }
    }
}

public sealed class AuditService
{
    public AuditService(IConfiguration config) { _salt = config["Security:IpHashSalt"] ?? "lossatlas-ip-salt"; }
    private readonly string _salt;

    public string? HashIp(string? remoteIp)
    {
        if (string.IsNullOrWhiteSpace(remoteIp)) return null;
        var bytes = System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes($"{_salt}:{remoteIp}"));
        return Convert.ToHexStringLower(bytes)[..16];
    }

    public Task AppendAsync(
        NpgsqlConnection conn,
        NpgsqlTransaction? tx,
        Guid? actorUserId,
        string? actorRole,
        string action,
        string entityType,
        string entityId,
        object? before,
        object? after,
        string? traceId,
        string? ipHash = null)
    {
        var cleanTrace = string.IsNullOrWhiteSpace(traceId) ? null : traceId.Length > 32 ? traceId[..32] : traceId;
        return conn.ExecuteAsync(
            """
            INSERT INTO audit_log (actor_user_id, actor_role, action, entity_type, entity_id, before_json, after_json, trace_id, ip_hash)
            VALUES (@actorUserId, @actorRole, @action, @entityType, @entityId,
                    CAST(@beforeJson AS jsonb), CAST(@afterJson AS jsonb), @traceId, @ipHash)
            """,
            new
            {
                actorUserId,
                actorRole,
                action,
                entityType,
                entityId,
                beforeJson = before is null ? null : JsonSerializer.Serialize(before),
                afterJson = after is null ? null : JsonSerializer.Serialize(after),
                traceId = cleanTrace,
                ipHash
            },
            tx);
    }
}

public sealed class JwtTokenService(IConfiguration config)
{
    public (string Token, DateTimeOffset ExpiresAt) CreateToken(Guid userId, string email, string displayName, string role, int tokenVersion = 1)
    {
        var keyStr = config["Jwt:SigningKey"];
        if (string.IsNullOrWhiteSpace(keyStr) || Encoding.UTF8.GetByteCount(keyStr) < 32)
            throw new InvalidOperationException("Jwt:SigningKey must be configured with at least 32 bytes.");

        var issuer = config["Jwt:Issuer"] ?? "https://lossatlas.local";
        var audience = config["Jwt:Audience"] ?? "lossatlas-api";
        var expiryMinutes = config.GetValue("Jwt:ExpiryMinutes", 120);
        var expiresAt = DateTimeOffset.UtcNow.AddMinutes(expiryMinutes);

        var creds = new SigningCredentials(new SymmetricSecurityKey(Encoding.UTF8.GetBytes(keyStr)), SecurityAlgorithms.HmacSha256);
        var claims = new[]
        {
            new Claim(JwtRegisteredClaimNames.Sub, userId.ToString()),
            new Claim(ClaimTypes.NameIdentifier, userId.ToString()),
            new Claim(JwtRegisteredClaimNames.Email, email),
            new Claim(ClaimTypes.Name, displayName),
            new Claim(ClaimTypes.Role, role),
            new Claim("tv", tokenVersion.ToString(System.Globalization.CultureInfo.InvariantCulture)),
            new Claim(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString())
        };

        var token = new JwtSecurityToken(issuer, audience, claims, DateTime.UtcNow, expiresAt.UtcDateTime, creds);
        return (new JwtSecurityTokenHandler().WriteToken(token), expiresAt);
    }
}

public sealed record EmbedResult(float[] Embedding, string Model);

public sealed record AiReadyStatus(
    string Status,
    string? EmbedderModel,
    int? Dim,
    bool NeuralReady,
    bool DegradedFallback,
    string? ParserBackend,
    string? ExtractorBackend,
    string? VerifierBackend,
    string? VerifierModel,
    bool OcrAvailable);

public sealed class AiServiceClient(HttpClient http, IConfiguration config, ILogger<AiServiceClient> logger)
{
    public async Task<EmbedResult?> EmbedTextAsync(string text, CancellationToken ct)
    {
        for (int attempt = 0; attempt < 2; attempt++)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Post, "/internal/embed")
                {
                    Content = JsonContent.Create(new { text })
                };
                var token = config["AiService:InternalToken"];
                if (!string.IsNullOrWhiteSpace(token))
                    req.Headers.Add("X-Internal-Token", token);

                using var resp = await http.SendAsync(req, ct);
                if (resp.IsSuccessStatusCode)
                    return await resp.Content.ReadFromJsonAsync<EmbedResult>(cancellationToken: ct);

                if ((int)resp.StatusCode is >= 500 and < 600 && attempt == 0)
                {
                    await Task.Delay(150, ct);
                    continue;
                }

                logger.LogWarning("AI embed endpoint returned {StatusCode}; falling back to lexical + graph channels.", resp.StatusCode);
                return null;
            }
            catch (Exception ex) when (ex is HttpRequestException && attempt == 0)
            {
                await Task.Delay(150, ct);
            }
            catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
            {
                logger.LogWarning(ex, "AI embed service unavailable; hybrid search will degrade gracefully to lexical + causal-motif channels.");
                return null;
            }
        }
        return null;
    }

    public async Task<AiReadyStatus?> GetHealthAsync(CancellationToken ct)
    {
        try
        {
            using var resp = await http.GetAsync("/internal/health/ready", ct);
            if (!resp.IsSuccessStatusCode) return null;
            using var doc = await JsonDocument.ParseAsync(await resp.Content.ReadAsStreamAsync(ct), cancellationToken: ct);
            var root = doc.RootElement;
            static string? GetStr(JsonElement el, string name) =>
                el.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;
            static bool GetBool(JsonElement el, string name) =>
                el.TryGetProperty(name, out var p) && (p.ValueKind == JsonValueKind.True || p.ValueKind == JsonValueKind.False) && p.GetBoolean();
            static int? GetInt(JsonElement el, string name) =>
                el.TryGetProperty(name, out var p) && p.TryGetInt32(out var v) ? v : null;

            return new AiReadyStatus(
                GetStr(root, "status") ?? "ready",
                GetStr(root, "embedder_model"),
                GetInt(root, "dim"),
                GetBool(root, "neural_ready"),
                GetBool(root, "degraded_fallback"),
                GetStr(root, "parser_backend"),
                GetStr(root, "extractor_backend"),
                GetStr(root, "verifier_backend"),
                GetStr(root, "verifier_model"),
                GetBool(root, "ocr_available"));
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException)
        {
            logger.LogDebug(ex, "Unable to query AI readiness endpoint.");
            return null;
        }
    }

    public async Task<(Stream CleanStream, int SanitizedActions)?> SanitizePdfAsync(Stream pdfStream, CancellationToken ct)
    {
        try
        {
            if (pdfStream.CanSeek) pdfStream.Position = 0;
            using var content = new StreamContent(pdfStream, 81920);
            content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/pdf");
            using var req = new HttpRequestMessage(HttpMethod.Post, "/internal/sanitize-pdf") { Content = content };
            var token = config["AiService:InternalToken"];
            if (!string.IsNullOrWhiteSpace(token))
                req.Headers.Add("X-Internal-Token", token);

            using var resp = await http.SendAsync(req, HttpCompletionOption.ResponseContentRead, ct);
            if (!resp.IsSuccessStatusCode)
                return null;

            var stripped = 0;
            if (resp.Headers.TryGetValues("X-Sanitized-Actions", out var vals) &&
                int.TryParse(vals.FirstOrDefault(), out var parsed))
            {
                stripped = parsed;
            }

            if (stripped == 0)
            {
                if (pdfStream.CanSeek) pdfStream.Position = 0;
                return null;
            }

            var ms = new MemoryStream();
            await resp.Content.CopyToAsync(ms, ct);
            ms.Position = 0;
            return (ms, stripped);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            logger.LogDebug(ex, "AI PDF sanitization endpoint unreachable; proceeding with validated upload stream.");
            if (pdfStream.CanSeek) pdfStream.Position = 0;
            return null;
        }
    }
}

public sealed class OrphanBlobReaperHostedService(
    DbConnectionFactory db,
    IBlobStorage storage,
    IHostEnvironment env,
    ILogger<OrphanBlobReaperHostedService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (env.IsEnvironment("Testing"))
            return;

        await Task.Delay(TimeSpan.FromSeconds(45), stoppingToken);
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(30));

        do
        {
            try
            {
                await SweepOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Orphan blob reaper sweep encountered a transient error.");
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    public async Task<int> SweepOnceAsync(CancellationToken ct)
    {
        await using var conn = await db.OpenAsync(ct);
        var orphanKeys = (await conn.QueryAsync<string>(new CommandDefinition(
            """
            SELECT ub.blob_key
            FROM upload_blobs ub
            WHERE ub.status = 'PENDING'
              AND ub.created_at < now() - interval '1 hour'
              AND NOT EXISTS (
                  SELECT 1 FROM document_versions dv WHERE dv.blob_key = ub.blob_key
              )
            LIMIT 100
            """,
            cancellationToken: ct))).ToList();

        int deleted = 0;
        foreach (var key in orphanKeys)
        {
            try
            {
                await storage.DeleteIfExistsAsync(key, ct);
                await conn.ExecuteAsync(new CommandDefinition(
                    "UPDATE upload_blobs SET status = 'DELETED', updated_at = now() WHERE blob_key = @key",
                    new { key }, cancellationToken: ct));
                deleted++;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Failed to delete orphan blob key {BlobKey}.", key);
            }
        }
        return deleted;
    }
}
