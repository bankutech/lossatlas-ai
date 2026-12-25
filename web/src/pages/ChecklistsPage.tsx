import { useCallback, useEffect, useState } from 'react';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { ChecklistItemDetail, ChecklistSummary, ClaimItem, IncidentRow, Role } from '../types';

export function ChecklistsPage({ role }: { role: Role }) {
  const { notify } = useAppContext();

  const [checklists, setChecklists] = useState<ChecklistSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ checklist: ChecklistSummary; items: ChecklistItemDetail[] } | null>(null);

  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [incidentFilterText, setIncidentFilterText] = useState('');
  const [selectedIncId, setSelectedIncId] = useState('');
  const [incClaims, setIncClaims] = useState<ClaimItem[]>([]);

  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [targetContext, setTargetContext] = useState('');
  const [draftItems, setDraftItems] = useState<Array<{ sourceClaimId: string; label: string; itemText: string }>>([]);

  const [rationale, setRationale] = useState('');
  const [ackUnverified, setAckUnverified] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const canCreate = role === 'ENGINEER' || role === 'REVIEWER' || role === 'ADMIN';
  const canApprove = role === 'REVIEWER' || role === 'ADMIN';

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const chk = await api.listChecklists({ limit: 50 }, signal);
    setChecklists(chk.items);
    setNextCursor(chk.nextCursor ?? null);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal).catch((e) => {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load checklists.' });
    });
    return () => controller.abort();
  }, [refresh]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const qs = new URLSearchParams({ limit: '50' });
      if (incidentFilterText.trim()) qs.set('q', incidentFilterText.trim());
      api.listIncidents(`?${qs.toString()}`, controller.signal)
        .then((res) => setIncidents(res.items))
        .catch(() => undefined);
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [incidentFilterText]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setAckUnverified(false);
    api.getChecklist(selectedId, controller.signal)
      .then(setDetail)
      .catch((e) => {
        if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Unable to load checklist detail.' });
      });
    return () => controller.abort();
  }, [selectedId]);

  useEffect(() => {
    if (!selectedIncId) {
      setIncClaims([]);
      return;
    }
    const controller = new AbortController();
    api.getIncident(selectedIncId, false, controller.signal)
      .then((res) => setIncClaims(res.claims))
      .catch((e) => {
        if (!isAbortError(e)) setIncClaims([]);
      });
    return () => controller.abort();
  }, [selectedIncId]);

  function addDraftClaim(c: ClaimItem) {
    if (draftItems.some((d) => d.sourceClaimId === c.id)) return;
    const defaultText = `${c.subjectLabel} [${c.predicate}] ${c.objectLabel}${c.citation?.quoteVerbatim ? ` — "${c.citation.quoteVerbatim.slice(0, 120)}"` : ''}`;
    setDraftItems((prev) => [...prev, { sourceClaimId: c.id, label: c.verificationStatus, itemText: defaultText }]);
  }

  function startEditDraft() {
    if (!detail || detail.checklist.status !== 'DRAFT') return;
    setEditingDraftId(detail.checklist.id);
    setTitle(detail.checklist.title);
    setTargetContext(detail.checklist.targetContext || '');
    setDraftItems(
      detail.items.map((it) => ({
        sourceClaimId: it.sourceClaimId,
        label: it.sourceClaimStatus,
        itemText: it.itemText,
      })),
    );
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function cancelEditDraft() {
    setEditingDraftId(null);
    setTitle('');
    setTargetContext('');
    setDraftItems([]);
  }

  async function handleSaveDraft(e: React.FormEvent) {
    e.preventDefault();
    if (title.trim().length < 3 || draftItems.length === 0) {
      setMsg({ kind: 'error', text: 'Enter a checklist title (>=3 chars) and link at least one extracted claim.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const payload = {
        title: title.trim(),
        targetContext: targetContext.trim() || undefined,
        items: draftItems.map((d) => ({ sourceClaimId: d.sourceClaimId, itemText: d.itemText.trim() })),
      };
      if (editingDraftId) {
        await api.updateChecklist(editingDraftId, payload);
        const text = `Updated draft checklist "${payload.title}".`;
        setMsg({ kind: 'ok', text });
        notify('ok', text);
        const savedId = editingDraftId;
        cancelEditDraft();
        await refresh();
        const updated = await api.getChecklist(savedId);
        setDetail(updated);
      } else {
        const created = await api.createChecklist(payload);
        cancelEditDraft();
        const text = `Checklist created (${created.id.slice(0, 8)}, status: DRAFT).`;
        setMsg({ kind: 'ok', text });
        notify('ok', text);
        await refresh();
        setSelectedId(created.id);
      }
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Checklist save failed.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDraft(id: string) {
    setBusy(true);
    try {
      await api.deleteChecklist(id);
      notify('ok', 'Draft checklist deleted.');
      if (selectedId === id) {
        setSelectedId(null);
        setDetail(null);
      }
      if (editingDraftId === id) cancelEditDraft();
      await refresh();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Unable to delete draft.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove() {
    if (!selectedId || !detail) return;
    if (rationale.trim().length < 5) {
      setMsg({ kind: 'error', text: 'Provide a rationale (at least 5 characters) before approving.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const hasUnverified = detail.items.some((it) => it.sourceClaimStatus !== 'VERIFIED');
      const res = await api.approveChecklist(selectedId, rationale.trim(), hasUnverified ? ackUnverified : false);
      setAckUnverified(false);
      setRationale('');
      const okText = `Checklist approved (${res.unverifiedItems} unverified source citation(s)). Logged to audit trail.`;
      setMsg({ kind: 'ok', text: okText });
      notify('ok', okText);
      await refresh();
      setDetail(await api.getChecklist(selectedId));
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 409) {
        setAckUnverified(true);
        setMsg({ kind: 'warn', text: err.detail });
      } else {
        setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Checklist approval failed.' });
      }
    } finally {
      setBusy(false);
    }
  }

  function exportMarkdown() {
    if (!detail) return;
    const lines = [
      `# ${detail.checklist.title}`,
      '',
      `- **Status:** ${detail.checklist.status}`,
      detail.checklist.targetContext ? `- **Context:** ${detail.checklist.targetContext}` : '',
      `- **Created:** ${detail.checklist.createdAt}`,
      '',
      '## Inspection Items & Source Citations',
      '',
      ...detail.items.flatMap((it) => [
        `- [ ] **${it.sortOrder}. ${it.itemText}**`,
        `  - Evidence Status: \`${it.sourceClaimStatus}\` | Claim: \`${it.subjectLabel} [${it.predicate}] ${it.objectLabel}\` (p.${it.pageNo ?? '?'})`,
        it.quoteVerbatim ? `  - Quote: > "${it.quoteVerbatim}"` : '',
      ]),
    ].filter(Boolean);
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${detail.checklist.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    notify('info', 'Exported Markdown inspection checklist.');
  }

  const unverifiedItemCount = detail ? detail.items.filter((i) => i.sourceClaimStatus !== 'VERIFIED').length : 0;

  return (
    <div>
      <div className="page-header no-print">
        <div>
          <h1>Prevention Intelligence &amp; Evidence Checklists</h1>
          <p>Traceable preventive inspection checklists anchored to incident claims and source PDF spans.</p>
        </div>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert no-print ${msg.kind === 'error' ? 'alert-error' : msg.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      {canCreate && (
        <div className="card no-print">
          <div className="card-header-row">
            <h2 style={{ margin: 0 }}>{editingDraftId ? 'Edit Draft Checklist' : 'Create Evidence-Linked Checklist'}</h2>
            {editingDraftId && (
              <button type="button" className="btn btn-sm" onClick={cancelEditDraft}>
                Cancel Edit
              </button>
            )}
          </div>
          <form onSubmit={handleSaveDraft}>
            <div className="form-grid">
              <div className="field">
                <label htmlFor="chkTitle">Checklist Title</label>
                <input id="chkTitle" type="text" placeholder="e.g., Reactor Overpressure Safeguard Audit" value={title} onChange={(e) => setTitle(e.target.value)} required />
              </div>
              <div className="field">
                <label htmlFor="chkContext">Target Facility / Standard Context</label>
                <input id="chkContext" type="text" placeholder="e.g., Exothermic Batch Reactors / PHA" value={targetContext} onChange={(e) => setTargetContext(e.target.value)} />
              </div>
              <div className="field">
                <label htmlFor="chkIncFilter">Filter Incidents</label>
                <input
                  id="chkIncFilter"
                  type="search"
                  placeholder="Type incident keyword…"
                  value={incidentFilterText}
                  onChange={(e) => setIncidentFilterText(e.target.value)}
                />
              </div>
              <div className="field">
                <label htmlFor="chkIncident">Link Claims From Incident</label>
                <select id="chkIncident" value={selectedIncId} onChange={(e) => setSelectedIncId(e.target.value)}>
                  <option value="">— Choose an indexed incident —</option>
                  {incidents.map((i) => (
                    <option key={i.id} value={i.id}>{i.title} ({i.sourceAgency || 'OTHER'})</option>
                  ))}
                </select>
              </div>
            </div>

            {incClaims.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>
                  Click claims to attach as checklist items:
                </div>
                <div className="form-grid">
                  {incClaims.map((c) => {
                    const alreadyAdded = draftItems.some((d) => d.sourceClaimId === c.id);
                    return (
                      <button
                        type="button"
                        key={c.id}
                        className={`claim-item ${alreadyAdded ? 'selected' : ''}`}
                        disabled={alreadyAdded}
                        onClick={() => addDraftClaim(c)}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: '0.8rem' }}>{c.subjectLabel} [{c.predicate}] {c.objectLabel}</strong>
                          <StatusBadge status={c.verificationStatus} />
                        </div>
                        {c.citation?.quoteVerbatim && (
                          <div style={{ fontSize: '0.74rem', color: 'var(--subtle)', marginTop: 4 }}>
                            “{c.citation.quoteVerbatim.slice(0, 110)}…”
                          </div>
                        )}
                        <div className="mono" style={{ fontSize: '0.72rem', marginTop: 4, color: alreadyAdded ? 'var(--verified)' : 'var(--primary)' }}>
                          {alreadyAdded ? '✓ Added to draft' : `+ Add citation (p.${c.citation?.pageNo ?? '?'})`}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {draftItems.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>
                  Attached Checklist Items ({draftItems.length}):
                </div>
                {draftItems.map((d, idx) => (
                  <div key={d.sourceClaimId} style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 6 }}>
                    <StatusBadge status={d.label} />
                    <input
                      aria-label={`Checklist item ${idx + 1} text`}
                      style={{ flex: 1, padding: '6px 9px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                      value={d.itemText}
                      onChange={(e) => setDraftItems((prev) => prev.map((it) => it.sourceClaimId === d.sourceClaimId ? { ...it, itemText: e.target.value } : it))}
                    />
                    <button type="button" className="btn btn-sm btn-danger" onClick={() => setDraftItems((prev) => prev.filter((it) => it.sourceClaimId !== d.sourceClaimId))}>
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            <button className="btn btn-primary" type="submit" disabled={busy || draftItems.length === 0}>
              {editingDraftId ? 'Save Draft Changes' : 'Create Draft Checklist'}
            </button>
          </form>
        </div>
      )}

      <div className="split-pane" style={{ marginTop: 14 }}>
        <div className="card no-print">
          <h2>Saved Checklists ({checklists.length})</h2>
          {checklists.length === 0 ? (
            <div className="empty">No prevention checklists created yet.</div>
          ) : (
            <div className="table-wrap">
              <table className="responsive-table">
                <thead>
                  <tr>
                    <th>Title</th>
                    <th>Status</th>
                    <th>Items</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {checklists.map((chk) => (
                    <tr key={chk.id}>
                      <td data-label="Title">
                        <strong>{chk.title}</strong>
                        {chk.targetContext && <div style={{ fontSize: '0.75rem', color: 'var(--subtle)' }}>{chk.targetContext}</div>}
                      </td>
                      <td data-label="Status"><StatusBadge status={chk.status} /></td>
                      <td data-label="Items" className="mono">{chk.itemCount}</td>
                      <td data-label="Action">
                        <div className="page-actions">
                          <button type="button" className="btn btn-sm" onClick={() => setSelectedId(chk.id)}>Inspect</button>
                          {canCreate && chk.status === 'DRAFT' && (
                            <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => handleDeleteDraft(chk.id)}>
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {nextCursor && (
            <div style={{ marginTop: 12, textAlign: 'center' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => api.listChecklists({ cursor: nextCursor, limit: 50 }).then((r) => {
                  setChecklists((p) => [...p, ...r.items]);
                  setNextCursor(r.nextCursor ?? null);
                })}
              >
                Load More Checklists
              </button>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header-row">
            <h2 style={{ margin: 0 }}>Checklist Details &amp; Field Export</h2>
            {detail && (
              <div className="page-actions no-print">
                {canCreate && detail.checklist.status === 'DRAFT' && (
                  <button type="button" className="btn btn-sm" onClick={startEditDraft}>
                    Edit Draft
                  </button>
                )}
                <button type="button" className="btn btn-sm" onClick={exportMarkdown}>
                  Export Markdown
                </button>
                <button type="button" className="btn btn-sm" onClick={() => window.print()}>
                  Print / PDF
                </button>
              </div>
            )}
          </div>

          {!detail ? (
            <div className="empty">Select a checklist to inspect cited claims and record approval.</div>
          ) : (
            <div>
              <div className="card-header-row">
                <div>
                  <strong>{detail.checklist.title}</strong>
                  {detail.checklist.targetContext && <div style={{ fontSize: '0.78rem', color: 'var(--subtle)' }}>{detail.checklist.targetContext}</div>}
                </div>
                <StatusBadge status={detail.checklist.status} />
              </div>

              {detail.items.map((it) => (
                <div key={it.id} style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <strong style={{ fontSize: '0.86rem' }}>{it.sortOrder}. {it.itemText}</strong>
                    <span style={{ flexShrink: 0 }}><StatusBadge status={it.sourceClaimStatus} /></span>
                  </div>
                  <div className="mono" style={{ fontSize: '0.74rem', color: 'var(--subtle)', marginTop: 4 }}>
                    {it.subjectLabel} [{it.predicate}] {it.objectLabel} · p.{it.pageNo ?? '?'}
                  </div>
                  {it.quoteVerbatim && <div className="quote">{it.quoteVerbatim}</div>}
                </div>
              ))}

              {canApprove && detail.checklist.status !== 'APPROVED' && (
                <div className="no-print" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                  {unverifiedItemCount > 0 && (
                    <div className="alert alert-warn" role="status">
                      <div>
                        <strong>Pre-flight Warning:</strong> {unverifiedItemCount} item(s) still cite unverified AI claims.
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontWeight: 600 }}>
                          <input type="checkbox" checked={ackUnverified} onChange={(e) => setAckUnverified(e.target.checked)} />
                          Acknowledge unverified citations and approve anyway
                        </label>
                      </div>
                    </div>
                  )}

                  <div className="field">
                    <label htmlFor="chkRationale">Approval Rationale (mandatory, &gt;= 5 chars)</label>
                    <input
                      id="chkRationale"
                      type="text"
                      placeholder="Confirm site applicability and verified evidence coverage…"
                      value={rationale}
                      onChange={(e) => setRationale(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm ${unverifiedItemCount > 0 && ackUnverified ? 'btn-danger' : 'btn-success'}`}
                    disabled={busy || (unverifiedItemCount > 0 && !ackUnverified)}
                    onClick={handleApprove}
                  >
                    {unverifiedItemCount > 0 ? 'Approve with Unverified Acknowledgement' : 'Approve Checklist'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
