import { useMemo, useRef, useState } from 'react';
import { StatusBadge } from './StatusBadge';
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

function computeLayeredLayout(nodes: GraphNode[], edges: GraphEdge[]) {
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of edges) {
    if (e.source === e.target) continue;
    adj.get(e.source)?.push(e.target);
    inDegree.set(e.target, (inDegree.get(e.target) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue = nodes.filter((n) => (inDegree.get(n.id) ?? 0) === 0).map((n) => n.id);
  for (const id of queue) layer.set(id, 0);

  let head = 0;
  const visited = new Set<string>();
  while (head < queue.length) {
    const u = queue[head++];
    if (visited.has(u)) continue;
    visited.add(u);
    const curL = layer.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const nextL = Math.min(4, curL + 1);
      if ((layer.get(v) ?? -1) < nextL) layer.set(v, nextL);
      const deg = (inDegree.get(v) ?? 1) - 1;
      inDegree.set(v, deg);
      if (deg <= 0) queue.push(v);
    }
  }

  for (const n of nodes) {
    if (!layer.has(n.id)) layer.set(n.id, 1);
  }

  const buckets = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    const l = layer.get(n.id) ?? 0;
    const arr = buckets.get(l) ?? [];
    arr.push(n);
    buckets.set(l, arr);
  }

  const colKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
  const maxRows = Math.max(1, ...Array.from(buckets.values()).map((b) => b.length));
  const colSpacing = Math.max(220, Math.min(280, Math.floor(780 / Math.max(1, colKeys.length - 1 || 1))));
  const width = Math.max(760, 180 + Math.max(0, colKeys.length - 1) * colSpacing);
  const rowHeight = 82;
  const height = Math.max(280, maxRows * rowHeight + 80);

  const coords = new Map<string, { x: number; y: number }>();
  colKeys.forEach((colKey, colIdx) => {
    const group = buckets.get(colKey) ?? [];
    const x = colKeys.length === 1 ? width / 2 : 110 + colIdx * colSpacing;
    const stepY = height / (group.length + 1);
    group.forEach((node, rowIdx) => {
      coords.set(node.id, { x, y: (rowIdx + 1) * stepY });
    });
  });

  return { width, height, coords };
}

