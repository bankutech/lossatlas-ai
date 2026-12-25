import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { IncidentRow, SimilarIncidentResult } from '../types';

const AGENCIES = ['SYNTHETIC_DEMO', 'CSB', 'NTSB', 'OSHA', 'PHMSA', 'EPA_RMP', 'ARIA', 'OTHER'];

export function SearchPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { announce } = useAppContext();

  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [incidentFilterText, setIncidentFilterText] = useState('');

  const [anchorId, setAnchorId] = useState(() => searchParams.get('anchor') || '');
  const [queryText, setQueryText] = useState(() => searchParams.get('q') || '');
  const [mode, setMode] = useState(() => searchParams.get('mode') || 'HYBRID_CAUSAL_RRF');
  const [includeUnverified, setIncludeUnverified] = useState(() => searchParams.get('unverified') !== 'false');
  const [crossSectorOnly, setCrossSectorOnly] = useState(() => searchParams.get('cross') === 'true');
  const [selectedAgencies, setSelectedAgencies] = useState<string[]>(() => {
    const raw = searchParams.get('agencies');
    return raw ? raw.split(',').filter(Boolean) : [];
  });
  const [industryNaics, setIndustryNaics] = useState(() => searchParams.get('naics') || '');
  const [dateFrom, setDateFrom] = useState(() => searchParams.get('from') || '');
  const [dateTo, setDateTo] = useState(() => searchParams.get('to') || '');

  const [results, setResults] = useState<SimilarIncidentResult[] | null>(null);
  const [meta, setMeta] = useState<{
    notice: string;
    latencyMs: number;
    embedderModel: string;
    warning?: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const qs = new URLSearchParams({ limit: '50' });
      if (incidentFilterText.trim()) qs.set('q', incidentFilterText.trim());
      api.listIncidents(`?${qs.toString()}`, controller.signal)
        .then((r) => setIncidents(r.items))
        .catch((e) => {
          if (!isAbortError(e)) setIncidents([]);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [incidentFilterText]);

  function syncUrl() {
    const next = new URLSearchParams();
    if (anchorId) next.set('anchor', anchorId);
    if (queryText.trim()) next.set('q', queryText.trim());
    if (mode !== 'HYBRID_CAUSAL_RRF') next.set('mode', mode);
    if (!includeUnverified) next.set('unverified', 'false');
    if (crossSectorOnly) next.set('cross', 'true');
    if (selectedAgencies.length > 0) next.set('agencies', selectedAgencies.join(','));
    if (industryNaics.trim()) next.set('naics', industryNaics.trim());
    if (dateFrom) next.set('from', dateFrom);
    if (dateTo) next.set('to', dateTo);
    setSearchParams(next, { replace: true });
  }

  function toggleAgency(ag: string) {
    setSelectedAgencies((prev) => (prev.includes(ag) ? prev.filter((x) => x !== ag) : [...prev, ag]));
  }

  async function runSearch(e: React.FormEvent) {
    e.preventDefault();
    if (!anchorId && !queryText.trim()) {
      setError('Select an anchor incident or enter a search narrative.');
      return;
    }
    syncUrl();
    setBusy(true);
    setError(null);
    try {
      const res = await api.searchSimilar({
        queryIncidentId: anchorId || undefined,
        queryText: queryText.trim() || undefined,
        mode,
        includeUnverifiedEdges: includeUnverified,
        filters: {
          agencies: selectedAgencies.length > 0 ? selectedAgencies : undefined,
          industryNaics: industryNaics.trim() || undefined,
          excludeSameNaics: crossSectorOnly,
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
        },
        topK: 10,
      });
      setResults(res.results);
      setMeta({
        notice: res.epistemicNotice,
        latencyMs: res.latencyMs,
        embedderModel: res.embedderModel,
        warning: res.embeddingSpaceWarning,
      });
      announce(`Found ${res.results.length} matching incidents in ${res.latencyMs} milliseconds.`);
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
              <label htmlFor="anchorFilter">Search Anchor Options</label>
              <input
                id="anchorFilter"
                type="search"
                placeholder="Type keyword to filter dropdown…"
                value={incidentFilterText}
                onChange={(e) => setIncidentFilterText(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="anchor">Anchor Incident (for causal-motif comparison)</label>
              <select id="anchor" value={anchorId} onChange={(e) => setAnchorId(e.target.value)}>
                <option value="">— Free-text query only —</option>
                {incidents.map((inc) => (
                  <option key={inc.id} value={inc.id}>
                    {inc.title} ({inc.sourceAgency || 'OTHER'})
                  </option>
                ))}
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

          <div className="form-grid">
            <div className="field">
              <label htmlFor="fNaics">Industry NAICS Code</label>
              <input
                id="fNaics"
                type="text"
                placeholder="e.g., 325199"
                value={industryNaics}
                onChange={(e) => setIndustryNaics(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="dateFrom">Incident Date From</label>
              <input id="dateFrom" type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="dateTo">Incident Date To</label>
              <input id="dateTo" type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} />
            </div>
          </div>

          <fieldset style={{ border: '1px solid var(--border)', borderRadius: 6, padding: '8px 12px', marginBottom: 12 }}>
            <legend style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--muted)', padding: '0 6px' }}>
              Filter by Source Agencies (optional)
            </legend>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
              {AGENCIES.map((ag) => (
                <label key={ag} style={{ fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: 5 }}>
                  <input
                    type="checkbox"
                    checked={selectedAgencies.includes(ag)}
                    onChange={() => toggleAgency(ag)}
                  />
                  {ag}
                </label>
              ))}
            </div>
          </fieldset>

          <details style={{ marginBottom: 12 }}>
            <summary style={{ cursor: 'pointer', fontSize: '0.82rem', fontWeight: 600, color: 'var(--primary)' }}>
              Research / Diagnostic Retrieval Mode (Default: Hybrid 3-Channel Causal RRF)
            </summary>
            <div className="field" style={{ marginTop: 8 }}>
              <label htmlFor="mode">Retrieval Channel Mode</label>
              <select id="mode" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="HYBRID_CAUSAL_RRF">HYBRID_CAUSAL_RRF — Full 3-channel fusion (recommended)</option>
                <option value="CLASSIC_RRF">CLASSIC_RRF — Lexical FTS + Dense pgvector only</option>
                <option value="DENSE_ONLY">DENSE_ONLY — Dense vector cosine only</option>
                <option value="LEXICAL_ONLY">LEXICAL_ONLY — PostgreSQL English FTS only</option>
              </select>
            </div>
          </details>

          <div className="page-actions" style={{ justifyContent: 'space-between' }}>
            <div className="page-actions">
              <label style={{ fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={includeUnverified} onChange={(e) => setIncludeUnverified(e.target.checked)} />
                Include AI-proposed (unverified) causal edges
              </label>
              <label style={{ fontSize: '0.84rem', display: 'flex', alignItems: 'center', gap: 6 }}>
                <input type="checkbox" checked={crossSectorOnly} onChange={(e) => setCrossSectorOnly(e.target.checked)} />
                Cross-sector analogues only (exclude same NAICS)
              </label>
            </div>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              {busy ? 'Ranking…' : 'Find Similar Incidents'}
            </button>
          </div>
        </form>
      </div>

      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {meta?.warning && <div className="alert alert-warn" role="status">{meta.warning}</div>}
      {meta && (
        <div className="alert alert-info" role="status">
          <strong>{meta.notice}</strong>
          <span className="mono">
            Mode: {mode} · Latency: {meta.latencyMs} ms · Embedder: {meta.embedderModel}
          </span>
        </div>
      )}

      {results && (
        results.length === 0 ? (
          <div className="empty">No matching incidents found for the selected query and date/agency filters.</div>
        ) : (
          results.map((r, idx) => {
            const channelsMatched = [r.lexicalRank ? 1 : 0, r.denseCosine != null ? 1 : 0, r.causalMotifJaccard ? 1 : 0]
              .reduce((a, b) => a + b, 0);
            return (
              <div className="card" key={r.incidentId}>
                <div className="card-header-row">
                  <div>
                    <div className="page-actions" style={{ marginBottom: 4 }}>
                      <span className="badge badge-proposed">#{idx + 1} Match · {channelsMatched}/3 Channels</span>
                      <span className="mono" style={{ fontSize: '0.76rem', color: 'var(--subtle)' }}>
                        {r.agency} · NAICS {r.industryNaics || 'N/A'}
                      </span>
                    </div>
                    <h3 style={{ margin: 0 }}>{r.title}</h3>
                    <div className="meta-row mono" title="Raw RRF score sums 1/(60+rank) across matched channels (~0.016–0.052 typical range)">
                      <span>RRF={r.fusedRrfScore.toFixed(4)}</span>
                      <span>lex_rank={r.lexicalRank ?? '—'}</span>
                      <span>dense_cos={r.denseCosine?.toFixed(3) ?? '—'}</span>
                      <span>motif_jaccard={r.causalMotifJaccard?.toFixed(3) ?? '—'}</span>
                    </div>
                  </div>
                  <div className="page-actions">
                    <StatusBadge status={r.verificationStatus} />
                    <button type="button" className="btn btn-sm btn-primary" onClick={() => navigate(`/incidents/${r.incidentId}`)}>
                      Inspect Incident
                    </button>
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
                          <div className="quote">
                            Match (p.{m.matchCitation.pageNo}): {m.matchCitation.quoteVerbatim}{' '}
                            {m.matchClaimId && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ marginLeft: 8 }}
                                onClick={() => navigate(`/incidents/${r.incidentId}?claimId=${m.matchClaimId}&page=${m.matchCitation!.pageNo}`)}
                              >
                                View in PDF
                              </button>
                            )}
                          </div>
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
            );
          })
        )
      )}
    </div>
  );
}
