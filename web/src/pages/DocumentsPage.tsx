import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { DocumentRow, Role } from '../types';

const DEFAULT_AGENCIES = ['SYNTHETIC_DEMO', 'CSB', 'NTSB', 'OSHA', 'PHMSA', 'EPA_RMP', 'ARIA', 'OTHER'];
const MAX_UPLOAD_BYTES = 52_428_800;

function explainJobError(code?: string | null, detail?: string | null): string {
  if (!code) return detail || 'Unknown error';
  const guidance: Record<string, string> = {
    PDF_SCANNED_OCR_UNAVAILABLE: 'This PDF appears to be scanned images without embedded text, and Tesseract OCR is not installed on the worker.',
    PDF_NO_EXTRACTABLE_TEXT: 'No extractable text blocks found. Verify the file is not an empty raster PDF.',
    PDF_ENCRYPTED: 'Password-protected or DRM-encrypted PDFs cannot be processed automatically.',
    PDF_TOO_MANY_PAGES: 'Document exceeds the configured maximum page limit.',
    BLOB_NOT_FOUND: 'PDF binary missing from storage. Re-upload the document.',
  };
  return guidance[code] ? `${code}: ${guidance[code]}` : `${code}: ${detail || ''}`;
}

export function DocumentsPage({ role }: { role: Role }) {
  const navigate = useNavigate();
  const { notify, trackJob, refreshBadges } = useAppContext();

  const [docs, setDocs] = useState<DocumentRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [agencies, setAgencies] = useState<string[]>(DEFAULT_AGENCIES);

  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [agency, setAgency] = useState('SYNTHETIC_DEMO');
  const [docStage, setDocStage] = useState('FINAL');
  const [licenseTag, setLicenseTag] = useState('US-PUBLIC-DOMAIN');
  const [supersedesDocId, setSupersedesDocId] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingMetaDoc, setEditingMetaDoc] = useState<DocumentRow | null>(null);
  const [metaTitle, setMetaTitle] = useState('');
  const [metaAgency, setMetaAgency] = useState('OTHER');
  const [metaNaics, setMetaNaics] = useState('');

  const [uploading, setUploading] = useState(false);
  const [busyJobId, setBusyJobId] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [duplicateInfo, setDuplicateInfo] = useState<{ existingDocId: string; text: string } | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);

  const canUpload = role === 'ENGINEER' || role === 'REVIEWER' || role === 'ADMIN';
  const canDelete = role === 'ADMIN';

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const res = await api.listDocuments({ q: searchText.trim() || undefined, limit: 25 }, signal);
    setDocs(res.items);
    setNextCursor(res.nextCursor ?? null);
  }, [searchText]);

  useEffect(() => {
    const controller = new AbortController();
    api.authConfig(controller.signal)
      .then((cfg) => {
        if (cfg.validAgencies?.length) setAgencies(cfg.validAgencies);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      refresh(controller.signal).catch((e) => {
        if (!isAbortError(e)) setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load documents.' });
      });
    }, 150);

    function onJobDone() {
      void refresh();
    }
    window.addEventListener('lossatlas:jobs-updated', onJobDone);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      window.removeEventListener('lossatlas:jobs-updated', onJobDone);
    };
  }, [refresh]);

  async function handleFileSelect(selected: File | null) {
    setDuplicateInfo(null);
    if (!selected) {
      setFile(null);
      return;
    }
    if (selected.size === 0 || selected.size > MAX_UPLOAD_BYTES) {
      setNotice({ kind: 'error', text: `File size (${(selected.size / (1024 * 1024)).toFixed(1)} MB) must be between 1 byte and 50 MB.` });
      setFile(null);
      return;
    }
    const header = await selected.slice(0, 5).text();
    if (!header.startsWith('%PDF-')) {
      setNotice({ kind: 'error', text: 'Invalid file format: selected file does not start with a %PDF- magic header.' });
      setFile(null);
      return;
    }
    setNotice(null);
    setFile(selected);
  }

  async function handleUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!file) {
      setNotice({ kind: 'error', text: 'Select a valid .pdf file first.' });
      return;
    }
    setUploading(true);
    setNotice(null);
    setDuplicateInfo(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('title', title || file.name.replace(/\.pdf$/i, ''));
      fd.append('sourceAgency', agency);
      fd.append('docStage', docStage);
      fd.append('licenseTag', licenseTag);
      if (supersedesDocId) fd.append('documentId', supersedesDocId);

      const res = await api.uploadDocument(fd, crypto.randomUUID());
      const docLabel = title || file.name.replace(/\.pdf$/i, '');
      const text = `Queued job ${res.jobId.slice(0, 8)} (SHA-256: ${res.sha256Hex.slice(0, 12)}…)${res.sanitizedActionsCount ? ` · scrubbed ${res.sanitizedActionsCount} active PDF action(s)` : ''}.`;
      setNotice({ kind: 'ok', text });
      notify('ok', text);
      trackJob(res.jobId, docLabel);
      setFile(null);
      setTitle('');
      setSupersedesDocId('');
      refreshBadges();
      await refresh();
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 409) {
        const existingId = String(err.raw?.existingDocumentId ?? '');
        const text = `Duplicate PDF rejected (409): identical SHA-256 already exists (Document ${existingId.slice(0, 8)}).`;
        setDuplicateInfo({ existingDocId: existingId, text });
        setNotice({ kind: 'warn', text });
      } else {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Upload failed.' });
      }
    } finally {
      setUploading(false);
    }
  }

  async function handleRetry(doc: DocumentRow) {
    if (!doc.latestJobId) return;
    setBusyJobId(doc.latestJobId);
    setNotice(null);
    try {
      const r = await api.retryJob(doc.latestJobId);
      trackJob(r.jobId, doc.title);
      notify('info', `Re-queued job ${r.jobId.slice(0, 8)} for "${doc.title}".`);
      refreshBadges();
      await refresh();
    } catch (err) {
      const text = err instanceof Error ? err.message : 'Retry request rejected.';
      setNotice({ kind: 'error', text });
      notify('error', text);
    } finally {
      setBusyJobId(null);
    }
  }

  async function handleReprocess(doc: DocumentRow) {
    if (!doc.latestVersionId) return;
    setBusyJobId(doc.latestVersionId);
    setNotice(null);
    try {
      const r = await api.reprocessVersion(doc.id, doc.latestVersionId);
      trackJob(r.jobId, doc.title);
      notify('info', `Queued reprocess job ${r.jobId.slice(0, 8)} for "${doc.title}".`);
      await refresh();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Reprocess failed.' });
    } finally {
      setBusyJobId(null);
    }
  }

  async function handleMetadataSave(e: React.FormEvent) {
    e.preventDefault();
    if (!editingMetaDoc) return;
    try {
      await api.updateDocumentMetadata(editingMetaDoc.id, {
        title: metaTitle.trim(),
        sourceAgency: metaAgency,
        industryNaics: metaNaics.trim() || undefined,
      });
      notify('ok', `Updated metadata for "${metaTitle.trim()}".`);
      setEditingMetaDoc(null);
      await refresh();
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Metadata update failed.' });
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await api.listDocuments({ q: searchText.trim() || undefined, cursor: nextCursor, limit: 25 });
      setDocs((prev) => [...prev, ...res.items]);
      setNextCursor(res.nextCursor ?? null);
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Unable to load more documents.' });
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Source Documents &amp; Ingestion Queue</h1>
          <p>Content-addressed (SHA-256) PDF ingestion with active-content sanitization, magic-byte validation, and live worker progress.</p>
        </div>
        <div className="page-actions">
          <input
            aria-label="Search uploaded documents"
            type="search"
            placeholder="Filter documents…"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
          />
          <button type="button" className="btn" onClick={() => refresh()}>Refresh</button>
        </div>
      </div>

      {notice && (
        <div className={`alert ${notice.kind === 'error' ? 'alert-error' : notice.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          <span>{notice.text}</span>
          {duplicateInfo?.existingDocId && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const match = docs.find((d) => d.id === duplicateInfo.existingDocId);
                if (match?.incidentId) navigate(`/incidents/${match.incidentId}`);
                else setSearchText(duplicateInfo.existingDocId.slice(0, 8));
              }}
            >
              Inspect Existing
            </button>
          )}
        </div>
      )}

      {canUpload && (
        <div className="card">
          <h2>Upload Incident Investigation PDF</h2>
          <form onSubmit={handleUpload}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="pdfFile">PDF File (max 50 MB, %PDF- validated)</label>
                <input
                  id="pdfFile"
                  type="file"
                  accept=".pdf,application/pdf"
                  onChange={(e) => { void handleFileSelect(e.target.files?.[0] ?? null); }}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="docTitle">Title</label>
                <input id="docTitle" type="text" placeholder="e.g., Synthetic Tank Overpressure Report" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="agency">Source Agency</label>
                <select id="agency" value={agency} onChange={(e) => setAgency(e.target.value)}>
                  {agencies.map((ag) => (
                    <option key={ag} value={ag}>{ag}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="stage">Report Stage</label>
                <select id="stage" value={docStage} onChange={(e) => setDocStage(e.target.value)}>
                  <option value="FINAL">FINAL</option>
                  <option value="PRELIMINARY">PRELIMINARY</option>
                  <option value="UPDATE">UPDATE</option>
                  <option value="BULLETIN">BULLETIN</option>
                  <option value="CASE_STUDY">CASE_STUDY</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="license">License Tag</label>
                <input id="license" type="text" value={licenseTag} onChange={(e) => setLicenseTag(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="supersedes">Supersedes Existing Document (optional v2+)</label>
                <select id="supersedes" value={supersedesDocId} onChange={(e) => setSupersedesDocId(e.target.value)}>
                  <option value="">— New standalone incident report —</option>
                  {docs.map((d) => (
                    <option key={d.id} value={d.id}>{d.title} (v{d.latestVersionNo ?? 1})</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="page-actions">
              <button className="btn btn-primary" type="submit" disabled={uploading}>
                {uploading ? 'Validating & Uploading…' : 'Upload & Queue Extraction'}
              </button>
              <span style={{ fontSize: '0.78rem', color: 'var(--subtle)' }}>
                Do NOT upload copyrighted FM Data Sheets or confidential client reports.
              </span>
            </div>
          </form>
        </div>
      )}

      {editingMetaDoc && (
        <div className="card">
          <h2>Edit Document Metadata — {editingMetaDoc.title}</h2>
          <form onSubmit={handleMetadataSave}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="metaTitle">Corrected Title</label>
                <input id="metaTitle" type="text" required value={metaTitle} onChange={(e) => setMetaTitle(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="metaAgency">Source Agency</label>
                <select id="metaAgency" value={metaAgency} onChange={(e) => setMetaAgency(e.target.value)}>
                  {agencies.map((ag) => (
                    <option key={ag} value={ag}>{ag}</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="metaNaics">Industry NAICS (optional)</label>
                <input id="metaNaics" type="text" placeholder="e.g., 325199" value={metaNaics} onChange={(e) => setMetaNaics(e.target.value)} />
              </div>
            </div>
            <div className="page-actions">
              <button type="submit" className="btn btn-primary btn-sm">Save Metadata</button>
              <button type="button" className="btn btn-sm" onClick={() => setEditingMetaDoc(null)}>Cancel</button>
            </div>
          </form>
        </div>
      )}

      <div className="card">
        <h2>Indexed Documents ({docs.length})</h2>
        {docs.length === 0 ? (
          <div className="empty">No documents uploaded yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="responsive-table">
              <thead>
                <tr>
                  <th>Title &amp; Digest</th>
                  <th>Agency</th>
                  <th>Stage / Ver</th>
                  <th>Pages</th>
                  <th>Job Status &amp; Stage</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => {
                  const pct = d.latestJobProgressPct ?? 0;
                  const activeJob = d.latestJobStatus === 'QUEUED' || d.latestJobStatus === 'RUNNING';
                  const failedJob = d.latestJobStatus === 'FAILED_PERMANENT' || d.latestJobStatus === 'FAILED_RETRYABLE';
                  return (
                    <tr key={d.id}>
                      <td data-label="Title">
                        <strong>{d.title}</strong>
                        <div className="meta-row" style={{ marginTop: 4 }}>
                          <span className="mono">{d.licenseTag}</span>
                          {d.latestSha256Hex && (
                            <span className="hash-pill" title={d.latestSha256Hex}>
                              {d.latestSha256Hex.slice(0, 8)}…{d.latestSha256Hex.slice(-4)}
                              <button
                                type="button"
                                className="btn-ghost"
                                style={{ border: 'none', cursor: 'pointer', fontSize: '0.68rem', padding: 0 }}
                                aria-label="Copy SHA-256 hash"
                                onClick={() => {
                                  void navigator.clipboard.writeText(d.latestSha256Hex!);
                                  notify('info', 'Copied SHA-256 digest.');
                                }}
                              >
                                Copy
                              </button>
                            </span>
                          )}
                        </div>
                      </td>
                      <td data-label="Agency">{d.sourceAgency}</td>
                      <td data-label="Stage" className="mono">{d.latestStage || '—'} v{d.latestVersionNo ?? 1}</td>
                      <td data-label="Pages">{d.latestPageCount ?? '—'}{d.latestOcrApplied ? ' (OCR)' : ''}</td>
                      <td data-label="Status">
                        {d.latestJobStatus ? <StatusBadge status={d.latestJobStatus} /> : '—'}
                        {activeJob && (
                          <div style={{ minWidth: 130, marginTop: 4 }}>
                            <div className="mono" style={{ fontSize: '0.7rem', color: 'var(--subtle)' }}>
                              {d.latestJobProgressStage || d.latestJobStatus} ({pct}%)
                            </div>
                            <div className="progress-track">
                              <div className="progress-fill" style={{ width: `${Math.max(8, pct)}%` }} />
                            </div>
                          </div>
                        )}
                        {failedJob && d.latestJobError && (
                          <div style={{ fontSize: '0.74rem', color: 'var(--danger)', marginTop: 4 }}>
                            {explainJobError(d.latestJobError, d.latestJobErrorDetail)}
                          </div>
                        )}
                      </td>
                      <td data-label="Actions">
                        <div className="page-actions">
                          {d.incidentId && (
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() => navigate(`/incidents/${d.incidentId}`)}
                            >
                              View Incident
                            </button>
                          )}
                          {canUpload && d.latestJobId && failedJob && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyJobId === d.latestJobId}
                              onClick={() => handleRetry(d)}
                            >
                              {busyJobId === d.latestJobId ? 'Retrying…' : 'Retry'}
                            </button>
                          )}
                          {canUpload && d.latestVersionId && !activeJob && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyJobId === d.latestVersionId}
                              onClick={() => handleReprocess(d)}
                            >
                              Reprocess
                            </button>
                          )}
                          {canUpload && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => {
                                setEditingMetaDoc(d);
                                setMetaTitle(d.title);
                                setMetaAgency(d.sourceAgency);
                                setMetaNaics('');
                              }}
                            >
                              Edit Metadata
                            </button>
                          )}
                          {canDelete && confirmDeleteId !== d.id && (
                            <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirmDeleteId(d.id)}>
                              Delete
                            </button>
                          )}
                          {canDelete && confirmDeleteId === d.id && (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger"
                                onClick={() =>
                                  api.deleteDocument(d.id)
                                    .then(() => {
                                      setConfirmDeleteId(null);
                                      notify('ok', `Soft-deleted '${d.title}' cleanly.`);
                                      refreshBadges();
                                      void refresh();
                                    })
                                    .catch((e) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Delete failed.' }))
                                }
                              >
                                Confirm Delete
                              </button>
                              <button type="button" className="btn btn-sm" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button type="button" className="btn" disabled={loadingMore} onClick={loadMore}>
              {loadingMore ? 'Loading more…' : 'Load More Documents'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
