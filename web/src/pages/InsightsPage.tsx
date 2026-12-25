import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { ContradictionRow, PatternItem, Role } from '../types';

export function InsightsPage({ role }: { role: Role }) {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { notify, refreshBadges } = useAppContext();

  const initialTab = searchParams.get('tab') === 'contradictions' ? 'contradictions' : 'patterns';
  const [activeTab, setActiveTab] = useState<'patterns' | 'contradictions'>(initialTab);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [patterns, setPatterns] = useState<PatternItem[]>([]);
  const [contradictions, setContradictions] = useState<ContradictionRow[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const canResolve = role === 'REVIEWER' || role === 'ADMIN';

  async function load(signal?: AbortSignal) {
    const [ins, ct] = await Promise.all([
      api.getInsights(signal),
      api.listContradictions(statusFilter, signal),
    ]);
    setPatterns(ins.patterns);
    setContradictions(ct.items);
  }

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((e) => {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load insights.' });
    });
    return () => controller.abort();
  }, [statusFilter]);

  function switchTab(tab: 'patterns' | 'contradictions') {
    setActiveTab(tab);
    const next = new URLSearchParams(searchParams);
    next.set('tab', tab);
    setSearchParams(next, { replace: true });
  }

  async function resolve(c: ContradictionRow, resolutionStatus: string) {
    const note = (notes[c.id] || '').trim();
    if (note.length < 5) {
      setMsg({ kind: 'error', text: 'Provide a resolution rationale (at least 5 characters).' });
      return;
    }
    setBusyId(c.id);
    setMsg(null);
    try {
      await api.resolveContradiction(c.id, c.rowVersion, resolutionStatus, note);
      const okText = `Contradiction resolved as ${resolutionStatus}. Logged to audit trail.`;
      setMsg({ kind: 'ok', text: okText });
      notify('ok', okText);
      refreshBadges();
      await load();
    } catch (err) {
      const errText = err instanceof Error ? err.message : 'Resolution failed.';
      setMsg({ kind: 'error', text: errText });
      notify('error', errText);
    } finally {
      setBusyId(null);
    }
  }

  const maxCount = Math.max(1, ...patterns.map((p) => p.verifiedIncidentCount + p.proposedIncidentCount));
  const openCount = contradictions.filter((c) => c.resolutionStatus === 'OPEN').length;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Engineering Insights &amp; Contradictions</h1>
          <p>Recurring factors split strictly by epistemic status, plus preserved inter-report / cross-version conflicts.</p>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className={`btn btn-sm ${activeTab === 'patterns' ? 'btn-primary' : ''}`}
            onClick={() => switchTab('patterns')}
          >
            Recurring Patterns ({patterns.length})
          </button>
          <button
            type="button"
            className={`btn btn-sm ${activeTab === 'contradictions' ? 'btn-primary' : ''}`}
            onClick={() => switchTab('contradictions')}
          >
            Contradictions ({openCount} open / {contradictions.length})
          </button>
        </div>
      </div>

      {msg && (
        <div className={`alert ${msg.kind === 'error' ? 'alert-error' : 'alert-ok'}`} role={msg.kind === 'error' ? 'alert' : 'status'}>
          {msg.text}
        </div>
      )}

      {activeTab === 'patterns' && (
        <div className="card">
          <h2>Recurring Contributing Factors, Barriers &amp; Mechanisms</h2>
          {patterns.length === 0 ? (
            <div className="empty">No recurring pattern data yet.</div>
          ) : (
            <div className="table-wrap">
              <table className="responsive-table">
                <thead>
                  <tr>
                    <th>Entity</th>
                    <th>Type</th>
                    <th>Verified Incidents</th>
                    <th>AI-Proposed Incidents</th>
                    <th style={{ width: '32%' }}>Distribution (Emerald = Verified · Blue = Proposed)</th>
                  </tr>
                </thead>
                <tbody>
                  {patterns.map((p) => {
                    const vPct = (p.verifiedIncidentCount / maxCount) * 100;
                    const prPct = (p.proposedIncidentCount / maxCount) * 100;
                    return (
                      <tr key={`${p.entityType}-${p.canonicalName}`}>
                        <td data-label="Entity"><strong>{p.canonicalName}</strong></td>
                        <td data-label="Type" className="mono" style={{ fontSize: '0.75rem' }}>{p.entityType}</td>
                        <td data-label="Verified" className="mono" style={{ color: 'var(--verified)', fontWeight: 700 }}>{p.verifiedIncidentCount}</td>
                        <td data-label="Proposed" className="mono" style={{ color: 'var(--proposed)' }}>{p.proposedIncidentCount}</td>
                        <td data-label="Distribution">
                          <div className="bar-track">
                            <div className="bar-fill-verified" style={{ width: `${vPct}%` }} />
                            <div className="bar-fill-proposed" style={{ width: `${prPct}%` }} />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-header-row">
          <h2 style={{ margin: 0 }}>Preserved Contradictions &amp; Version Conflicts ({contradictions.length})</h2>
          <select
            aria-label="Filter contradictions by resolution status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
          >
            <option value="ALL">All Statuses</option>
            <option value="OPEN">OPEN only</option>
            <option value="RESOLVED_A_WINS">RESOLVED_A_WINS</option>
            <option value="RESOLVED_B_WINS">RESOLVED_B_WINS</option>
            <option value="QUALIFIED_COEXIST">QUALIFIED_COEXIST</option>
            <option value="FALSE_POSITIVE">FALSE_POSITIVE</option>
            <option value="AUTO_CLOSED_CLAIM_REJECTED">AUTO_CLOSED_CLAIM_REJECTED</option>
          </select>
        </div>

        {contradictions.length === 0 ? (
          <div className="empty">No contradictions match the selected filter. Upload a preliminary + final report version pair to observe conflict preservation.</div>
        ) : (
          contradictions.map((c) => {
            const noteText = notes[c.id] || '';
            return (
              <div key={c.id} className="card" style={{ marginTop: 10 }}>
                <div className="card-header-row">
                  <div className="page-actions">
                    <StatusBadge status={c.severity} />
                    <strong className="mono" style={{ fontSize: '0.82rem' }}>{c.conflictType}</strong>
                  </div>
                  <StatusBadge status={c.resolutionStatus} />
                </div>

                <div className="split-pane-equal">
                  <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface-alt)' }}>
                    <div className="card-header-row" style={{ marginBottom: 4 }}>
                      <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--subtle)' }}>
                        CLAIM A · {c.aIncident} (p.{c.aPage ?? '?'})
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => navigate(`/incidents/${c.claimAIncidentId}?claimId=${c.claimAId}&page=${c.aPage ?? 1}`)}
                      >
                        Inspect Claim A in PDF
                      </button>
                    </div>
                    <div style={{ marginTop: 4, fontWeight: 600, fontSize: '0.86rem' }}>
                      {c.aSubject} [{c.aPredicate}] {c.aObject} · <span className="mono">{c.aPolarity}</span>
                    </div>
                    {c.aQuote && <div className="quote">{c.aQuote}</div>}
                  </div>

                  <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface-alt)' }}>
                    <div className="card-header-row" style={{ marginBottom: 4 }}>
                      <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--subtle)' }}>
                        CLAIM B · {c.bIncident} (p.{c.bPage ?? '?'})
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => navigate(`/incidents/${c.claimBIncidentId}?claimId=${c.claimBId}&page=${c.bPage ?? 1}`)}
                      >
                        Inspect Claim B in PDF
                      </button>
                    </div>
                    <div style={{ marginTop: 4, fontWeight: 600, fontSize: '0.86rem' }}>
                      {c.bSubject} [{c.bPredicate}] {c.bObject} · <span className="mono">{c.bPolarity}</span>
                    </div>
                    {c.bQuote && <div className="quote">{c.bQuote}</div>}
                  </div>
                </div>

                {c.resolutionNote && (
                  <div className="meta-row" style={{ marginTop: 8 }}>Resolution note: <em>{c.resolutionNote}</em></div>
                )}

                {canResolve && c.resolutionStatus === 'OPEN' && (
                  <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                    <input
                      aria-label={`Resolution rationale for ${c.conflictType} between ${c.aSubject} and ${c.bSubject}`}
                      style={{ flex: '1 1 260px', padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                      placeholder="Mandatory engineering rationale (>=5 chars)…"
                      value={noteText}
                      onChange={(e) => setNotes((prev) => ({ ...prev, [c.id]: e.target.value }))}
                    />
                    <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => resolve(c, 'RESOLVED_A_WINS')}>
                      Claim A Wins
                    </button>
                    <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => resolve(c, 'RESOLVED_B_WINS')}>
                      Claim B Wins
                    </button>
                    <button type="button" className="btn btn-sm" disabled={busyId === c.id} onClick={() => resolve(c, 'QUALIFIED_COEXIST')}>
                      Keep Both (Qualified)
                    </button>
                    <button type="button" className="btn btn-sm btn-danger" disabled={busyId === c.id} onClick={() => resolve(c, 'FALSE_POSITIVE')}>
                      False Positive
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
