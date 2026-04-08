/**
 * Graph API — builds nodes + edges from the peer database.
 *
 * Two modes:
 *   root.kind = "chain"  → peers on that chain + DHT edges between peers
 *   root.kind = "peer"   → root peer + similar peers (same country/version/boot) + DHT edges
 *
 * Node types:  peer
 * Edge kinds:  dht_peer | peer_similar
 */

import { storage } from "./storage.js";
import type { Peer } from "../shared/schema.js";

export interface GraphNode {
  id: string;
  table: string;          // node type: peer | country | version | chain | role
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
  /** ISO time the edge was last “confirmed” (DHT observation or peer last seen for inferred links). */
  lastConfirmedAt?: string | null;
}

interface GraphRequest {
  root: { id: string; kind: "chain" | "peer" };
  depth?: number;
}

/** Chain graph explains the sample vs full peer count from the DB. */
export interface GraphChainStats {
  totalPeersOnChain: number;
  /** Rows loaded from `peers` (sorted by lastSeen) before taking the core slice */
  peersLoaded: number;
  coreNodes: number;
  dhtNeighborNodes: number;
  edgesDrawn: number;
  dhtRowsLoaded: number;
}

export interface GraphResponse {
  nodes: GraphNode[];
  edges: GraphEdge[];
  stats?: GraphChainStats;
}

function versionLabel(agentVersion: string | null | undefined): string | null {
  if (!agentVersion) return null;
  const m = agentVersion.match(/v?(\d+\.\d+\.\d+)/);
  return m ? m[1] : agentVersion.slice(0, 20);
}

/** Best timestamp we have for “how fresh is this peer row”. */
function peerLastConfirmed(p: Peer): string | null {
  return p.lastSeen ?? p.firstSeen ?? null;
}

/** Latest of two ISO timestamps (freshest activity). */
function latestIso(a: string | null, b: string | null): string | null {
  const ta = a ? Date.parse(a) : -Infinity;
  const tb = b ? Date.parse(b) : -Infinity;
  if (!Number.isFinite(ta) && !Number.isFinite(tb)) return null;
  if (ta >= tb) return a ?? b ?? null;
  return b ?? a ?? null;
}

function graphNodeFromPeer(peer: Peer, layoutDepth: number): GraphNode {
  const label = peer.nodeName || peer.peerId.slice(0, 12) + "…";
  const ipInfo = peer.ipInfo ? (() => { try { return JSON.parse(peer.ipInfo!); } catch { return null; } })() : null;
  const country = ipInfo?.country || null;
  const version = versionLabel(peer.agentVersion);
  return {
    id: peer.peerId,
    table: "peer",
    name: label,
    depth: layoutDepth,
    meta: {
      isBootNode: peer.isBootNode || false,
      isValidator: !!peer.validatorAddress,
      isReachable: peer.isReachable ?? null,
      country,
      version,
      agentVersion: peer.agentVersion || null,
      nodeName: peer.nodeName || null,
      validatorAddress: peer.validatorAddress || null,
    },
  };
}

function graphStubPeer(peerId: string, layoutDepth: number): GraphNode {
  return {
    id: peerId,
    table: "peer",
    name: peerId.slice(0, 12) + "…",
    depth: layoutDepth,
    meta: {
      isBootNode: false,
      isValidator: false,
      isReachable: null,
      country: null,
      version: null,
      agentVersion: null,
      nodeName: null,
      validatorAddress: null,
    },
  };
}

// ── Chain-level graph ─────────────────────────────────────────────────────────

/** Sample size caps — full chain peer count can be 10k+; we still bound SVG/sim cost. */
const CHAIN_GRAPH_PEER_POOL = 15_000;
const CHAIN_GRAPH_CORE_CAP = 4_000;
const CHAIN_DHT_EDGE_LIMIT = 50_000;
const CHAIN_DHT_MAX_EXTRAS = 2_500;

