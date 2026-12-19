import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import { StatusBadge } from '../components/StatusBadge';
import type { IncidentRow } from '../types';

interface Props {
  onOpenIncident: (id: string) => void;
  onNavigate: (page: string) => void;
}

export function DashboardPage({ onOpenIncident, onNavigate }: Props) {
  const [summary, setSummary] = useState<{
    documents_count: number;
    incidents_count: number;
    verified_claims_count: number;
    needs_review_claims_count: number;
    proposed_high_claims_count: number;
    abstained_claims_count: number;
    open_contradictions_count: number;
    active_jobs_count: number;
  } | null>(null);
  const [incidents, setIncidents] = useState<IncidentRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      api.getInsights(controller.signal),
      api.listIncidents('?limit=15', controller.signal),
    ])
      .then(([ins, inc]) => {
        setSummary(ins.summary);
        setIncidents(inc.items);
      })
      .catch((e) => {
        if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Failed to load dashboard.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  if (loading) return <div className="empty" role="status">Loading dashboard metrics…</div>;
  if (error) return <div className="alert alert-error" role="alert">{error}</div>;

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Incident Intelligence Overview</h1>
          <p>Human-verified engineering findings are tracked separately from AI-proposed assertions.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => onNavigate('search')}>Hybrid Search</button>
          <button className="btn btn-primary" onClick={() => onNavigate('documents')}>Upload Report</button>
        </div>
      </div>

      {summary && (
        <div className="kpi-grid">
          <div className="kpi"><div className="label">Documents</div><div className="value">{summary.documents_count}</div></div>
          <div className="kpi"><div className="label">Incidents</div><div className="value">{summary.incidents_count}</div></div>
          <div className="kpi verified"><div className="label">Verified Claims</div><div className="value">{summary.verified_claims_count}</div></div>
          <div className="kpi review"><div className="label">Needs Review</div><div className="value">{summary.needs_review_claims_count}</div></div>
          <div className="kpi"><div className="label">AI-Proposed (High)</div><div className="value">{summary.proposed_high_claims_count}</div></div>
          <div className="kpi"><div className="label">Abstained (Gated)</div><div className="value">{summary.abstained_claims_count}</div></div>
          <div className="kpi danger"><div className="label">Open Contradictions</div><div className="value">{summary.open_contradictions_count}</div></div>
          <div className="kpi"><div className="label">Active Jobs</div><div className="value">{summary.active_jobs_count}</div></div>
        </div>
      )}

      <div className="card">
        <h2>Recent Incidents</h2>
        {incidents.length === 0 ? (
          <div className="empty">No incidents indexed yet. Upload a PDF report from the Documents page to start ingestion.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Incident</th>
                  <th>Agency</th>
                  <th>NAICS</th>
                  <th>Status</th>
                  <th>Verified / Proposed</th>
                  <th>Conflicts</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {incidents.map((inc) => (
                  <tr key={inc.id}>
                    <td><strong>{inc.title}</strong></td>
                    <td>{inc.source_agency || '—'}</td>
                    <td className="mono">{inc.industry_naics || '—'}</td>
                    <td><StatusBadge status={inc.verification_status} /></td>
                    <td className="mono">{inc.verified_claims_count ?? 0} / {inc.proposed_claims_count ?? 0}</td>
                    <td>{(inc.open_contradictions_count ?? 0) > 0 ? <span className="badge badge-rejected">{inc.open_contradictions_count} open</span> : '0'}</td>
                    <td>
                      <button className="btn btn-sm" onClick={() => onOpenIncident(inc.id)}>Inspect</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
