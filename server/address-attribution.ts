/**
 * Ensure multiaddrs we persist for a peer actually belong to that peer.
 * DHT / discovery can otherwise attach another network's boot endpoints to the wrong peer id.
 */

import { multiaddr } from "@multiformats/multiaddr";
import type { PeerAddress } from "../shared/schema.js";
import { lastP2pPeerIdFromMultiaddr, peerIdFromMultiaddr } from "./peer-addresses.js";
import { listChains } from "./chain-specs/index.js";

/** `host|port|tcp|ws|wss` → peer ids advertised on that endpoint in any chain spec */
function buildBootEndpointToPeerIds(): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const spec of listChains()) {
    for (const b of spec.bootNodes) {
      const pid = peerIdFromMultiaddr(b);
      const key = endpointKeyFromMultiaddr(b);
      if (!pid || !key) continue;
      let set = map.get(key);
      if (!set) {
        set = new Set();
        map.set(key, set);
      }
      set.add(pid);
    }
  }
  return map;
}

let bootEndpointCache: Map<string, Set<string>> | null = null;
function bootEndpointToPeerIds(): Map<string, Set<string>> {
  if (!bootEndpointCache) bootEndpointCache = buildBootEndpointToPeerIds();
  return bootEndpointCache;
}

/** DNS hostname or IP + tcp port + transport class for boot matching */
export function endpointKeyFromMultiaddr(maStr: string): string | null {
  try {
    const addr = multiaddr(maStr.trim());
    let host: string | undefined;
    let port = 0;
    let wss = false;
    let ws = false;
    for (const c of addr.getComponents()) {
      const n = c.name;
      if (n === "dns" || n === "dns4" || n === "dns6" || n === "dnsaddr") host = c.value ?? undefined;
      if (c.code === 4 || c.code === 41) host = c.value ?? host;
      if (n === "tcp") port = parseInt(c.value ?? "0", 10);
      if (n === "ws") ws = true;
      if (n === "wss") wss = true;
    }
    if (!host || !port) return null;
    const t = wss ? "wss" : ws ? "ws" : "tcp";
    return `${host.toLowerCase()}|${port}|${t}`;
  } catch {
    return null;
  }
}

/** e.g. kusama.boot.stake.plus → "kusama" for cross-network rejection */
function inferredNetworkFromStakePlusHostname(hostname: string): string | null {
  const h = hostname.toLowerCase();
  const m = /^([a-z0-9-]+)\.boot\.stake\.plus$/.exec(h);
  return m?.[1] ?? null;
}

function parseHostname(maStr: string): string | undefined {
  try {
    const addr = multiaddr(maStr.trim());
    for (const c of addr.getComponents()) {
      const n = c.name;
      if (n === "dns" || n === "dns4" || n === "dns6" || n === "dnsaddr") return c.value ?? undefined;
    }
  } catch {
    /* ignore */
  }
  return undefined;
}

export function multiaddrAllowedForPeer(subjectPeerId: string, crawlChainId: string, ma: string): boolean {
  const trimmed = ma.trim();
  if (!trimmed) return false;

  const terminalP2p = lastP2pPeerIdFromMultiaddr(trimmed);
  if (terminalP2p != null && terminalP2p !== subjectPeerId) return false;

  const host = parseHostname(trimmed);
  if (host && crawlChainId !== "unknown") {
    const inferred = inferredNetworkFromStakePlusHostname(host);
    if (inferred != null && inferred !== crawlChainId) return false;
  }

  const key = endpointKeyFromMultiaddr(trimmed);
  if (key) {
    const owners = bootEndpointToPeerIds().get(key);
    if (owners != null && owners.size > 0 && !owners.has(subjectPeerId)) return false;
  }

  return true;
}

export function filterMultiaddrsForPeerRecord(
  subjectPeerId: string,
  crawlChainId: string,
  multiaddrs: string[],
): string[] {
  return multiaddrs.map((m) => m.trim()).filter((m) => m.length > 0 && multiaddrAllowedForPeer(subjectPeerId, crawlChainId, m));
}

export function filterPeerAddressesForRecord(
  subjectPeerId: string,
  crawlChainId: string,
  addrs: PeerAddress[],
): PeerAddress[] {
  return addrs.filter((a) => multiaddrAllowedForPeer(subjectPeerId, crawlChainId, a.multiaddr));
}
