import { db } from "./db.js";
import { peers, crawlJobs, dialTests, peerDhtEdges, peerAddressObservations } from "../shared/schema.js";
import type {
  Peer,
  InsertPeer,
  CrawlJob,
  InsertCrawlJob,
  DialTest,
  InsertDialTest,
  PeerAddress,
  AddressObservationSource,
  PeerAddressObservation,
} from "../shared/schema.js";
import {
  bumpAddressConnectionErrors,
  clearAddressConnectionErrors,
  mergeIncomingPeerAddresses,
  isValidMultiaddrString,
} from "./peer-addresses.js";
import { filterMultiaddrsForPeerRecord, filterPeerAddressesForRecord } from "./address-attribution.js";
import type { TelemetryNodeData } from "./telemetry.js";
import { eq, desc, asc, like, or, and, isNotNull, inArray } from "drizzle-orm";

export type SortField =
  | "lastSeen"
  | "firstSeen"
  | "peerId"
  | "nodeName"
  | "agentVersion"
  | "latencyMs"
  | "telemetryPeers"
  | "bestBlock"
  | "chainId";

/** DHT FIND_NODE neighbor rows for a single peer (enriched for UI). */
export interface DhtNeighborRow {
  peerId: string;
  lastSeen: string;
  nodeName: string | null;
}

export interface PeerDhtNeighbors {
  /** Peers appearing in the closer set when this node was the responder (`from` → `to`). */
  reportedCloserTo: DhtNeighborRow[];
  /** Peers whose responses listed this node in their closer set (`from` → this peer). */
  listedUsAsCloser: DhtNeighborRow[];
}

export interface PeerListOptions {
  chainId?: string;
  search?: string;
  /** When true, only peers that appear on the telemetry feed (have a telemetry node id). */
  hasTelemetry?: boolean;
  limit?: number;
  offset?: number;
  sortBy?: SortField;
  sortDir?: "asc" | "desc";
}

export interface IStorage {
  // Peers
  upsertPeer(data: InsertPeer): Peer;
  upsertTelemetryNode(data: TelemetryNodeData, chainId: string): Peer | null;
  getPeer(peerId: string): Peer | undefined;
  listPeers(options?: PeerListOptions): Peer[];
  countPeers(options?: { chainId?: string; search?: string; hasTelemetry?: boolean }): number;

  // Crawl Jobs
  createCrawlJob(data: InsertCrawlJob): CrawlJob;
  updateCrawlJob(id: number, data: Partial<CrawlJob>): CrawlJob | undefined;
  getCrawlJob(id: number): CrawlJob | undefined;
  listCrawlJobs(chainId?: string): CrawlJob[];
  appendJobLog(id: number, line: string): void;
  deleteCrawlJob(id: number): void;

  // Dial Tests
  createDialTest(data: InsertDialTest): DialTest;
  listDialTests(peerId: string): DialTest[];

  /** Upsert a DHT FIND_NODE “closer peer” observation (directed). */
  recordDhtEdge(chainId: string, fromPeerId: string, toPeerId: string): void;
  /** Recent DHT edges for graph layout (newest first). */
  listDhtEdges(chainId: string, limit?: number): { fromPeerId: string; toPeerId: string; lastSeen: string }[];

  /** Peers linked via recorded DHT closer-set observations for this chain + peer. */
  listDhtNeighborsForPeer(chainId: string, peerId: string, limitPerDirection?: number): PeerDhtNeighbors;

  /** Increment per-address error count (crawl transport dial or API dial failure). */
  recordAddressDialFailure(peerId: string, multiaddr: string): void;
  /** Reset per-address error count after a successful outbound connection to that multiaddr. */
  recordAddressDialSuccess(peerId: string, multiaddr: string): void;

  /** Append-only log: who reported which multiaddr for a subject peer. */
  recordAddressObservations(opts: {
    chainId: string;
    subjectPeerId: string;
    sourceType: AddressObservationSource;
    sourcePeerId: string | null;
    multiaddrs: string[];
    crawlJobId?: number | null;
  }): void;

