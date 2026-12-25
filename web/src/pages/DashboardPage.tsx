import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, isAbortError } from '../api/client';
import { DashboardSkeleton } from '../components/Skeleton';
import { StatusBadge } from '../components/StatusBadge';
import { useAppContext } from '../context/AppContext';
import type { IncidentRow, Role } from '../types';

export function DashboardPage({ role }: { role: Role }) {
  const navigate = useNavigate();
  const { summary, systemStatus, refreshBadges, notify } = useAppContext();
  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [agencyFilter, setAgencyFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const qs = new URLSearchParams();
      qs.set('limit', '15');
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      if (agencyFilter) qs.set('agency', agencyFilter);

      refreshBadges();
      api.listIncidents(`?${qs.toString()}`, controller.signal)
        .then((inc) => {
          setIncidents(inc.items);
          setNextCursor(inc.nextCursor ?? null);
          setError(null);
        })
        .catch((e) => {
          if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Failed to load incidents.');
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, agencyFilter, refreshBadges]);

  async function loadMore() {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const qs = new URLSearchParams({ limit: '15', cursor: nextCursor });
      if (searchQuery.trim()) qs.set('q', searchQuery.trim());
      if (agencyFilter) qs.set('agency', agencyFilter);
      const res = await api.listIncidents(`?${qs.toString()}`);
      setIncidents((prev) => [...prev, ...res.items]);
      setNextCursor(res.nextCursor ?? null);
    } catch (e) {
      notify('error', e instanceof Error ? e.message : 'Failed to load more incidents.');
    } finally {
      setLoadingMore(false);
    }
  }

  if (loading) return <DashboardSkeleton />;
  if (error) return <div className="alert alert-error" role="alert">{error}</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Incident Intelligence Overview</h1>
          <p>Human-verified engineering findings are tracked strictly separately from AI-proposed assertions.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={() => navigate('/search')}>Hybrid Search</button>
          <button type="button" className="btn btn-primary" onClick={() => navigate('/documents')}>Upload Report</button>
        </div>
      </div>

      {systemStatus?.degradedFallback && (
        <div className="alert alert-warn" role="status">
          <div>
            <strong>AI Fallback Mode Active:</strong> Semantic search &amp; entailment are running on CPU heuristics (
            <code>{systemStatus.embedderModel || 'lexical-hash'}</code> / <code>{systemStatus.verifierModel || 'heuristic'}</code>). Configure <code>BAAI/bge-small-en-v1.5</code> &amp; <code>DeBERTa-v3</code> for full neural recall.
          </div>
        </div>
      )}

      {(systemStatus?.mismatchedEmbedderDocsCount ?? 0) > 0 && (
        <div className="alert alert-warn" role="status">
          <div>
            <strong>Embedding Model Drift Detected:</strong> {systemStatus!.mismatchedEmbedderDocsCount} incident(s) use a previous embedding model vector space.
          </div>
          {role === 'ADMIN' && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => navigate('/admin')}
            >
              Manage in Admin
            </button>
          )}
        </div>
      )}

      {summary && (
        <div className="kpi-grid">
          <button type="button" className="kpi" onClick={() => navigate('/documents')}>
            <div className="label">Documents</div>
            <div className="value">{summary.documentsCount}</div>
          </button>
          <button type="button" className="kpi" onClick={() => navigate('/search')}>
            <div className="label">Incidents</div>
            <div className="value">{summary.incidentsCount}</div>
          </button>
          <button type="button" className="kpi verified" onClick={() => navigate('/insights')}>
            <div className="label">Verified Claims</div>
            <div className="value">{summary.verifiedClaimsCount}</div>
          </button>
          <button
            type="button"
            className="kpi review"
            onClick={() => navigate(role === 'REVIEWER' || role === 'ADMIN' ? '/reviews' : '/insights')}
          >
            <div className="label">Needs Review</div>
            <div className="value">{summary.needsReviewClaimsCount}</div>
          </button>
          <button type="button" className="kpi" onClick={() => navigate('/insights')}>
            <div className="label">AI-Proposed (High)</div>
            <div className="value">{summary.proposedHighClaimsCount}</div>
          </button>
          <button type="button" className="kpi danger" onClick={() => navigate('/insights?tab=contradictions')}>
            <div className="label">Open Contradictions</div>
            <div className="value">{summary.openContradictionsCount}</div>
          </button>
          <button type="button" className="kpi" onClick={() => navigate('/documents')}>
            <div className="label">Active / Failed Jobs</div>
            <div className="value">
              {summary.activeJobsCount} / {summary.failedPermanentJobsCount}
            </div>
          </button>
        </div>
      )}

      <div className="card">
        <div className="card-header-row">
          <h2 style={{ margin: 0 }}>Indexed Incidents</h2>
          <div className="page-actions">
            <input
              aria-label="Filter incidents by title or facility"
              type="search"
              placeholder="Filter incidents…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
            />
            <select
              aria-label="Filter incidents by agency"
              value={agencyFilter}
              onChange={(e) => setAgencyFilter(e.target.value)}
              style={{ padding: '6px 10px', borderRadius: 6, border: '1px solid var(--border-strong)', fontSize: '0.84rem' }}
            >
              <option value="">All agencies</option>
              <option value="SYNTHETIC_DEMO">SYNTHETIC_DEMO</option>
              <option value="CSB">CSB</option>
              <option value="NTSB">NTSB</option>
              <option value="OSHA">OSHA</option>
              <option value="PHMSA">PHMSA</option>
              <option value="EPA_RMP">EPA_RMP</option>
              <option value="ARIA">ARIA</option>
              <option value="OTHER">OTHER</option>
            </select>
          </div>
        </div>

        {incidents.length === 0 ? (
          <div className="empty">
            <strong>No incidents indexed yet.</strong>
            <div style={{ marginTop: 8, fontSize: '0.84rem' }}>
              Start by uploading a public-domain or synthetic incident PDF under <strong>Documents &amp; Upload</strong>, then verify extracted causal claims in the <strong>Review Queue</strong>.
            </div>
            <div style={{ marginTop: 12 }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => navigate('/documents')}>
                Go to Documents &amp; Upload
              </button>
            </div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="responsive-table">
              <thead>
                <tr>
                  <th>Incident</th>
                  <th>Agency</th>
                  <th>NAICS</th>
                  <th>Status</th>
                  <th>Verification Progress (Verified / Proposed)</th>
                  <th>Conflicts</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {incidents.map((inc) => {
                  const total = Math.max(1, inc.verifiedClaimsCount + inc.proposedClaimsCount);
                  const vPct = (inc.verifiedClaimsCount / total) * 100;
                  const pPct = (inc.proposedClaimsCount / total) * 100;
                  return (
                    <tr key={inc.id}>
                      <td data-label="Incident"><strong>{inc.title}</strong></td>
                      <td data-label="Agency">{inc.sourceAgency || '—'}</td>
                      <td data-label="NAICS" className="mono">{inc.industryNaics || '—'}</td>
                      <td data-label="Status"><StatusBadge status={inc.verificationStatus} /></td>
                      <td data-label="Verification" style={{ minWidth: 160 }}>
                        <div className="mono" style={{ fontSize: '0.78rem', marginBottom: 4 }}>
                          {inc.verifiedClaimsCount} verified / {inc.proposedClaimsCount} proposed
                        </div>
                        <div className="bar-track" aria-hidden="true">
                          <div className="bar-fill-verified" style={{ width: `${vPct}%` }} />
                          <div className="bar-fill-proposed" style={{ width: `${pPct}%` }} />
                        </div>
                      </td>
                      <td data-label="Conflicts">
                        {inc.openContradictionsCount > 0 ? (
                          <span className="badge badge-rejected">{inc.openContradictionsCount} open</span>
                        ) : (
                          '0'
                        )}
                      </td>
                      <td data-label="Action">
                        <button type="button" className="btn btn-sm" onClick={() => navigate(`/incidents/${inc.id}`)}>
                          Inspect Incident
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button type="button" className="btn" disabled={loadingMore} onClick={loadMore}>
              {loadingMore ? 'Loading more…' : 'Load More Incidents'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
