/**
 * NetworkGraph — SVG force-simulation graph.
 * Nodes are peers; edges are DHT closer-set links and optional peer_similar links.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MouseEvent as ReactMouseEvent } from "react";
import { useLocation } from "wouter";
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
  /** ISO time — edge fades as this gets older */
  lastConfirmedAt?: string | null;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const VIEW_W = 1100;
const VIEW_H = 520;
const ROT_CX = VIEW_W / 2;
const ROT_CY = VIEW_H / 2;
const NODE_RADIUS = 16;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const TOOLTIP_DELAY_MS = 70;

const NODE_COLORS: Record<string, string> = {
  peer: "#e83e8c",
  chain: "#3b82f6",
  country: "#14b8a6",
  version: "#a855f7",
  validator: "#f59e0b",
};
const NODE_COLOR_DEFAULT = "#6366f1";

// Edge colours per kind
const EDGE_COLORS: Record<string, string> = {
  boot_node: "#f59e0b",
  member: "#52525b",
  running: "#a855f7",
  dht_peer: "#22c55e",
  peer_similar: "#64748b",
  default: "#52525b",
};

const NODE_BORDER_ROOT    = "#ef4444";
const NODE_BORDER_DEFAULT = "#27272a";

/** Staleness bucket 0 = freshest … 4 = oldest (no timestamp). */
function edgeStaleBucket(lastConfirmedAt: string | null | undefined): number {
  if (!lastConfirmedAt) return 4;
  const t = Date.parse(lastConfirmedAt);
  if (Number.isNaN(t)) return 4;
  const hours = (Date.now() - t) / 3600000;
  if (hours <= 1) return 0;
  if (hours <= 6) return 1;
  if (hours <= 24) return 2;
  if (hours <= 168) return 3;
  return 4;
}

const STALE_ALPHA = [0.92, 0.78, 0.62, 0.48, 0.32];

/** Aged DHT edges use grey; keep alpha readable on dark canvas. */
const STALE_CONNECTION_GREY = "#737373";
const AGED_LINK_ALPHA = [0.55, 0.5, 0.48, 0.42, 0.38];

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace(/^#/, "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const m = /^([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(full);
  if (!m) return { r: 100, g: 116, b: 139 };
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16) };
}

/**
 * DHT / peer_similar links: saturated colour while fresh; after bucket ≥2 (>24h) use grey.
 * Buckets match `edgeStaleBucket` (0≤1h, 1≤6h, 2≤24h, 3≤7d, 4 older/unknown).
 */
function edgeRgbaForKind(kind: string, bucket: number): string {
  const key = kind in EDGE_COLORS ? kind : "default";
  const agedConnection = (kind === "dht_peer" || kind === "peer_similar") && bucket >= 2;
  const hex = agedConnection ? STALE_CONNECTION_GREY : (EDGE_COLORS[key] ?? EDGE_COLORS.default);
  const { r, g, b } = hexToRgb(hex);
  const a = agedConnection
    ? (AGED_LINK_ALPHA[bucket] ?? AGED_LINK_ALPHA[AGED_LINK_ALPHA.length - 1]!)
    : (STALE_ALPHA[bucket] ?? STALE_ALPHA[STALE_ALPHA.length - 1]!);
  return `rgba(${r},${g},${b},${a})`;
}

