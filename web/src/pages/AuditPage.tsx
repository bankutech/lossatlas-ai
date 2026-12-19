import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import type { AuditRow, Role } from '../types';

export function AuditPage({ role }: { role: Role }) {
  const [rows, setRows] = useState<AuditRow[]>([]);
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [actionFilter, setActionFilter] = useState('');
  const [entityFilter, setEntityFilter] = useState('');
  const [loading, setLoading] = useState(role === 'ADMIN');
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (role !== 'ADMIN') return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      api.listAudit({ action: actionFilter.trim() || undefined, entityType: entityFilter.trim() || undefined, limit: 50 }, controller.signal)
        .then((r) => {
          setRows(r.items);
          setNextCursor(r.next_cursor ?? null);
        })
        .catch((e) => {
          if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Unable to fetch audit log.');
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 200);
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
        action: actionFilter.trim() || undefined,
        entityType: entityFilter.trim() || undefined,
        beforeId: nextCursor,
        limit: 50,
      });
      setRows((prev) => [...prev, ...r.items]);
      setNextCursor(r.next_cursor ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unable to load older audit entries.');
    } finally {
      setLoadingMore(false);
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
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            aria-label="Filter audit by action"
            type="text"
            placeholder="Action (e.g., CLAIM_APPROVE)"
            value={actionFilter}
            onChange={(e) => setActionFilter(e.target.value)}
            style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
          />
          <input
            aria-label="Filter audit by entity type"
            type="text"
            placeholder="Entity (e.g., USER, CLAIM)"
            value={entityFilter}
            onChange={(e) => setEntityFilter(e.target.value)}
            style={{ padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
          />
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
            <table>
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
                    <td className="mono" style={{ fontSize: '0.75rem', whiteSpace: 'nowrap' }}>
                      {new Date(r.occurred_at).toISOString().replace('T', ' ').slice(0, 19)}
                    </td>
                    <td style={{ fontSize: '0.8rem' }}>{r.actor_email || r.actor_role || 'system'}</td>
                    <td className="mono" style={{ fontSize: '0.78rem', fontWeight: 700 }}>{r.action}</td>
                    <td className="mono" style={{ fontSize: '0.75rem' }}>{r.entity_type}:{r.entity_id.slice(0, 8)}</td>
                    <td className="mono" style={{ fontSize: '0.72rem', color: 'var(--subtle)' }}>{r.trace_id?.slice(0, 12) || '—'}</td>
                    <td className="mono" style={{ fontSize: '0.72rem', maxWidth: 340, wordBreak: 'break-word' }}>
                      {r.after_json || '—'}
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
