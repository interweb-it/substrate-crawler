import { multiaddr } from "@multiformats/multiaddr";
import type { PeerAddress } from "../shared/schema.js";

export function isValidMultiaddrString(ma: string): boolean {
  try {
    multiaddr(ma.trim());
    return true;
  } catch {
    return false;
  }
}

/** Merge parsed addresses from a crawl/identify update with DB row, preserving per-address connection stats. */
export function mergeIncomingPeerAddresses(
  incoming: PeerAddress[],
  existingJson: string,
): PeerAddress[] {
  let existing: PeerAddress[] = [];
  try {
    existing = JSON.parse(existingJson || "[]");
  } catch {
    existing = [];
  }
  const prevByMa = new Map(existing.map((a) => [a.multiaddr, a]));
  const incomingMas = new Set(incoming.map((i) => i.multiaddr));

  const out: PeerAddress[] = incoming.map((inc) => {
    const prev = prevByMa.get(inc.multiaddr);
    if (!prev) return { ...inc };
    return {
      ...inc,
      connectionErrorCount:
        prev.connectionErrorCount ?? inc.connectionErrorCount,
      lastConnectionErrorAt:
        prev.lastConnectionErrorAt ?? inc.lastConnectionErrorAt,
      lastConnectionOkAt: prev.lastConnectionOkAt ?? inc.lastConnectionOkAt,
    };
  });

  for (const ex of existing) {
    if (!incomingMas.has(ex.multiaddr)) out.push(ex);
  }
  return out;
}

function normalizeMultiaddr(ma: string): string {
  return ma.trim();
}

export function bumpAddressConnectionErrors(
  addrs: PeerAddress[],
  multiaddr: string,
  now: string,
): PeerAddress[] {
  const ma = normalizeMultiaddr(multiaddr);
  const idx = addrs.findIndex((a) => a.multiaddr === ma);
  if (idx === -1) {
    return [...addrs, { multiaddr: ma, connectionErrorCount: 1, lastConnectionErrorAt: now }];
  }
  const next = [...addrs];
  const cur = next[idx]!;
  next[idx] = {
    ...cur,
    connectionErrorCount: (cur.connectionErrorCount ?? 0) + 1,
    lastConnectionErrorAt: now,
  };
  return next;
}

export function clearAddressConnectionErrors(
  addrs: PeerAddress[],
  multiaddr: string,
  now: string,
): PeerAddress[] {
  const ma = normalizeMultiaddr(multiaddr);
  return addrs.map((a) => {
    if (a.multiaddr !== ma) return a;
    return {
      ...a,
      connectionErrorCount: 0,
      lastConnectionOkAt: now,
    };
  });
}

/** Extract first `/p2p/<peerId>` from a multiaddr string (legacy / simple addrs). */
export function peerIdFromMultiaddr(ma: string): string | undefined {
  const parts = ma.split("/");
  const i = parts.indexOf("p2p");
  if (i === -1 || i + 1 >= parts.length) return undefined;
  const id = parts[i + 1];
  return id && id.length > 0 ? id : undefined;
}

/** Last `/p2p/<peerId>` in the multiaddr (correct for relay / p2p-circuit paths). */
export function lastP2pPeerIdFromMultiaddr(ma: string): string | undefined {
  try {
    const addr = multiaddr(ma.trim());
    let last: string | undefined;
    for (const c of addr.getComponents()) {
      if (c.name === "p2p" && c.value) last = c.value;
    }
    return last;
  } catch {
    return undefined;
  }
}