  listAddressObservationsForPeer(subjectPeerId: string, limit?: number): PeerAddressObservation[];

  /** Remove one multiaddr from the peer's stored address list and drop matching observation rows. */
  removePeerMultiaddr(peerId: string, multiaddr: string): Peer | null;

  /** Remove all observations for a chain (e.g. refresh chain data). */
  deleteAddressObservationsForChain(chainId: string): void;

  /** Delete peer row and related dial tests, DHT edges, and address observations involving this peer id. */
  deletePeer(peerId: string): boolean;

  /** Delete all peers (and related data) for a chain. */
  deletePeersForChain(chainId: string): { deletedPeers: number };
}

/** Crawl logs use truncated ids (`12D3KooW…`); match full id or prefix + ellipsis. */
function crawlLogLineMentionsPeer(line: string, peerId: string): boolean {
  if (!peerId) return false;
  if (line.includes(peerId)) return true;
  const prefix = peerId.slice(0, 16);
  if (prefix.length < 12) return false;
  return line.includes(`${prefix}…`) || line.includes(`${prefix}...`);
}

/** Prefer a non-empty trimmed telemetry string; otherwise keep existing DB value. */
function preferTelemetryText(
  incoming: string | null | undefined,
  existing: string | null | undefined,
): string | null {
  const t = incoming != null ? String(incoming).trim() : "";
  if (t.length > 0) return t;
  if (existing == null) return null;
  const e = String(existing).trim();
  return e.length > 0 ? e : null;
}

class DatabaseStorage implements IStorage {

  upsertPeer(data: InsertPeer): Peer {
    const existing = this.getPeer(data.peerId);
    if (existing) {
      const crawlChainId = data.chainId || existing.chainId || "unknown";
      let newAddrs = existing.addresses;
      if (data.addresses && data.addresses !== "[]") {
        try {
          const incoming = JSON.parse(data.addresses) as PeerAddress[];
          const merged = mergeIncomingPeerAddresses(incoming, existing.addresses);
          const filtered = filterPeerAddressesForRecord(data.peerId, crawlChainId, merged);
          newAddrs = JSON.stringify(filtered);
        } catch {
          newAddrs = data.addresses;
        }
      } else {
        try {
          const cur = JSON.parse(existing.addresses || "[]") as PeerAddress[];
          const filtered = filterPeerAddressesForRecord(data.peerId, crawlChainId, cur);
          newAddrs = JSON.stringify(filtered);
        } catch {
          /* keep existing string */
        }
      }
      const newProtos = data.protocols  && data.protocols  !== "[]" ? data.protocols : existing.protocols;

      const updated = db
        .update(peers)
        .set({
          chainId:          data.chainId          || existing.chainId,
          chainName:        data.chainName         || existing.chainName,
          keyType:          data.keyType           || existing.keyType,
          addresses:        newAddrs,
          agentVersion:     data.agentVersion      || existing.agentVersion,
          protocolVersion:  data.protocolVersion   || existing.protocolVersion,
          protocols:        newProtos,
          ipInfo:           data.ipInfo            || existing.ipInfo,
          isBootNode:       data.isBootNode        ?? existing.isBootNode,
          isReachable:      data.isReachable       ?? existing.isReachable,
          latencyMs:        data.latencyMs         ?? existing.latencyMs,
          lastDialed:       data.lastDialed        || existing.lastDialed,
          lastSeen:         data.lastSeen          || existing.lastSeen,
          rawMeta:          data.rawMeta           || existing.rawMeta,
          // preserve existing telemetry fields if not provided
          nodeName:         data.nodeName          || existing.nodeName,
          nodeImplementation: data.nodeImplementation || existing.nodeImplementation,
          validatorAddress: data.validatorAddress  || existing.validatorAddress,
          telemetryPeers:   data.telemetryPeers    ?? existing.telemetryPeers,
          txCount:          data.txCount           ?? existing.txCount,
          operatingSystem:  data.operatingSystem   || existing.operatingSystem,
          cpuArchitecture:  data.cpuArchitecture   || existing.cpuArchitecture,
          targetEnv:        data.targetEnv         || existing.targetEnv,
          telemetryNodeId:  data.telemetryNodeId   ?? existing.telemetryNodeId,
          sysInfo:          data.sysInfo           || existing.sysInfo,
          bestBlock:        data.bestBlock         ?? existing.bestBlock,
          telemetryFirstSeen: data.telemetryFirstSeen || existing.telemetryFirstSeen,
          telemetryLastSeen:  data.telemetryLastSeen  || existing.telemetryLastSeen,
        })
        .where(eq(peers.peerId, data.peerId))
        .returning()
        .get();
      return updated!;
    } else {
      let addresses = data.addresses ?? "[]";
      const chain = data.chainId || "unknown";
      if (addresses && addresses !== "[]") {
        try {
          const addrs = JSON.parse(addresses) as PeerAddress[];
          addresses = JSON.stringify(filterPeerAddressesForRecord(data.peerId, chain, addrs));
        } catch {
          /* keep addresses */
        }
      }
      return db.insert(peers).values({ ...data, addresses }).returning().get()!;
    }
  }

