import { useEffect, useState } from 'react';
import { api, downloadAuthorizedBlob, isAbortError } from '../api/client';
import { useAppContext } from '../context/AppContext';
import type { AuditRow, Role } from '../types';

export function AuditPage({ role }: { role: Role }) {
  const { notify } = useAppContext();

  const [rows, setRows] = useState<AuditRow[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [actionsMeta, setActionsMeta] = useState<string[]>([]);
  const [entitiesMeta, setEntitiesMeta] = useState<string[]>([]);
  const [loading, setLoading] = useState(role === 'ADMIN');
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (role !== 'ADMIN') return;
    const controller = new AbortController();
    api.getAuditMeta(controller.signal)
      .then((m) => {
        setActionsMeta(m.actions);
        setEntitiesMeta(m.entityTypes);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [role]);

  useEffect(() => {
    if (role !== 'ADMIN') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      api.listAudit(
        { action: actionFilter || undefined, entityType: entityFilter || undefined, limit: 50 },
        controller.signal,
      )
        .then((r) => {
          setRows(r.items);
          setNextCursor(r.nextCursor ?? null);
        })
        .catch((e) => {
          if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Unable to fetch audit log.');
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 150);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [role, actionFilter, entityFilter]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await api.listAudit({
        action: actionFilter || undefined,
        entityType: entityFilter || undefined,
        beforeId: nextCursor,
        limit: 50,
      });
      setRows((prev) => [...prev, ...r.items]);
      setNextCursor(r.nextCursor ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load older audit entries.');
    } finally {
      setLoadingMore(false);
    }
  }

  async function handleExport(format: 'csv' | 'jsonl') {
    setExporting(true);
    try {
      const qs = new URLSearchParams({ format });
      if (actionFilter) qs.set('action', actionFilter);
      if (entityFilter) qs.set('entityType', entityFilter);
      await downloadAuthorizedBlob(`/audit/export?${qs.toString()}`, `lossatlas-audit.${format}`);
      notify('ok', `Exported audit trail as ${format.toUpperCase()}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Export failed.');
    } finally {
      setExporting(false);
    }
  }

  if (role !== 'ADMIN') {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>Admin role required.</strong> Immutable audit logs are restricted to administrators (enforced server-side).
      </div>
    );
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Immutable Audit Log</h1>
          <p>Append-only PostgreSQL trail protected by a trigger blocking <code>UPDATE</code> and <code>DELETE</code> operations.</p>
        </div>
        <div className="page-actions">
          <select
            aria-label="Filter audit by action"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
          >
            <option value="">All Actions</option>
            {actionsMeta.map((act) => (
              <option key={act} value={act}>{act}</option>
            ))}
          </select>
          <select
            aria-label="Filter audit by entity type"
            value={entityFilter}
            onChange={(e) => setEntityFilter(e.target.value)}
            style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
          >
            <option value="">All Entities</option>
            {entitiesMeta.map((ent) => (
              <option key={ent} value={ent}>{ent}</option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" disabled={exporting} onClick={() => handleExport('csv')}>
            Export CSV
          </button>
          <button type="button" className="btn btn-sm" disabled={exporting} onClick={() => handleExport('jsonl')}>
            Export JSONL
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      <div className="card">
        {loading ? (
          <div className="empty" role="status">Loading immutable audit entries…</div>
        ) : rows.length === 0 ? (
          <div className="empty">No audit entries recorded yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="responsive-table">
              <thead>
                <tr>
                  <th>Time (UTC)</th>
                  <th>Actor</th>
                  <th>Action</th>
                  <th>Entity</th>
                  <th>Trace ID</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td data-label="Time" className="mono" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                      {new Date(r.occurredAt).toISOString().replace('T', ' ').slice(0, 19)}
                    </td>
                    <td data-label="Actor" style={{ fontSize: '0.8rem' }}>{r.actorEmail || r.actorRole || 'system'}</td>
                    <td data-label="Action" className="mono" style={{ fontSize: '0.78rem', fontWeight: 700 }}>{r.action}</td>
                    <td data-label="Entity" className="mono" style={{ fontSize: '0.75rem' }}>{r.entityType}:{r.entityId.slice(0, 8)}</td>
                    <td data-label="Trace" className="mono" style={{ fontSize: '0.72rem', color: 'var(--subtle)' }}>{r.traceId?.slice(0, 12) || '—'}</td>
                    <td data-label="Details" className="mono" style={{ fontSize: '0.72rem', maxWidth: 340 }}>
                      {r.afterJson || '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {nextCursor && (
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button type="button" className="btn" disabled={loadingMore} onClick={loadMore}>
              {loadingMore ? 'Loading…' : 'Load Older Entries'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
