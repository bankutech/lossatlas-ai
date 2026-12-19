import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { IncidentRow, SimilarIncidentResult } from '../types';

export function SearchPage({ onOpenIncident }: { onOpenIncident: (id: string) => void }) {
  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [anchorId, setAnchorId] = useState('');
  const [queryText, setQueryText] = useState('');
  const [mode, setMode] = useState('HYBRID_CAUSAL_RRF');
  const [includeUnverified, setIncludeUnverified] = useState(true);
  const [crossSectorOnly, setCrossSectorOnly] = useState(false);
  const [results, setResults] = useState<SimilarIncidentResult[] | null>(null);
  const [meta, setMeta] = useState<{ notice: string; latencyMs: number; embedderModel: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api.listIncidents('?limit=50', controller.signal)
      .then((r) => setIncidents(r.items))
      .catch((e) => { if (!isAbortError(e)) setIncidents([]); });
    return () => controller.abort();
  }, []);

  async function runSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!anchorId && !queryText.trim()) {
      setError('Select an anchor incident or enter a search narrative.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.searchSimilar({
        queryIncidentId: anchorId || undefined,
        queryText: queryText.trim() || undefined,
        mode,
        includeUnverifiedEdges: includeUnverified,
        filters: { excludeSameNaics: crossSectorOnly },
        topK: 8,
      });
      setResults(res.results);
      setMeta({ notice: res.epistemicNotice, latencyMs: res.latencyMs, embedderModel: res.embedderModel });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Similar Incident Discovery (Hybrid Retrieval)</h1>
          <p>3-channel Reciprocal Rank Fusion: Lexical FTS + Dense pgvector HNSW + Confidence-Weighted Causal-Motif Overlap.</p>
        </div>
      </div>

      <div className="card">
        <form onSubmit={runSearch}>
          <div className="form-grid">
            <div className="field">
              <label htmlFor="anchor">Anchor Incident (for causal-motif comparison)</label>
              <select id="anchor" value={anchorId} onChange={(e) => setAnchorId(e.target.value)}>
                <option value="">— Free-text query only —</option>
                {incidents.map((inc) => (
                  <option key={inc.id} value={inc.id}>
                    {inc.title} ({inc.source_agency})
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="mode">Retrieval Channel Mode</label>
              <select id="mode" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="HYBRID_CAUSAL_RRF">HYBRID_CAUSAL_RRF (Lex + Dense + Causal Motifs)</option>
                <option value="CLASSIC_RRF">CLASSIC_RRF (Lex + Dense)</option>
                <option value="DENSE_ONLY">DENSE_ONLY (pgvector cosine)</option>
                <option value="LEXICAL_ONLY">LEXICAL_ONLY (PostgreSQL FTS)</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label htmlFor="qtext">Optional Narrative / Hazard Query</label>
            <textarea
              id="qtext"
              rows={2}
              placeholder="e.g., overpressure caused by bypassed interlock and missing pressure relief valve inspection"
              value={queryText}
              onChange={(e) => setQueryText(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'center' }}>
            <label style={{ fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={includeUnverified} onChange={(e) => setIncludeUnverified(e.target.checked)} />
              Include AI-proposed (unverified) causal edges
            </label>
            <label style={{ fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={crossSectorOnly} onChange={(e) => setCrossSectorOnly(e.target.checked)} />
              Cross-sector analogues only (exclude same NAICS)
            </label>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Ranking…' : 'Find Similar Incidents'}
            </button>
          </div>
        </form>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {meta && (
        <div className="alert alert-info" role="status">
          <strong>{meta.notice}</strong> · Latency: <span className="mono">{meta.latencyMs} ms</span> · Embedder: <span className="mono">{meta.embedderModel}</span>
        </div>
      )}

      {results && (
        results.length === 0 ? (
          <div className="empty">No matching incidents found for the selected filters.</div>
        ) : (
          results.map((r) => (
            <div className="card" key={r.incidentId}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12 }}>
                <div>
                  <h3 style={{ margin: 0 }}>{r.title}</h3>
                  <div className="meta-row mono">
                    <span>{r.agency}</span>
                    <span>NAICS {r.industryNaics || 'N/A'}</span>
                    <span>RRF={r.fusedRrfScore.toFixed(4)}</span>
                    <span>lex_rank={r.lexicalRank ?? '—'}</span>
                    <span>dense_cos={r.denseCosine?.toFixed(3) ?? '—'}</span>
                    <span>motif_jaccard={r.causalMotifJaccard?.toFixed(3) ?? '—'}</span>
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <StatusBadge status={r.verificationStatus} />
                  <button className="btn btn-sm" onClick={() => onOpenIncident(r.incidentId)}>Inspect</button>
                </div>
              </div>

              {r.sharedFailedBarriers.length > 0 && (
                <div style={{ marginTop: 10, fontSize: '0.84rem' }}>
                  <strong>Shared failed barriers:</strong> {r.sharedFailedBarriers.join(', ')}
                </div>
              )}

              {r.sharedCausalMotifs.length > 0 && (
                <div style={{ marginTop: 10 }}>
                  <strong style={{ fontSize: '0.84rem' }}>Decomposed causal-motif matches:</strong>
                  {r.sharedCausalMotifs.map((m) => (
                    <div key={`${r.incidentId}-${m.motif}-${m.matchClaimId ?? 'na'}`} style={{ marginTop: 6, padding: 8, background: 'var(--surface-alt)', borderRadius: 6, border: '1px solid var(--border)' }}>
                      <div className="mono" style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--primary)' }}>{m.motif}</div>
                      {m.queryCitation?.quoteVerbatim && (
                        <div className="quote">Anchor (p.{m.queryCitation.pageNo}): {m.queryCitation.quoteVerbatim}</div>
                      )}
                      {m.matchCitation?.quoteVerbatim && (
                        <div className="quote">Match (p.{m.matchCitation.pageNo}): {m.matchCitation.quoteVerbatim}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {r.keyDifferences.length > 0 && (
                <div className="meta-row" style={{ marginTop: 8 }}>
                  {r.keyDifferences.map((d) => (
                    <span key={`${r.incidentId}-diff-${d}`}>• {d}</span>
                  ))}
                </div>
              )}
            </div>
          ))
        )
      )}
    </div>
  );
}
