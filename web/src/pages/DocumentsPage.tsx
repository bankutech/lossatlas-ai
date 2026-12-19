import { useEffect, useState } from 'react';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { DocumentRow, Role } from '../types';

export function DocumentsPage({ role }: { role: Role }) {
  const [docs, setDocs] = useState<DocumentRow[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [agency, setAgency] = useState('SYNTHETIC_DEMO');
  const [docStage, setDocStage] = useState('FINAL');
  const [licenseTag, setLicenseTag] = useState('US-PUBLIC-DOMAIN');
  const [supersedesDocId, setSupersedesDocId] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const canUpload = role === 'ENGINEER' || role === 'REVIEWER' || role === 'ADMIN';
  const canDelete = role === 'ADMIN';

  async function refresh(signal?: AbortSignal) {
    const res = await api.listDocuments(signal);
    setDocs(res.items);
  }

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal).catch((e) => {
      if (!isAbortError(e)) setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load documents.' });
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!activeJobId) return;
    const controller = new AbortController();
    const timer = window.setInterval(async () => {
      try {
        const job = await api.getJob(activeJobId, controller.signal);
        if (job.status === 'SUCCEEDED') {
          setNotice({ kind: 'ok', text: `Ingestion job ${job.id.slice(0, 8)} succeeded. Claims queued for human review.` });
          setActiveJobId(null);
          refresh();
        } else if (job.status === 'FAILED_PERMANENT') {
          setNotice({ kind: 'error', text: `Ingestion failed permanently (${job.error_code}): ${job.error_detail}` });
          setActiveJobId(null);
          refresh();
        }
      } catch (e) {
        if (!isAbortError(e)) setActiveJobId(null);
      }
    }, 2500);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeJobId]);

  async function handleUpload(e: React.FormEvent) {
    e.preventDefault();
    if (!file) {
      setNotice({ kind: 'error', text: 'Select a .pdf file first.' });
      return;
    }
    setUploading(true);
    setNotice(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('title', title || file.name.replace(/\.pdf$/i, ''));
      fd.append('sourceAgency', agency);
      fd.append('docStage', docStage);
      fd.append('licenseTag', licenseTag);
      if (supersedesDocId) fd.append('documentId', supersedesDocId);

      const res = await api.uploadDocument(fd, crypto.randomUUID());
      setNotice({
        kind: 'ok',
        text: `Queued ingestion job ${res.jobId.slice(0, 8)} (SHA-256: ${res.sha256Hex.slice(0, 12)}…).`,
      });
      setActiveJobId(res.jobId);
      setFile(null);
      setTitle('');
      setSupersedesDocId('');
      refresh();
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 409) {
        setNotice({
          kind: 'warn',
          text: `Duplicate PDF rejected (409): identical SHA-256 already exists (Document ID: ${String(err.raw?.existingDocumentId ?? '')}).`,
        });
      } else {
        setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Upload failed.' });
      }
    } finally {
      setUploading(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Source Documents &amp; Ingestion Queue</h1>
          <p>Content-addressed (SHA-256) PDF ingestion with magic-byte validation, idempotency, and durable async processing.</p>
        </div>
        <button className="btn" onClick={() => refresh()}>Refresh</button>
      </div>

      {notice && (
        <div className={`alert ${notice.kind === 'error' ? 'alert-error' : notice.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`}>
          {notice.text}
        </div>
      )}

      {canUpload && (
        <div className="card">
          <h2>Upload Incident Investigation PDF</h2>
          <form onSubmit={handleUpload}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="pdfFile">PDF File (max 50 MB, %PDF- validated)</label>
                <input id="pdfFile" type="file" accept=".pdf,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} required />
              </div>
              <div className="field">
                <label htmlFor="docTitle">Title</label>
                <input id="docTitle" type="text" placeholder="e.g., Synthetic Tank Overpressure Report" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="agency">Source Agency</label>
                <select id="agency" value={agency} onChange={(e) => setAgency(e.target.value)}>
                  <option value="SYNTHETIC_DEMO">SYNTHETIC_DEMO</option>
                  <option value="CSB">CSB (Public Domain)</option>
                  <option value="NTSB">NTSB (Public Domain)</option>
                  <option value="OSHA">OSHA (Public Domain)</option>
                  <option value="PHMSA">PHMSA (Public Domain)</option>
                  <option value="OTHER">OTHER</option>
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
                    <option key={d.id} value={d.id}>{d.title} (v{d.latest_version_no ?? 1})</option>
                  ))}
                </select>
              </div>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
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

      <div className="card">
        <h2>Indexed Documents</h2>
        {docs.length === 0 ? (
          <div className="empty">No documents uploaded yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Agency</th>
                  <th>Stage / Version</th>
                  <th>License</th>
                  <th>Pages</th>
                  <th>Job Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id}>
                    <td><strong>{d.title}</strong></td>
                    <td>{d.source_agency}</td>
                    <td className="mono">{d.latest_stage || '—'} v{d.latest_version_no ?? 1}</td>
                    <td className="mono" style={{ fontSize: '0.75rem' }}>{d.license_tag}</td>
                    <td>{d.latest_page_count ?? '—'}</td>
                    <td>{d.latest_job_status ? <StatusBadge status={d.latest_job_status} /> : '—'}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        {canUpload && d.latest_job_id && (d.latest_job_status === 'FAILED_PERMANENT' || d.latest_job_status === 'FAILED_RETRYABLE') && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => api.retryJob(d.latest_job_id!).then((r) => { setActiveJobId(r.jobId); refresh(); })}
                          >
                            Retry
                          </button>
                        )}
                        {canUpload && d.latest_version_id && d.latest_job_status !== 'QUEUED' && d.latest_job_status !== 'RUNNING' && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              api.reprocessVersion(d.id, d.latest_version_id!)
                                .then((r) => {
                                  setActiveJobId(r.jobId);
                                  setNotice({ kind: 'ok', text: `Queued reprocess job ${r.jobId.slice(0, 8)}.` });
                                  refresh();
                                })
                                .catch((e) => setNotice({ kind: 'error', text: e instanceof Error ? e.message : 'Reprocess failed.' }))
                            }
                          >
                            Reprocess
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
                                    setNotice({ kind: 'ok', text: `Soft-deleted '${d.title}' cleanly (removed from active insights & search).` });
                                    refresh();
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
