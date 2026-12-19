using System.Globalization;
using System.Security.Claims;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;

namespace LossAtlas.Api.Endpoints;

public static class DocumentEndpoints
{
    private static readonly HashSet<string> ValidAgencies = new(StringComparer.OrdinalIgnoreCase)
        { "CSB", "NTSB", "OSHA", "PHMSA", "EPA_RMP", "ARIA", "SYNTHETIC_DEMO", "OTHER" };

    private static readonly HashSet<string> ValidStages = new(StringComparer.OrdinalIgnoreCase)
        { "PRELIMINARY", "UPDATE", "FINAL", "CASE_STUDY", "BULLETIN", "OTHER" };

    public static void MapDocumentEndpoints(this RouteGroupBuilder group)
    {
        group.MapPost("/documents", async (
            HttpRequest request,
            DbConnectionFactory db,
            IBlobStorage storage,
            AuditService audit,
            IConfiguration config,
            ClaimsPrincipal user,
            HttpContext ctx,
            CancellationToken ct) =>
        {
            if (!request.HasFormContentType)
                return EndpointHelpers.Problem(400, "invalid-form", "Expected multipart/form-data", "Upload requires multipart/form-data with a 'file' field.", ctx);

            var idempotencyKey = request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim();
            if (string.IsNullOrWhiteSpace(idempotencyKey))
                return EndpointHelpers.Problem(400, "missing-idempotency-key", "Missing Idempotency-Key header", "Include a unique Idempotency-Key header on document uploads.", ctx);

            await using var conn = await db.OpenAsync(ct);

            var existingJob = await conn.QuerySingleOrDefaultAsync<IdemJobRow>(
                """
                SELECT j.id AS job_id, j.status, dv.id AS doc_ver_id, dv.document_id, dv.sha256_hex
                FROM ingestion_jobs j
                JOIN document_versions dv ON dv.id = j.document_version_id
                WHERE j.idempotency_key = @idempotencyKey
                """,
                new { idempotencyKey });

            if (existingJob is not null)
            {
                return Results.Accepted($"/api/v1/jobs/{existingJob.job_id}", new DocumentUploadResponse(
                    existingJob.document_id, existingJob.doc_ver_id, existingJob.job_id,
                    existingJob.status, existingJob.sha256_hex.Trim(), false, null));
            }

            var form = await request.ReadFormAsync(ct);
            var file = form.Files.GetFile("file");
            if (file is null)
                return EndpointHelpers.Problem(400, "missing-file", "Missing PDF file", "Form field 'file' is required.", ctx);

            var maxBytes = config.GetValue<long>("Security:MaxUploadBytes", 52_428_800);
            var tmpPath = Path.Combine(Path.GetTempPath(), $"lossatlas-{Guid.NewGuid():N}.upload");
            long bytesWritten = 0;
            try
            {
                await using (var src = file.OpenReadStream())
                await using (var tmp = new FileStream(tmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true))
                {
                    var buffer = new byte[81920];
                    int read;
                    while ((read = await src.ReadAsync(buffer, ct)) > 0)
                    {
                        bytesWritten += read;
                        if (bytesWritten > maxBytes)
                        {
                            return EndpointHelpers.Problem(413, "file_too_large", "Invalid PDF upload",
                                $"Uploaded file exceeds the maximum allowed size of {maxBytes / (1024 * 1024)} MB.", ctx);
                        }
                        await tmp.WriteAsync(buffer.AsMemory(0, read), ct);
                    }
                }

                await using var uploadStream = new FileStream(tmpPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
                var header = new byte[Math.Min(16, (int)bytesWritten)];
                _ = await uploadStream.ReadAsync(header, ct);
                uploadStream.Position = 0;

                var validation = PdfUploadValidator.Validate(file.FileName, file.ContentType, header, bytesWritten, maxBytes);
                if (!validation.IsValid)
                {
                    var status = validation.ErrorCode == "FILE_TOO_LARGE" ? 413 :
                                 validation.ErrorCode is "INVALID_EXTENSION" or "INVALID_MIME_TYPE" or "INVALID_MAGIC_BYTES" ? 415 : 400;
                    return EndpointHelpers.Problem(status, validation.ErrorCode!.ToLowerInvariant(), "Invalid PDF upload", validation.ErrorMessage!, ctx);
                }

                var sha256 = await PdfUploadValidator.ComputeSha256HexAsync(uploadStream, ct);
                var duplicate = await conn.QuerySingleOrDefaultAsync<DupRow>(
                    "SELECT id AS doc_ver_id, document_id FROM document_versions WHERE sha256_hex = @sha256",
                    new { sha256 });

                if (duplicate is not null)
                {
                    return Results.Problem(
                        statusCode: 409,
                        title: "Duplicate document detected",
                        detail: "A document version with identical SHA-256 content already exists.",
                        type: "https://lossatlas.local/errors/duplicate-document",
                        instance: ctx.Request.Path,
                        extensions: new Dictionary<string, object?>
                        {
                            ["existingDocumentId"] = duplicate.document_id,
                            ["existingDocumentVersionId"] = duplicate.doc_ver_id,
                            ["sha256Hex"] = sha256,
                            ["traceId"] = EndpointHelpers.CurrentTraceId()
                        });
                }

                var agency = (form["sourceAgency"].FirstOrDefault() ?? "OTHER").Trim().ToUpperInvariant();
                if (!ValidAgencies.Contains(agency))
                    return EndpointHelpers.Problem(400, "invalid-agency", "Invalid sourceAgency", $"Unsupported agency '{agency}'.", ctx);

                var stage = (form["docStage"].FirstOrDefault() ?? "FINAL").Trim().ToUpperInvariant();
                if (!ValidStages.Contains(stage))
                    return EndpointHelpers.Problem(400, "invalid-stage", "Invalid docStage", $"Unsupported docStage '{stage}'.", ctx);

                var title = (form["title"].FirstOrDefault() ?? Path.GetFileNameWithoutExtension(validation.SafeFilename!)).Trim();
                if (title.Length is < 2 or > 300)
                    return EndpointHelpers.Problem(400, "invalid-title", "Invalid title", "Title must be between 2 and 300 characters.", ctx);

                var licenseTag = (form["licenseTag"].FirstOrDefault() ?? "US-PUBLIC-DOMAIN").Trim();
                var externalRefId = form["externalRefId"].FirstOrDefault()?.Trim();
                var canonicalUrl = form["canonicalUrl"].FirstOrDefault()?.Trim();
                if (!string.IsNullOrEmpty(canonicalUrl) &&
                    (!Uri.TryCreate(canonicalUrl, UriKind.Absolute, out var uri) || (uri.Scheme != "https" && uri.Scheme != "http")))
                {
                    return EndpointHelpers.Problem(400, "invalid-url", "Invalid canonicalUrl", "canonicalUrl must be an HTTP/HTTPS URL.", ctx);
                }

                DateOnly? publishedDate = null;
                var pubRaw = form["publishedDate"].FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(pubRaw))
                {
                    if (!DateOnly.TryParse(pubRaw, CultureInfo.InvariantCulture, out var parsedDate))
                        return EndpointHelpers.Problem(400, "invalid-date", "Invalid publishedDate", "Use YYYY-MM-DD format.", ctx);
                    publishedDate = parsedDate;
                }

                Guid? existingDocId = null;
                var docIdRaw = form["documentId"].FirstOrDefault();
                if (!string.IsNullOrWhiteSpace(docIdRaw))
                {
                    if (!Guid.TryParse(docIdRaw, out var parsedDocId))
                        return EndpointHelpers.Problem(400, "invalid-document-id", "Invalid documentId", "documentId must be a valid UUID.", ctx);
                    existingDocId = parsedDocId;
                }

                var blobKey = $"pdfs/{sha256[..2]}/{sha256}.pdf";
                await storage.SaveAsync(blobKey, uploadStream, ct);

                var userId = EndpointHelpers.GetUserId(user);
                var role = EndpointHelpers.GetUserRole(user);
                var traceId = EndpointHelpers.CurrentTraceId();

                try
                {
                    await using var tx = await conn.BeginTransactionAsync(ct);

                    Guid documentId;
                    int versionNo = 1;
                    Guid? supersedesId = null;

                    if (existingDocId.HasValue)
                    {
                        var docLock = await conn.QuerySingleOrDefaultAsync<Guid?>(
                            "SELECT id FROM documents WHERE id = @docId AND deleted_at IS NULL FOR UPDATE",
                            new { docId = existingDocId.Value }, tx);

                        if (!docLock.HasValue)
                        {
                            await tx.RollbackAsync(ct);
                            await storage.DeleteIfExistsAsync(blobKey, ct);
                            return EndpointHelpers.Problem(404, "document-not-found", "Document not found", $"Document '{existingDocId}' does not exist.", ctx);
                        }

                        var latest = await conn.QuerySingleOrDefaultAsync<LatestVerRow>(
                            """
                            SELECT dv.id, dv.version_no FROM document_versions dv
                            WHERE dv.document_id = @docId
                            ORDER BY dv.version_no DESC LIMIT 1
                            """,
                            new { docId = existingDocId.Value }, tx);

                        if (latest is null)
                        {
                            await tx.RollbackAsync(ct);
                            await storage.DeleteIfExistsAsync(blobKey, ct);
                            return EndpointHelpers.Problem(404, "document-not-found", "Document not found", $"Document '{existingDocId}' has no baseline version.", ctx);
                        }
                        documentId = existingDocId.Value;
                        versionNo = latest.version_no + 1;
                        supersedesId = latest.id;
                    }
                    else
                    {
                        documentId = await conn.ExecuteScalarAsync<Guid>(
                            """
                            INSERT INTO documents (source_agency, external_ref_id, title, canonical_url, license_tag, created_by)
                            VALUES (@agency, @externalRefId, @title, @canonicalUrl, @licenseTag, @userId)
                            RETURNING id
                            """,
                            new { agency, externalRefId, title, canonicalUrl, licenseTag, userId }, tx);
                    }

                    var docVerId = await conn.ExecuteScalarAsync<Guid>(
                        """
                        INSERT INTO document_versions (
                            document_id, version_no, doc_stage, published_date, sha256_hex,
                            blob_key, original_filename, mime_type, byte_size, page_count, supersedes_id, uploaded_by)
                        VALUES (
                            @documentId, @versionNo, @stage, @publishedDate, @sha256,
                            @blobKey, @safeName, 'application/pdf', @byteSize, 1, @supersedesId, @userId)
                        RETURNING id
                        """,
                        new
                        {
                            documentId, versionNo, stage,
                            publishedDate = publishedDate?.ToDateTime(TimeOnly.MinValue),
                            sha256, blobKey, safeName = validation.SafeFilename,
                            byteSize = bytesWritten, supersedesId, userId
                        }, tx);

                    var jobId = await conn.ExecuteScalarAsync<Guid>(
                        """
                        INSERT INTO ingestion_jobs (document_version_id, idempotency_key, status, trace_id)
                        VALUES (@docVerId, @idempotencyKey, 'QUEUED', @traceId)
                        RETURNING id
                        """,
                        new { docVerId, idempotencyKey, traceId }, tx);

                    await audit.AppendAsync(conn, tx, userId, role, "DOCUMENT_UPLOADED", "DOCUMENT_VERSION", docVerId.ToString(),
                        null, new { documentId, versionNo, agency, stage, sha256, safeName = validation.SafeFilename, jobId },
                        traceId, audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

                    await tx.CommitAsync(ct);

                    return Results.Accepted($"/api/v1/jobs/{jobId}", new DocumentUploadResponse(
                        documentId, docVerId, jobId, "QUEUED", sha256, false, null));
                }
                catch
                {
                    await storage.DeleteIfExistsAsync(blobKey, ct);
                    throw;
                }
            }
            finally
            {
                if (File.Exists(tmpPath)) File.Delete(tmpPath);
            }
        }).RequireAuthorization("EngineerOrAbove").RequireRateLimiting("upload").DisableAntiforgery();

        group.MapGet("/documents", async (DbConnectionFactory db, int limit = 25, DateTimeOffset? cursor = null, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<dynamic>(new CommandDefinition(
                """
                SELECT d.id, d.source_agency, d.external_ref_id, d.title, d.license_tag, d.created_at,
                       (SELECT count(*) FROM document_versions dv WHERE dv.document_id = d.id) AS version_count,
                       lv.id AS latest_version_id, lv.version_no AS latest_version_no, lv.doc_stage AS latest_stage,
                       lv.page_count AS latest_page_count, lv.is_ocr_applied AS latest_ocr_applied,
                       lj.id AS latest_job_id, lj.status AS latest_job_status, lj.error_code AS latest_job_error
                FROM documents d
                LEFT JOIN LATERAL (
                    SELECT * FROM document_versions dv WHERE dv.document_id = d.id ORDER BY dv.version_no DESC LIMIT 1
                ) lv ON TRUE
                LEFT JOIN LATERAL (
                    SELECT * FROM ingestion_jobs j WHERE j.document_version_id = lv.id ORDER BY j.created_at DESC LIMIT 1
                ) lj ON TRUE
                WHERE d.deleted_at IS NULL
                  AND (CAST(@cursor AS timestamptz) IS NULL OR d.created_at < CAST(@cursor AS timestamptz))
                ORDER BY d.created_at DESC
                LIMIT @fetchLimit
                """,
                new { cursor, fetchLimit = limit + 1 }, cancellationToken: ct))).ToList();
            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            DateTimeOffset? nextCursor = hasMore ? EndpointHelpers.ToDateTimeOffset(rows[^1].created_at) : null;
            return Results.Ok(new { items = rows, next_cursor = nextCursor });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/documents/{id:guid}", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var doc = await conn.QuerySingleOrDefaultAsync(
                "SELECT id, source_agency, external_ref_id, title, canonical_url, license_tag, created_by, created_at FROM documents WHERE id = @id AND deleted_at IS NULL",
                new { id });
            if (doc is null)
                return EndpointHelpers.Problem(404, "not-found", "Document not found", $"Document '{id}' was not found.", ctx);

            var versions = await conn.QueryAsync(
                """
                SELECT id, version_no, doc_stage, published_date, sha256_hex, original_filename, byte_size,
                       page_count, is_ocr_applied, supersedes_id, created_at
                FROM document_versions WHERE document_id = @id ORDER BY version_no DESC
                """,
                new { id });

            return Results.Ok(new { document = doc, versions });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/documents/{id:guid}/versions/{versionId:guid}/file", async (
            Guid id, Guid versionId, DbConnectionFactory db, IBlobStorage storage, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var ver = await conn.QuerySingleOrDefaultAsync<FileRow>(
                """
                SELECT dv.blob_key, dv.original_filename
                FROM document_versions dv
                JOIN documents d ON d.id = dv.document_id
                WHERE dv.id = @versionId AND dv.document_id = @id AND d.deleted_at IS NULL
                """,
                new { id, versionId });

            if (ver is null)
                return EndpointHelpers.Problem(404, "not-found", "Document version not found", "Requested PDF version does not exist.", ctx);

            var stream = await storage.OpenReadAsync(ver.blob_key, ct);
            if (stream is null)
                return EndpointHelpers.Problem(404, "blob-missing", "Stored PDF missing", "Binary asset could not be located in storage.", ctx);

            ctx.Response.Headers.XContentTypeOptions = "nosniff";
            return Results.File(stream, "application/pdf", fileDownloadName: ver.original_filename, enableRangeProcessing: true);
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPost("/documents/{id:guid}/versions/{versionId:guid}/reprocess", async (
            Guid id, Guid versionId, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            var idemKey = ctx.Request.Headers["Idempotency-Key"].FirstOrDefault()?.Trim() ?? Guid.NewGuid().ToString("N");
            await using var conn = await db.OpenAsync(ct);

            var exists = await conn.ExecuteScalarAsync<int>(
                """
                SELECT count(*) FROM document_versions dv
                JOIN documents d ON d.id = dv.document_id
                WHERE dv.id = @versionId AND dv.document_id = @id AND d.deleted_at IS NULL
                """,
                new { id, versionId });
            if (exists == 0)
                return EndpointHelpers.Problem(404, "not-found", "Version not found", "Document version does not exist or has been deleted.", ctx);

            var active = await conn.ExecuteScalarAsync<int>(
                "SELECT count(*) FROM ingestion_jobs WHERE document_version_id = @versionId AND status IN ('QUEUED','RUNNING')",
                new { versionId });
            if (active > 0)
                return EndpointHelpers.Problem(409, "job-active", "Job already active", "An ingestion job is already queued or running for this version.", ctx);

            var traceId = EndpointHelpers.CurrentTraceId();
            await using var tx = await conn.BeginTransactionAsync(ct);
            var jobId = await conn.ExecuteScalarAsync<Guid>(
                """
                INSERT INTO ingestion_jobs (document_version_id, idempotency_key, status, trace_id)
                VALUES (@versionId, @idemKey, 'QUEUED', @traceId)
                RETURNING id
                """,
                new { versionId, idemKey, traceId }, tx);

            await audit.AppendAsync(conn, tx, EndpointHelpers.GetUserId(user), EndpointHelpers.GetUserRole(user),
                "DOCUMENT_REPROCESS_QUEUED", "DOCUMENT_VERSION", versionId.ToString(), null, new { jobId }, traceId);
            await tx.CommitAsync(ct);

            return Results.Accepted($"/api/v1/jobs/{jobId}", new { jobId, status = "QUEUED" });
        }).RequireAuthorization("EngineerOrAbove");

        group.MapDelete("/documents/{id:guid}", async (Guid id, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var updated = await conn.ExecuteAsync(
                "UPDATE documents SET deleted_at = now() WHERE id = @id AND deleted_at IS NULL", new { id });
            if (updated == 0)
                return EndpointHelpers.Problem(404, "not-found", "Document not found", $"Document '{id}' not found or already deleted.", ctx);

            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(user), EndpointHelpers.GetUserRole(user),
                "DOCUMENT_SOFT_DELETED", "DOCUMENT", id.ToString(), null, new { deleted = true },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            return Results.NoContent();
        }).RequireAuthorization("AdminOnly");

        group.MapGet("/jobs/{jobId:guid}", async (Guid jobId, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var job = await conn.QuerySingleOrDefaultAsync(
                """
                SELECT id, document_version_id, status, attempt_count, max_attempts, worker_id,
                       lease_expires_at, next_run_at, heartbeat_at, error_code, error_detail,
                       trace_id, created_at, updated_at
                FROM ingestion_jobs WHERE id = @jobId
                """,
                new { jobId });
            return job is null
                ? EndpointHelpers.Problem(404, "not-found", "Job not found", $"Job '{jobId}' was not found.", ctx)
                : Results.Ok(job);
        }).RequireAuthorization("EngineerOrAbove");

        group.MapPost("/jobs/{jobId:guid}/retry", async (Guid jobId, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var updated = await conn.ExecuteAsync(
                """
                UPDATE ingestion_jobs
                SET status = 'QUEUED', attempt_count = 0, worker_id = NULL, lease_expires_at = NULL,
                    next_run_at = now(), error_code = NULL, error_detail = NULL, updated_at = now()
                WHERE id = @jobId AND status IN ('FAILED_RETRYABLE','FAILED_PERMANENT')
                """,
                new { jobId });
            if (updated == 0)
                return EndpointHelpers.Problem(409, "cannot-retry", "Job cannot be retried", "Only failed jobs can be retried.", ctx);

            await audit.AppendAsync(conn, null, EndpointHelpers.GetUserId(user), EndpointHelpers.GetUserRole(user),
                "JOB_RETRIED", "INGESTION_JOB", jobId.ToString(), null, new { status = "QUEUED" }, EndpointHelpers.CurrentTraceId());
            return Results.Accepted($"/api/v1/jobs/{jobId}", new { jobId, status = "QUEUED" });
        }).RequireAuthorization("EngineerOrAbove");
    }

    private sealed record IdemJobRow(Guid job_id, string status, Guid doc_ver_id, Guid document_id, string sha256_hex);
    private sealed record DupRow(Guid doc_ver_id, Guid document_id);
    private sealed record LatestVerRow(Guid id, int version_no);
    private sealed record FileRow(string blob_key, string original_filename);
}
