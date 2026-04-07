/**
 * NetworkGraph — SVG force-simulation graph for SubScan.
 * Adapted from the RelationshipGraphModal brief.
 *
 * Node types:   peer | country | version | chain | validator
 * Node colours: peer=Polkadot pink | country=teal | version=purple | chain=blue | validator=gold
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MouseEvent as ReactMouseEvent } from "react";
import { RotateCcw, RotateCw, RefreshCw, ZoomIn, ZoomOut, Maximize2, GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { apiRequest } from "@/lib/queryClient";

// ── Types ────────────────────────────────────────────────────────────────────

export interface GraphNode {
  id: string;
  table: string;
  name: string;
  depth: number;
  meta?: Record<string, string | number | boolean | null>;
}

export interface GraphEdge {
  id: string;
  kind: string;
  from: string;
  to: string;
  meta?: string;
  end_date?: string | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const VIEW_W = 1100;
const VIEW_H = 660;
const ROT_CX = VIEW_W / 2;
const ROT_CY = VIEW_H / 2;
const NODE_RADIUS = 16;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const TOOLTIP_DELAY_MS = 70;

// Node colours per table type
const NODE_COLORS: Record<string, string> = {
  peer:      "#e83e8c",   // Polkadot pink
  chain:     "#3b82f6",   // blue
  country:   "#14b8a6",   // teal
  version:   "#a855f7",   // purple
  validator: "#f59e0b",   // gold
};
const NODE_COLOR_DEFAULT = "#6366f1";

// Edge colours per kind
const EDGE_COLORS: Record<string, string> = {
  boot_node:  "#f59e0b",
  validator:  "#f59e0b",
  member:     "#52525b",
  located_in: "#14b8a6",
  running:    "#a855f7",
  default:    "#52525b",
};

const NODE_BORDER_ROOT    = "#ef4444";
const NODE_BORDER_DEFAULT = "#27272a";

// ── Helpers ───────────────────────────────────────────────────────────────────

function rotatePoint(px: number, py: number, cx: number, cy: number, deg: number) {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return { x: cx + dx * cos - dy * sin, y: cy + dx * sin + dy * cos };
}

type SimNode = GraphNode & { x: number; y: number; vx: number; vy: number };

function buildLayout(nodes: GraphNode[]): SimNode[] {
  const cx = VIEW_W / 2;
  const cy = VIEW_H / 2;
  const rings = new Map<number, GraphNode[]>();

  for (const n of nodes) {
    const d = n.depth ?? 0;
    const list = rings.get(d) ?? [];
    list.push(n);
    rings.set(d, list);
  }

  const out: SimNode[] = [];
  for (const [depth, ring] of rings.entries()) {
    if (depth === 0) {
      for (const n of ring) out.push({ ...n, x: cx, y: cy, vx: 0, vy: 0 });
      continue;
    }
    const r = depth === 1 ? 160 : depth === 2 ? 270 : 360;
    ring.forEach((n, i) => {
      const angle = (Math.PI * 2 * i) / Math.max(1, ring.length);
      out.push({ ...n, x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r, vx: 0, vy: 0 });
    });
  }
  return out;
}

// ── Tooltip label builders ────────────────────────────────────────────────────

function nodeTooltip(node: GraphNode): string {
  const lines: string[] = [`${node.name}`];
  if (node.table !== "peer") lines.push(`Type: ${node.table}`);
  const m = node.meta;
  if (m) {
    if (m.agentVersion) lines.push(`Client: ${m.agentVersion}`);
    if (m.country)      lines.push(`Country: ${m.country}`);
    if (m.validatorAddress) lines.push(`Validator: ${String(m.validatorAddress).slice(0,12)}…`);
    if (m.isBootNode)   lines.push("⭐ Boot node");
    if (m.isReachable === true)  lines.push("✓ Reachable");
    if (m.isReachable === false) lines.push("✗ Unreachable");
  }
  return lines.join("\n");
}

function edgeTooltip(from: GraphNode | undefined, edge: GraphEdge, to: GraphNode | undefined): string {
  const parts = [`${from?.name ?? "?"} — ${edge.kind} → ${to?.name ?? "?"}`];
  if (edge.meta) parts.push(edge.meta);
  if (edge.end_date) parts.push(`Until: ${edge.end_date}`);
  return parts.join("\n");
}

// ── Props ─────────────────────────────────────────────────────────────────────

export interface NetworkGraphProps {
  rootId: string;
  rootKind: "chain" | "peer";
  title?: string;
  className?: string;
}

// ── Component ─────────────────────────────────────────────────────────────────

export function NetworkGraph({ rootId, rootKind, title, className = "" }: NetworkGraphProps) {
  const [loading, setLoading]         = useState(false);
  const [error, setError]             = useState<string | null>(null);
  const [depth, setDepth]             = useState(2);
  const [rawNodes, setRawNodes]       = useState<GraphNode[]>([]);
  const [edges, setEdges]             = useState<GraphEdge[]>([]);
  const [simNodes, setSimNodes]       = useState<SimNode[]>([]);

  // View state
  const svgRef                        = useRef<SVGSVGElement | null>(null);
  const [viewBox, setViewBox]         = useState({ x: 0, y: 0, w: VIEW_W, h: VIEW_H });
  const [rotDeg, setRotDeg]           = useState(0);

  // Drag state
  const canvasDragRef                 = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null);
  const nodeDragRef                   = useRef<{ id: string; moved: boolean; sx: number; sy: number } | null>(null);
  const suppressClickRef              = useRef(false);
  const [isDragging, setIsDragging]   = useState(false);

  // Tooltip state
  const [tooltip, setTooltip]         = useState<{ text: string; x: number; y: number } | null>(null);
  const tooltipTimerRef               = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipPendingRef             = useRef<{ text: string; x: number; y: number } | null>(null);

  const clearTooltip = useCallback(() => {
    if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
    tooltipTimerRef.current = null;
    tooltipPendingRef.current = null;
    setTooltip(null);
  }, []);

  const scheduleTooltip = useCallback((text: string, x: number, y: number) => {
    tooltipPendingRef.current = { text, x, y };
    if (tooltipTimerRef.current) clearTimeout(tooltipTimerRef.current);
    tooltipTimerRef.current = setTimeout(() => {
      const p = tooltipPendingRef.current;
      if (p?.text === text) setTooltip({ text: p.text, x: p.x, y: p.y });
    }, TOOLTIP_DELAY_MS);
  }, []);

  const moveTooltip = useCallback((text: string, x: number, y: number) => {
    if (tooltipPendingRef.current?.text === text) {
      tooltipPendingRef.current.x = x;
      tooltipPendingRef.current.y = y;
    }
    setTooltip(prev => prev?.text === text ? { ...prev, x, y } : prev);
  }, []);

  // ── Data loading ────────────────────────────────────────────────────────────

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest("POST", "/api/graph/network", { root: { id: rootId, kind: rootKind }, depth });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Graph load failed");
      setRawNodes(Array.isArray(data.nodes) ? data.nodes : []);
      setEdges(Array.isArray(data.edges) ? data.edges : []);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [rootId, rootKind, depth]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    setSimNodes(buildLayout(rawNodes).map(n => ({ ...n, vx: 0, vy: 0 })));
  }, [rawNodes]);

  // ── Force simulation ────────────────────────────────────────────────────────

  useEffect(() => {
    if (simNodes.length === 0) return;
    let rafId = 0;
    const step = () => {
      setSimNodes(prev => {
        if (prev.length === 0) return prev;
        const next = prev.map(n => ({ ...n }));
        const byId = new Map(next.map(n => [n.id, n]));

        // Node-node repulsion
        for (let i = 0; i < next.length; i++) {
          for (let j = i + 1; j < next.length; j++) {
            const a = next[i], b = next[j];
            const dx = a.x - b.x, dy = a.y - b.y;
            const distSq = Math.max(30, dx * dx + dy * dy);
            const dist = Math.sqrt(distSq);
            const f = 4000 / distSq;
            const fx = (dx / dist) * f, fy = (dy / dist) * f;
            a.vx += fx; a.vy += fy;
            b.vx -= fx; b.vy -= fy;
          }
        }

        // Edge spring
        for (const edge of edges) {
          const a = byId.get(edge.from), b = byId.get(edge.to);
          if (!a || !b) continue;
          const dx = b.x - a.x, dy = b.y - a.y;
          const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
          const target = 140;
          const diff = dist - target;
          const k = 0.012;
          const fx = (dx / dist) * diff * k, fy = (dy / dist) * diff * k;
          a.vx += fx; a.vy += fy;
          b.vx -= fx; b.vy -= fy;
        }

        // Radial pull
        const cx = VIEW_W / 2, cy = VIEW_H / 2;
        for (const n of next) {
          const preferred = (n.depth ?? 0) * 130;
          const dx = n.x - cx, dy = n.y - cy;
          const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
          const err = dist - preferred;
          n.vx -= (dx / dist) * err * 0.002;
          n.vy -= (dy / dist) * err * 0.002;
          n.vx *= 0.85;
          n.vy *= 0.85;
          if (nodeDragRef.current?.id === n.id) continue;
          n.x += n.vx;
          n.y += n.vy;
        }

        return next;
      });
      rafId = requestAnimationFrame(step);
    };
    rafId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(rafId);
  }, [simNodes.length, edges]);

  // ── Zoom/pan ────────────────────────────────────────────────────────────────

  const zoom = useCallback((factor: number, cx?: number, cy?: number) => {
    setViewBox(prev => {
      const nw = Math.min(VIEW_W * MAX_ZOOM, Math.max(VIEW_W * MIN_ZOOM, prev.w * factor));
      const nh = (nw / VIEW_W) * VIEW_H;
      if (!svgRef.current || cx == null || cy == null) {
        return { x: prev.x + (prev.w - nw) / 2, y: prev.y + (prev.h - nh) / 2, w: nw, h: nh };
      }
      const rect = svgRef.current.getBoundingClientRect();
      const sx = (cx - rect.left) / Math.max(rect.width, 1);
      const sy = (cy - rect.top)  / Math.max(rect.height, 1);
      const ax = prev.x + sx * prev.w;
      const ay = prev.y + sy * prev.h;
      return { x: ax - sx * nw, y: ay - sy * nh, w: nw, h: nh };
    });
  }, []);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => { e.preventDefault(); zoom(e.deltaY < 0 ? 1 / 1.15 : 1.15, e.clientX, e.clientY); };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [loading, rawNodes.length, zoom]);

  const resetView = useCallback(() => { setViewBox({ x: 0, y: 0, w: VIEW_W, h: VIEW_H }); setRotDeg(0); }, []);

  // ── Node drag ───────────────────────────────────────────────────────────────

  const clientToGraph = useCallback((cx: number, cy: number) => {
    const el = svgRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const sx = (cx - rect.left) / Math.max(rect.width, 1);
    const sy = (cy - rect.top)  / Math.max(rect.height, 1);
    return { x: viewBox.x + sx * viewBox.w, y: viewBox.y + sy * viewBox.h };
  }, [viewBox]);

  const nodeById = useMemo(() => new Map(simNodes.map(n => [n.id, n])), [simNodes]);

  // ── Render ──────────────────────────────────────────────────────────────────

  if (loading) return (
    <div className={`flex items-center justify-center text-sm text-muted-foreground ${className}`} style={{ minHeight: 300 }}>
      <div className="flex items-center gap-2"><RefreshCw className="w-4 h-4 animate-spin" />Loading graph…</div>
    </div>
  );

  if (error) return (
    <div className={`flex flex-col items-center justify-center gap-3 text-sm ${className}`} style={{ minHeight: 300 }}>
      <p className="text-destructive">{error}</p>
      <Button size="sm" variant="outline" onClick={load}>Retry</Button>
    </div>
  );

  if (rawNodes.length === 0) return (
    <div className={`flex items-center justify-center text-sm text-muted-foreground ${className}`} style={{ minHeight: 300 }}>
      No graph data available — run a crawl first.
    </div>
  );

  return (
    <div className={`flex flex-col overflow-hidden rounded-lg border border-border/50 bg-background/50 ${className}`}>
      {/* Toolbar */}
      <div className="flex items-center justify-between gap-2 border-b border-border/40 px-3 py-2 text-xs text-muted-foreground flex-wrap">
        <div className="flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-primary" />
          <span className="font-medium">{title || rootId}</span>
          <span className="text-muted-foreground/40">·</span>
          <span>{simNodes.length} nodes · {edges.length} edges</span>
        </div>
        <div className="flex items-center gap-1">
          {/* Depth slider */}
          <div className="flex items-center gap-1.5 mr-2">
            <label className="text-xs text-muted-foreground">Depth</label>
            <input type="range" min={1} max={3} step={1} value={depth}
              onChange={e => setDepth(Number(e.target.value))}
              className="w-20 h-1.5 accent-primary" />
            <span className="w-3 text-center tabular-nums">{depth}</span>
          </div>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs" onClick={() => zoom(1 / 1.2)} title="Zoom in"><ZoomIn className="w-3 h-3" /></Button>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs" onClick={() => zoom(1.2)} title="Zoom out"><ZoomOut className="w-3 h-3" /></Button>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs" onClick={resetView} title="Reset view"><Maximize2 className="w-3 h-3" /></Button>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs" onClick={() => setRotDeg(d => d - 10)} title="Rotate left"><RotateCcw className="w-3 h-3" /></Button>
          <Button variant="outline" size="sm" className="h-6 px-1.5 text-xs" onClick={() => setRotDeg(d => d + 10)} title="Rotate right"><RotateCw className="w-3 h-3" /></Button>
          <Button variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={load} disabled={loading}>
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          </Button>
        </div>
      </div>

      {/* SVG Canvas */}
      <div className="relative flex-1" style={{ minHeight: 480 }}>
        <svg
          ref={svgRef}
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`}
          className={`h-full w-full select-none [&_text]:select-none ${isDragging ? "cursor-grabbing" : "cursor-grab"}`}
          style={{ minHeight: 480 }}
          onMouseDown={e => {
            if (e.button !== 0) return;
            e.preventDefault();
            canvasDragRef.current = { sx: e.clientX, sy: e.clientY, ox: viewBox.x, oy: viewBox.y };
            setIsDragging(true);
          }}
          onMouseMove={e => {
            // Node drag
            if (nodeDragRef.current) {
              const ddx = e.clientX - nodeDragRef.current.sx;
              const ddy = e.clientY - nodeDragRef.current.sy;
              if (!nodeDragRef.current.moved && Math.sqrt(ddx*ddx+ddy*ddy) < 3) return;
              nodeDragRef.current.moved = true;
              const pt = clientToGraph(e.clientX, e.clientY);
              if (!pt) return;
              e.preventDefault();
              const unrot = rotatePoint(pt.x, pt.y, ROT_CX, ROT_CY, -rotDeg);
              setSimNodes(prev => prev.map(n =>
                n.id === nodeDragRef.current?.id ? { ...n, x: unrot.x, y: unrot.y, vx: 0, vy: 0 } : n
              ));
              return;
            }
            // Canvas pan
            if (!canvasDragRef.current || !svgRef.current) return;
            const rect = svgRef.current.getBoundingClientRect();
            const dx = ((e.clientX - canvasDragRef.current.sx) * viewBox.w) / Math.max(rect.width, 1);
            const dy = ((e.clientY - canvasDragRef.current.sy) * viewBox.h) / Math.max(rect.height, 1);
            setViewBox(prev => ({ ...prev, x: canvasDragRef.current!.ox - dx, y: canvasDragRef.current!.oy - dy }));
          }}
          onMouseUp={() => {
            if (nodeDragRef.current) { suppressClickRef.current = nodeDragRef.current.moved; nodeDragRef.current = null; }
            canvasDragRef.current = null;
            setIsDragging(false);
          }}
          onMouseLeave={() => {
            if (nodeDragRef.current) { suppressClickRef.current = nodeDragRef.current.moved; nodeDragRef.current = null; }
            canvasDragRef.current = null;
            setIsDragging(false);
            clearTooltip();
          }}
        >
          {/* Defs: arrowhead markers */}
          <defs>
            {Object.entries(EDGE_COLORS).map(([kind, color]) => (
              <marker key={kind} id={`arrow-${kind}`} markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto">
                <path d="M0,0 L0,6 L8,3 z" fill={color} fillOpacity={0.7} />
              </marker>
            ))}
          </defs>

          {/* Edges */}
          {edges.map(edge => {
            const from = nodeById.get(edge.from);
            const to   = nodeById.get(edge.to);
            if (!from || !to) return null;
            const f = rotatePoint(from.x, from.y, ROT_CX, ROT_CY, rotDeg);
            const t = rotatePoint(to.x,   to.y,   ROT_CX, ROT_CY, rotDeg);
            // Shorten line to not overlap node circles
            const dx = t.x - f.x, dy = t.y - f.y;
            const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
            const sr = NODE_RADIUS + 2;
            const x1 = f.x + (dx / dist) * sr;
            const y1 = f.y + (dy / dist) * sr;
            const x2 = t.x - (dx / dist) * sr;
            const y2 = t.y - (dy / dist) * sr;
            const mid = { x: (x1+x2)/2, y: (y1+y2)/2 };
            const color = EDGE_COLORS[edge.kind] ?? EDGE_COLORS.default;
            const tip = edgeTooltip(from, edge, to);
            return (
              <g key={edge.id}
                onMouseEnter={e => scheduleTooltip(tip, e.clientX, e.clientY)}
                onMouseMove={e => moveTooltip(tip, e.clientX, e.clientY)}
                onMouseLeave={clearTooltip}
              >
                {/* Wide invisible hit-area */}
                <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth={16} pointerEvents="stroke" />
                <line x1={x1} y1={y1} x2={x2} y2={y2}
                  stroke={color} strokeOpacity={0.55} strokeWidth={1.5}
                  markerEnd={`url(#arrow-${edge.kind in EDGE_COLORS ? edge.kind : "default"})`}
                  pointerEvents="none" />
                <text x={mid.x} y={mid.y - 5} textAnchor="middle" fill={color} fontSize={10} fillOpacity={0.8} pointerEvents="none">
                  {edge.kind}
                </text>
              </g>
            );
          })}

          {/* Nodes */}
          {simNodes.map(node => {
            const r = rotatePoint(node.x, node.y, ROT_CX, ROT_CY, rotDeg);
            const isRoot = node.depth === 0;
            const fill = NODE_COLORS[node.table] ?? NODE_COLOR_DEFAULT;
            const radius = isRoot ? NODE_RADIUS + 5 : node.table === "peer" ? NODE_RADIUS : NODE_RADIUS - 3;
            const tip = nodeTooltip(node);
            const isBoot = node.meta?.isBootNode;
            const isVal  = node.meta?.isValidator;

            return (
              <g key={node.id}
                style={{ cursor: "grab" }}
                onMouseEnter={e => scheduleTooltip(tip, e.clientX, e.clientY)}
                onMouseMove={e => moveTooltip(tip, e.clientX, e.clientY)}
                onMouseLeave={clearTooltip}
                onMouseDown={(e: ReactMouseEvent<SVGGElement>) => {
                  e.stopPropagation();
                  e.preventDefault();
                  clearTooltip();
                  suppressClickRef.current = false;
                  nodeDragRef.current = { id: node.id, moved: false, sx: e.clientX, sy: e.clientY };
                }}
                onClick={() => {
                  if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                }}
              >
                {/* Outer ring for root / boot nodes */}
                {(isRoot || isBoot) && (
                  <circle cx={r.x} cy={r.y} r={radius + 4}
                    fill="none"
                    stroke={isRoot ? NODE_BORDER_ROOT : "#f59e0b"}
                    strokeWidth={isRoot ? 2 : 1.5}
                    strokeDasharray={isBoot && !isRoot ? "4 2" : undefined}
                    opacity={0.7}
                  />
                )}
                {/* Validator ring */}
                {isVal && !isRoot && (
                  <circle cx={r.x} cy={r.y} r={radius + 6}
                    fill="none" stroke="#f59e0b" strokeWidth={1} strokeDasharray="2 3" opacity={0.6} />
                )}
                {/* Main circle */}
                <circle cx={r.x} cy={r.y} r={radius}
                  fill={fill}
                  fillOpacity={isRoot ? 1 : 0.82}
                  stroke={isRoot ? NODE_BORDER_ROOT : NODE_BORDER_DEFAULT}
                  strokeWidth={isRoot ? 2.5 : 1.2}
                />
                {/* Icon/initial inside */}
                <text x={r.x} y={r.y + 4} textAnchor="middle" fill="white" fontSize={radius > 12 ? 11 : 9} fontWeight="600" pointerEvents="none">
                  {node.table === "peer"      ? (node.name[0]?.toUpperCase() ?? "P") :
                   node.table === "country"   ? "🌍" :
                   node.table === "version"   ? "v" :
                   node.table === "chain"     ? "⛓" :
                   node.table === "validator" ? "✓" : "·"}
                </text>
                {/* Label below */}
                <text x={r.x} y={r.y + radius + 14} textAnchor="middle"
                  fill={node.table === "peer" ? "#f4f4f5" : "#a1a1aa"}
                  fontSize={isRoot ? 12 : 10}
                  fontWeight={isRoot ? "600" : "400"}
                  pointerEvents="none"
                >
                  {node.name.length > 18 ? node.name.slice(0, 16) + "…" : node.name}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Tooltip portal */}
        {tooltip && typeof document !== "undefined" && createPortal(
          <div
            role="tooltip"
            className="pointer-events-none fixed z-[200] max-w-xs rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md whitespace-pre-line"
            style={{ left: tooltip.x + 14, top: tooltip.y + 14 }}
          >
            {tooltip.text}
          </div>,
          document.body
        )}

        {/* Legend */}
        <div className="pointer-events-none absolute bottom-3 right-3 rounded-md border border-border/50 bg-background/90 px-3 py-2 text-xs shadow backdrop-blur-sm">
          <p className="mb-1.5 font-medium text-foreground/80">Key</p>
          <div className="flex flex-col gap-1 text-muted-foreground">
            {Object.entries(NODE_COLORS).map(([type, color]) => (
              <div key={type} className="flex items-center gap-2">
                <span className="w-3 h-3 rounded-full shrink-0 border border-zinc-700/50" style={{ background: color }} />
                <span className="capitalize">{type}</span>
              </div>
            ))}
            <div className="flex items-center gap-2 mt-1 pt-1 border-t border-border/30">
              <span className="w-3 h-3 rounded-full shrink-0 border-2 bg-zinc-600/50" style={{ borderColor: NODE_BORDER_ROOT }} />
              <span>Root node</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
