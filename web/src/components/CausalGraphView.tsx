import type { GraphEdge, GraphNode } from '../types';

interface Props {
  nodes: GraphNode[];
  edges: GraphEdge[];
  onSelectEdge: (edge: GraphEdge) => void;
}

const NODE_COLORS: Record<string, string> = {
  EQUIPMENT_CLASS: '#0f4c81',
  CHEMICAL: '#7c2d12',
  FAILURE_MECHANISM: '#9f1239',
  CONTRIBUTING_FACTOR: '#92400e',
  BARRIER_TYPE: '#065f46',
  PREVENTIVE_ACTION_TYPE: '#1e40af',
};

export function CausalGraphView({ nodes, edges, onSelectEdge }: Props) {
  if (nodes.length === 0 || edges.length === 0) {
    return <div className="empty">No graph relationships match the current filter.</div>;
  }

  const width = 760;
  const height = 340;
  const cx = width / 2;
  const cy = height / 2;
  const rx = 280;
  const ry = 122;

  const coords = new Map<string, { x: number; y: number }>();
  nodes.forEach((n, idx) => {
    const angle = (2 * Math.PI * idx) / nodes.length - Math.PI / 2;
    coords.set(n.id, {
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    });
  });

  return (
    <div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ width: '100%', height: 'auto', border: '1px solid var(--border)', borderRadius: 6, background: '#fafbfd' }}
        role="img"
        aria-label="Causal incident knowledge subgraph"
      >
        <defs>
          <marker id="arrow-v" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
            <path d="M0,0 L0,6 L7,3 z" fill="#065f46" />
          </marker>
          <marker id="arrow-p" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
            <path d="M0,0 L0,6 L7,3 z" fill="#1e40af" />
          </marker>
        </defs>

        {edges.map((e) => {
          const s = coords.get(e.source);
          const t = coords.get(e.target);
          if (!s || !t) return null;
          const isVerified = e.status === 'VERIFIED';
          const mx = (s.x + t.x) / 2;
          const my = (s.y + t.y) / 2;
          const srcLabel = nodes.find((n) => n.id === e.source)?.label ?? 'source';
          const dstLabel = nodes.find((n) => n.id === e.target)?.label ?? 'target';
          return (
            <g
              key={e.id}
              className="graph-edge-btn"
              role="button"
              tabIndex={0}
              aria-label={`${srcLabel} ${e.relation.replaceAll('_', ' ')} ${dstLabel} (${e.status})`}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectEdge(e)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                  ev.preventDefault();
                  onSelectEdge(e);
                }
              }}
            >
              <line
                x1={s.x}
                y1={s.y}
                x2={t.x}
                y2={t.y}
                stroke={isVerified ? '#065f46' : '#1e40af'}
                strokeWidth={isVerified ? 2.2 : 1.5}
                strokeDasharray={isVerified ? undefined : '6 4'}
                markerEnd={isVerified ? 'url(#arrow-v)' : 'url(#arrow-p)'}
              />
              <rect x={mx - 42} y={my - 9} width={84} height={17} rx={4} fill="#ffffff" stroke="#d8e0ea" />
              <text x={mx} y={my + 3} textAnchor="middle" fontSize="8.5" fontWeight="700" fill={isVerified ? '#065f46' : '#1e40af'}>
                {e.relation.replaceAll('_', ' ').slice(0, 14)}
              </text>
            </g>
          );
        })}

        {nodes.map((n) => {
          const p = coords.get(n.id);
          if (!p) return null;
          const color = NODE_COLORS[n.type] || '#334155';
          const short = n.label.length > 20 ? `${n.label.slice(0, 19)}…` : n.label;
          return (
            <g key={n.id}>
              <rect x={p.x - 68} y={p.y - 20} width={136} height={40} rx={8} fill="#ffffff" stroke={color} strokeWidth={2} />
              <text x={p.x} y={p.y - 3} textAnchor="middle" fontSize="10" fontWeight="700" fill="#0f172a">
                {short}
              </text>
              <text x={p.x} y={p.y + 11} textAnchor="middle" fontSize="7.5" fill={color}>
                {n.type.replaceAll('_', ' ')}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="meta-row" style={{ marginTop: 8 }}>
        <span>● Solid emerald edge = <strong>Human-VERIFIED</strong></span>
        <span>┄ Dashed blue edge = <strong>AI-Proposed (Unverified)</strong></span>
        <span>Click an edge label to jump to its source citation.</span>
      </div>
    </div>
  );
}