function buildChainGraph(chainId: string): GraphResponse {
  const totalPeersOnChain = storage.countPeers({ chainId });
  const allPeers = storage.listPeers({ chainId, limit: CHAIN_GRAPH_PEER_POOL });

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const nodeSet = new Set<string>();

  function addNode(n: GraphNode) {
    if (nodeSet.has(n.id)) return;
    nodeSet.add(n.id);
    nodes.push(n);
  }

  const sorted = [...allPeers].sort((a, b) => {
    const aScore = (a.nodeName ? 3 : 0) + (a.agentVersion ? 2 : 0) + (a.isBootNode ? 5 : 0) + (a.validatorAddress ? 4 : 0);
    const bScore = (b.nodeName ? 3 : 0) + (b.agentVersion ? 2 : 0) + (b.isBootNode ? 5 : 0) + (b.validatorAddress ? 4 : 0);
    return bScore - aScore;
  });

  const coreCap = Math.min(CHAIN_GRAPH_CORE_CAP, sorted.length);
  const peerSubset = sorted.slice(0, coreCap);
  const originalCorePeerIds = new Set(peerSubset.map((p) => p.peerId));

  for (const peer of peerSubset) {
    addNode(graphNodeFromPeer(peer, 0));
  }

  /**
   * Peer detail lists every DHT edge for a node; the graph used to only draw edges when *both*
   * ends were in the top-N “rich” peer slice — most DHT neighbors never appeared. We add extra
   * nodes that are DHT-adjacent to that core (by edge count, capped) and draw edges that touch
   * at least one original core peer.
   */
  const dhtEdges = storage.listDhtEdges(chainId, CHAIN_DHT_EDGE_LIMIT);
  const neighborHits = new Map<string, number>();
  for (const e of dhtEdges) {
    if (originalCorePeerIds.has(e.fromPeerId) && !originalCorePeerIds.has(e.toPeerId)) {
      neighborHits.set(e.toPeerId, (neighborHits.get(e.toPeerId) ?? 0) + 1);
    }
    if (originalCorePeerIds.has(e.toPeerId) && !originalCorePeerIds.has(e.fromPeerId)) {
      neighborHits.set(e.fromPeerId, (neighborHits.get(e.fromPeerId) ?? 0) + 1);
    }
  }
  const extraIds = Array.from(neighborHits.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)
    .slice(0, CHAIN_DHT_MAX_EXTRAS);

  for (const pid of extraIds) {
    const p = storage.getPeer(pid);
    if (p) addNode(graphNodeFromPeer(p, 0));
    else addNode(graphStubPeer(pid, 0));
  }

  const seen = new Set<string>();
  for (const e of dhtEdges) {
    if (!nodeSet.has(e.fromPeerId) || !nodeSet.has(e.toPeerId)) continue;
    if (!originalCorePeerIds.has(e.fromPeerId) && !originalCorePeerIds.has(e.toPeerId)) continue;
    const key = `${e.fromPeerId}\0${e.toPeerId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({
      id: `e-dht-${e.fromPeerId.slice(0, 12)}-${e.toPeerId.slice(0, 12)}`,
      kind: "dht_peer",
      from: e.fromPeerId,
      to: e.toPeerId,
      meta: "DHT closer set",
      lastConfirmedAt: e.lastSeen,
    });
  }

  const coreNodes = peerSubset.length;
  return {
    nodes,
    edges,
    stats: {
      totalPeersOnChain,
      peersLoaded: allPeers.length,
      coreNodes,
      dhtNeighborNodes: nodes.length - coreNodes,
      edgesDrawn: edges.length,
      dhtRowsLoaded: dhtEdges.length,
    },
  };
}

// ── Peer-level graph ──────────────────────────────────────────────────────────

function buildPeerGraph(peerId: string, depth: number): GraphResponse {
  const root = storage.getPeer(peerId);
  if (!root) return { nodes: [], edges: [] };

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const nodeSet = new Set<string>();

  function addNode(n: GraphNode) {
    if (nodeSet.has(n.id)) return;
    nodeSet.add(n.id);
    nodes.push(n);
  }

  const rootIpInfo = root.ipInfo ? (() => { try { return JSON.parse(root.ipInfo!); } catch { return null; } })() : null;
  const rootCountry = rootIpInfo?.country || null;
  const rootVersion = versionLabel(root.agentVersion);

  addNode({
    id: root.peerId,
    table: "peer",
    name: root.nodeName || root.peerId.slice(0, 12) + "…",
    depth: 0,
    meta: {
      graphAnchor: true,
      isBootNode: root.isBootNode || false,
      isValidator: !!root.validatorAddress,
      country: rootCountry,
      version: rootVersion,
      agentVersion: root.agentVersion || null,
      nodeName: root.nodeName || null,
      validatorAddress: root.validatorAddress || null,
      isReachable: root.isReachable ?? null,
    },
  });

  if (depth >= 2) {
    const maxSimilar = Math.min(150, 40 + Math.max(0, depth - 2) * 22);
    const peers = storage.listPeers({ chainId: root.chainId, limit: 500 });
    const candidates = peers
      .filter((p) => p.peerId !== root.peerId)
      .filter((p) => {
        const ipInfo = p.ipInfo ? (() => { try { return JSON.parse(p.ipInfo!); } catch { return null; } })() : null;
        const pCountry = ipInfo?.country || null;
        const pVersion = versionLabel(p.agentVersion);
        return pVersion === rootVersion || pCountry === rootCountry || p.isBootNode;
      })
      .slice(0, maxSimilar);

    const originalCorePeerIds = new Set<string>([root.peerId, ...candidates.map((p) => p.peerId)]);

    for (const peer of candidates) {
      const ipInfo = peer.ipInfo ? (() => { try { return JSON.parse(peer.ipInfo!); } catch { return null; } })() : null;
      const pCountry = ipInfo?.country || null;
      const pVersion = versionLabel(peer.agentVersion);
      addNode(graphNodeFromPeer(peer, 2));

      const reasons: string[] = [];
      if (pVersion === rootVersion && rootVersion) reasons.push("same client version");
      if (pCountry === rootCountry && rootCountry) reasons.push("same country");
      if (peer.isBootNode) reasons.push("boot node");
      if (reasons.length > 0) {
        edges.push({
          id: `e-sim-${root.peerId.slice(0, 8)}-${peer.peerId.slice(0, 8)}`,
          kind: "peer_similar",
          from: root.peerId,
          to: peer.peerId,
          meta: reasons.join(", "),
          lastConfirmedAt: latestIso(peerLastConfirmed(root), peerLastConfirmed(peer)),
        });
      }
    }

    const dhtEdges = storage.listDhtEdges(root.chainId, 30_000);
    const neighborHits = new Map<string, number>();
    for (const e of dhtEdges) {
      if (originalCorePeerIds.has(e.fromPeerId) && !originalCorePeerIds.has(e.toPeerId)) {
        neighborHits.set(e.toPeerId, (neighborHits.get(e.toPeerId) ?? 0) + 1);
      }
      if (originalCorePeerIds.has(e.toPeerId) && !originalCorePeerIds.has(e.fromPeerId)) {
        neighborHits.set(e.fromPeerId, (neighborHits.get(e.fromPeerId) ?? 0) + 1);
      }
    }
    const maxDhtExtrasPeer = 900;
    const extraIds = Array.from(neighborHits.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
      .slice(0, maxDhtExtrasPeer);

    for (const pid of extraIds) {
      const p = storage.getPeer(pid);
      if (p) addNode(graphNodeFromPeer(p, 2));
      else addNode(graphStubPeer(pid, 2));
    }

    const seen = new Set<string>();
    for (const e of dhtEdges) {
      if (!nodeSet.has(e.fromPeerId) || !nodeSet.has(e.toPeerId)) continue;
      if (!originalCorePeerIds.has(e.fromPeerId) && !originalCorePeerIds.has(e.toPeerId)) continue;
      const key = `${e.fromPeerId}\0${e.toPeerId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({
        id: `e-dht-${e.fromPeerId.slice(0, 8)}-${e.toPeerId.slice(0, 8)}`,
        kind: "dht_peer",
        from: e.fromPeerId,
        to: e.toPeerId,
        meta: "DHT closer set",
        lastConfirmedAt: e.lastSeen,
      });
    }
  }

  return { nodes, edges };
}

function coerceDepth(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return Math.min(6, Math.max(1, Math.floor(v)));
  if (typeof v === "string" && v.trim() !== "") {
    const n = parseInt(v, 10);
    if (Number.isFinite(n)) return Math.min(6, Math.max(1, n));
  }
  return 6;
}

export function buildGraph(req: GraphRequest): GraphResponse {
  if (req.root.kind === "chain") {
    return buildChainGraph(req.root.id);
  }
  return buildPeerGraph(req.root.id, coerceDepth(req.depth));
}
