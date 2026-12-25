import { createPortal } from 'react-dom';

export function ReviewerGuideModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div className="modal-overlay" role="dialog" aria-modal="true" aria-labelledby="guide-modal-title">
      <div className="modal-card">
        <div className="card-header-row">
          <h2 id="guide-modal-title" style={{ margin: 0 }}>Epistemic Safety &amp; Reviewer Guide</h2>
          <button type="button" className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
        <p style={{ fontSize: '0.86rem', color: 'var(--muted)', marginTop: 6 }}>
          LossAtlas AI enforces strict separation between machine extractions and human-approved engineering truth.
        </p>

        <div className="card" style={{ marginBottom: 10 }}>
          <h3>Conformal Verification Statuses</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.84rem', lineHeight: 1.6 }}>
            <li><strong>AI-Proposed (High):</strong> Low nonconformity score (high span + NLI alignment), still unverified until a Reviewer signs off.</li>
            <li><strong>Needs Review:</strong> Borderline or contested claim prioritized first in Review Queue for careful inspection.</li>
            <li><strong>Abstained:</strong> High uncertainty / weak grounding — withheld from causal graphs and checklists by default.</li>
            <li><strong>Verified:</strong> Explicitly signed off by an authorized human Reviewer against original verbatim PDF spans.</li>
          </ul>
        </div>

        <div className="card" style={{ marginBottom: 10 }}>
          <h3>Governance Rules</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.84rem', lineHeight: 1.6 }}>
            <li><strong>Four-Eyes Segregation:</strong> An engineer who uploaded or authored a claim cannot verify their own proposal.</li>
            <li><strong>Immutable Audit Trail:</strong> Every decision requires a rationale (&gt;= 5 chars) and writes to an append-only PostgreSQL table.</li>
            <li><strong>Hybrid Search Scores:</strong> RRF fusion combines Lexical, Dense pgvector Cosine, and Causal-Motif Jaccard channels (top matches typically score ~0.03–0.05 in raw RRF units).</li>
          </ul>
        </div>

        <div className="card">
          <h3>Contradiction Resolutions</h3>
          <ul style={{ margin: 0, paddingLeft: 18, fontSize: '0.84rem', lineHeight: 1.6 }}>
            <li><strong>Claim A / B Wins:</strong> Designates the authoritative engineering assertion when versions or reports conflict.</li>
            <li><strong>Keep Both (Qualified Coexist):</strong> Both figures apply under distinct conditions (e.g., operating vs. relief set pressure).</li>
            <li><strong>False Positive:</strong> Extractor paired unrelated entities; safely dismisses the conflict alert.</li>
          </ul>
        </div>
      </div>
    </div>,
    document.body,
  );
}
