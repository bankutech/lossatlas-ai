using System.Security.Claims;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.Caching.Memory;

namespace LossAtlas.Api.Endpoints;

public static class AuthEndpoints
{
    private static readonly string DummyHash = new PasswordHasher<string>().HashPassword("dummy@lossatlas.local", "timing-equalizer-dummy-secret!");

    public static void MapAuthEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/auth/config", (IConfiguration cfg, IHostEnvironment env) =>
        {
            var mode = (cfg["Auth:Mode"] ?? "Local").Trim();
            var localEnabled = !mode.Equals("EntraId", StringComparison.OrdinalIgnoreCase);
            var entraEnabled = mode.Equals("EntraId", StringComparison.OrdinalIgnoreCase)
                || mode.Equals("Hybrid", StringComparison.OrdinalIgnoreCase);
            var showDevSeedHint = env.IsDevelopment() && cfg.GetValue<bool>("Seed:DemoUsers");
            var maxUploadBytes = cfg.GetValue<long>("Security:MaxUploadBytes", 52_428_800);
            var maxPdfPages = cfg.GetValue<int>("Security:MaxPdfPages", 250);

            return Results.Ok(new AuthConfigResponse(
                mode,
                localEnabled,
                entraEnabled,
                entraEnabled ? cfg["Auth:EntraId:TenantId"] : null,
                entraEnabled ? cfg["Auth:EntraId:ClientId"] : null,
                showDevSeedHint,
                maxUploadBytes,
                maxPdfPages,
                EndpointHelpers.ValidAgenciesList,
                EndpointHelpers.ValidStagesList));
        }).AllowAnonymous();

        group.MapPost("/auth/login", async (
            LoginRequest req,
            DbConnectionFactory db,
            JwtTokenService tokens,
            AuditService audit,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Email) || string.IsNullOrWhiteSpace(req.Password))
                return EndpointHelpers.Problem(400, "invalid-credentials", "Invalid request", "Email and password are required.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var user = await conn.QuerySingleOrDefaultAsync<UserRow>(
                new CommandDefinition(
                    "SELECT id, email, display_name, password_hash, role, is_active, token_version, failed_login_attempts, locked_until, must_change_password FROM app_users WHERE lower(email) = lower(@email)",
                    new { email = req.Email.Trim() },
                    cancellationToken: ct));

            var hasher = new PasswordHasher<string>();
            if (user is null || !user.is_active || string.IsNullOrWhiteSpace(user.password_hash))
            {
                _ = hasher.VerifyHashedPassword("dummy@lossatlas.local", DummyHash, req.Password);
                return EndpointHelpers.Problem(401, "auth-failed", "Authentication failed", "Invalid email or password.", ctx);
            }

            if (user.locked_until.HasValue && user.locked_until.Value > DateTime.UtcNow)
            {
                _ = hasher.VerifyHashedPassword("dummy@lossatlas.local", DummyHash, req.Password);
                return EndpointHelpers.Problem(423, "account-locked", "Account temporarily locked",
                    "Too many failed login attempts. Try again later or contact an administrator.", ctx);
            }

            var verify = hasher.VerifyHashedPassword(user.email, user.password_hash, req.Password);
            if (verify == PasswordVerificationResult.Failed)
            {
                var nextFailures = user.failed_login_attempts + 1;
                var lockAccount = nextFailures >= 5;
                await conn.ExecuteAsync(new CommandDefinition(
                    """
                    UPDATE app_users
                    SET failed_login_attempts = @nextFailures,
                        locked_until = CASE WHEN @lockAccount THEN now() + interval '15 minutes' ELSE NULL END
                    WHERE id = @id
                    """,
                    new { id = user.id, nextFailures, lockAccount }, cancellationToken: ct));

                await audit.AppendAsync(conn, null, user.id, user.role,
                    lockAccount ? "USER_LOGIN_LOCKED" : "USER_LOGIN_FAILED", "USER", user.id.ToString(),
                    null, new { failedAttempts = nextFailures, locked = lockAccount },
                    EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

                if (lockAccount)
                {
                    return EndpointHelpers.Problem(423, "account-locked", "Account temporarily locked",
                        "Too many failed login attempts. Try again in 15 minutes or contact an administrator.", ctx);
                }

                var remaining = Math.Max(1, 5 - nextFailures);
                var detail = remaining <= 2
                    ? $"Invalid email or password. {remaining} attempt(s) remaining before temporary lockout."
                    : "Invalid email or password.";
                return EndpointHelpers.Problem(401, "auth-failed", "Authentication failed", detail, ctx);
            }

            if (user.failed_login_attempts > 0 || user.locked_until.HasValue)
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    "UPDATE app_users SET failed_login_attempts = 0, locked_until = NULL WHERE id = @id",
                    new { id = user.id }, cancellationToken: ct));
            }

            var (jwt, expiresAt) = tokens.CreateToken(user.id, user.email, user.display_name, user.role, user.token_version);
            EndpointHelpers.IssueSessionCookies(ctx, jwt, expiresAt);

            await audit.AppendAsync(conn, null, user.id, user.role, "USER_LOGIN", "USER", user.id.ToString(),
                null, new { method = "local" }, EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            var profile = new UserProfile(user.id, user.email, user.display_name, user.role, user.must_change_password);
            return Results.Ok(new LoginResponse(jwt, expiresAt, profile, user.must_change_password));
        }).AllowAnonymous().RequireRateLimiting("auth");

        group.MapPost("/auth/logout", (HttpContext ctx) =>
        {
            EndpointHelpers.ClearSessionCookies(ctx);
            return Results.Ok(new { signedOut = true });
        }).AllowAnonymous();

        group.MapPost("/auth/refresh", async (
            DbConnectionFactory db,
            JwtTokenService tokens,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            var userId = EndpointHelpers.GetUserId(user);
            await using var conn = await db.OpenAsync(ct);
            var row = await conn.QuerySingleOrDefaultAsync<UserRow>(new CommandDefinition(
                "SELECT id, email, display_name, password_hash, role, is_active, token_version, failed_login_attempts, locked_until, must_change_password FROM app_users WHERE id = @userId",
                new { userId }, cancellationToken: ct));

            if (row is null || !row.is_active)
            {
                EndpointHelpers.ClearSessionCookies(ctx);
                return EndpointHelpers.Problem(401, "session-invalid", "Session invalid", "Account is disabled or no longer active.", ctx);
            }

            var (jwt, expiresAt) = tokens.CreateToken(row.id, row.email, row.display_name, row.role, row.token_version);
            EndpointHelpers.IssueSessionCookies(ctx, jwt, expiresAt);
            var profile = new UserProfile(row.id, row.email, row.display_name, row.role, row.must_change_password);
            return Results.Ok(new LoginResponse(jwt, expiresAt, profile, row.must_change_password));
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/auth/logout-all", async (
            DbConnectionFactory db,
            AuditService audit,
            IMemoryCache cache,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            var userId = EndpointHelpers.GetUserId(user);
            await using var conn = await db.OpenAsync(ct);
            await conn.ExecuteAsync(new CommandDefinition(
                "UPDATE app_users SET token_version = token_version + 1 WHERE id = @userId",
                new { userId }, cancellationToken: ct));
            cache.Remove($"token-state:{userId}");
            EndpointHelpers.ClearSessionCookies(ctx);
            await audit.AppendAsync(conn, null, userId, EndpointHelpers.GetUserRole(user), "USER_SESSIONS_REVOKED", "USER", userId.ToString(),
                null, new { revokedAll = true }, EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Ok(new { revoked = true });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/auth/change-password", async (
            ChangePasswordRequest req,
            DbConnectionFactory db,
            JwtTokenService tokens,
            AuditService audit,
            IMemoryCache cache,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.NewPassword) || req.NewPassword.Length < 12)
                return EndpointHelpers.Problem(400, "weak-password", "Password too short", "New password must be at least 12 characters long.", ctx);
            if (req.NewPassword == req.CurrentPassword)
                return EndpointHelpers.Problem(400, "password-reused", "Password unchanged", "New password must differ from current password.", ctx);

            var userId = EndpointHelpers.GetUserId(user);
            await using var conn = await db.OpenAsync(ct);
            var row = await conn.QuerySingleOrDefaultAsync<UserRow>(new CommandDefinition(
                "SELECT id, email, display_name, password_hash, role, is_active, token_version, failed_login_attempts, locked_until, must_change_password FROM app_users WHERE id = @userId",
                new { userId }, cancellationToken: ct));

            if (row is null || !row.is_active || string.IsNullOrWhiteSpace(row.password_hash))
                return EndpointHelpers.Problem(400, "local-password-unavailable", "Password change unavailable", "Local password rotation is not enabled for this account.", ctx);

            var hasher = new PasswordHasher<string>();
            if (hasher.VerifyHashedPassword(row.email, row.password_hash, req.CurrentPassword ?? "") == PasswordVerificationResult.Failed)
                return EndpointHelpers.Problem(401, "invalid-current-password", "Invalid current password", "Current password verification failed.", ctx);

            var newHash = hasher.HashPassword(row.email, req.NewPassword);
            var nextVersion = await conn.ExecuteScalarAsync<int>(new CommandDefinition(
                """
                UPDATE app_users
                SET password_hash = @newHash,
                    must_change_password = FALSE,
                    token_version = token_version + 1
                WHERE id = @userId
                RETURNING token_version
                """,
                new { userId, newHash }, cancellationToken: ct));

            cache.Remove($"token-state:{userId}");
            await audit.AppendAsync(conn, null, userId, row.role, "USER_PASSWORD_CHANGED", "USER", userId.ToString(),
                null, new { selfService = true }, EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            var (jwt, expiresAt) = tokens.CreateToken(row.id, row.email, row.display_name, row.role, nextVersion);
            EndpointHelpers.IssueSessionCookies(ctx, jwt, expiresAt);
            return Results.Ok(new
            {
                changed = true,
                accessToken = jwt,
                expiresAt,
                user = new UserProfile(row.id, row.email, row.display_name, row.role, false)
            });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/auth/accept-invite", async (
            AcceptInviteRequest req,
            DbConnectionFactory db,
            JwtTokenService tokens,
            AuditService audit,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.Token) || string.IsNullOrWhiteSpace(req.DisplayName) ||
                string.IsNullOrWhiteSpace(req.Password) || req.Password.Length < 12)
            {
                return EndpointHelpers.Problem(400, "invalid-invite-acceptance", "Invalid input",
                    "Invite token, display name, and a password of at least 12 characters are required.", ctx);
            }

            var tokenHash = EndpointHelpers.Sha256Hex(req.Token.Trim());
            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);

            var invite = await conn.QuerySingleOrDefaultAsync<InviteRow>(new CommandDefinition(
                """
                SELECT id, email, display_name, role, invited_by, expires_at, accepted_at
                FROM user_invites
                WHERE token_hash = @tokenHash
                FOR UPDATE
                """,
                new { tokenHash }, tx, cancellationToken: ct));

            if (invite is null || invite.accepted_at.HasValue || invite.expires_at <= DateTime.UtcNow)
            {
                return EndpointHelpers.Problem(400, "invite-invalid", "Invite invalid or expired",
                    "This invitation link is invalid, expired, or has already been used.", ctx);
            }

            var emailNorm = invite.email.Trim().ToLowerInvariant();
            var existing = await conn.ExecuteScalarAsync<int>(
                "SELECT count(*) FROM app_users WHERE lower(email) = @email",
                new { email = emailNorm }, tx);
            if (existing > 0)
                return EndpointHelpers.Problem(409, "duplicate-email", "Account exists", "An account with this email already exists.", ctx);

            var hash = new PasswordHasher<string>().HashPassword(emailNorm, req.Password);
            var userId = await conn.ExecuteScalarAsync<Guid>(
                """
                INSERT INTO app_users (email, display_name, password_hash, role, is_active, must_change_password)
                VALUES (@email, @displayName, @hash, @role, TRUE, FALSE)
                RETURNING id
                """,
                new { email = emailNorm, displayName = req.DisplayName.Trim(), hash, role = invite.role }, tx);

            await conn.ExecuteAsync(
                "UPDATE user_invites SET accepted_at = now() WHERE id = @id",
                new { id = invite.id }, tx);

            await audit.AppendAsync(conn, tx, userId, invite.role, "USER_INVITE_ACCEPTED", "USER", userId.ToString(),
                null, new { role = invite.role, inviteId = invite.id }, EndpointHelpers.CurrentTraceId(),
                audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            await tx.CommitAsync(ct);

            var (jwt, expiresAt) = tokens.CreateToken(userId, emailNorm, req.DisplayName.Trim(), invite.role, 1);
            EndpointHelpers.IssueSessionCookies(ctx, jwt, expiresAt);
            var profile = new UserProfile(userId, emailNorm, req.DisplayName.Trim(), invite.role, false);
            return Results.Ok(new LoginResponse(jwt, expiresAt, profile, false));
        }).AllowAnonymous().RequireRateLimiting("auth");

        group.MapGet("/auth/me", async (ClaimsPrincipal user, DbConnectionFactory db, IHostEnvironment env, CancellationToken ct) =>
        {
            var userId = EndpointHelpers.GetUserId(user);
            var email = user.FindFirstValue(ClaimTypes.Email) ?? user.FindFirstValue("email") ?? "";
            var name = user.FindFirstValue(ClaimTypes.Name) ?? "";
            var role = EndpointHelpers.GetUserRole(user);
            bool mustChange = false;

            if (!env.IsEnvironment("Testing"))
            {
                try
                {
                    await using var conn = await db.OpenAsync(ct);
                    var row = await conn.QuerySingleOrDefaultAsync<(string display_name, string role, bool must_change_password)?>(
                        "SELECT display_name, role, must_change_password FROM app_users WHERE id = @userId",
                        new { userId });
                    if (row is not null)
                    {
                        name = row.Value.display_name;
                        role = row.Value.role;
                        mustChange = row.Value.must_change_password;
                    }
                }
                catch
                {
                    // Fallback cleanly to claims when DB lookup isn't applicable
                }
            }

            return Results.Ok(new UserProfile(userId, email, name, role, mustChange));
        }).RequireAuthorization("ViewerOrAbove");
    }

    private sealed record UserRow(
        Guid id,
        string email,
        string display_name,
        string? password_hash,
        string role,
        bool is_active,
        int token_version,
        int failed_login_attempts,
        DateTime? locked_until,
        bool must_change_password);

    private sealed record InviteRow(
        Guid id,
        string email,
        string display_name,
        string role,
        Guid? invited_by,
        DateTime expires_at,
        DateTime? accepted_at);
}
