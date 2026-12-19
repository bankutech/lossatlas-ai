using System.Security.Claims;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;
using Microsoft.AspNetCore.Identity;

namespace LossAtlas.Api.Endpoints;

public static class AdminEndpoints
{
    public static void MapAdminEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/admin/users", async (DbConnectionFactory db, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var users = await conn.QueryAsync(
                """
                SELECT id, email, display_name, role, is_active, external_sub, failed_login_attempts, locked_until, created_at
                FROM app_users ORDER BY created_at DESC LIMIT 200
                """);
            return Results.Ok(new { items = users });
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
                INSERT INTO app_users (email, display_name, password_hash, role, is_active, external_sub)
                VALUES (@email, @name, @hash, @role, TRUE, @extSub) RETURNING id
                """,
                new { email = emailNorm, name = req.DisplayName.Trim(), hash, role, extSub });

            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(actor), EndpointHelpers.GetUserRole(actor),
                "USER_CREATED", "USER", newId.ToString(), null, new { email = emailNorm, role, hasExternalSub = extSub is not null },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Created($"/api/v1/admin/users/{newId}", new { id = newId, email = emailNorm, role, is_active = true, external_sub = extSub });
        }).RequireAuthorization("AdminOnly");

        group.MapPatch("/admin/users/{id:guid}", async (
            Guid id, UpdateUserRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal actor, HttpContext ctx, CancellationToken ct) =>
        {
            if (req.Role is not null && !Roles.All.Contains(req.Role.Trim().ToUpperInvariant()))
                return EndpointHelpers.Problem(400, "invalid-role", "Invalid role", "Unsupported role.", ctx);

            await using var conn = await db.OpenAsync(ct);
            var existing = await conn.QuerySingleOrDefaultAsync<dynamic>(
                "SELECT id, role, is_active, external_sub FROM app_users WHERE id = @id", new { id });
            if (existing is null)
                return EndpointHelpers.Problem(404, "not-found", "User not found", $"User '{id}' not found.", ctx);

            var curRole = (string)existing.role;
            var curActive = (bool)existing.is_active;
            var newRole = req.Role is null ? curRole : req.Role.Trim().ToUpperInvariant();
            var newActive = req.IsActive ?? curActive;
            var newExtSub = req.ExternalSub is null ? (string?)existing.external_sub : (string.IsNullOrWhiteSpace(req.ExternalSub) ? null : req.ExternalSub.Trim());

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

            await audit.AppendAsync(conn, null, actorId, EndpointHelpers.GetUserRole(actor),
                "USER_UPDATED", "USER", id.ToString(),
                new { role = curRole, is_active = curActive, external_sub = (string?)existing.external_sub },
                new { role = newRole, is_active = newActive, external_sub = newExtSub, unlocked = req.UnlockAccount },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.Ok(new { id, role = newRole, is_active = newActive, external_sub = newExtSub });
        }).RequireAuthorization("AdminOnly");
    }
}
