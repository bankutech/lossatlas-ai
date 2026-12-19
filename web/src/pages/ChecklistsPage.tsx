import { useEffect, useState } from 'react';
import { ApiProblemError, api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { ChecklistItemDetail, ChecklistSummary, ClaimItem, IncidentRow, Role } from '../types';

export function ChecklistsPage({ role }: { role: Role }) {
  const [checklists, setChecklists] = useState<ChecklistSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ checklist: ChecklistSummary; items: ChecklistItemDetail[] } | null>(null);
  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [selectedIncId, setSelectedIncId] = useState('');
  const [incClaims, setIncClaims] = useState<ClaimItem[]>([]);
  const [title, setTitle] = useState('');
  const [targetContext, setTargetContext] = useState('');
  const [draftItems, setDraftItems] = useState<Array<{ sourceClaimId: string; label: string; itemText: string }>>([]);
  const [rationale, setRationale] = useState('');
  const [needsUnverifiedAck, setNeedsUnverifiedAck] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error' | 'warn'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const canCreate = role === 'ENGINEER' || role === 'REVIEWER' || role === 'ADMIN';
  const canApprove = role === 'REVIEWER' || role === 'ADMIN';

  async function refresh(signal?: AbortSignal) {
    const [chk, inc] = await Promise.all([api.listChecklists(signal), api.listIncidents('?limit=50', signal)]);
    setChecklists(chk.items);
    setIncidents(inc.items);
  }

  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal).catch((e) => {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load checklists.' });
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    const controller = new AbortController();
    setNeedsUnverifiedAck(false);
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
    const defaultText = `${c.subject_label} [${c.predicate}] ${c.object_label}${c.citation?.quote_verbatim ? ` — "${c.citation.quote_verbatim.slice(0, 120)}"` : ''}`;
    setDraftItems((prev) => [...prev, { sourceClaimId: c.id, label: c.verification_status, itemText: defaultText }]);
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (title.trim().length < 3 || draftItems.length === 0) {
      setMsg({ kind: 'error', text: 'Enter a checklist title (>=3 chars) and link at least one extracted claim.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const created = await api.createChecklist({
        title: title.trim(),
        targetContext: targetContext.trim() || undefined,
        items: draftItems.map((d) => ({ sourceClaimId: d.sourceClaimId, itemText: d.itemText.trim() })),
      });
      setTitle('');
      setTargetContext('');
      setDraftItems([]);
      setMsg({ kind: 'ok', text: `Checklist created (${created.id.slice(0, 8)}, status: DRAFT).` });
      await refresh();
      setSelectedId(created.id);
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Checklist creation failed.' });
    } finally {
      setBusy(false);
    }
  }

  async function handleApprove(allowUnverified: boolean) {
    if (!selectedId) return;
    if (rationale.trim().length < 5) {
      setMsg({ kind: 'error', text: 'Provide a rationale (at least 5 characters) before approving.' });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.approveChecklist(selectedId, rationale.trim(), allowUnverified);
      setNeedsUnverifiedAck(false);
      setRationale('');
      setMsg({
        kind: 'ok',
        text: `Checklist approved (${res.unverified_items} unverified source citation(s)). Logged to audit trail.`,
      });
      await refresh();
      const updated = await api.getChecklist(selectedId);
      setDetail(updated);
    } catch (err) {
      if (err instanceof ApiProblemError && err.status === 409) {
        setNeedsUnverifiedAck(true);
        setMsg({ kind: 'warn', text: err.detail });
      } else {
        setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Checklist approval failed.' });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Prevention Intelligence &amp; Evidence Checklists</h1>
          <p>Traceable preventive inspection checklists anchored to incident claims and source PDF spans.</p>
        </div>
      </div>

      {msg && (
        <div role={msg.kind === 'error' ? 'alert' : 'status'} className={`alert ${msg.kind === 'error' ? 'alert-error' : msg.kind === 'warn' ? 'alert-warn' : 'alert-ok'}`}>
          {msg.text}
        </div>
      )}

      {canCreate && (
        <div className="card">
          <h2>Create Evidence-Linked Checklist</h2>
          <form onSubmit={handleCreate}>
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
                <label htmlFor="chkIncident">Link Claims From Incident</label>
                <select id="chkIncident" value={selectedIncId} onChange={(e) => setSelectedIncId(e.target.value)}>
                  <option value="">— Choose an indexed incident —</option>
                  {incidents.map((i) => (
                    <option key={i.id} value={i.id}>{i.title} ({i.source_agency})</option>
                  ))}
                </select>
              </div>
            </div>

            {incClaims.length > 0 && (
              <div style={{ marginBottom: 12 }}>
                <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--muted)', marginBottom: 6 }}>
                  Click claims to attach as checklist items:
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {incClaims.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      className="btn btn-sm"
                      disabled={draftItems.some((d) => d.sourceClaimId === c.id)}
                      onClick={() => addDraftClaim(c)}
                    >
                      + {c.subject_label} [{c.predicate}] ({c.verification_status})
                    </button>
                  ))}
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
              Create Draft Checklist
            </button>
          </form>
        </div>
      )}

      <div className="split-pane" style={{ marginTop: 14 }}>
        <div className="card">
          <h2>Saved Checklists ({checklists.length})</h2>
          {checklists.length === 0 ? (
            <div className="empty">No prevention checklists created yet.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Title</th>
                    <th>Status</th>
                    <th>Items</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {checklists.map((chk) => (
                    <tr key={chk.id}>
                      <td>
                        <strong>{chk.title}</strong>
                        {chk.target_context && <div style={{ fontSize: '0.75rem', color: 'var(--subtle)' }}>{chk.target_context}</div>}
                      </td>
                      <td><StatusBadge status={chk.status} /></td>
                      <td className="mono">{chk.item_count}</td>
                      <td>
                        <button type="button" className="btn btn-sm" onClick={() => setSelectedId(chk.id)}>Inspect</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <h2>Checklist Details &amp; Approval</h2>
          {!detail ? (
            <div className="empty">Select a checklist to inspect cited claims and record approval.</div>
          ) : (
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <div>
                  <strong>{detail.checklist.title}</strong>
                  {detail.checklist.target_context && <div style={{ fontSize: '0.78rem', color: 'var(--subtle)' }}>{detail.checklist.target_context}</div>}
                </div>
                <StatusBadge status={detail.checklist.status} />
              </div>

              {detail.items.map((it) => (
                <div key={it.id} style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <strong style={{ fontSize: '0.86rem' }}>{it.sort_order}. {it.item_text}</strong>
                    <span style={{ flexShrink: 0 }}><StatusBadge status={it.source_claim_status} /></span>
                  </div>
                  <div className="mono" style={{ fontSize: '0.74rem', color: 'var(--subtle)', marginTop: 4 }}>
                    {it.subject_label} [{it.predicate}] {it.object_label} · p.{it.page_no ?? '?'}
                  </div>
                  {it.quote_verbatim && <div className="quote">{it.quote_verbatim}</div>}
                </div>
              ))}

              {canApprove && detail.checklist.status !== 'APPROVED' && (
                <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                  <div className="field">
                    <label htmlFor="chkRationale">Approval Rationale (mandatory)</label>
                    <input
                      id="chkRationale"
                      type="text"
                      placeholder="Confirm site applicability and verified evidence coverage…"
                      value={rationale}
                      onChange={(e) => setRationale(e.target.value)}
                    />
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <button type="button" className="btn btn-sm btn-success" disabled={busy} onClick={() => handleApprove(false)}>
                      Approve Checklist
                    </button>
                    {needsUnverifiedAck && (
                      <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => handleApprove(true)}>
                        Acknowledge Unverified Citations &amp; Approve
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