function formatEdgeAgeLabel(iso: string | null | undefined): string {
  if (!iso) return "Last confirmed: unknown";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "Last confirmed: unknown";
  const mins = Math.floor((Date.now() - t) / 60000);
  if (mins < 1) return "Last confirmed: just now";
  if (mins < 60) return `Last confirmed: ${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `Last confirmed: ${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `Last confirmed: ${days}d ago`;
  return `Last confirmed: ${new Date(iso).toLocaleString()}`;
}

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
  for (const [depth, ring] of Array.from(rings.entries())) {
    if (depth === 0) {
      if (ring.length === 1) {
        out.push({ ...ring[0]!, x: cx, y: cy, vx: 0, vy: 0 });
      } else {
        const r = 200;
        ring.forEach((n: GraphNode, i: number) => {
          const angle = (Math.PI * 2 * i) / Math.max(1, ring.length);
          out.push({ ...n, x: cx + Math.cos(angle) * r, y: cy + Math.sin(angle) * r, vx: 0, vy: 0 });
        });
      }
      continue;
    }
    const r = depth === 1 ? 310 : depth === 2 ? 400 : 460;
    ring.forEach((n: GraphNode, i: number) => {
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
  if (node.table === "peer") lines.push("Click: peer details · ⌘/Ctrl+click: new tab");
  return lines.join("\n");
}

function edgeTooltip(from: GraphNode | undefined, edge: GraphEdge, to: GraphNode | undefined): string {
  const parts = [`${from?.name ?? "?"} — ${edge.kind} → ${to?.name ?? "?"}`];
  parts.push(formatEdgeAgeLabel(edge.lastConfirmedAt));
  if (edge.meta) parts.push(edge.meta);
  if (edge.end_date) parts.push(`Until: ${edge.end_date}`);
  return parts.join("\n");
}

// ── Props ─────────────────────────────────────────────────────────────────────

/** Mirrors server `GraphChainStats` for the chain graph subtitle. */
export interface GraphChainStatsPayload {
  totalPeersOnChain: number;
  peersLoaded: number;
  coreNodes: number;
  dhtNeighborNodes: number;
  edgesDrawn: number;
  dhtRowsLoaded: number;
}

export interface NetworkGraphProps {
  rootId: string;
  rootKind: "chain" | "peer";
  title?: string;
  className?: string;
}

// ── Component ─────────────────────────────────────────────────────────────────

function peerDetailHash(peerId: string): string {
  return `#/peers/${encodeURIComponent(peerId)}`;
}

export function NetworkGraph({ rootId, rootKind, title, className = "" }: NetworkGraphProps) {
  const [, setLocation] = useLocation();
  const [loading, setLoading]         = useState(false);
  const [error, setError]             = useState<string | null>(null);
  /** Fixed graph depth (server caps peers / similar count); UI slider removed. */
  const depth = 6;
  const [rawNodes, setRawNodes]       = useState<GraphNode[]>([]);
  const [edges, setEdges]             = useState<GraphEdge[]>([]);
  const [simNodes, setSimNodes]       = useState<SimNode[]>([]);
  const [chainStats, setChainStats]   = useState<GraphChainStatsPayload | null>(null);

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
      setChainStats(data.stats && typeof data.stats === "object" ? data.stats as GraphChainStatsPayload : null);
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
          <span>
            {simNodes.length} nodes · {edges.length} edges
            {rootKind === "chain" && chainStats != null && (
              <span className="text-muted-foreground font-normal">
                {" "}
                · {chainStats.totalPeersOnChain.toLocaleString()} peers on chain (sample:{" "}
                {chainStats.coreNodes.toLocaleString()} core + {chainStats.dhtNeighborNodes.toLocaleString()} DHT-linked
                · loaded {chainStats.peersLoaded.toLocaleString()} peer rows · {chainStats.dhtRowsLoaded.toLocaleString()}{" "}
                DHT rows)
              </span>
            )}
          </span>
        </div>
        <div className="flex items-center gap-1">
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
      <div className="relative flex-1" style={{ minHeight: 360 }}>
        <svg
          ref={svgRef}
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.w} ${viewBox.h}`}
          className={`h-full w-full select-none [&_text]:select-none ${isDragging ? "cursor-grabbing" : "cursor-grab"}`}
          style={{ minHeight: 360 }}
          onMouseDown={e => {
            if (e.button !== 0) return;
            e.preventDefault();
            canvasDragRef.current = { sx: e.clientX, sy: e.clientY, ox: viewBox.x, oy: viewBox.y };
            setIsDragging(true);
          }}
          onMouseMove={e => {
            // Node drag
            const nodeDrag = nodeDragRef.current;
            if (nodeDrag) {
              const ddx = e.clientX - nodeDrag.sx;
              const ddy = e.clientY - nodeDrag.sy;
              if (!nodeDrag.moved && Math.sqrt(ddx * ddx + ddy * ddy) < 3) return;
              nodeDrag.moved = true;
              const pt = clientToGraph(e.clientX, e.clientY);
              if (!pt) return;
              e.preventDefault();
              const unrot = rotatePoint(pt.x, pt.y, ROT_CX, ROT_CY, -rotDeg);
              const dragId = nodeDrag.id;
              setSimNodes(prev => prev.map(n =>
                n.id === dragId ? { ...n, x: unrot.x, y: unrot.y, vx: 0, vy: 0 } : n
              ));
              return;
            }
            // Canvas pan — capture ox/oy/sx/sy before setState; the updater may run after
            // mouseup/leave clears canvasDragRef (React 18 batching), which caused null .ox crashes.
            const pan = canvasDragRef.current;
            if (!pan || !svgRef.current) return;
            const rect = svgRef.current.getBoundingClientRect();
            const dx = ((e.clientX - pan.sx) * viewBox.w) / Math.max(rect.width, 1);
            const dy = ((e.clientY - pan.sy) * viewBox.h) / Math.max(rect.height, 1);
            const { ox, oy } = pan;
            setViewBox(prev => ({ ...prev, x: ox - dx, y: oy - dy }));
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
          {/* Arrowheads per kind × staleness bucket (stroke uses same rgba) */}
          <defs>
            {Object.keys(EDGE_COLORS).flatMap((kind) =>
              [0, 1, 2, 3, 4].map((b) => (
                <marker
                  key={`${kind}-b${b}`}
                  id={`arrow-${kind}-b${b}`}
                  markerWidth="8"
                  markerHeight="8"
                  refX="7"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0,0 L0,6 L8,3 z" fill={edgeRgbaForKind(kind, b)} />
                </marker>
              )),
            )}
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
            const mid = { x: (x1 + x2) / 2, y: (y1 + y2) / 2 };
            const mk = edge.kind in EDGE_COLORS ? edge.kind : "default";
            const bucket = edgeStaleBucket(edge.lastConfirmedAt);
            const strokeColor = edgeRgbaForKind(mk, bucket);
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
                  stroke={strokeColor} strokeWidth={1.5}
                  markerEnd={`url(#arrow-${mk}-b${bucket})`}
                  pointerEvents="none" />
                <text x={mid.x} y={mid.y - 5} textAnchor="middle" fill={strokeColor} fontSize={10} pointerEvents="none">
                  {edge.kind}
                </text>
              </g>
            );
          })}

          {/* Nodes */}
          {simNodes.map(node => {
            const r = rotatePoint(node.x, node.y, ROT_CX, ROT_CY, rotDeg);
            const isRoot = node.meta?.graphAnchor === true;
            const fill = NODE_COLORS[node.table] ?? NODE_COLOR_DEFAULT;
            const radius = isRoot ? NODE_RADIUS + 5 : node.table === "peer" ? NODE_RADIUS : NODE_RADIUS - 3;
            const tip = nodeTooltip(node);
            const isBoot = node.meta?.isBootNode;

            const isPeer = node.table === "peer";

            return (
              <g key={node.id}
                style={{ cursor: isPeer ? "pointer" : "grab" }}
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
                onClick={(e: ReactMouseEvent<SVGGElement>) => {
                  if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                  if (!isPeer) return;
                  const pid = node.id;
                  if (e.metaKey || e.ctrlKey) {
                    const base = window.location.href.replace(/#.*$/, "");
                    window.open(`${base}${peerDetailHash(pid)}`, "_blank", "noopener,noreferrer");
                    return;
                  }
                  setLocation(`/peers/${encodeURIComponent(pid)}`);
                }}
                onAuxClick={(e: ReactMouseEvent<SVGGElement>) => {
                  if (!isPeer || e.button !== 1) return;
                  e.preventDefault();
                  const base = window.location.href.replace(/#.*$/, "");
                  window.open(`${base}${peerDetailHash(node.id)}`, "_blank", "noopener,noreferrer");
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
                {/* Main circle */}
                <circle cx={r.x} cy={r.y} r={radius}
                  fill={fill}
                  fillOpacity={isRoot ? 1 : 0.82}
                  stroke={isRoot ? NODE_BORDER_ROOT : NODE_BORDER_DEFAULT}
                  strokeWidth={isRoot ? 2.5 : 1.2}
                />
                {/* Icon/initial inside */}
                <text x={r.x} y={r.y + 4} textAnchor="middle" fill="white" fontSize={radius > 12 ? 11 : 9} fontWeight="600" pointerEvents="none">
                  {node.table === "peer" ? (node.name[0]?.toUpperCase() ?? "P") : "·"}
                </text>
                {/* Label below — peers are clickable (see onClick); underline hints link */}
                <text x={r.x} y={r.y + radius + 14} textAnchor="middle"
                  fill={node.table === "peer" ? "#f4f4f5" : "#a1a1aa"}
                  fontSize={isRoot ? 12 : 10}
                  fontWeight={isRoot ? "600" : "400"}
                  pointerEvents="none"
                  style={isPeer ? { textDecoration: "underline", textUnderlineOffset: "3px", textDecorationColor: "rgba(244,244,245,0.35)" } : undefined}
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
            <div className="flex items-center gap-2">
              <span className="w-3 h-3 rounded-full shrink-0 border border-zinc-700/50" style={{ background: NODE_COLORS.peer }} />
              <span>Peer</span>
            </div>
            <div className="flex items-center gap-2 text-[10px] leading-tight">
              <span className="w-4 h-0.5 shrink-0" style={{ background: EDGE_COLORS.dht_peer }} />
              <span>dht_peer</span>
            </div>
            <div className="flex items-center gap-2 text-[10px] leading-tight">
              <span className="w-4 h-0.5 shrink-0" style={{ background: EDGE_COLORS.peer_similar }} />
              <span>peer_similar</span>
            </div>
            <p className="text-[10px] text-muted-foreground/70 leading-snug mt-0.5">
              dht_peer and peer_similar turn grey after ~24h (last crawl observation).
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