  /** Called when telemetry sends a node whose peerId we may already know from the crawl.
   *  If peer doesn't exist yet (telemetry saw it first), creates a placeholder row. */
  upsertTelemetryNode(t: TelemetryNodeData, chainId: string): Peer | null {
    const peerKey = t.peerId?.trim();
    if (!peerKey) return null; // no NetworkId from telemetry — can't join to libp2p peer row

    const now = new Date().toISOString();
    const existing = this.getPeer(peerKey);

    if (existing) {
      return db
        .update(peers)
        .set({
          nodeName:           preferTelemetryText(t.nodeName, existing.nodeName),
          nodeImplementation: preferTelemetryText(t.nodeImplementation, existing.nodeImplementation),
          // Only override agentVersion from telemetry if we don't have one from Identify
          agentVersion:       existing.agentVersion || t.agentVersion || null,
          validatorAddress:   t.validatorAddress   ?? existing.validatorAddress,
          telemetryPeers:     t.telemetryPeers     ?? existing.telemetryPeers,
          txCount:            t.txCount            ?? existing.txCount,
          operatingSystem:    t.operatingSystem    || existing.operatingSystem,
          cpuArchitecture:    t.cpuArchitecture    || existing.cpuArchitecture,
          targetEnv:          t.targetEnv          || existing.targetEnv,
          telemetryNodeId:    t.telemetryNodeId    ?? existing.telemetryNodeId,
          sysInfo:            t.sysInfo            || existing.sysInfo,
          bestBlock:          t.bestBlock          ?? existing.bestBlock,
          telemetryFirstSeen: existing.telemetryFirstSeen || t.telemetryFirstSeen,
          telemetryLastSeen:  t.telemetryLastSeen,
          // Promote telemetry-first placeholders to their actual chain once known.
          chainId:            existing.chainId === "unknown" ? chainId : existing.chainId,
          lastSeen:           now,
        })
        .where(eq(peers.peerId, peerKey))
        .returning()
        .get() ?? null;
    } else {
      // Telemetry discovered this peer before the DHT crawler — create a stub
      return db.insert(peers).values({
        peerId:             peerKey,
        chainId,
        addresses:          "[]",
        protocols:          "[]",
        nodeName:           preferTelemetryText(t.nodeName, null),
        nodeImplementation: preferTelemetryText(t.nodeImplementation, null),
        agentVersion:       t.agentVersion,
        validatorAddress:   t.validatorAddress,
        telemetryPeers:     t.telemetryPeers,
        txCount:            t.txCount,
        operatingSystem:    t.operatingSystem,
        cpuArchitecture:    t.cpuArchitecture,
        targetEnv:          t.targetEnv,
        telemetryNodeId:    t.telemetryNodeId,
        sysInfo:            t.sysInfo,
        bestBlock:          t.bestBlock,
        telemetryFirstSeen: t.telemetryFirstSeen,
        telemetryLastSeen:  t.telemetryLastSeen,
        firstSeen:          now,
        lastSeen:           now,
      }).returning().get() ?? null;
    }
  }

