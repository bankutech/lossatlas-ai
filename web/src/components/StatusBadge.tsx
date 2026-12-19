export function StatusBadge({ status }: { status: string }) {
  const s = (status || '').toUpperCase();
  if (s === 'VERIFIED' || s === 'SUCCEEDED' || s === 'APPROVED') {
    return <span className="badge badge-verified">{s}</span>;
  }
  if (s === 'AI_PROPOSED_HIGH' || s === 'PROPOSED_HIGH') {
    return <span className="badge badge-proposed">AI-PROPOSED · HIGH</span>;
  }
  if (s === 'NEEDS_REVIEW' || s === 'QUEUED' || s === 'RUNNING' || s === 'OPEN') {
    return <span className="badge badge-review">{s.replaceAll('_', ' ')}</span>;
  }
  if (s === 'REJECTED' || s === 'FAILED_PERMANENT' || s === 'HIGH') {
    return <span className="badge badge-rejected">{s.replaceAll('_', ' ')}</span>;
  }
  return <span className="badge badge-abstained">{s.replaceAll('_', ' ')}</span>;
}