export function CausalGraphView({ nodes, edges, onSelectEdge }: Props) {
  const [viewMode, setViewMode] = useState<'svg' | 'table'>('svg');
  const edgeBtnRefs = useRef<Array<SVGGElement | null>>([]);

  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const layout = useMemo(() => computeLayeredLayout(nodes, edges), [nodes, edges]);

  if (nodes.length === 0 || edges.length === 0) {
    return <div className="empty">No graph relationships match the current filter.</div>;
  }

  function handleEdgeKeyDown(ev: React.KeyboardEvent, idx: number, edge: GraphEdge) {
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onSelectEdge(edge);
      return;
    }
    let nextIdx = -1;
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') nextIdx = (idx + 1) % edges.length;
    else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') nextIdx = (idx - 1 + edges.length) % edges.length;
    else if (ev.key === 'Home') nextIdx = 0;
    else if (ev.key === 'End') nextIdx = edges.length - 1;
    if (nextIdx >= 0) {
      ev.preventDefault();
      edgeBtnRefs.current[nextIdx]?.focus();
    }
  }

  return (
    <div>
      <div className="card-header-row" style={{ marginBottom: 8 }}>
        <div className="meta-row" style={{ marginTop: 0 }}>
          <span>● Solid emerald = <strong>Human-VERIFIED</strong></span>
          <span>┄ Dashed blue = <strong>AI-Proposed (Unverified)</strong></span>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className={`btn btn-sm ${viewMode === 'svg' ? 'btn-primary' : ''}`}
            aria-pressed={viewMode === 'svg'}
            onClick={() => setViewMode('svg')}
          >
            DAG Graph View
          </button>
          <button
            type="button"
            className={`btn btn-sm ${viewMode === 'table' ? 'btn-primary' : ''}`}
            aria-pressed={viewMode === 'table'}
            onClick={() => setViewMode('table')}
          >
            Accessible Edge Table ({edges.length})
          </button>
        </div>
      </div>

      {viewMode === 'svg' && (
        <>
          <div className="graph-svg-desktop">
            <svg
              viewBox={`0 0 ${layout.width} ${layout.height}`}
              className="graph-svg"
              role="img"
              aria-label={`Causal incident knowledge subgraph with ${nodes.length} nodes and ${edges.length} edges`}
            >
              <defs>
                <marker id="arrow-v" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                  <path d="M0,0 L0,6 L7,3 z" fill="#065f46" />
                </marker>
                <marker id="arrow-p" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                  <path d="M0,0 L0,6 L7,3 z" fill="#1e40af" />
                </marker>
              </defs>

              {edges.map((e, idx) => {
                const s = layout.coords.get(e.source);
                const t = layout.coords.get(e.target);
                if (!s || !t) return null;
                const isVerified = e.status === 'VERIFIED';
                const curveOffset = ((idx % 3) - 1) * 26;
                const mx = (s.x + t.x) / 2;
                const my = (s.y + t.y) / 2 + curveOffset;
                const srcLabel = nodeMap.get(e.source)?.label ?? 'source';
                const dstLabel = nodeMap.get(e.target)?.label ?? 'target';
                const relText = e.relation.replaceAll('_', ' ');

                return (
                  <g
                    key={e.id}
                    ref={(el) => {
                      edgeBtnRefs.current[idx] = el;
                    }}
                    className="graph-edge-btn"
                    role="button"
                    tabIndex={0}
                    aria-label={`${srcLabel} ${relText} ${dstLabel} (${e.status}${e.pageNo ? `, p.${e.pageNo}` : ''})`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => onSelectEdge(e)}
                    onKeyDown={(ev) => handleEdgeKeyDown(ev, idx, e)}
                  >
                    <title>{`${srcLabel} --[${relText}]--> ${dstLabel}${e.quote ? `\nQuote: ${e.quote}` : ''}`}</title>
                    <path
                      d={`M ${s.x} ${s.y} Q ${mx} ${my} ${t.x} ${t.y}`}
                      fill="none"
                      stroke={isVerified ? '#065f46' : '#1e40af'}
                      strokeWidth={isVerified ? 2.2 : 1.5}
                      strokeDasharray={isVerified ? undefined : '6 4'}
                      markerEnd={isVerified ? 'url(#arrow-v)' : 'url(#arrow-p)'}
                    />
                    <rect x={mx - 54} y={my - 10} width={108} height={19} rx={4} fill="#ffffff" stroke={isVerified ? '#6ee7b7' : '#93c5fd'} />
                    <text x={mx} y={my + 3} textAnchor="middle" fontSize="9" fontWeight="700" fill={isVerified ? '#065f46' : '#1e40af'}>
                      {relText.length > 18 ? `${relText.slice(0, 17)}…` : relText}
                    </text>
                  </g>
                );
              })}

              {nodes.map((n) => {
                const p = layout.coords.get(n.id);
                if (!p) return null;
                const color = NODE_COLORS[n.type] || '#334155';
                const short = n.label.length > 22 ? `${n.label.slice(0, 21)}…` : n.label;
                return (
                  <g key={n.id}>
                    <title>{`${n.label} (${n.type.replaceAll('_', ' ')})`}</title>
                    <rect x={p.x - 78} y={p.y - 22} width={156} height={44} rx={8} fill="#ffffff" stroke={color} strokeWidth={2} />
                    <text x={p.x} y={p.y - 4} textAnchor="middle" fontSize="10.5" fontWeight="700" fill="#0f172a">
                      {short}
                    </text>
                    <text x={p.x} y={p.y + 11} textAnchor="middle" fontSize="8" fill={color}>
                      {n.type.replaceAll('_', ' ')}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          <div className="graph-mobile-list" aria-label="Causal relationships list">
            {edges.map((e) => {
              const srcLabel = nodeMap.get(e.source)?.label ?? e.source;
              const dstLabel = nodeMap.get(e.target)?.label ?? e.target;
              return (
                <button
                  key={e.id}
                  type="button"
                  className="claim-item"
                  onClick={() => onSelectEdge(e)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong>{srcLabel} [{e.relation.replaceAll('_', ' ')}] {dstLabel}</strong>
                    <StatusBadge status={e.status} />
                  </div>
                  {e.pageNo && <div className="meta-row mono">Page {e.pageNo}</div>}
                </button>
              );
            })}
          </div>
        </>
      )}

      {viewMode === 'table' && (
        <div className="table-wrap">
          <table className="responsive-table">
            <thead>
              <tr>
                <th>Source Entity</th>
                <th>Relation</th>
                <th>Target Entity</th>
                <th>Status</th>
                <th>Weight</th>
                <th>Inspect</th>
              </tr>
            </thead>
            <tbody>
              {edges.map((e) => {
                const src = nodeMap.get(e.source);
                const dst = nodeMap.get(e.target);
                return (
                  <tr key={e.id}>
                    <td data-label="Source">
                      <strong>{src?.label ?? e.source}</strong>
                      <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--subtle)' }}>{src?.type}</div>
                    </td>
                    <td data-label="Relation" className="mono">{e.relation.replaceAll('_', ' ')}</td>
                    <td data-label="Target">
                      <strong>{dst?.label ?? e.target}</strong>
                      <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--subtle)' }}>{dst?.type}</div>
                    </td>
                    <td data-label="Status"><StatusBadge status={e.status} /></td>
                    <td data-label="Weight" className="mono">{e.weight.toFixed(1)}</td>
                    <td data-label="Inspect">
                      <button type="button" className="btn btn-sm" onClick={() => onSelectEdge(e)}>
                        Select Claim
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
