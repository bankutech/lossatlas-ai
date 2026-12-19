import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { ContradictionRow, Role } from '../types';

export function InsightsPage({ role }: { role: Role }) {
  const [patterns, setPatterns] = useState<Array<{
    canonical_name: string;
    entity_type: string;
    verified_incident_count: number;
    proposed_incident_count: number;
  }>>([]);
  const [contradictions, setContradictions] = useState<ContradictionRow[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const canResolve = role === 'REVIEWER' || role === 'ADMIN';

  async function load(signal?: AbortSignal) {
    const [ins, ct] = await Promise.all([api.getInsights(signal), api.listContradictions(undefined, signal)]);
    setPatterns(ins.patterns);
    setContradictions(ct.items);
  }

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal).catch((e) => {
      if (!isAbortError(e)) setMsg({ kind: 'error', text: e instanceof Error ? e.message : 'Failed to load insights.' });
    });
    return () => controller.abort();
  }, []);

  async function resolve(c: ContradictionRow, resolutionStatus: string) {
    const note = (notes[c.id] || '').trim();
    if (note.length < 5) {
      setMsg({ kind: 'error', text: 'Provide a resolution rationale (at least 5 characters).' });
      return;
    }
    try {
      await api.resolveContradiction(c.id, c.row_version, resolutionStatus, note);
      setMsg({ kind: 'ok', text: `Contradiction resolved as ${resolutionStatus}.` });
      load();
    } catch (err) {
      setMsg({ kind: 'error', text: err instanceof Error ? err.message : 'Resolution failed.' });
    }
  }

  const maxCount = Math.max(1, ...patterns.map((p) => p.verified_incident_count + p.proposed_incident_count));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Engineering Insights &amp; Contradictions</h1>
          <p>Recurring factors split strictly by epistemic status, plus preserved inter-report / cross-version conflicts.</p>
        </div>
      </div>

      {msg && <div className={`alert ${msg.kind === 'error' ? 'alert-error' : 'alert-ok'}`} role={msg.kind === 'error' ? 'alert' : 'status'}>{msg.text}</div>}

      <div className="card">
        <h2>Recurring Contributing Factors, Barriers &amp; Mechanisms</h2>
        {patterns.length === 0 ? (
          <div className="empty">No recurring pattern data yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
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
                  const vPct = (p.verified_incident_count / maxCount) * 100;
                  const prPct = (p.proposed_incident_count / maxCount) * 100;
                  return (
                    <tr key={`${p.entity_type}-${p.canonical_name}`}>
                      <td><strong>{p.canonical_name}</strong></td>
                      <td className="mono" style={{ fontSize: '0.75rem' }}>{p.entity_type}</td>
                      <td className="mono" style={{ color: 'var(--verified)', fontWeight: 700 }}>{p.verified_incident_count}</td>
                      <td className="mono" style={{ color: 'var(--proposed)' }}>{p.proposed_incident_count}</td>
                      <td>
                        <div className="bar-track" style={{ display: 'flex' }}>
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

      <div className="card">
        <h2>Preserved Contradictions &amp; Version Conflicts ({contradictions.length})</h2>
        {contradictions.length === 0 ? (
          <div className="empty">No contradictions detected across indexed claims. Upload a preliminary + final report version pair to observe conflict preservation.</div>
        ) : (
          contradictions.map((c) => (
            <div key={c.id} className="card" style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <StatusBadge status={c.severity} />
                  <strong className="mono" style={{ fontSize: '0.82rem' }}>{c.conflict_type}</strong>
                </div>
                <StatusBadge status={c.resolution_status} />
              </div>

              <div className="split-pane">
                <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface-alt)' }}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--subtle)' }}>CLAIM A · {c.a_incident} (p.{c.a_page ?? '?'})</div>
                  <div style={{ marginTop: 4, fontWeight: 600, fontSize: '0.86rem' }}>
                    {c.a_subject} [{c.a_predicate}] {c.a_object} · <span className="mono">{c.a_polarity}</span>
                  </div>
                  {c.a_quote && <div className="quote">{c.a_quote}</div>}
                </div>
                <div style={{ padding: 10, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface-alt)' }}>
                  <div style={{ fontSize: '0.75rem', fontWeight: 700, color: 'var(--subtle)' }}>CLAIM B · {c.b_incident} (p.{c.b_page ?? '?'})</div>
                  <div style={{ marginTop: 4, fontWeight: 600, fontSize: '0.86rem' }}>
                    {c.b_subject} [{c.b_predicate}] {c.b_object} · <span className="mono">{c.b_polarity}</span>
                  </div>
                  {c.b_quote && <div className="quote">{c.b_quote}</div>}
                </div>
              </div>

              {c.resolution_note && (
                <div className="meta-row" style={{ marginTop: 8 }}>Resolution note: <em>{c.resolution_note}</em></div>
              )}

              {canResolve && c.resolution_status === 'OPEN' && (
                <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                  <input
                    aria-label={`Resolution rationale for ${c.conflict_type} between ${c.a_subject} and ${c.b_subject}`}
                    style={{ flex: '1 1 260px', padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
                    placeholder="Mandatory engineering rationale for resolving this conflict…"
                    value={notes[c.id] || ''}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [c.id]: e.target.value }))}
                  />
                  <button className="btn btn-sm" onClick={() => resolve(c, 'RESOLVED_B_WINS')}>Claim B Wins</button>
                  <button className="btn btn-sm" onClick={() => resolve(c, 'QUALIFIED_COEXIST')}>Keep Both (Qualified)</button>
                  <button className="btn btn-sm btn-danger" onClick={() => resolve(c, 'FALSE_POSITIVE')}>False Positive</button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
