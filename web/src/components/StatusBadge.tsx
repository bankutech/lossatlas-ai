function BadgeGlyph({ kind }: { kind: 'check' | 'sparkle' | 'clock' | 'spinner' | 'open' | 'cross' | 'minus' }) {
  if (kind === 'spinner') {
    return <span className="badge-dot-running" aria-hidden="true" />;
  }
  if (kind === 'check') {
    return (
      <svg className="badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <path d="M3 8.5l3.2 3.2L13 4.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (kind === 'sparkle') {
    return (
      <svg className="badge-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 1l1.7 4.3L14 7l-4.3 1.7L8 13l-1.7-4.3L2 7l4.3-1.7z" />
      </svg>
    );
  }
  if (kind === 'clock') {
    return (
      <svg className="badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <circle cx="8" cy="8" r="6" />
        <path d="M8 4.8v3.5l2.4 1.4" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === 'open') {
    return (
      <svg className="badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M8 3.5v5M8 11.5v.8" strokeLinecap="round" />
        <circle cx="8" cy="8" r="6" />
      </svg>
    );
  }
  if (kind === 'cross') {
    return (
      <svg className="badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg className="badge-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M3.5 8h9" strokeLinecap="round" />
    </svg>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const s = (status || '').toUpperCase();

  if (s === 'VERIFIED' || s === 'SUCCEEDED' || s === 'APPROVED' || s === 'RESOLVED_A_WINS' || s === 'RESOLVED_B_WINS') {
    return (
      <span className="badge badge-verified">
        <BadgeGlyph kind="check" />
        <span>{s.replaceAll('_', ' ')}</span>
      </span>
    );
  }
  if (s === 'AI_PROPOSED_HIGH' || s === 'PROPOSED_HIGH') {
    return (
      <span className="badge badge-proposed">
        <BadgeGlyph kind="sparkle" />
        <span>AI-PROPOSED · HIGH</span>
      </span>
    );
  }
  if (s === 'RUNNING') {
    return (
      <span className="badge badge-queued">
        <BadgeGlyph kind="spinner" />
        <span>RUNNING</span>
      </span>
    );
  }
  if (s === 'QUEUED') {
    return (
      <span className="badge badge-queued">
        <BadgeGlyph kind="clock" />
        <span>QUEUED</span>
      </span>
    );
  }
  if (s === 'OPEN') {
    return (
      <span className="badge badge-open">
        <BadgeGlyph kind="open" />
        <span>OPEN CONFLICT</span>
      </span>
    );
  }
  if (s === 'NEEDS_REVIEW' || s === 'FAILED_RETRYABLE' || s === 'DRAFT' || s === 'MEDIUM') {
    return (
      <span className="badge badge-review">
        <BadgeGlyph kind="clock" />
        <span>{s.replaceAll('_', ' ')}</span>
      </span>
    );
  }
  if (s === 'REJECTED' || s === 'FAILED_PERMANENT' || s === 'HIGH') {
    return (
      <span className="badge badge-rejected">
        <BadgeGlyph kind="cross" />
        <span>{s.replaceAll('_', ' ')}</span>
      </span>
    );
  }
  return (
    <span className="badge badge-abstained">
      <BadgeGlyph kind="minus" />
      <span>{s.replaceAll('_', ' ')}</span>
    </span>
  );
}