  getPeer(peerId: string): Peer | undefined {
    return db.select().from(peers).where(eq(peers.peerId, peerId)).get();
  }

  listPeers(options: PeerListOptions = {}): Peer[] {
    const {
      chainId,
      search,
      hasTelemetry,
      limit = 200,
      offset = 0,
      sortBy = "lastSeen",
      sortDir = "desc",
    } = options;
    const conditions = [];

    if (chainId) conditions.push(eq(peers.chainId, chainId));
    if (hasTelemetry) conditions.push(isNotNull(peers.telemetryNodeId));
    if (search) {
      conditions.push(
        or(
          like(peers.peerId,           `%${search}%`),
          like(peers.agentVersion,     `%${search}%`),
          like(peers.addresses,        `%${search}%`),
          like(peers.nodeName,         `%${search}%`),
          like(peers.validatorAddress, `%${search}%`),
        )!
      );
    }

    // Map sortBy string to Drizzle column
    const colMap: Record<SortField, any> = {
      lastSeen:       peers.lastSeen,
      firstSeen:      peers.firstSeen,
      peerId:         peers.peerId,
      nodeName:       peers.nodeName,
      agentVersion:   peers.agentVersion,
      latencyMs:      peers.latencyMs,
      telemetryPeers: peers.telemetryPeers,
      bestBlock:      peers.bestBlock,
      chainId:        peers.chainId,
    };
    const col = colMap[sortBy] ?? peers.lastSeen;
    const order = sortDir === "asc" ? asc(col) : desc(col);

    const q = db.select().from(peers);
    if (conditions.length > 0) {
      return (q as any).where(and(...conditions)).orderBy(order).limit(limit).offset(offset).all();
    }
    return q.orderBy(order).limit(limit).offset(offset).all();
  }

  countPeers(options: { chainId?: string; search?: string; hasTelemetry?: boolean } = {}): number {
    return this.listPeers({ ...options, limit: 100000 }).length;
  }

  createCrawlJob(data: InsertCrawlJob): CrawlJob {
    return db.insert(crawlJobs).values(data).returning().get()!;
  }

  updateCrawlJob(id: number, data: Partial<CrawlJob>): CrawlJob | undefined {
    return db.update(crawlJobs).set(data).where(eq(crawlJobs.id, id)).returning().get();
  }

  getCrawlJob(id: number): CrawlJob | undefined {
    return db.select().from(crawlJobs).where(eq(crawlJobs.id, id)).get();
  }

  listCrawlJobs(chainId?: string): CrawlJob[] {
    if (chainId) {
      return db.select().from(crawlJobs).where(eq(crawlJobs.chainId, chainId)).orderBy(desc(crawlJobs.id)).all();
    }
    return db.select().from(crawlJobs).orderBy(desc(crawlJobs.id)).all();
  }

  appendJobLog(id: number, line: string): void {
    const job = this.getCrawlJob(id);
    if (!job) return;
    const existing: string[] = JSON.parse(job.log || "[]");
    existing.push(`[${new Date().toISOString()}] ${line}`);
    const trimmed = existing.slice(-500);
    db.update(crawlJobs).set({ log: JSON.stringify(trimmed) }).where(eq(crawlJobs.id, id)).run();
  }

  deleteCrawlJob(id: number): void {
    db.delete(crawlJobs).where(eq(crawlJobs.id, id)).run();
  }

  createDialTest(data: InsertDialTest): DialTest {
    return db.insert(dialTests).values(data).returning().get()!;
  }

  listDialTests(peerId: string): DialTest[] {
    return db.select().from(dialTests).where(eq(dialTests.peerId, peerId)).orderBy(desc(dialTests.id)).all();
  }

  recordDhtEdge(chainId: string, fromPeerId: string, toPeerId: string): void {
    if (!fromPeerId || !toPeerId || fromPeerId === toPeerId) return;
    const now = new Date().toISOString();
    db.insert(peerDhtEdges)
      .values({ chainId, fromPeerId, toPeerId, lastSeen: now })
      .onConflictDoUpdate({
        target: [peerDhtEdges.chainId, peerDhtEdges.fromPeerId, peerDhtEdges.toPeerId],
        set: { lastSeen: now },
      })
      .run();
  }

