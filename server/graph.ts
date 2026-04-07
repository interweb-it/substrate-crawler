/**
 * Graph API — builds nodes + edges from the peer database.
 *
 * Two modes:
 *   root.kind = "chain"  → show all peers on a chain clustered by country/version/role
 *   root.kind = "peer"   → show one peer + its neighbours in the network
 *
 * Node types:  peer | country | version | chain | role
 * Edge kinds:  located_in | running | belongs_to | boot_node | validator | reachable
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
}

interface GraphRequest {
  root: { id: string; kind: "chain" | "peer" };
  depth?: number;
}

export interface GraphResponse {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

function versionLabel(agentVersion: string | null | undefined): string | null {
  if (!agentVersion) return null;
  const m = agentVersion.match(/v?(\d+\.\d+\.\d+)/);
  return m ? m[1] : agentVersion.slice(0, 20);
}

function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) || code;
  } catch { return code; }
}

// ── Chain-level graph ─────────────────────────────────────────────────────────
// Nodes: chain root + peers (with name if available) + country clusters + version clusters
// Edges: peer→chain, peer→country, peer→version, peer→bootnode role

function buildChainGraph(chainId: string, depth: number): GraphResponse {
  const allPeers = storage.listPeers({ chainId, limit: 500 });

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const nodeSet = new Set<string>();

  function addNode(n: GraphNode) {
    if (nodeSet.has(n.id)) return;
    nodeSet.add(n.id);
    nodes.push(n);
  }

  // Root: the chain
  const chainNodeId = `chain:${chainId}`;
  addNode({ id: chainNodeId, table: "chain", name: chainId, depth: 0 });

  // Limit to most interesting peers first: named > identified > rest
  const sorted = [...allPeers].sort((a, b) => {
    const aScore = (a.nodeName ? 3 : 0) + (a.agentVersion ? 2 : 0) + (a.isBootNode ? 5 : 0) + (a.validatorAddress ? 4 : 0);
    const bScore = (b.nodeName ? 3 : 0) + (b.agentVersion ? 2 : 0) + (b.isBootNode ? 5 : 0) + (b.validatorAddress ? 4 : 0);
    return bScore - aScore;
  });

  const maxPeers = depth <= 1 ? 30 : depth <= 2 ? 80 : 150;
  const peerSubset = sorted.slice(0, maxPeers);

  for (const peer of peerSubset) {
    const label = peer.nodeName || peer.peerId.slice(0, 12) + "…";
    const ipInfo = peer.ipInfo ? (() => { try { return JSON.parse(peer.ipInfo!); } catch { return null; } })() : null;
    const country = ipInfo?.country || null;
    const version = versionLabel(peer.agentVersion);

    // Peer node (depth 1)
    addNode({
      id: peer.peerId,
      table: "peer",
      name: label,
      depth: 1,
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
    });

    // Edge: peer → chain
    edges.push({
      id: `e-peer-chain-${peer.peerId}`,
      kind: peer.isBootNode ? "boot_node" : "member",
      from: peer.peerId,
      to: chainNodeId,
    });

    if (depth >= 2) {
      // Country cluster nodes (depth 2)
      if (country) {
        const countryNodeId = `country:${country}`;
        addNode({ id: countryNodeId, table: "country", name: countryName(country), depth: 2 });
        edges.push({ id: `e-peer-country-${peer.peerId}`, kind: "located_in", from: peer.peerId, to: countryNodeId });
      }

      // Version cluster nodes (depth 2)
      if (version) {
        const versionNodeId = `version:${version}`;
        addNode({ id: versionNodeId, table: "version", name: `v${version}`, depth: 2 });
        edges.push({ id: `e-peer-version-${peer.peerId}`, kind: "running", from: peer.peerId, to: versionNodeId });
      }
    }

    if (depth >= 3 && peer.validatorAddress) {
      const valNodeId = `validator:${peer.validatorAddress}`;
      addNode({
        id: valNodeId,
        table: "validator",
        name: peer.validatorAddress.slice(0, 8) + "…" + peer.validatorAddress.slice(-4),
        depth: 3,
        meta: { address: peer.validatorAddress },
      });
      edges.push({ id: `e-peer-val-${peer.peerId}`, kind: "validator", from: peer.peerId, to: valNodeId });
    }
  }

  return { nodes, edges };
}

// ── Peer-level graph ──────────────────────────────────────────────────────────
// Root: one peer. Neighbours: peers with same version, same country, same chain + boot nodes.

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

  // Root peer node
  addNode({
    id: root.peerId,
    table: "peer",
    name: root.nodeName || root.peerId.slice(0, 12) + "…",
    depth: 0,
    meta: {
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

  if (depth >= 1) {
    // Chain node
    const chainNodeId = `chain:${root.chainId}`;
    addNode({ id: chainNodeId, table: "chain", name: root.chainName || root.chainId, depth: 1 });
    edges.push({ id: `e-root-chain`, kind: "member", from: root.peerId, to: chainNodeId });

    // Country node
    if (rootCountry) {
      const countryNodeId = `country:${rootCountry}`;
      addNode({ id: countryNodeId, table: "country", name: countryName(rootCountry), depth: 1 });
      edges.push({ id: `e-root-country`, kind: "located_in", from: root.peerId, to: countryNodeId });
    }

    // Version node
    if (rootVersion) {
      const vNodeId = `version:${rootVersion}`;
      addNode({ id: vNodeId, table: "version", name: `v${rootVersion}`, depth: 1 });
      edges.push({ id: `e-root-version`, kind: "running", from: root.peerId, to: vNodeId });
    }

    // Validator node
    if (root.validatorAddress) {
      const valNodeId = `validator:${root.validatorAddress}`;
      addNode({
        id: valNodeId,
        table: "validator",
        name: root.validatorAddress.slice(0, 8) + "…" + root.validatorAddress.slice(-4),
        depth: 1,
        meta: { address: root.validatorAddress },
      });
      edges.push({ id: `e-root-validator`, kind: "validator", from: root.peerId, to: valNodeId });
    }
  }

  if (depth >= 2) {
    // Peers from same chain — same version or same country
    const peers = storage.listPeers({ chainId: root.chainId, limit: 400 });
    const candidates = peers
      .filter(p => p.peerId !== root.peerId)
      .filter(p => {
        const ipInfo = p.ipInfo ? (() => { try { return JSON.parse(p.ipInfo!); } catch { return null; } })() : null;
        const pCountry = ipInfo?.country || null;
        const pVersion = versionLabel(p.agentVersion);
        return pVersion === rootVersion || pCountry === rootCountry || p.isBootNode;
      })
      .slice(0, 40);

    for (const peer of candidates) {
      const ipInfo = peer.ipInfo ? (() => { try { return JSON.parse(peer.ipInfo!); } catch { return null; } })() : null;
      const pCountry = ipInfo?.country || null;
      const pVersion = versionLabel(peer.agentVersion);
      const label = peer.nodeName || peer.peerId.slice(0, 12) + "…";

      addNode({
        id: peer.peerId,
        table: "peer",
        name: label,
        depth: 2,
        meta: {
          isBootNode: peer.isBootNode || false,
          isValidator: !!peer.validatorAddress,
          country: pCountry,
          version: pVersion,
          agentVersion: peer.agentVersion || null,
          nodeName: peer.nodeName || null,
          isReachable: peer.isReachable ?? null,
        },
      });

      // Connect via shared attribute
      if (pVersion === rootVersion && rootVersion) {
        const vNodeId = `version:${rootVersion}`;
        if (nodeSet.has(vNodeId)) {
          edges.push({ id: `e-peer-version-${peer.peerId}`, kind: "running", from: peer.peerId, to: vNodeId });
        }
      }
      if (pCountry === rootCountry && rootCountry) {
        const countryNodeId = `country:${rootCountry}`;
        if (nodeSet.has(countryNodeId)) {
          edges.push({ id: `e-peer-country-${peer.peerId}`, kind: "located_in", from: peer.peerId, to: countryNodeId });
        }
      }
      if (peer.isBootNode) {
        const chainNodeId = `chain:${root.chainId}`;
        if (nodeSet.has(chainNodeId)) {
          edges.push({ id: `e-boot-chain-${peer.peerId}`, kind: "boot_node", from: peer.peerId, to: chainNodeId });
        }
      }
    }
  }

  return { nodes, edges };
}

export function buildGraph(req: GraphRequest): GraphResponse {
  const depth = Math.min(4, Math.max(1, req.depth ?? 2));

  if (req.root.kind === "chain") {
    return buildChainGraph(req.root.id, depth);
  } else {
    return buildPeerGraph(req.root.id, depth);
  }
}
