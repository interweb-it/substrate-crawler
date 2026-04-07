import { db } from "./db.js";
import { peers, crawlJobs, dialTests } from "../shared/schema.js";
import type { Peer, InsertPeer, CrawlJob, InsertCrawlJob, DialTest, InsertDialTest } from "../shared/schema.js";
import type { TelemetryNodeData } from "./telemetry.js";
import { eq, desc, asc, like, or, and } from "drizzle-orm";

export type SortField =
  | "lastSeen"
  | "firstSeen"
  | "nodeName"
  | "agentVersion"
  | "latencyMs"
  | "telemetryPeers"
  | "bestBlock"
  | "chainId";

export interface PeerListOptions {
  chainId?: string;
  search?: string;
  limit?: number;
  offset?: number;
  sortBy?: SortField;
  sortDir?: "asc" | "desc";
}

export interface IStorage {
  // Peers
  upsertPeer(data: InsertPeer): Peer;
  upsertTelemetryNode(data: TelemetryNodeData): Peer | null;
  getPeer(peerId: string): Peer | undefined;
  listPeers(options?: PeerListOptions): Peer[];
  countPeers(options?: { chainId?: string; search?: string }): number;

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
}

class DatabaseStorage implements IStorage {

  upsertPeer(data: InsertPeer): Peer {
    const existing = this.getPeer(data.peerId);
    if (existing) {
      const newAddrs  = data.addresses && data.addresses !== "[]" ? data.addresses  : existing.addresses;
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
      return db.insert(peers).values(data).returning().get()!;
    }
  }

  /** Called when telemetry sends a node whose peerId we may already know from the crawl.
   *  If peer doesn't exist yet (telemetry saw it first), creates a placeholder row. */
  upsertTelemetryNode(t: TelemetryNodeData): Peer | null {
    if (!t.peerId) return null; // no join key — can't correlate

    const now = new Date().toISOString();
    const existing = this.getPeer(t.peerId);

    if (existing) {
      return db
        .update(peers)
        .set({
          nodeName:           t.nodeName           || existing.nodeName,
          nodeImplementation: t.nodeImplementation  || existing.nodeImplementation,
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
          lastSeen:           now,
        })
        .where(eq(peers.peerId, t.peerId))
        .returning()
        .get() ?? null;
    } else {
      // Telemetry discovered this peer before the DHT crawler — create a stub
      return db.insert(peers).values({
        peerId:             t.peerId,
        chainId:            "unknown",   // will be filled in when crawler sees it
        addresses:          "[]",
        protocols:          "[]",
        nodeName:           t.nodeName,
        nodeImplementation: t.nodeImplementation,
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
    const { chainId, search, limit = 200, offset = 0, sortBy = "lastSeen", sortDir = "desc" } = options;
    const conditions = [];

    if (chainId) conditions.push(eq(peers.chainId, chainId));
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

  countPeers(options: { chainId?: string; search?: string } = {}): number {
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
}

export const storage = new DatabaseStorage();
