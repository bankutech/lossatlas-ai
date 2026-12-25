import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { PdfEvidenceViewer } from '../components/PdfEvidenceViewer';
import { SplitPaneSkeleton } from '../components/Skeleton';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { ClaimItem, Role } from '../types';

const QUICK_RATIONALES = [
  'Confirmed verbatim causal relationship against PDF span.',
  'Verified equipment failure barrier against cited paragraph.',
  'Unclear causal attribution; flagged for engineering discussion.',
];

export function ReviewQueuePage({ role }: { role: Role }) {
  const navigate = useNavigate();
  const { notify, refreshBadges } = useAppContext();

  const [items, setItems] = useState<ClaimItem[]>([]);
  const [filter, setFilter] = useState('ALL_OPEN');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [batchRationale, setBatchRationale] = useState('');
  const [rationales, setRationales] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{ subject: string; predicate: string; object: string }>({
    subject: '',
    predicate: '',
    object: '',
  });
  const [conflictInfo, setConflictInfo] = useState<{
    claimId: string;
    localRationale: string;
    serverClaim: {
      subjectLabel: string;
      predicate: string;
      objectLabel: string;
      verificationStatus: string;
      rowVersion: number;
    };
  } | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const authorized = role === 'REVIEWER' || role === 'ADMIN';

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!authorized) return;
      setLoading(true);
      try {
        const res = await api.getReviewQueue(filter, signal);
        setItems(res.items);
        setCheckedIds(new Set());
        setSelectedId((prev) => (prev && res.items.some((x) => x.id === prev) ? prev : (res.items[0]?.id ?? null)));
      } catch (e) {
        if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Unable to load review queue.' });
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [filter, authorized],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    return () => controller.abort();
  }, [refresh]);

  const hasUnsavedDrafts =
    batchRationale.trim().length > 0 ||
    editingId !== null ||
    Object.values(rationales).some((v) => v.trim().length > 0);

  useEffect(() => {
    if (!hasUnsavedDrafts) return;
    function onBeforeUnload(e: BeforeUnloadEvent) {
      e.preventDefault();
    }
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasUnsavedDrafts]);

  useEffect(() => {
    if (items.length === 0) return;
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }
      if (e.key === 'j' || e.key === 'J') {
        const curIdx = items.findIndex((i) => i.id === selectedId);
        const nxt = items[Math.min(items.length - 1, curIdx + 1)];
        if (nxt) setSelectedId(nxt.id);
      } else if (e.key === 'k' || e.key === 'K') {
        const curIdx = items.findIndex((i) => i.id === selectedId);
        const prev = items[Math.max(0, curIdx - 1)];
        if (prev) setSelectedId(prev.id);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [items, selectedId]);

  if (!authorized) {
    return (
      <div className="alert alert-warn" role="alert">
        <strong>Reviewer or Admin role required.</strong> Your role (<code>{role}</code>) is read-only for claim verification decisions (enforced server-side).
      </div>
    );
  }

  const activeClaim = items.find((c) => c.id === selectedId) ?? items[0] ?? null;

  async function decide(claim: ClaimItem, decision: 'APPROVE' | 'REJECT' | 'EDIT_AND_APPROVE' | 'MARK_NEEDS_DISCUSSION') {
    const rationale = (rationales[claim.id] || '').trim();
    if (rationale.length < 5) {
      setMsg({ kind: 'error', text: 'Enter a rationale (at least 5 characters) before recording a decision.' });
      return;
    }
    setBusy(true);
    setConflictInfo(null);
    try {
      const payload =
        decision === 'EDIT_AND_APPROVE'
          ? {
              decision,
              rationale,
              editedSubjectLabel: editDraft.subject.trim() || claim.subjectLabel,
              editedPredicate: editDraft.predicate.trim() || claim.predicate,
              editedObjectLabel: editDraft.object.trim() || claim.objectLabel,
            }
          : { decision, rationale };
      const res = await api.decideClaim(claim.id, claim.rowVersion, payload);
      setEditingId(null);
      setRationales((prev) => {
        const next = { ...prev };
        delete next[claim.id];
        return next;
      });
      const note = `Recorded ${decision} for claim ${claim.id.slice(0, 8)}${res.autoClosedContradictions ? ` (auto-closed ${res.autoClosedContradictions} contradiction(s))` : ''}.`;
      setMsg({ kind: 'ok', text: note });
      notify('ok', note);
      refreshBadges();
      await refresh();
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 412) {
        const serverClaim = err.raw?.currentClaim as
          | {
              subjectLabel: string;
              predicate: string;
              objectLabel: string;
              verificationStatus: string;
              rowVersion: number;
            }
          | undefined;
        if (serverClaim) {
          setConflictInfo({ claimId: claim.id, localRationale: rationale, serverClaim });
        }
        setMsg({
          kind: 'warn',
          text: 'Concurrent edit conflict (412 Precondition Failed): another reviewer updated this claim. Your draft rationale has been preserved.',
        });
        await refresh();
      } else {
        setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Decision failed.' });
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitBatch(decision: 'APPROVE' | 'REJECT' | 'MARK_NEEDS_DISCUSSION') {
    const selected = items.filter((i) => checkedIds.has(i.id));
    if (selected.length === 0) {
      setMsg({ kind: 'error', text: 'Select at least one claim checkbox for batch triage.' });
      return;
    }
    if (batchRationale.trim().length < 5) {
      setMsg({ kind: 'error', text: 'Provide a shared batch rationale (>= 5 characters).' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.batchDecideClaims({
        items: selected.map((c) => ({ claimId: c.id, expectedRowVersion: c.rowVersion })),
        decision,
        rationale: batchRationale.trim(),
      });
      setBatchRationale('');
      setCheckedIds(new Set());
      const summaryText = `Batch ${decision}: ${res.succeededCount} updated, ${res.failedCount} skipped/conflicted.`;
      setMsg({ kind: res.failedCount > 0 ? 'warn' : 'ok', text: summaryText });
      notify(res.failedCount > 0 ? 'warn' : 'ok', summaryText);
      refreshBadges();
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Batch triage failed.' });
    } finally {
      setBusy(false);
    }
  }

  function toggleChecked(id: string) {
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Human-in-the-Loop Verification Queue</h1>
          <p>
            Cross-report verification backlog (<code>J</code>/<code>K</code> to step claims). Select any claim to inspect live PDF bounding-box evidence side-by-side.
          </p>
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
          <option value="DISCUSS">Escalated for Discussion (DISCUSS)</option>
        </select>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert ${msg.kind === 'error' ? 'alert-error' : msg.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      {conflictInfo && (
        <div className="card" style={{ marginBottom: 14, borderColor: 'var(--review-border)' }} role="region" aria-label="Concurrent revision comparison">
          <div className="card-header-row">
            <h3 style={{ margin: 0 }}>Concurrent Edit Comparison (Server v{conflictInfo.serverClaim.rowVersion})</h3>
            <button type="button" className="btn btn-sm" onClick={() => setConflictInfo(null)}>Dismiss</button>
          </div>
          <div className="meta-row">
            <span>Server State: <StatusBadge status={conflictInfo.serverClaim.verificationStatus} /></span>
            <span>
              <strong>{conflictInfo.serverClaim.subjectLabel}</strong> [{conflictInfo.serverClaim.predicate}] {conflictInfo.serverClaim.objectLabel}
            </span>
          </div>
          <div style={{ marginTop: 8, fontSize: '0.82rem' }}>
            Preserved local rationale draft: <code>{conflictInfo.localRationale}</code>
          </div>
        </div>
      )}

      {items.length > 0 && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-header-row">
            <div className="page-actions">
              <label style={{ fontSize: '0.82rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="checkbox"
                  checked={checkedIds.size > 0 && checkedIds.size === items.length}
                  onChange={(e) => {
                    if (e.target.checked) setCheckedIds(new Set(items.map((x) => x.id)));
                    else setCheckedIds(new Set());
                  }}
                />
                Select all ({checkedIds.size}/{items.length})
              </label>
            </div>
            <div className="page-actions" style={{ flex: 1, justifyContent: 'flex-end' }}>
              <input
                aria-label="Shared rationale for selected batch claims"
                style={{ flex: '1 1 240px', maxWidth: 420, padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.82rem' }}
                placeholder="Shared batch rationale (>= 5 chars)…"
                value={batchRationale}
                onChange={(e) => setBatchRationale(e.target.value)}
              />
              <button type="button" className="btn btn-sm btn-success" disabled={busy || checkedIds.size === 0} onClick={() => submitBatch('APPROVE')}>
                Approve Selected ({checkedIds.size})
              </button>
              <button type="button" className="btn btn-sm btn-danger" disabled={busy || checkedIds.size === 0} onClick={() => submitBatch('REJECT')}>
                Reject Selected
              </button>
            </div>
          </div>
        </div>
      )}

      {loading ? (
        <SplitPaneSkeleton label="Loading verification queue…" />
      ) : items.length === 0 ? (
        <div className="empty">Queue is clear — no unverified claims match this filter.</div>
      ) : (
        <div className="split-pane">
          <div>
            {items.map((c) => {
              const rText = rationales[c.id] || '';
              const rLen = rText.trim().length;
              const isSelected = activeClaim?.id === c.id;
              return (
                <div className="card" key={c.id} style={isSelected ? { borderColor: 'var(--primary)', borderWidth: 2 } : undefined}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                      <input
                        type="checkbox"
                        aria-label={`Select claim ${c.subjectLabel} ${c.predicate} ${c.objectLabel} for batch triage`}
                        checked={checkedIds.has(c.id)}
                        onChange={() => toggleChecked(c.id)}
                        style={{ marginTop: 4 }}
                      />
                      <div>
                        <div style={{ fontSize: '0.76rem', color: 'var(--subtle)' }}>
                          {c.sourceAgency} · {c.incidentTitle} · p.{c.citation?.pageNo ?? '?'} · <span className="mono">v{c.rowVersion}</span>
                        </div>
                        <div style={{ fontWeight: 700, marginTop: 3 }}>
                          {c.subjectLabel} <span style={{ color: 'var(--primary)' }}>[{c.predicate}]</span> {c.objectLabel}
                        </div>
                      </div>
                    </div>
                    <div className="page-actions">
                      <StatusBadge status={c.verificationStatus} />
                      <button
                        type="button"
                        className={`btn btn-sm ${isSelected ? 'btn-primary' : ''}`}
                        onClick={() => setSelectedId(c.id)}
                      >
                        {isSelected ? 'Inspecting PDF' : 'Inspect PDF'}
                      </button>
                    </div>
                  </div>

                  <div className="meta-row mono">
                    <span>band={c.conformalBand}</span>
                    <span>span={(c.spanMatchScore * 100).toFixed(0)}%</span>
                    <span>entail={c.nliEntailProb?.toFixed(2) ?? '—'}</span>
                    <span>s={c.nonconformityScore?.toFixed(3) ?? '—'}</span>
                    {c.incidentId && (
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ border: 'none', cursor: 'pointer', fontSize: '0.74rem', padding: 0, color: 'var(--primary)' }}
                        onClick={() => navigate(`/incidents/${c.incidentId}?claimId=${c.id}&page=${c.citation?.pageNo ?? 1}`)}
                      >
                        Open Incident Detail →
                      </button>
                    )}
                  </div>

                  {c.citation?.quoteVerbatim && <div className="quote">{c.citation.quoteVerbatim}</div>}

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                    {QUICK_RATIONALES.map((tpl) => (
                      <button
                        key={tpl}
                        type="button"
                        className="btn btn-sm"
                        style={{ fontSize: '0.7rem', padding: '2px 8px' }}
                        onClick={() => {
                          setSelectedId(c.id);
                          setRationales((prev) => ({ ...prev, [c.id]: tpl }));
                        }}
                      >
                        + {tpl.slice(0, 34)}…
                      </button>
                    ))}
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8, alignItems: 'center' }}>
                    <div style={{ flex: '1 1 260px' }}>
                      <input
                        aria-label={`Verification rationale for ${c.subjectLabel} ${c.predicate} ${c.objectLabel}`}
                        style={{ width: '100%', padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                        placeholder="Mandatory rationale (>= 5 chars)…"
                        value={rText}
                        onFocus={() => setSelectedId(c.id)}
                        onChange={(e) => setRationales((prev) => ({ ...prev, [c.id]: e.target.value }))}
                      />
                      <div className={`field-hint ${rLen >= 5 ? 'field-hint-ok' : ''}`}>
                        {rLen >= 5 ? 'Rationale length met.' : `${rLen}/5 chars minimum`}
                      </div>
                    </div>
                    <button type="button" className="btn btn-sm btn-success" disabled={busy} onClick={() => decide(c, 'APPROVE')}>Approve</button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setSelectedId(c.id);
                        setEditingId(editingId === c.id ? null : c.id);
                        setEditDraft({ subject: c.subjectLabel, predicate: c.predicate, object: c.objectLabel });
                      }}
                    >
                      {editingId === c.id ? 'Cancel Edit' : 'Edit & Approve'}
                    </button>
                    <button type="button" className="btn btn-sm" disabled={busy} onClick={() => decide(c, 'MARK_NEEDS_DISCUSSION')}>Discuss</button>
                    <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => decide(c, 'REJECT')}>Reject</button>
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
                        <button type="button" className="btn btn-sm btn-success" disabled={busy} onClick={() => decide(c, 'EDIT_AND_APPROVE')}>
                          Save Edit &amp; Verify
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div style={{ position: 'sticky', top: 16 }}>
            {activeClaim?.citation?.documentId && activeClaim.citation.documentVersionId ? (
              <PdfEvidenceViewer
                documentId={activeClaim.citation.documentId}
                versionId={activeClaim.citation.documentVersionId}
                pageNo={activeClaim.citation.pageNo}
                bbox={activeClaim.citation.bbox}
                quote={activeClaim.citation.quoteVerbatim}
              />
            ) : (
              <div className="empty">Select a claim card to inspect its source PDF span side-by-side.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
