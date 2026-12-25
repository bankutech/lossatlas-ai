using System.Globalization;
using System.Security.Claims;
using Dapper;
using LossAtlas.Api.Infrastructure;
using LossAtlas.Api.Models;
using LossAtlas.Domain;

namespace LossAtlas.Api.Endpoints;

public static class DocumentEndpoints
{
    private static readonly HashSet<string> ValidAgencies = new(EndpointHelpers.ValidAgenciesList, StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> ValidStages = new(EndpointHelpers.ValidStagesList, StringComparer.OrdinalIgnoreCase);

    public static void MapDocumentEndpoints(this RouteGroupBuilder group)
    {
        group.MapPost("/documents", async (
            HttpRequest request,
            DbConnectionFactory db,
            IBlobStorage storage,
            AiServiceClient ai,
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
            var cleanTmpPath = Path.Combine(Path.GetTempPath(), $"lossatlas-{Guid.NewGuid():N}.clean.upload");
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

                Stream activeStream = new FileStream(tmpPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
                try
                {
                    var header = new byte[Math.Min(16, (int)bytesWritten)];
                    _ = await activeStream.ReadAsync(header, ct);
                    activeStream.Position = 0;

                    var validation = PdfUploadValidator.Validate(file.FileName, file.ContentType, header, bytesWritten, maxBytes);
                    if (!validation.IsValid)
                    {
                        var status = validation.ErrorCode == "FILE_TOO_LARGE" ? 413 :
                                     validation.ErrorCode is "INVALID_EXTENSION" or "INVALID_MIME_TYPE" or "INVALID_MAGIC_BYTES" ? 415 : 400;
                        return EndpointHelpers.Problem(status, validation.ErrorCode!.ToLowerInvariant(), "Invalid PDF upload", validation.ErrorMessage!, ctx);
                    }

                    var sanitizedCount = 0;
                    if (config.GetValue("Security:SanitizePdfOnUpload", true))
                    {
                        var sanitized = await ai.SanitizePdfAsync(activeStream, ct);
                        if (sanitized is not null)
                        {
                            sanitizedCount = sanitized.Value.SanitizedActions;
                            await using (var cleanFs = new FileStream(cleanTmpPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, useAsync: true))
                            {
                                await sanitized.Value.CleanStream.CopyToAsync(cleanFs, ct);
                            }
                            await sanitized.Value.CleanStream.DisposeAsync();
                            await activeStream.DisposeAsync();
                            activeStream = new FileStream(cleanTmpPath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
                            bytesWritten = activeStream.Length;
                        }
                    }

                    var sha256 = await PdfUploadValidator.ComputeSha256HexAsync(activeStream, ct);
                    var duplicate = await conn.QuerySingleOrDefaultAsync<DupRow>(
                        "SELECT dv.id AS doc_ver_id, dv.document_id FROM document_versions dv JOIN documents d ON d.id = dv.document_id WHERE dv.sha256_hex = @sha256 AND d.deleted_at IS NULL",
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
                    await conn.ExecuteAsync(
                        """
                        INSERT INTO upload_blobs (blob_key, status, created_at, updated_at)
                        VALUES (@blobKey, 'PENDING', now(), now())
                        ON CONFLICT (blob_key) DO UPDATE SET status = 'PENDING', updated_at = now()
                        """,
                        new { blobKey });

                    await storage.SaveAsync(blobKey, activeStream, ct);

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
                            INSERT INTO ingestion_jobs (document_version_id, idempotency_key, status, progress_stage, progress_pct, trace_id)
                            VALUES (@docVerId, @idempotencyKey, 'QUEUED', 'QUEUED', 0, @traceId)
                            RETURNING id
                            """,
                            new { docVerId, idempotencyKey, traceId }, tx);

                        await conn.ExecuteAsync(
                            "UPDATE upload_blobs SET status = 'COMMITTED', updated_at = now() WHERE blob_key = @blobKey",
                            new { blobKey }, tx);

                        await audit.AppendAsync(conn, tx, userId, role, "DOCUMENT_UPLOADED", "DOCUMENT_VERSION", docVerId.ToString(),
                            null, new { documentId, versionNo, agency, stage, sha256, safeName = validation.SafeFilename, jobId, sanitizedCount },
                            traceId, audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));

                        await tx.CommitAsync(ct);

                        return Results.Accepted($"/api/v1/jobs/{jobId}", new DocumentUploadResponse(
                            documentId, docVerId, jobId, "QUEUED", sha256, false, null, sanitizedCount));
                    }
                    catch
                    {
                        await storage.DeleteIfExistsAsync(blobKey, ct);
                        await conn.ExecuteAsync(
                            "UPDATE upload_blobs SET status = 'DELETED', updated_at = now() WHERE blob_key = @blobKey",
                            new { blobKey });
                        throw;
                    }
                }
                finally
                {
                    await activeStream.DisposeAsync();
                }
            }
            finally
            {
                if (File.Exists(tmpPath)) File.Delete(tmpPath);
                if (File.Exists(cleanTmpPath)) File.Delete(cleanTmpPath);
            }
        }).RequireAuthorization("EngineerOrAbove").RequireRateLimiting("upload").DisableAntiforgery();

        group.MapGet("/documents", async (DbConnectionFactory db, int limit = 25, DateTimeOffset? cursor = null, string? q = null, CancellationToken ct = default) =>
        {
            limit = Math.Clamp(limit, 1, 100);
            var qPattern = string.IsNullOrWhiteSpace(q) ? null : $"%{q.Trim()}%";
            await using var conn = await db.OpenAsync(ct);
            var rows = (await conn.QueryAsync<DocListDbRow>(new CommandDefinition(
                """
                SELECT d.id, d.source_agency, d.external_ref_id, d.title, d.license_tag, d.created_at,
                       (SELECT count(*) FROM document_versions dv WHERE dv.document_id = d.id) AS version_count,
                       lv.id AS latest_version_id, lv.version_no AS latest_version_no, lv.doc_stage AS latest_stage,
                       lv.page_count AS latest_page_count, lv.is_ocr_applied AS latest_ocr_applied, lv.sha256_hex AS latest_sha256_hex,
                       lj.id AS latest_job_id, lj.status AS latest_job_status, lj.error_code AS latest_job_error,
                       lj.error_detail AS latest_job_error_detail, lj.progress_stage AS latest_job_progress_stage,
                       lj.progress_pct AS latest_job_progress_pct,
                       li.id AS incident_id
                FROM documents d
                LEFT JOIN LATERAL (
                    SELECT * FROM document_versions dv WHERE dv.document_id = d.id ORDER BY dv.version_no DESC LIMIT 1
                ) lv ON TRUE
                LEFT JOIN LATERAL (
                    SELECT * FROM ingestion_jobs j WHERE j.document_version_id = lv.id ORDER BY j.created_at DESC LIMIT 1
                ) lj ON TRUE
                LEFT JOIN LATERAL (
                    SELECT i.id FROM incidents i WHERE i.primary_doc_ver_id = lv.id ORDER BY i.created_at DESC LIMIT 1
                ) li ON TRUE
                WHERE d.deleted_at IS NULL
                  AND (CAST(@qPattern AS text) IS NULL OR d.title ILIKE CAST(@qPattern AS text) OR d.external_ref_id ILIKE CAST(@qPattern AS text))
                  AND (CAST(@cursor AS timestamptz) IS NULL OR d.created_at < CAST(@cursor AS timestamptz))
                ORDER BY d.created_at DESC
                LIMIT @fetchLimit
                """,
                new { qPattern, cursor, fetchLimit = limit + 1 }, cancellationToken: ct))).ToList();
            var hasMore = rows.Count > limit;
            if (hasMore) rows.RemoveAt(rows.Count - 1);
            DateTimeOffset? nextCursor = hasMore ? EndpointHelpers.ToDateTimeOffset(rows[^1].created_at) : null;

            var items = rows.Select(r => new DocumentSummaryDto(
                r.id, r.source_agency, r.external_ref_id, r.title, r.license_tag,
                EndpointHelpers.ToDateTimeOffset(r.created_at), r.version_count,
                r.latest_version_id, r.latest_version_no, r.latest_stage, r.latest_page_count,
                r.latest_ocr_applied, r.latest_sha256_hex?.Trim(), r.latest_job_id, r.latest_job_status,
                r.latest_job_error, r.latest_job_error_detail, r.latest_job_progress_stage, r.latest_job_progress_pct,
                r.incident_id)).ToList();

            return Results.Ok(new { items, nextCursor });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapGet("/documents/{id:guid}", async (Guid id, DbConnectionFactory db, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var doc = await conn.QuerySingleOrDefaultAsync<DocDetailDbRow>(
                "SELECT id, source_agency, external_ref_id, title, canonical_url, license_tag, created_by, created_at FROM documents WHERE id = @id AND deleted_at IS NULL",
                new { id });
            if (doc is null)
                return EndpointHelpers.Problem(404, "not-found", "Document not found", $"Document '{id}' was not found.", ctx);

            var versions = (await conn.QueryAsync<DocVersionDbRow>(
                """
                SELECT id, version_no, doc_stage, published_date, sha256_hex, original_filename, byte_size,
                       page_count, is_ocr_applied, supersedes_id, created_at
                FROM document_versions WHERE document_id = @id ORDER BY version_no DESC
                """,
                new { id }))
                .Select(v => new DocumentVersionDto(
                    v.id, v.version_no, v.doc_stage, v.published_date, v.sha256_hex.Trim(),
                    v.original_filename, v.byte_size, v.page_count, v.is_ocr_applied, v.supersedes_id,
                    EndpointHelpers.ToDateTimeOffset(v.created_at)))
                .ToList();

            var docDto = new DocumentDetailDto(
                doc.id, doc.source_agency, doc.external_ref_id, doc.title, doc.canonical_url,
                doc.license_tag, doc.created_by, EndpointHelpers.ToDateTimeOffset(doc.created_at));
            return Results.Ok(new { document = docDto, versions });
        }).RequireAuthorization("ViewerOrAbove");

        group.MapPatch("/documents/{id:guid}", async (
            Guid id, UpdateDocumentMetadataRequest req, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            string? nextAgency = null;
            if (req.SourceAgency is not null)
            {
                nextAgency = req.SourceAgency.Trim().ToUpperInvariant();
                if (!ValidAgencies.Contains(nextAgency))
                    return EndpointHelpers.Problem(400, "invalid-agency", "Invalid sourceAgency", $"Unsupported agency '{nextAgency}'.", ctx);
            }
            if (req.Title is not null && (req.Title.Trim().Length < 2 || req.Title.Trim().Length > 300))
                return EndpointHelpers.Problem(400, "invalid-title", "Invalid title", "Title must be between 2 and 300 characters.", ctx);

            await using var conn = await db.OpenAsync(ct);
            await using var tx = await conn.BeginTransactionAsync(ct);
            var cur = await conn.QuerySingleOrDefaultAsync<DocDetailDbRow>(
                "SELECT id, source_agency, external_ref_id, title, canonical_url, license_tag, created_by, created_at FROM documents WHERE id = @id AND deleted_at IS NULL FOR UPDATE",
                new { id }, tx);
            if (cur is null)
                return EndpointHelpers.Problem(404, "not-found", "Document not found", $"Document '{id}' not found.", ctx);

            var title = req.Title?.Trim() ?? cur.title;
            var agency = nextAgency ?? cur.source_agency;
            var extRef = req.ExternalRefId is null ? cur.external_ref_id : (string.IsNullOrWhiteSpace(req.ExternalRefId) ? null : req.ExternalRefId.Trim());
            var license = req.LicenseTag is null ? cur.license_tag : req.LicenseTag.Trim();

            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE documents
                SET title = @title, source_agency = @agency, external_ref_id = @extRef, license_tag = @license
                WHERE id = @id
                """,
                new { id, title, agency, extRef, license }, tx, cancellationToken: ct));

            await conn.ExecuteAsync(new CommandDefinition(
                """
                UPDATE incidents i
                SET title = COALESCE(@reqTitle, i.title),
                    incident_date = COALESCE(@incDate, i.incident_date),
                    industry_naics = COALESCE(@naics, i.industry_naics),
                    facility_type = COALESCE(@fac, i.facility_type),
                    updated_at = now()
                FROM document_versions dv
                WHERE dv.document_id = @id AND i.primary_doc_ver_id = dv.id
                """,
                new
                {
                    id,
                    reqTitle = req.Title?.Trim(),
                    incDate = req.IncidentDate?.ToDateTime(TimeOnly.MinValue),
                    naics = string.IsNullOrWhiteSpace(req.IndustryNaics) ? null : req.IndustryNaics.Trim(),
                    fac = string.IsNullOrWhiteSpace(req.FacilityType) ? null : req.FacilityType.Trim()
                }, tx, cancellationToken: ct));

            await audit.AppendAsync(conn, tx, EndpointHelpers.GetUserId(user), EndpointHelpers.GetUserRole(user),
                "DOCUMENT_METADATA_UPDATED", "DOCUMENT", id.ToString(),
                new { cur.title, cur.source_agency, cur.license_tag },
                new { title, agency, extRef, license, req.IncidentDate, req.IndustryNaics, req.FacilityType },
                EndpointHelpers.CurrentTraceId(), audit.HashIp(ctx.Connection.RemoteIpAddress?.ToString()));
            await tx.CommitAsync(ct);

            return Results.Ok(new { id, title, sourceAgency = agency, externalRefId = extRef, licenseTag = license });
        }).RequireAuthorization("EngineerOrAbove");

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
                INSERT INTO ingestion_jobs (document_version_id, idempotency_key, status, progress_stage, progress_pct, trace_id)
                VALUES (@versionId, @idemKey, 'QUEUED', 'QUEUED', 0, @traceId)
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
            var job = await conn.QuerySingleOrDefaultAsync<JobDbRow>(
                """
                SELECT j.id, j.document_version_id, j.status, j.attempt_count, j.max_attempts, j.worker_id,
                       j.lease_expires_at, j.next_run_at, j.heartbeat_at, j.progress_stage, j.progress_pct,
                       j.error_code, j.error_detail, j.trace_id, j.created_at, j.updated_at,
                       (SELECT i.id FROM incidents i WHERE i.primary_doc_ver_id = j.document_version_id ORDER BY i.created_at DESC LIMIT 1) AS incident_id
                FROM ingestion_jobs j
                WHERE j.id = @jobId
                """,
                new { jobId });
            if (job is null)
                return EndpointHelpers.Problem(404, "not-found", "Job not found", $"Job '{jobId}' was not found.", ctx);

            return Results.Ok(new JobStatusDto(
                job.id, job.document_version_id, job.status, job.attempt_count, job.max_attempts,
                job.worker_id, EndpointHelpers.ToNullableDateTimeOffset(job.lease_expires_at),
                EndpointHelpers.ToNullableDateTimeOffset(job.next_run_at),
                EndpointHelpers.ToNullableDateTimeOffset(job.heartbeat_at),
                job.progress_stage, job.progress_pct, job.error_code, job.error_detail, job.trace_id,
                EndpointHelpers.ToDateTimeOffset(job.created_at), EndpointHelpers.ToDateTimeOffset(job.updated_at),
                job.incident_id));
        }).RequireAuthorization("EngineerOrAbove");

        group.MapPost("/jobs/{jobId:guid}/retry", async (Guid jobId, DbConnectionFactory db, AuditService audit, ClaimsPrincipal user, HttpContext ctx, CancellationToken ct) =>
        {
            await using var conn = await db.OpenAsync(ct);
            var updated = await conn.ExecuteAsync(
                """
                UPDATE ingestion_jobs
                SET status = 'QUEUED', attempt_count = 0, worker_id = NULL, lease_expires_at = NULL,
                    next_run_at = now(), progress_stage = 'QUEUED', progress_pct = 0,
                    error_code = NULL, error_detail = NULL, updated_at = now()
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

    private sealed record DocListDbRow(
        Guid id, string source_agency, string? external_ref_id, string title, string license_tag, DateTime created_at,
        long version_count, Guid? latest_version_id, int? latest_version_no, string? latest_stage,
        int? latest_page_count, bool? latest_ocr_applied, string? latest_sha256_hex,
        Guid? latest_job_id, string? latest_job_status, string? latest_job_error, string? latest_job_error_detail,
        string? latest_job_progress_stage, int? latest_job_progress_pct, Guid? incident_id);

    private sealed record DocDetailDbRow(
        Guid id, string source_agency, string? external_ref_id, string title, string? canonical_url,
        string license_tag, Guid created_by, DateTime created_at);

    private sealed record DocVersionDbRow(
        Guid id, int version_no, string doc_stage, DateTime? published_date, string sha256_hex,
        string original_filename, long byte_size, int page_count, bool is_ocr_applied, Guid? supersedes_id, DateTime created_at);

    private sealed record JobDbRow(
        Guid id, Guid document_version_id, string status, int attempt_count, int max_attempts, string? worker_id,
        DateTime? lease_expires_at, DateTime? next_run_at, DateTime? heartbeat_at, string? progress_stage, int progress_pct,
        string? error_code, string? error_detail, string? trace_id, DateTime created_at, DateTime updated_at, Guid? incident_id);
}
