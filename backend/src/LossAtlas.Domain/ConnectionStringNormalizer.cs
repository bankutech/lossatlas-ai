using System.Web;

namespace LossAtlas.Domain;

public static class ConnectionStringNormalizer
{
    public static string NormalizePostgres(string raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            throw new ArgumentException("Database connection string cannot be empty.", nameof(raw));

        var trimmed = raw.Trim();
        if (!trimmed.StartsWith("postgres://", StringComparison.OrdinalIgnoreCase) &&
            !trimmed.StartsWith("postgresql://", StringComparison.OrdinalIgnoreCase) &&
            !trimmed.StartsWith("postgresql+pg8000://", StringComparison.OrdinalIgnoreCase))
        {
            return trimmed;
        }

        var sanitizedScheme = trimmed
            .Replace("postgresql+pg8000://", "postgresql://", StringComparison.OrdinalIgnoreCase);

        if (!Uri.TryCreate(sanitizedScheme, UriKind.Absolute, out var uri))
            throw new FormatException("Invalid PostgreSQL connection URI.");

        var userInfo = uri.UserInfo.Split(':', 2);
        var username = Uri.UnescapeDataString(userInfo[0]);
        var password = userInfo.Length > 1 ? Uri.UnescapeDataString(userInfo[1]) : string.Empty;
        var database = uri.AbsolutePath.TrimStart('/');
        var port = uri.IsDefaultPort || uri.Port <= 0 ? 5432 : uri.Port;

        var parts = new List<string>
        {
            $"Host={uri.Host}",
            $"Port={port}",
            $"Database={database}",
            $"Username={username}",
        };
        if (!string.IsNullOrEmpty(password))
            parts.Add($"Password={password}");

        var query = HttpUtility.ParseQueryString(uri.Query);
        var sslMode = query["sslmode"];
        if (!string.IsNullOrWhiteSpace(sslMode))
        {
            var mapped = sslMode.Trim().ToLowerInvariant() switch
            {
                "disable" => "Disable",
                "allow" => "Allow",
                "prefer" => "Prefer",
                "require" => "Require",
                "verify-ca" => "VerifyCA",
                "verify-full" => "VerifyFull",
                _ => "Prefer"
            };
            parts.Add($"SSL Mode={mapped}");
        }

        return string.Join(';', parts);
    }
}
