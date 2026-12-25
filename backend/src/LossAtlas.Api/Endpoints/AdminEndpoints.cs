using System.Security.Claims;
using System.Security.Cryptography;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Caching.Memory;

namespace LossAtlas.Api.Endpoints;

public static class AdminEndpoints
{
    public static void MapAdminEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/admin/users", async (DbConnectionFactory db, string? q = null, int limit = 50, DateTimeOffset? cursor = null, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 200);
            var qPattern = string.IsNullOrWhiteSpace(q) ? null : $"%{q.Trim()}%";
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<UserDbRow>(new CommandDefinition(
                """
                SELECT id, email, display_name, role, is_active, external_sub, failed_login_attempts, locked_until, must_change_password, created_at
                FROM app_users
                WHERE (CAST(@qPattern AS text) IS NULL OR email ILIKE CAST(@qPattern AS text) OR display_name ILIKE CAST(@qPattern AS text))
                  AND (CAST(@cursor AS timestamptz) IS NULL OR created_at < CAST(@cursor AS timestamptz))
                ORDER BY created_at DESC
                LIMIT @fetchLimit
                """,
                new { qPattern, cursor, fetchLimit = limit + 1 }, cancellationToken: ct))).ToList();

            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            DateTimeOffset? nextCursor = hasMore ? EndpointHelpers.ToDateTimeOffset(rows[^1].created_at) : null;

            var items = rows.Select(u => new AdminUserDto(
                u.id,
                u.email,
                u.display_name,
                u.role,
                u.is_active,
                u.external_sub,
                u.failed_login_attempts,
                EndpointHelpers.ToNullableDateTimeOffset(u.locked_until),
                u.must_change_password,
                EndpointHelpers.ToDateTimeOffset(u.created_at))).ToList();

            return Results.Ok(new { items, nextCursor });
        }).RequireAuthorization("AdminOnly");

        group.MapPost("/admin/users", async (
            CreateUserRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            var role = (req.Role ?? "").Trim().ToUpperInvariant();
            if (!Roles.All.Contains(role))
                return EndpointHelpers.Problem(400, "invalid-role", "Invalid role", $"Role must be one of: {string.Join(", ", Roles.All)}.", ctx);
            if (string.IsNullOrWhiteSpace(req.Email) || !req.Email.Contains('@') || string.IsNullOrWhiteSpace(req.DisplayName))
                return EndpointHelpers.Problem(400, "invalid-user", "Invalid user fields", "Valid email and displayName are required.", ctx);

            var extSub = string.IsNullOrWhiteSpace(req.ExternalSub) ? null : req.ExternalSub.Trim();
            if (extSub is not null && !Guid.TryParse(extSub, out _))
                return EndpointHelpers.Problem(400, "invalid-external-sub", "Invalid Entra OID", "Entra ID externalSub must be a valid UUID GUID.", ctx);

            if (extSub is null && (string.IsNullOrWhiteSpace(req.Password) || req.Password.Length < 12))
                return EndpointHelpers.Problem(400, "weak-password", "Password too short", "Local accounts require a password of at least 12 characters (or supply externalSub for Entra ID).", ctx);
            if (extSub is not null && !string.IsNullOrWhiteSpace(req.Password) && req.Password.Length < 12)
                return EndpointHelpers.Problem(400, "weak-password", "Password too short", "Passwords must be at least 12 characters when provided.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var emailNorm = req.Email.Trim().ToLowerInvariant();
            var exists = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM app_users WHERE lower(email) = @email", new { email = emailNorm });
            if (exists > 0)
                return EndpointHelpers.Problem(409, "duplicate-email", "Email exists", "An account with this email already exists.", ctx);
            if (extSub is not null)
            {
                var dupSub = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM app_users WHERE external_sub = @extSub", new { extSub });
                if (dupSub > 0)
                    return EndpointHelpers.Problem(409, "duplicate-external-sub", "External OID exists", "An account is already bound to this Entra ID object identifier.", ctx);
            }

            var hash = string.IsNullOrWhiteSpace(req.Password)
                ? null
                : new PasswordHasher<string>().HashPassword(emailNorm, req.Password);

            var newId = await conn.ExecuteScalarAsync<Guid>(
                """
                INSERT INTO app_users (email, display_name, password_hash, role, is_active, external_sub, must_change_password)
                VALUES (@email, @name, @hash, @role, TRUE, @extSub, @mustChange) RETURNING id
                """,
                new { email = emailNorm, name = req.DisplayName.Trim(), hash, role, extSub, mustChange = req.MustChangePassword });

            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(actor), EndpointHelpers.GetUserRole(actor),
                "USER_CREATED", "USER", newId.ToString(), null,
                new { role, hasExternalSub = extSub is not null, mustChangePassword = req.MustChangePassword },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Created($"/api/v1/admin/users/{newId}", new
            {
                id = newId,
                email = emailNorm,
                displayName = req.DisplayName.Trim(),
                role,
                isActive = true,
                externalSub = extSub,
                mustChangePassword = req.MustChangePassword
            });
        }).RequireAuthorization("AdminOnly");

        group.MapPost("/admin/users/invite", async (
            CreateInviteRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            var role = (req.Role ?? "").Trim().ToUpperInvariant();
            if (!Roles.All.Contains(role))
                return EndpointHelpers.Problem(400, "invalid-role", "Invalid role", $"Role must be one of: {string.Join(", ", Roles.All)}.", ctx);
            if (string.IsNullOrWhiteSpace(req.Email) || !req.Email.Contains('@') || string.IsNullOrWhiteSpace(req.DisplayName))
                return EndpointHelpers.Problem(400, "invalid-invite", "Invalid invite request", "Valid email and displayName are required.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var emailNorm = req.Email.Trim().ToLowerInvariant();
            var exists = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM app_users WHERE lower(email) = @email", new { email = emailNorm });
            if (exists > 0)
                return EndpointHelpers.Problem(409, "duplicate-email", "Email exists", "An account with this email already exists.", ctx);

            var rawToken = Convert.ToBase64String(RandomNumberGenerator.GetBytes(24))
                .Replace('+', '-').Replace('/', '_').TrimEnd('=');
            var tokenHash = EndpointHelpers.Sha256Hex(rawToken);
            var expiresAt = DateTimeOffset.UtcNow.AddHours(72);

            var inviteId = await conn.ExecuteScalarAsync<Guid>(
                """
                INSERT INTO user_invites (email, display_name, role, token_hash, invited_by, expires_at)
                VALUES (@email, @name, @role, @tokenHash, @actorId, @expiresAt)
                RETURNING id
                """,
                new { email = emailNorm, name = req.DisplayName.Trim(), role, tokenHash, actorId = EndpointHelpers.GetUserId(actor), expiresAt });

            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(actor), EndpointHelpers.GetUserRole(actor),
                "USER_INVITE_CREATED", "USER", inviteId.ToString(), null,
                new { inviteId, role, expiresAt },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            return Results.Created($"/api/v1/admin/users/invite/{inviteId}", new
            {
                inviteId,
                role,
                expiresAt,
                token = rawToken,
                invitePath = $"/accept-invite?token={Uri.EscapeDataString(rawToken)}"
            });
        }).RequireAuthorization("AdminOnly");

        group.MapPost("/admin/users/{id:guid}/reset-password", async (
            Guid id, AdminResetPasswordRequest? req, DbConnectionFactory db, AuditService audit, IMemoryCache cache, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            var tempPassword = string.IsNullOrWhiteSpace(req?.TemporaryPassword)
                ? GenerateTempPassword()
                : req.TemporaryPassword.Trim();

            if (tempPassword.Length < 12)
                return EndpointHelpers.Problem(400, "weak-password", "Password too short", "Temporary password must be at least 12 characters.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var existing = await conn.QuerySingleOrDefaultAsync<(Guid id, string email, string role)?>(
                "SELECT id, email, role FROM app_users WHERE id = @id", new { id });
            if (existing is null)
                return EndpointHelpers.Problem(404, "not-found", "User not found", $"User '{id}' not found.", ctx);

            var hash = new PasswordHasher<string>().HashPassword(existing.Value.email, tempPassword);
            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE app_users
                SET password_hash = @hash,
                    must_change_password = TRUE,
                    failed_login_attempts = 0,
                    locked_until = NULL,
                    token_version = token_version + 1
                WHERE id = @id
                """,
                new { id, hash }, cancellationToken: ct));

            cache.Remove($"token-state:{id}");
            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(actor), EndpointHelpers.GetUserRole(actor),
                "USER_PASSWORD_RESET", "USER", id.ToString(), null,
                new { mustChangePassword = true, sessionsRevoked = true },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            return Results.Ok(new { id, temporaryPassword = tempPassword, mustChangePassword = true });
        }).RequireAuthorization("AdminOnly");

        group.MapPatch("/admin/users/{id:guid}", async (
            Guid id, UpdateUserRequest req, DbConnectionFactory db, AuditService audit, IMemoryCache cache, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            if (req.Role is not null && !Roles.All.Contains(req.Role.Trim().ToUpperInvariant()))
                return EndpointHelpers.Problem(400, "invalid-role", "Invalid role", "Unsupported role.", ctx);

            var cleanExtSub = req.ExternalSub is null ? null : (string.IsNullOrWhiteSpace(req.ExternalSub) ? "" : req.ExternalSub.Trim());
            if (!string.IsNullOrEmpty(cleanExtSub) && !Guid.TryParse(cleanExtSub, out _))
                return EndpointHelpers.Problem(400, "invalid-external-sub", "Invalid Entra OID", "Entra ID externalSub must be a valid UUID GUID.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var existing = await conn.QuerySingleOrDefaultAsync<dynamic>(
                "SELECT id, role, is_active, external_sub FROM app_users WHERE id = @id", new { id });
            if (existing is null)
                return EndpointHelpers.Problem(404, "not-found", "User not found", $"User '{id}' not found.", ctx);

            var curRole = (string)existing.role;
            var curActive = (bool)existing.is_active;
            var newRole = req.Role is null ? curRole : req.Role.Trim().ToUpperInvariant();
            var newActive = req.IsActive ?? curActive;
            var newExtSub = req.ExternalSub is null ? (string?)existing.external_sub : (string.IsNullOrEmpty(cleanExtSub) ? null : cleanExtSub);

            var actorId = EndpointHelpers.GetUserId(actor);
            if (id == actorId && (!newActive || newRole != Roles.Admin))
                return EndpointHelpers.Problem(409, "self-lockout-forbidden", "Cannot demote or deactivate own admin session", "Have another administrator update your role or status.", ctx);

            if (curRole == Roles.Admin && curActive && (newRole != Roles.Admin || !newActive))
            {
                var otherAdmins = await conn.ExecuteScalarAsync<int>(
                    "SELECT count(*) FROM app_users WHERE role = 'ADMIN' AND is_active = TRUE AND id <> @id",
                    new { id });
                if (otherAdmins == 0)
                    return EndpointHelpers.Problem(409, "last-admin-protected", "Last active administrator", "Cannot demote or deactivate the last active administrator.", ctx);
            }

            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE app_users
                SET role = @newRole,
                    is_active = @newActive,
                    external_sub = @newExtSub,
                    failed_login_attempts = CASE WHEN @unlock THEN 0 ELSE failed_login_attempts END,
                    locked_until = CASE WHEN @unlock THEN NULL ELSE locked_until END,
                    token_version = CASE WHEN (role <> @newRole OR is_active <> @newActive) THEN token_version + 1 ELSE token_version END
                WHERE id = @id
                """,
                new { id, newRole, newActive, newExtSub, unlock = req.UnlockAccount }, cancellationToken: ct));

            cache.Remove($"token-state:{id}");
            await audit.AppendAsync(conn, null, actorId, EndpointHelpers.GetUserRole(actor),
                "USER_UPDATED", "USER", id.ToString(),
                new { role = curRole, isActive = curActive, hasExternalSub = existing.external_sub is not null },
                new { role = newRole, isActive = newActive, hasExternalSub = newExtSub is not null, unlocked = req.UnlockAccount },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Ok(new { id, role = newRole, isActive = newActive, externalSub = newExtSub });
        }).RequireAuthorization("AdminOnly");

        group.MapPost("/admin/maintenance/reembed-mismatched", async (
            DbConnectionFactory db, AiServiceClient ai, AuditService audit, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            var aiStatus = await ai.GetHealthAsync(ct);
            if (aiStatus is null || string.IsNullOrWhiteSpace(aiStatus.EmbedderModel))
                return EndpointHelpers.Problem(503, "ai-unavailable", "AI Service unavailable", "Cannot verify active embedder model while AI service is unreachable.", ctx);

            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);
            var mismatchedVersionIds = (await conn.QueryAsync<Guid>(new CommandDefinition(
                """
                SELECT DISTINCT dv.id
                FROM incidents i
                JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                JOIN documents d ON d.id = dv.document_id
                WHERE d.deleted_at IS NULL
                  AND (i.embedding_model IS DISTINCT FROM @targetModel)
                  AND NOT EXISTS (
                      SELECT 1 FROM ingestion_jobs j
                      WHERE j.document_version_id = dv.id AND j.status IN ('QUEUED','RUNNING')
                  )
                LIMIT 100
                """,
                new { targetModel = aiStatus.EmbedderModel }, tx, cancellationToken: ct))).ToList();

            foreach (var dvId in mismatchedVersionIds)
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    """
                    INSERT INTO ingestion_jobs (document_version_id, idempotency_key, status, trace_id)
                    VALUES (@dvId, @idemKey, 'QUEUED', @traceId)
                    """,
                    new { dvId, idemKey = $"reembed-{dvId:N}-{Guid.NewGuid():N}", traceId = EndpointHelpers.CurrentTraceId() },
                    tx, cancellationToken: ct));
            }

            await audit.AppendAsync(conn, tx, EndpointHelpers.GetUserId(actor), EndpointHelpers.GetUserRole(actor),
                "CORPUS_REEMBED_QUEUED", "DOCUMENT", "CORPUS", null,
                new { targetModel = aiStatus.EmbedderModel, queuedCount = mismatchedVersionIds.Count },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            await tx.CommitAsync(ct);

            return Results.Ok(new { targetModel = aiStatus.EmbedderModel, queuedCount = mismatchedVersionIds.Count });
        }).RequireAuthorization("AdminOnly");

        group.MapGet("/system/status", async (
            DbConnectionFactory db, AiServiceClient ai, ILoggerFactory loggers, CancellationToken ct) =>
        {
            string dbStatus = "ok";
            long failedPermanent = 0;
            long openContradictions = 0;
            long mismatchedDocs = 0;
            AiReadyStatus? aiStatus = null;

            try
            {
                aiStatus = await ai.GetHealthAsync(ct);
            }
            catch (Exception ex)
            {
                loggers.CreateLogger("SystemStatus").LogDebug(ex, "AI status probe failed.");
            }

            try
            {
                await using var conn = await db.OpenAsync(ct);
                failedPermanent = await conn.ExecuteScalarAsync<long>(
                    """
                    SELECT count(*) FROM ingestion_jobs j
                    JOIN document_versions dv ON dv.id = j.document_version_id
                    JOIN documents d ON d.id = dv.document_id
                    WHERE j.status = 'FAILED_PERMANENT' AND d.deleted_at IS NULL
                    """);
                openContradictions = await conn.ExecuteScalarAsync<long>(
                    "SELECT count(*) FROM contradictions WHERE resolution_status = 'OPEN'");

                if (!string.IsNullOrWhiteSpace(aiStatus?.EmbedderModel))
                {
                    mismatchedDocs = await conn.ExecuteScalarAsync<long>(
                        """
                        SELECT count(DISTINCT i.id)
                        FROM incidents i
                        JOIN document_versions dv ON dv.id = i.primary_doc_ver_id
                        JOIN documents d ON d.id = dv.document_id
                        WHERE d.deleted_at IS NULL
                          AND i.embedding_model IS NOT NULL
                          AND i.embedding_model <> @targetModel
                        """,
                        new { targetModel = aiStatus.EmbedderModel });
                }
            }
            catch (Exception ex)
            {
                dbStatus = "error";
                loggers.CreateLogger("SystemStatus").LogWarning(ex, "DB query in /system/status failed.");
            }

            return Results.Ok(new SystemStatusResponse(
                "ok",
                dbStatus,
                aiStatus is not null,
                aiStatus?.NeuralReady ?? false,
                aiStatus?.DegradedFallback ?? false,
                aiStatus?.EmbedderModel,
                aiStatus?.VerifierModel,
                aiStatus?.OcrAvailable ?? false,
                failedPermanent,
                openContradictions,
                mismatchedDocs));
        }).RequireAuthorization("ViewerOrAbove");
    }

    private static string GenerateTempPassword()
    {
        const string chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*";
        Span<char> pwd = stackalloc char[16];
        for (int i = 0; i < 16; i++)
            pwd[i] = chars[RandomNumberGenerator.GetInt32(chars.Length)];
        return new string(pwd);
    }

    private sealed record UserDbRow(
        Guid id,
        string email,
        string display_name,
        string role,
        bool is_active,
        string? external_sub,
        int failed_login_attempts,
        DateTime? locked_until,
        bool must_change_password,
        DateTime created_at);
}
