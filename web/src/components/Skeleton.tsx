export function DashboardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading overview metrics">
      <div className="kpi-grid">
        {['k1', 'k2', 'k3', 'k4', 'k5', 'k6'].map((id) => (
          <div key={id} className="kpi">
            <div className="skeleton-block" style={{ height: 12, width: '60%', marginBottom: 10 }} />
            <div className="skeleton-block" style={{ height: 28, width: '40%' }} />
          </div>
        ))}
      </div>
      <div className="card">
        <div className="skeleton-block" style={{ height: 20, width: '35%', marginBottom: 16 }} />
        <div className="skeleton-block" style={{ height: 42, width: '100%', marginBottom: 8 }} />
        <div className="skeleton-block" style={{ height: 42, width: '100%', marginBottom: 8 }} />
        <div className="skeleton-block" style={{ height: 42, width: '100%' }} />
      </div>
    </div>
  );
}

export function SplitPaneSkeleton({ label = 'Loading workspace module…' }: { label?: string }) {
  return (
    <div aria-busy="true" aria-label={label}>
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="skeleton-block" style={{ height: 24, width: '45%', marginBottom: 10 }} />
        <div className="skeleton-block" style={{ height: 14, width: '70%' }} />
      </div>
      <div className="split-pane">
        <div className="card">
          <div className="skeleton-block" style={{ height: 84, width: '100%', marginBottom: 10 }} />
          <div className="skeleton-block" style={{ height: 84, width: '100%', marginBottom: 10 }} />
          <div className="skeleton-block" style={{ height: 84, width: '100%' }} />
        </div>
        <div className="card">
          <div className="skeleton-block" style={{ height: 340, width: '100%' }} />
        </div>
      </div>
    </div>
  );
}
