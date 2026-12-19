using System.Security.Cryptography;

namespace LossAtlas.Domain;

public sealed record PdfValidationResult(bool IsValid, string? ErrorCode, string? ErrorMessage, string? SafeFilename, string? Sha256Hex);

public static class PdfUploadValidator
{
    private static readonly byte[] PdfMagic = "%PDF-"u8.ToArray();

    public static PdfValidationResult Validate(string? fileName, string? contentType, ReadOnlySpan<byte> headerBytes, long byteSize, long maxBytes)
    {
        if (byteSize <= 0)
            return new(false, "EMPTY_FILE", "Uploaded file is empty.", null, null);

        if (byteSize > maxBytes)
            return new(false, "FILE_TOO_LARGE", $"Uploaded file exceeds the maximum allowed size of {maxBytes / (1024 * 1024)} MB.", null, null);

        var rawName = Path.GetFileName(fileName ?? string.Empty);
        if (string.IsNullOrWhiteSpace(rawName) || !rawName.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase))
            return new(false, "INVALID_EXTENSION", "Only .pdf files are accepted.", null, null);

        if (!string.IsNullOrWhiteSpace(contentType) &&
            !contentType.Equals("application/pdf", StringComparison.OrdinalIgnoreCase) &&
            !contentType.Equals("application/octet-stream", StringComparison.OrdinalIgnoreCase))
        {
            return new(false, "INVALID_MIME_TYPE", $"Unsupported Content-Type '{contentType}'. Expected 'application/pdf'.", null, null);
        }

        if (headerBytes.Length < PdfMagic.Length || !headerBytes[..PdfMagic.Length].SequenceEqual(PdfMagic))
            return new(false, "INVALID_MAGIC_BYTES", "File content does not start with a valid PDF header (%PDF-).", null, null);

        var safe = SanitizeFilename(rawName);
        return new(true, null, null, safe, null);
    }

    public static string SanitizeFilename(string rawName)
    {
        var baseName = Path.GetFileName(rawName);
        var chars = baseName.Select(c => char.IsLetterOrDigit(c) || c is '.' or '-' or '_' ? c : '_').ToArray();
        var cleaned = new string(chars).Trim('_', '.');
        if (cleaned.Length == 0) cleaned = "incident.pdf";
        if (!cleaned.EndsWith(".pdf", StringComparison.OrdinalIgnoreCase)) cleaned += ".pdf";
        return cleaned.Length > 120 ? cleaned[..116] + ".pdf" : cleaned;
    }

    public static async Task<string> ComputeSha256HexAsync(Stream stream, CancellationToken ct)
    {
        if (stream.CanSeek) stream.Position = 0;
        var hash = await SHA256.HashDataAsync(stream, ct);
        if (stream.CanSeek) stream.Position = 0;
        return Convert.ToHexStringLower(hash);
    }
}
