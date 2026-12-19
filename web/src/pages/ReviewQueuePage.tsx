import { useEffect, useState } from 'react';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { ClaimItem, Role } from '../types';

export function ReviewQueuePage({ role }: { role: Role }) {
  const [items, setItems] = useState<ClaimItem[]>([]);
  const [filter, setFilter] = useState('ALL_OPEN');
  const [rationales, setRationales] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{ subject: string; predicate: string; object: string }>({ subject: '', predicate: '', object: '' });
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const [loading, setLoading] = useState(true);

  const authorized = role === 'REVIEWER' || role === 'ADMIN';

  async function refresh(signal?: AbortSignal) {
    if (!authorized) return;
    setLoading(true);
    try {
      const res = await api.getReviewQueue(filter, signal);
      setItems(res.items);
    } catch (e) {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Unable to load review queue.' });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    return () => controller.abort();
  }, [filter, authorized]);

  if (!authorized) {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>Reviewer or Admin role required.</strong> Your role (<code>{role}</code>) is read-only for claim verification decisions (enforced server-side).
      </div>
    );
  }

  async function decide(claim: ClaimItem, decision: 'APPROVE' | 'REJECT' | 'EDIT_AND_APPROVE' | 'MARK_NEEDS_DISCUSSION') {
    const rationale = (rationales[claim.id] || '').trim();
    if (rationale.length < 5) {
      setMsg({ kind: 'error', text: 'Enter a rationale (at least 5 characters) before recording a decision.' });
      return;
    }
    try {
      const payload =
        decision === 'EDIT_AND_APPROVE'
          ? {
              decision,
              rationale,
              editedSubjectLabel: editDraft.subject.trim() || claim.subject_label,
              editedPredicate: editDraft.predicate.trim() || claim.predicate,
              editedObjectLabel: editDraft.object.trim() || claim.object_label,
            }
          : { decision, rationale };
      await api.decideClaim(claim.id, claim.row_version, payload);
      setEditingId(null);
      setMsg({ kind: 'ok', text: `Recorded ${decision} for claim ${claim.id.slice(0, 8)} (appended to immutable audit log).` });
      refresh();
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 412) {
        setMsg({ kind: 'warn', text: 'Concurrent edit conflict (412 Precondition Failed): refreshing queue.' });
        refresh();
      } else {
        setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Decision failed.' });
      }
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Human-in-the-Loop Verification Queue</h1>
          <p>Conformal-deferred (<code>NEEDS_REVIEW</code>) claims are prioritized first. Every decision requires rationale and uses <code>If-Match</code> concurrency.</p>
        </div>
        <select
          aria-label="Filter review queue by verification status"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
        >
          <option value="ALL_OPEN">All Open (Needs Review + AI-Proposed)</option>
          <option value="NEEDS_REVIEW">NEEDS_REVIEW only</option>
          <option value="AI_PROPOSED_HIGH">AI_PROPOSED_HIGH only</option>
        </select>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert ${msg.kind === 'error' ? 'alert-error' : msg.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      {loading ? (
        <div className="empty" role="status">Loading review queue…</div>
      ) : items.length === 0 ? (
        <div className="empty">Queue is clear — no unverified claims match this filter.</div>
      ) : (
        items.map((c) => (
          <div className="card" key={c.id}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <div style={{ fontSize: '0.76rem', color: 'var(--subtle)' }}>
                  {c.source_agency} · {c.incident_title} · p.{c.citation?.page_no ?? '?'} · <span className="mono">v{c.row_version}</span>
                </div>
                <div style={{ fontWeight: 700, marginTop: 3 }}>
                  {c.subject_label} <span style={{ color: 'var(--primary)' }}>[{c.predicate}]</span> {c.object_label}
                </div>
              </div>
              <StatusBadge status={c.verification_status} />
            </div>

            <div className="meta-row mono">
              <span>band={c.conformal_band}</span>
              <span>span={(c.span_match_score * 100).toFixed(0)}%</span>
              <span>entail={c.nli_entail_prob?.toFixed(2) ?? '—'}</span>
              <span>contra={c.nli_contra_prob?.toFixed(2) ?? '—'}</span>
              <span>nonconformity={c.nonconformity_score?.toFixed(3) ?? '—'}</span>
            </div>

            {c.citation?.quote_verbatim && <div className="quote">{c.citation.quote_verbatim}</div>}

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10, alignItems: 'center' }}>
              <input
                aria-label={`Verification rationale for ${c.subject_label} ${c.predicate} ${c.object_label}`}
                style={{ flex: '1 1 280px', padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                placeholder="Mandatory rationale (e.g., Confirmed verbatim causal link on p.2)…"
                value={rationales[c.id] || ''}
                onChange={(e) => setRationales((prev) => ({ ...prev, [c.id]: e.target.value }))}
              />
              <button type="button" className="btn btn-sm btn-success" onClick={() => decide(c, 'APPROVE')}>Approve → Verified</button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setEditingId(editingId === c.id ? null : c.id);
                  setEditDraft({ subject: c.subject_label, predicate: c.predicate, object: c.object_label });
                }}
              >
                {editingId === c.id ? 'Cancel Edit' : 'Edit & Approve'}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => decide(c, 'MARK_NEEDS_DISCUSSION')}>Discuss</button>
              <button type="button" className="btn btn-sm btn-danger" onClick={() => decide(c, 'REJECT')}>Reject</button>
            </div>
            {editingId === c.id && (
              <div className="form-grid" style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                <div className="field">
                  <label htmlFor={`sub-${c.id}`}>Subject Label</label>
                  <input id={`sub-${c.id}`} value={editDraft.subject} onChange={(e) => setEditDraft((d) => ({ ...d, subject: e.target.value }))} />
                </div>
                <div className="field">
                  <label htmlFor={`pred-${c.id}`}>Predicate</label>
                  <input id={`pred-${c.id}`} value={editDraft.predicate} onChange={(e) => setEditDraft((d) => ({ ...d, predicate: e.target.value }))} />
                </div>
                <div className="field">
                  <label htmlFor={`obj-${c.id}`}>Object Label</label>
                  <input id={`obj-${c.id}`} value={editDraft.object} onChange={(e) => setEditDraft((d) => ({ ...d, object: e.target.value }))} />
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end', marginBottom: 12 }}>
                  <button type="button" className="btn btn-sm btn-success" onClick={() => decide(c, 'EDIT_AND_APPROVE')}>
                    Save Edit &amp; Verify
                  </button>
                </div>
              </div>
            )}
          </div>
        ))
      )}
    </div>
  );
}
