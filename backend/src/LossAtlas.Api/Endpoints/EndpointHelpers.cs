using System.Diagnostics;
using System.Globalization;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using LossAtlas.Domain;

namespace LossAtlas.Api.Endpoints;

internal static class EndpointHelpers
{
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
}