  listDhtEdges(chainId: string, limit = 2000): { fromPeerId: string; toPeerId: string; lastSeen: string }[] {
    return db
      .select({
        fromPeerId: peerDhtEdges.fromPeerId,
        toPeerId: peerDhtEdges.toPeerId,
        lastSeen: peerDhtEdges.lastSeen,
      })
      .from(peerDhtEdges)
      .where(eq(peerDhtEdges.chainId, chainId))
      .orderBy(desc(peerDhtEdges.lastSeen))
      .limit(limit)
      .all();
  }

  listDhtNeighborsForPeer(chainId: string, peerId: string, limitPerDirection = 150): PeerDhtNeighbors {
    const reported = db
      .select({
        toPeerId: peerDhtEdges.toPeerId,
        lastSeen: peerDhtEdges.lastSeen,
      })
      .from(peerDhtEdges)
      .where(and(eq(peerDhtEdges.chainId, chainId), eq(peerDhtEdges.fromPeerId, peerId)))
      .orderBy(desc(peerDhtEdges.lastSeen))
      .limit(limitPerDirection)
      .all();

    const listedUs = db
      .select({
        fromPeerId: peerDhtEdges.fromPeerId,
        lastSeen: peerDhtEdges.lastSeen,
      })
      .from(peerDhtEdges)
      .where(and(eq(peerDhtEdges.chainId, chainId), eq(peerDhtEdges.toPeerId, peerId)))
      .orderBy(desc(peerDhtEdges.lastSeen))
      .limit(limitPerDirection)
      .all();

    const ids = new Set<string>();
    for (const r of reported) ids.add(r.toPeerId);
    for (const r of listedUs) ids.add(r.fromPeerId);

    const meta = new Map<string, string | null>();
    for (const id of Array.from(ids)) {
      const p = this.getPeer(id);
      meta.set(id, p?.nodeName ?? null);
    }

    return {
      reportedCloserTo: reported.map((r) => ({
        peerId: r.toPeerId,
        lastSeen: r.lastSeen,
        nodeName: meta.get(r.toPeerId) ?? null,
      })),
      listedUsAsCloser: listedUs.map((r) => ({
        peerId: r.fromPeerId,
        lastSeen: r.lastSeen,
        nodeName: meta.get(r.fromPeerId) ?? null,
      })),
    };
  }

  recordAddressDialFailure(peerId: string, multiaddr: string): void {
    const peer = this.getPeer(peerId);
    if (!peer) return;
    const now = new Date().toISOString();
    let addrs: PeerAddress[] = [];
    try {
      addrs = JSON.parse(peer.addresses || "[]");
    } catch {
      addrs = [];
    }
    const next = bumpAddressConnectionErrors(addrs, multiaddr, now);
    db.update(peers).set({ addresses: JSON.stringify(next) }).where(eq(peers.peerId, peerId)).run();
  }

  recordAddressDialSuccess(peerId: string, multiaddr: string): void {
    const peer = this.getPeer(peerId);
    if (!peer) return;
    const now = new Date().toISOString();
    let addrs: PeerAddress[] = [];
    try {
      addrs = JSON.parse(peer.addresses || "[]");
    } catch {
      addrs = [];
    }
    const next = clearAddressConnectionErrors(addrs, multiaddr, now);
    db.update(peers).set({ addresses: JSON.stringify(next) }).where(eq(peers.peerId, peerId)).run();
  }

