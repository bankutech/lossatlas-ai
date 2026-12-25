import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, isAbortError } from '../api/client';
import { CausalGraphView } from '../components/CausalGraphView';
import { PdfEvidenceViewer } from '../components/PdfEvidenceViewer';
import { SplitPaneSkeleton } from '../components/Skeleton';
import { StatusBadge } from '../components/StatusBadge';
import type { ClaimItem, ClaimProvenanceResponse, GraphEdge, GraphNode, IncidentDetail } from '../types';

export function IncidentDetailPage() {
  const { id: routeId } = useParams<{ id: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const incidentId = routeId || '';
  const initialClaimId = searchParams.get('claimId');
  const initialPage = Number.parseInt(searchParams.get('page') || '', 10);

  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [claims, setClaims] = useState<ClaimItem[]>([]);
  const [nodes, setNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [selectedClaim, setSelectedClaim] = useState<ClaimItem | null>(null);
  const [activePageOverride, setActivePageOverride] = useState<number | null>(Number.isFinite(initialPage) ? initialPage : null);
  const [provenance, setProvenance] = useState<ClaimProvenanceResponse | null>(null);
  const [includeAbstained, setIncludeAbstained] = useState(false);
  const [includeProposedGraph, setIncludeProposedGraph] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!incidentId) return;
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
        setSelectedClaim((prev) => {
          if (initialClaimId) {
            const target = det.claims.find((c) => c.id === initialClaimId);
            if (target) return target;
          }
          if (prev && det.claims.some((c) => c.id === prev.id)) return prev;
          return det.claims[0] ?? null;
        });
      })
      .catch((e) => {
        if (!isAbortError(e)) setError(e instanceof Error ? e.message : 'Unable to load incident.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [incidentId, includeAbstained, includeProposedGraph, initialClaimId]);

  useEffect(() => {
    if (!selectedClaim) {
      setProvenance(null);
      return;
    }
    const controller = new AbortController();
    api.getClaimProvenance(selectedClaim.id, controller.signal)
      .then(setProvenance)
      .catch((err) => {
        if (!isAbortError(err)) setProvenance(null);
      });
    return () => controller.abort();
  }, [selectedClaim?.id]);

  if (loading) return <SplitPaneSkeleton label="Loading incident claims and causal graph…" />;
  if (error || !incident) return <div className="alert alert-error" role="alert">{error || 'Incident not found.'}</div>;

  function selectClaim(claim: ClaimItem, targetPage?: number) {
    setSelectedClaim(claim);
    const pg = targetPage ?? claim.citation?.pageNo ?? null;
    setActivePageOverride(pg);
    const next = new URLSearchParams(searchParams);
    next.set('claimId', claim.id);
    if (pg) next.set('page', String(pg));
    setSearchParams(next, { replace: true });
  }

  function handleEdgeSelect(edge: GraphEdge) {
    const match = claims.find((c) => c.id === edge.claimId);
    if (match) selectClaim(match);
  }

  const pdfPageToShow = activePageOverride ?? selectedClaim?.citation?.pageNo ?? 1;

  return (
    <div>
      <div className="page-header">
        <div>
          <button type="button" className="btn btn-sm" onClick={() => navigate(-1)} style={{ marginBottom: 8 }}>
            ← Back
          </button>
          <h1>{incident.title}</h1>
          <div className="meta-row">
            <span>Agency: <strong>{incident.sourceAgency || 'N/A'}</strong></span>
            <span>NAICS: <strong className="mono">{incident.industryNaics || 'N/A'}</strong></span>
            <span>License: <strong className="mono">{incident.licenseTag || 'N/A'}</strong></span>
            {incident.incidentDate && <span>Date: <strong className="mono">{String(incident.incidentDate).slice(0, 10)}</strong></span>}
            <StatusBadge status={incident.verificationStatus} />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header-row">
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
          <div className="card-header-row">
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
                onClick={() => selectClaim(c)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'center' }}>
                  <strong style={{ fontSize: '0.86rem' }}>
                    {c.subjectLabel} <span style={{ color: 'var(--primary)' }}>[{c.predicate}]</span> {c.objectLabel}
                  </strong>
                  <StatusBadge status={c.verificationStatus} />
                </div>
                <div className="meta-row mono">
                  <span>{c.claimKind}</span>
                  <span>p.{c.citation?.pageNo ?? '?'}</span>
                  {c.citationCount > 1 && <span>({c.citationCount} spans)</span>}
                  <span>span={(c.spanMatchScore * 100).toFixed(0)}%</span>
                  <span>entail={c.nliEntailProb?.toFixed(2) ?? '—'}</span>
                  <span>s={c.nonconformityScore?.toFixed(2) ?? '—'}</span>
                  <span>{c.conformalBand}</span>
                </div>
                {c.citation?.quoteVerbatim && <div className="quote">{c.citation.quoteVerbatim}</div>}
              </button>
            ))
          )}
        </div>

        <div>
          {incident.documentId && selectedClaim?.citation?.documentVersionId ? (
            <>
              <PdfEvidenceViewer
                documentId={incident.documentId}
                versionId={selectedClaim.citation.documentVersionId}
                pageNo={pdfPageToShow}
                bbox={pdfPageToShow === selectedClaim.citation.pageNo ? selectedClaim.citation.bbox : null}
                quote={selectedClaim.citation.quoteVerbatim}
              />

              {provenance && (
                <div className="card" style={{ marginTop: 14 }}>
                  <h3>Claim Provenance &amp; Audit History</h3>
                  {provenance.evidenceSpans.length > 0 && (
                    <div style={{ marginBottom: 10 }}>
                      <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--muted)', marginBottom: 6 }}>
                        Evidence Spans ({provenance.evidenceSpans.length}):
                      </div>
                      {provenance.evidenceSpans.map((sp) => (
                        <div key={sp.id} style={{ padding: 8, border: '1px solid var(--border)', borderRadius: 6, marginBottom: 6, background: 'var(--surface-alt)' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <span className="mono" style={{ fontSize: '0.75rem' }}>Page {sp.pageNo} (chars {sp.charStart}..{sp.charEnd})</span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => selectClaim(selectedClaim, sp.pageNo)}
                            >
                              Jump to p.{sp.pageNo}
                            </button>
                          </div>
                          <div className="quote" style={{ marginTop: 4 }}>{sp.quoteVerbatim}</div>
                        </div>
                      ))}
                    </div>
                  )}

                  <div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--muted)', marginBottom: 6 }}>
                      Human Review Decisions ({provenance.decisions.length}):
                    </div>
                    {provenance.decisions.length === 0 ? (
                      <div style={{ fontSize: '0.8rem', color: 'var(--subtle)' }}>No human review actions recorded yet.</div>
                    ) : (
                      provenance.decisions.map((d) => (
                        <div key={d.id} style={{ fontSize: '0.8rem', padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                          <strong>{d.reviewerName}</strong> · <span className="mono">{d.decision}</span> ({d.previousStatus} → {d.newStatus})
                          <div style={{ color: 'var(--muted)', marginTop: 2 }}>{d.rationale}</div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="empty">Select any claim with a PDF span citation to inspect the original report page and full provenance.</div>
          )}
        </div>
      </div>
    </div>
  );
}
