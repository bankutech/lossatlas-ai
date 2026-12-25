using System.Diagnostics;
using System.Globalization;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Dapper;
using LossAtlas.Domain;
using Npgsql;

namespace LossAtlas.Api.Endpoints;

internal static class EndpointHelpers
{
    public const string AccessCookieName = "lossatlas_access";
    public const string CsrfCookieName = "lossatlas_csrf";
    public const string CsrfHeaderName = "X-CSRF-Token";

    public static readonly string[] ValidAgenciesList =
        ["CSB", "NTSB", "OSHA", "PHMSA", "EPA_RMP", "ARIA", "SYNTHETIC_DEMO", "OTHER"];

    public static readonly string[] ValidStagesList =
        ["PRELIMINARY", "UPDATE", "FINAL", "CASE_STUDY", "BULLETIN", "OTHER"];

    private static readonly string[] PlaceholderMarkers =
        ["dev_only", "change_me", "replace_in_prod", "replace_with"];

    public static bool IsPlaceholderSecret(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return true;
        var lowered = value.Trim().ToLowerInvariant();
        return PlaceholderMarkers.Any(m => lowered.Contains(m, StringComparison.Ordinal));
    }

    public static Guid GetUserId(ClaimsPrincipal user) =>
        Guid.Parse(user.FindFirstValue(ClaimTypes.NameIdentifier) ?? throw new UnauthorizedAccessException("Missing user ID claim."));

    public static string GetUserRole(ClaimsPrincipal user) =>
        user.FindFirstValue(ClaimTypes.Role) ?? Roles.Viewer;

    public static string CurrentTraceId() =>
        Activity.Current?.TraceId.ToString() ?? Guid.NewGuid().ToString("N");

    public static IResult Problem(int status, string code, string title, string detail, HttpContext ctx) =>
        Results.Problem(
            statusCode: status,
            title: title,
            detail: detail,
            type: $"https://lossatlas.local/errors/{code}",
            instance: ctx.Request.Path,
            extensions: new Dictionary<string, object?> { ["traceId"] = CurrentTraceId() });

    public static bool TryParseIfMatchVersion(HttpRequest req, out int version)
    {
        version = 0;
        var raw = req.Headers.IfMatch.FirstOrDefault();
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var trimmed = raw.Trim().Trim('"').Replace("W/", "", StringComparison.OrdinalIgnoreCase).Trim('"');
        return int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out version) && version > 0;
    }

    public static DateTimeOffset ToDateTimeOffset(object raw) => raw switch
    {
        DateTimeOffset dto => dto,
        DateTime dt => new DateTimeOffset(DateTime.SpecifyKind(dt, DateTimeKind.Utc)),
        _ => throw new InvalidCastException($"Cannot convert {raw.GetType()} to DateTimeOffset.")
    };

    public static DateTimeOffset? ToNullableDateTimeOffset(object? raw) => raw switch
    {
        null or DBNull => null,
        DateTimeOffset dto => dto,
        DateTime dt => new DateTimeOffset(DateTime.SpecifyKind(dt, DateTimeKind.Utc)),
        _ => null
    };

    public static object? ParseJsonOrNull(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try { return JsonSerializer.Deserialize<JsonElement>(json); }
        catch { return null; }
    }

    public static string ToPgVectorLiteral(float[] vec)
    {
        var sb = new StringBuilder(vec.Length * 11 + 2);
        sb.Append('[');
        for (int i = 0; i < vec.Length; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(vec[i].ToString("G9", CultureInfo.InvariantCulture));
        }
        sb.Append(']');
        return sb.ToString();
    }

    public static float[]? ParsePgVector(string text)
    {
        var span = text.AsSpan().Trim();
        if (span.Length >= 2 && span[0] == '[' && span[^1] == ']')
            span = span[1..^1];
        if (span.IsEmpty)
            return null;

        int count = 1;
        for (int i = 0; i < span.Length; i++)
        {
            if (span[i] == ',') count++;
        }

        var arr = new float[count];
        int idx = 0;
        foreach (var range in span.Split(','))
        {
            var token = span[range].Trim();
            if (token.IsEmpty) continue;
            if (!float.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out arr[idx++]))
                return null;
        }
        return idx == arr.Length ? arr : arr[..idx];
    }

    public static void IssueSessionCookies(HttpContext ctx, string jwt, DateTimeOffset expiresAt)
    {
        var secure = ctx.Request.IsHttps;
        ctx.Response.Cookies.Append(AccessCookieName, jwt, new CookieOptions
        {
            HttpOnly = true,
            Secure = secure,
            SameSite = SameSiteMode.Lax,
            Expires = expiresAt,
            Path = "/",
            IsEssential = true
        });
        var csrfToken = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        ctx.Response.Cookies.Append(CsrfCookieName, csrfToken, new CookieOptions
        {
            HttpOnly = false,
            Secure = secure,
            SameSite = SameSiteMode.Lax,
            Expires = expiresAt,
            Path = "/",
            IsEssential = true
        });
    }

    public static void ClearSessionCookies(HttpContext ctx)
    {
        ctx.Response.Cookies.Delete(AccessCookieName, new CookieOptions { Path = "/" });
        ctx.Response.Cookies.Delete(CsrfCookieName, new CookieOptions { Path = "/" });
    }

    public static string Sha256Hex(string raw)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(raw));
        return Convert.ToHexStringLower(hash);
    }

    public static async Task<(int StatusCode, string ResponseJson)?> TryGetIdempotentResponseAsync(
        NpgsqlConnection conn, string? key, string endpoint, Guid userId, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(key)) return null;
        var row = await conn.QuerySingleOrDefaultAsync<IdemStoredRow>(new CommandDefinition(
            """
            SELECT status_code, response_json::text AS response_json
            FROM api_idempotency
            WHERE idempotency_key = @key AND endpoint = @endpoint AND actor_user_id = @userId
            """,
            new { key = key.Trim(), endpoint, userId },
            cancellationToken: ct));
        return row is null ? null : (row.status_code, row.response_json);
    }

    public static async Task SaveIdempotentResponseAsync(
        NpgsqlConnection conn, NpgsqlTransaction? tx, string? key, string endpoint, Guid userId, int statusCode, object payload, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(key)) return;
        var json = JsonSerializer.Serialize(payload, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        await conn.ExecuteAsync(new CommandDefinition(
            """
            INSERT INTO api_idempotency (idempotency_key, endpoint, actor_user_id, status_code, response_json)
            VALUES (@key, @endpoint, @userId, @statusCode, CAST(@json AS jsonb))
            ON CONFLICT (idempotency_key, endpoint, actor_user_id) DO NOTHING
            """,
            new { key = key.Trim(), endpoint, userId, statusCode, json },
            tx,
            cancellationToken: ct));
    }

    public static IResult ReplayJsonResult(int statusCode, string rawJson) =>
        Results.Text(rawJson, "application/json; charset=utf-8", Encoding.UTF8, statusCode);

    private sealed record IdemStoredRow(int status_code, string response_json);
}
