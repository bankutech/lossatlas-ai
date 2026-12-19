import { useEffect, useState } from 'react';
import { api, isAbortError } from '../api/client';
import { CausalGraphView } from '../components/CausalGraphView';
import { PdfEvidenceViewer } from '../components/PdfEvidenceViewer';
import { StatusBadge } from '../components/StatusBadge';
import type { ClaimItem, GraphEdge, GraphNode, IncidentRow } from '../types';

export function IncidentDetailPage({ incidentId, onBack }: { incidentId: string; onBack: () => void }) {
  const [incident, setIncident] = useState<(IncidentRow & { document_title?: string; page_count?: number }) | null>(null);
  const [claims, setClaims] = useState<ClaimItem[]>([]);
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [selectedClaim, setSelectedClaim] = useState<ClaimItem | null>(null);
  const [includeAbstained, setIncludeAbstained] = useState(false);
  const [includeProposedGraph, setIncludeProposedGraph] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading((prev) => (incident?.id === incidentId ? prev : true));
    Promise.all([
      api.getIncident(incidentId, includeAbstained, controller.signal),
      api.getIncidentGraph(incidentId, includeProposedGraph, controller.signal),
    ])
      .then(([det, graph]) => {
        setIncident(det.incident);
        setClaims(det.claims);
        setNodes(graph.nodes);
        setEdges(graph.edges);
        setSelectedClaim((prev) =>
          prev && det.claims.some((c) => c.id === prev.id) ? prev : (det.claims[0] ?? null),
        );
      })
      .catch((e) => {
        if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Unable to load incident.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [incidentId, includeAbstained, includeProposedGraph]);

  if (loading) return <div className="empty" role="status">Loading incident claims and evidence graph…</div>;
  if (error || !incident) return <div className="alert alert-error" role="alert">{error || 'Incident not found.'}</div>;

  function handleEdgeSelect(edge: GraphEdge) {
    const match = claims.find((c) => c.id === edge.claim_id);
    if (match) setSelectedClaim(match);
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <button className="btn btn-sm" onClick={onBack} style={{ marginBottom: 8 }}>← Back to overview</button>
          <h1>{incident.title}</h1>
          <div className="meta-row">
            <span>Agency: <strong>{incident.source_agency}</strong></span>
            <span>NAICS: <strong className="mono">{incident.industry_naics || 'N/A'}</strong></span>
            <span>License: <strong className="mono">{incident.license_tag}</strong></span>
            <StatusBadge status={incident.verification_status} />
          </div>
        </div>
      </div>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>Causal &amp; Barrier Subgraph</h2>
          <label style={{ fontSize: '0.82rem', display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={includeProposedGraph} onChange={(e) => setIncludeProposedGraph(e.target.checked)} />
            Show unverified AI-proposed edges
          </label>
        </div>
        <CausalGraphView nodes={nodes} edges={edges} onSelectEdge={handleEdgeSelect} />
      </div>

      <div className="split-pane" style={{ marginTop: 14 }}>
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>Extracted Claims ({claims.length})</h2>
            <label style={{ fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={includeAbstained} onChange={(e) => setIncludeAbstained(e.target.checked)} />
              Show abstained
            </label>
          </div>
          {claims.length === 0 ? (
            <div className="empty">No claims available.</div>
          ) : (
            claims.map((c) => (
              <button
                type="button"
                key={c.id}
                aria-pressed={selectedClaim?.id === c.id}
                className={`claim-item ${selectedClaim?.id === c.id ? 'selected' : ''}`}
                onClick={() => setSelectedClaim(c)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                  <strong style={{ fontSize: '0.86rem' }}>
                    {c.subject_label} <span style={{ color: 'var(--primary)' }}>[{c.predicate}]</span> {c.object_label}
                  </strong>
                  <StatusBadge status={c.verification_status} />
                </div>
                <div className="meta-row mono">
                  <span>{c.claim_kind}</span>
                  <span>p.{c.citation?.page_no ?? '?'}</span>
                  <span>span={(c.span_match_score * 100).toFixed(0)}%</span>
                  <span>entail={c.nli_entail_prob?.toFixed(2) ?? '—'}</span>
                  <span>s={c.nonconformity_score?.toFixed(2) ?? '—'}</span>
                  <span>{c.conformal_band}</span>
                </div>
                {c.citation?.quote_verbatim && <div className="quote">{c.citation.quote_verbatim}</div>}
              </button>
            ))
          )}
        </div>

        <div>
          {incident.document_id && selectedClaim?.citation?.document_version_id ? (
            <PdfEvidenceViewer
              documentId={incident.document_id}
              versionId={selectedClaim.citation.document_version_id}
              pageNo={selectedClaim.citation.page_no}
              bbox={selectedClaim.citation.bbox}
              quote={selectedClaim.citation.quote_verbatim}
            />
          ) : (
            <div className="empty">Select any claim with a PDF span citation to inspect the original report page.</div>
          )}
        </div>
      </div>
    </div>
  );
}
