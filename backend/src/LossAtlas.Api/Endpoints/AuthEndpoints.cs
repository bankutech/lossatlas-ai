using System.Security.Claims;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using Microsoft.AspNetCore.Identity;

namespace LossAtlas.Api.Endpoints;

public static class AuthEndpoints
{
    private static readonly string DummyHash = new PasswordHasher<string>().HashPassword("dummy@lossatlas.local", "timing-equalizer-dummy-secret!");

    public static void MapAuthEndpoints(this RouteGroupBuilder group)
    {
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
                    "SELECT id, email, display_name, password_hash, role, is_active, token_version, failed_login_attempts, locked_until FROM app_users WHERE lower(email) = lower(@email)",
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
                return EndpointHelpers.Problem(401, "auth-failed", "Authentication failed", "Invalid email or password.", ctx);
            }

            if (user.failed_login_attempts > 0 || user.locked_until.HasValue)
            {
                await conn.ExecuteAsync(new CommandDefinition(
                    "UPDATE app_users SET failed_login_attempts = 0, locked_until = NULL WHERE id = @id",
                    new { id = user.id }, cancellationToken: ct));
            }

            var (jwt, expiresAt) = tokens.CreateToken(user.id, user.email, user.display_name, user.role, user.token_version);
            await audit.AppendAsync(conn, null, user.id, user.role, "USER_LOGIN", "USER", user.id.ToString(),
                null, new { user.email }, EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

            return Results.Ok(new LoginResponse(jwt, expiresAt, new UserProfile(user.id, user.email, user.display_name, user.role)));
        }).AllowAnonymous().RequireRateLimiting("auth");

        group.MapPost("/auth/logout-all", async (
            DbConnectionFactory db,
            AuditService audit,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            var userId = EndpointHelpers.GetUserId(user);
            await using var conn = await db.OpenAsync(ct);
            await conn.ExecuteAsync(new CommandDefinition(
                "UPDATE app_users SET token_version = token_version + 1 WHERE id = @userId",
                new { userId }, cancellationToken: ct));
            await audit.AppendAsync(conn, null, userId, EndpointHelpers.GetUserRole(user), "USER_SESSIONS_REVOKED", "USER", userId.ToString(),
                null, new { revokedAll = true }, EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Ok(new { revoked = true });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/auth/me", (ClaimsPrincipal user) =>
        {
            return Results.Ok(new UserProfile(
                EndpointHelpers.GetUserId(user),
                user.FindFirstValue(ClaimTypes.Email) ?? user.FindFirstValue("email") ?? "",
                user.FindFirstValue(ClaimTypes.Name) ?? "",
                EndpointHelpers.GetUserRole(user)));
        }).RequireAuthorization("ViewerOrAbove");
    }

    private sealed record UserRow(Guid id, string email, string display_name, string? password_hash, string role, bool is_active, int token_version, int failed_login_attempts, DateTime? locked_until);
}