  recordAddressObservations(opts: {
    chainId: string;
    subjectPeerId: string;
    sourceType: AddressObservationSource;
    sourcePeerId: string | null;
    multiaddrs: string[];
    crawlJobId?: number | null;
  }): void {
    const now = new Date().toISOString();
    const filteredMas = filterMultiaddrsForPeerRecord(opts.subjectPeerId, opts.chainId, opts.multiaddrs);
    const maxPerBatch = 96;
    let n = 0;
    for (const ma of filteredMas) {
      if (n >= maxPerBatch) break;
      const t = ma.trim();
      if (!t) continue;
      n++;
      db.insert(peerAddressObservations)
        .values({
          chainId: opts.chainId,
          subjectPeerId: opts.subjectPeerId,
          multiaddr: t,
          sourceType: opts.sourceType,
          sourcePeerId: opts.sourcePeerId,
          validMultiaddr: isValidMultiaddrString(t),
          crawlJobId: opts.crawlJobId ?? null,
          observedAt: now,
        })
        .run();
    }
  }

  listAddressObservationsForPeer(subjectPeerId: string, limit = 200): PeerAddressObservation[] {
    return db
      .select()
      .from(peerAddressObservations)
      .where(eq(peerAddressObservations.subjectPeerId, subjectPeerId))
      .orderBy(desc(peerAddressObservations.observedAt))
      .limit(limit)
      .all();
  }

  removePeerMultiaddr(peerId: string, multiaddr: string): Peer | null {
    const peer = this.getPeer(peerId);
    if (!peer) return null;
    const ma = multiaddr.trim();
    if (!ma) return null;

    let addrs: PeerAddress[] = [];
    try {
      addrs = JSON.parse(peer.addresses || "[]");
    } catch {
      return null;
    }
    const next = addrs.filter((a) => String(a.multiaddr).trim() !== ma);
    if (next.length === addrs.length) return null;

    db.delete(peerAddressObservations)
      .where(
        and(eq(peerAddressObservations.subjectPeerId, peerId), eq(peerAddressObservations.multiaddr, ma))!,
      )
      .run();

    return (
      db
        .update(peers)
        .set({ addresses: JSON.stringify(next) })
        .where(eq(peers.peerId, peerId))
        .returning()
        .get() ?? null
    );
  }

  deleteAddressObservationsForChain(chainId: string): void {
    db.delete(peerAddressObservations).where(eq(peerAddressObservations.chainId, chainId)).run();
  }

  deletePeer(peerId: string): boolean {
    const peer = this.getPeer(peerId);
    if (!peer) return false;

    for (const job of this.listCrawlJobs(peer.chainId)) {
      try {
        const lines: string[] = JSON.parse(job.log || "[]");
        const next = lines.filter((l) => !crawlLogLineMentionsPeer(l, peerId));
        if (next.length !== lines.length) {
          db.update(crawlJobs).set({ log: JSON.stringify(next) }).where(eq(crawlJobs.id, job.id)).run();
        }
      } catch {
        /* ignore corrupt log */
      }
    }

    db.delete(peerAddressObservations)
      .where(
        or(
          eq(peerAddressObservations.subjectPeerId, peerId),
          eq(peerAddressObservations.sourcePeerId, peerId),
        )!,
      )
      .run();
    db.delete(dialTests).where(eq(dialTests.peerId, peerId)).run();
    db
      .delete(peerDhtEdges)
      .where(
        or(eq(peerDhtEdges.fromPeerId, peerId), eq(peerDhtEdges.toPeerId, peerId))!,
      )
      .run();
    db.delete(peers).where(eq(peers.peerId, peerId)).run();
    return true;
  }

  deletePeersForChain(chainId: string): { deletedPeers: number } {
    const rows = db.select({ peerId: peers.peerId }).from(peers).where(eq(peers.chainId, chainId)).all();
    const ids = rows.map((r) => r.peerId);

    this.deleteAddressObservationsForChain(chainId);
    db.delete(peerDhtEdges).where(eq(peerDhtEdges.chainId, chainId)).run();

    db.update(crawlJobs).set({ log: "[]" }).where(eq(crawlJobs.chainId, chainId)).run();

    if (ids.length > 0) {
      db.delete(dialTests).where(inArray(dialTests.peerId, ids)).run();
    }

    const result = db.delete(peers).where(eq(peers.chainId, chainId)).run();
    return { deletedPeers: (result as { changes?: number }).changes ?? ids.length };
  }
}

export const storage = new DatabaseStorage();
