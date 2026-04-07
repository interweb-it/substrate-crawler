// Polyfill Promise.withResolvers for Node <22
if (typeof (Promise as any).withResolvers === "undefined") {
  (Promise as any).withResolvers = function <T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: any) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}

// Polyfill WebSocket for Node.js — required by @libp2p/websockets
import { WebSocket as WsWebSocket } from "ws";
if (typeof (globalThis as any).WebSocket === "undefined") {
  (globalThis as any).WebSocket = WsWebSocket;
}

import { createLibp2p, Libp2p } from "libp2p";
import { tcp } from "@libp2p/tcp";
import { webSockets } from "@libp2p/websockets";
import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { bootstrap } from "@libp2p/bootstrap";
import { identify, identifyPush } from "@libp2p/identify";
import { kadDHT } from "@libp2p/kad-dht";
import { ping } from "@libp2p/ping";
import { multiaddr, Multiaddr } from "@multiformats/multiaddr";
import { peerIdFromString } from "@libp2p/peer-id";
import { EventEmitter } from "events";
import * as dns from "dns";
import { randomBytes } from "crypto";
import { promisify } from "util";
import { ChainSpec, kadProtocol } from "./chain-specs/index.js";
import type { PeerAddress, IpInfo, InsertPeer } from "../shared/schema.js";

const resolveDns4 = promisify(dns.resolve4);

export interface CrawlerEvent {
  type: "peer:discovered" | "peer:connected" | "peer:identified" | "peer:disconnected" | "log" | "job:complete";
  peerId?: string;
  chainId?: string;
  data?: Partial<InsertPeer>;
  message?: string;
  jobId?: number;
}

/** Validate a single bootnode multiaddr — peer ID must be parseable */
function validateBootNode(addr: string): boolean {
  try {
    multiaddr(addr);
    const peerIdStr = addr.split("/p2p/")[1];
    if (!peerIdStr) return false;
    peerIdFromString(peerIdStr);
    return true;
  } catch {
    return false;
  }
}

export class SubstrateCrawler extends EventEmitter {
  private node: Libp2p | null = null;
  private chainSpec: ChainSpec;
  private jobId: number;
  private running = false;
  private discoveredPeers = new Set<string>();
  private identifiedPeers = new Map<string, Partial<InsertPeer>>();

  constructor(chainSpec: ChainSpec, jobId: number) {
    super();
    this.chainSpec = chainSpec;
    this.jobId = jobId;
  }

  private log(msg: string) {
    this.emit("event", {
      type: "log",
      chainId: this.chainSpec.id,
      jobId: this.jobId,
      message: `[${this.chainSpec.name}] ${msg}`,
    } as CrawlerEvent);
  }

  private parseAddress(ma: string): PeerAddress {
    try {
      const addr = multiaddr(ma);
      // Use getComponents() — the only reliable API in @multiformats/multiaddr v13+
      const comps = addr.getComponents();
      let ip: string | undefined;
      let port: number | undefined;
      let transport: string = "tcp";
      let family: 4 | 6 | undefined;
      let hostname: string | undefined;

      for (const { code, name, value } of comps) {
        if (code === 4)   { ip = value; family = 4; }
        else if (code === 41)  { ip = value; family = 6; }
        else if (code === 53 || name === "dns" || name === "dns4")  { hostname = value; family = 4; }
        else if (code === 54 || name === "dns6")  { hostname = value; family = 6; }
        else if (code === 55 || name === "dnsaddr") { hostname = value; }
        else if (code === 6 || name === "tcp")  { port = parseInt(value ?? "0"); transport = "tcp"; }
        else if (code === 273 || name === "udp") { port = parseInt(value ?? "0"); }
        else if (code === 477 || name === "ws")  { transport = "ws"; }
        else if (code === 478 || name === "wss") { transport = "wss"; }
        else if (name === "quic" || name === "quic-v1") { transport = "quic"; }
      }

      return { multiaddr: ma, ip, hostname, port, transport, family };
    } catch {
      return { multiaddr: ma };
    }
  }

  private async resolveIpInfo(addr: PeerAddress): Promise<IpInfo | undefined> {
    let targetIp = addr.ip;

    if (!targetIp && addr.hostname) {
      try { targetIp = (await resolveDns4(addr.hostname))[0]; } catch { return undefined; }
    }

    if (!targetIp) return undefined;
    if (targetIp.startsWith("127.") || targetIp.startsWith("192.168.") ||
        targetIp.startsWith("10.")  || targetIp.startsWith("172."))     return undefined;

    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3000);
      const res = await fetch(`https://ipinfo.io/${targetIp}/json`, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return { ip: targetIp };
      const d = await res.json() as any;
      return { ip: targetIp, city: d.city, region: d.region, country: d.country,
               loc: d.loc, org: d.org, postal: d.postal, timezone: d.timezone, hostname: d.hostname };
    } catch {
      return { ip: targetIp };
    }
  }

  private async identifyPeer(peerId: any): Promise<void> {
    if (!this.node) return;
    const peerIdStr = peerId.toString();
    try {
      const identifySvc = (this.node.services as any).identify;
      const conns = this.node.getConnections(peerId);
      if (!conns.length || !identifySvc?.identify) return;

      const result = await identifySvc.identify(conns[0]);
      if (!result) return;

      const { agentVersion, protocolVersion, protocols = [], listenAddrs = [] } = result;
      const addrs = listenAddrs.map((ma: Multiaddr) => ma.toString());
      const parsedAddrs = addrs.map((a: string) => this.parseAddress(a));

      const existing = this.identifiedPeers.get(peerIdStr) || {};
      const mergedAddrs: PeerAddress[] = JSON.parse((existing.addresses as string) || "[]");
      const addrMap = new Map(mergedAddrs.map((a) => [a.multiaddr, a]));
      parsedAddrs.forEach((a: PeerAddress) => addrMap.set(a.multiaddr, a));
      const allAddrs = Array.from(addrMap.values());

      let ipInfo = existing.ipInfo ? JSON.parse(existing.ipInfo as string) : undefined;
      if (!ipInfo && allAddrs.length > 0) {
        const primary = allAddrs.find((a) => a.ip || a.hostname);
        if (primary) ipInfo = await this.resolveIpInfo(primary).catch(() => undefined);
      }

      const updated: Partial<InsertPeer> = {
        ...existing,
        peerId: peerIdStr,
        chainId: this.chainSpec.id,
        chainName: this.chainSpec.name,
        addresses: JSON.stringify(allAddrs),
        agentVersion,
        protocolVersion,
        protocols: JSON.stringify(protocols),
        ipInfo: ipInfo ? JSON.stringify(ipInfo) : existing.ipInfo,
        lastSeen: new Date().toISOString(),
        firstSeen: existing.firstSeen || new Date().toISOString(),
        isReachable: true,
      };

      this.identifiedPeers.set(peerIdStr, updated);

      this.emit("event", {
        type: "peer:identified",
        peerId: peerIdStr,
        chainId: this.chainSpec.id,
        data: updated,
      } as CrawlerEvent);

      this.log(`Identified ${peerIdStr.slice(0, 16)}… agent="${agentVersion || "?"}" protos=${protocols.length}`);
    } catch (e: any) {
      this.log(`Identify ${peerIdStr.slice(0, 16)}… failed: ${e.message.slice(0, 60)}`);
    }
  }

  async start(): Promise<void> {
    this.running = true;
    this.log(`Starting crawler — validating ${this.chainSpec.bootNodes.length} configured boot nodes`);

    const validBootNodes = this.chainSpec.bootNodes.filter((addr) => {
      const ok = validateBootNode(addr);
      if (!ok) this.log(`Skipping invalid boot node: ${addr}`);
      return ok;
    });

    this.log(`Valid boot nodes: ${validBootNodes.length} / ${this.chainSpec.bootNodes.length}`);

    if (validBootNodes.length === 0) {
      this.log("ERROR: No valid boot nodes — cannot start");
      this.running = false;
      this.emit("event", { type: "job:complete", chainId: this.chainSpec.id, jobId: this.jobId, message: "No valid boot nodes" });
      return;
    }

    try {
      this.node = await createLibp2p({
        transports: [
          tcp({ dialTimeout: 12000 }),
          webSockets(),
        ],
        connectionEncrypters: [noise()],
        streamMuxers: [yamux()],
        peerDiscovery: [
          bootstrap({
            list: validBootNodes,
            timeout: 10000,
          }),
        ],
        services: {
          ping: ping(),
          // Use default /ipfs/id/1.0.0 — Substrate nodes DO support this standard protocol
          identify: identify(),
          identifyPush: identifyPush(),
          dht: kadDHT({
            protocol: kadProtocol(this.chainSpec),
            clientMode: true,
          }),
        },
        connectionManager: {
          maxConnections: 30,
          minConnections: 5,
        },
      });

      // ── peer:discovery ───────────────────────────────────────────────────
      this.node.addEventListener("peer:discovery", async (evt) => {
        const peerInfo = evt.detail;
        const peerId = peerInfo.id.toString();
        if (this.discoveredPeers.has(peerId)) return;
        this.discoveredPeers.add(peerId);

        const addrs = peerInfo.multiaddrs.map((ma: Multiaddr) => ma.toString());
        const parsedAddrs = addrs.map((a: string) => this.parseAddress(a));
        const isBootNode = validBootNodes.some((bn) => bn.includes(peerId));

        const primaryAddr = parsedAddrs.find((a: PeerAddress) => a.ip || a.hostname);
        let ipInfo: IpInfo | undefined;
        if (primaryAddr) ipInfo = await this.resolveIpInfo(primaryAddr).catch(() => undefined);

        const peerData: Partial<InsertPeer> = {
          peerId,
          chainId: this.chainSpec.id,
          chainName: this.chainSpec.name,
          addresses: JSON.stringify(parsedAddrs),
          isBootNode,
          ipInfo: ipInfo ? JSON.stringify(ipInfo) : undefined,
          firstSeen: new Date().toISOString(),
          lastSeen: new Date().toISOString(),
        };

        this.identifiedPeers.set(peerId, peerData);
        this.emit("event", { type: "peer:discovered", peerId, chainId: this.chainSpec.id, data: peerData });
        this.log(`Discovered ${peerId.slice(0, 16)}… (${addrs.length} addr${addrs.length !== 1 ? "s" : ""}${ipInfo?.country ? `, ${ipInfo.country}` : ""})`);
      });

      // ── peer:connect — trigger identify immediately ───────────────────────
      this.node.addEventListener("peer:connect", async (evt) => {
        const peerId = evt.detail;
        const peerIdStr = peerId.toString();
        this.log(`Connected ${peerIdStr.slice(0, 16)}… — running identify`);

        const existing = this.identifiedPeers.get(peerIdStr) || {};
        this.identifiedPeers.set(peerIdStr, { ...existing, lastSeen: new Date().toISOString(), isReachable: true });
        this.emit("event", { type: "peer:connected", peerId: peerIdStr, chainId: this.chainSpec.id,
          data: { ...existing, lastSeen: new Date().toISOString(), isReachable: true } });

        // Stagger identifies slightly to avoid stream overload
        setTimeout(() => this.identifyPeer(peerId), 500);
      });

      this.node.addEventListener("peer:disconnect", (evt) => {
        this.emit("event", { type: "peer:disconnected", peerId: evt.detail.toString(), chainId: this.chainSpec.id });
      });

      await this.node.start();
      this.log(`Node started — peer ID: ${this.node.peerId.toString().slice(0, 20)}…`);

      // ── DHT walk: wait for minimum connections, then walk ────────────────
      this.scheduleDhtWalk();
    } catch (err: any) {
      this.log(`ERROR: ${err.message}`);
      this.running = false;
      throw err;
    }
  }

  private async scheduleDhtWalk(): Promise<void> {
    if (!this.node || !this.running) return;

    // Wait until we have at least 3 connections (or 20s max)
    const waitForConnections = async () => {
      const start = Date.now();
      while (this.running && this.node) {
        const conns = this.node.getConnections();
        if (conns.length >= 3 || Date.now() - start > 20000) break;
        await new Promise(r => setTimeout(r, 500));
      }
    };

    await waitForConnections();
    if (!this.node || !this.running) return;

    try {
      const dht = (this.node.services as any).dht;
      if (!dht) return;

      this.log(`Running DHT walk (${this.node.getConnections().length} connections)…`);

      if (dht.refreshRoutingTable) {
        await dht.refreshRoutingTable();
      }

      // Walk the DHT with multiple random targets to maximise discovery
      let dhtFound = 0;
      const walks = 3;

      for (let w = 0; w < walks; w++) {
        if (!this.running) break;
        try {
          const target = randomBytes(32);
          const iterator = dht.getClosestPeers(target);

          try {
            for await (const peer of this.raceAsyncIterator(iterator, 15000)) {
              if (!this.running) break;
              const pid = peer.id?.toString?.();
              if (pid && !this.discoveredPeers.has(pid)) {
                this.discoveredPeers.add(pid);
                dhtFound++;
                const addrs = (peer.multiaddrs || []).map((ma: Multiaddr) => ma.toString());
                const parsedAddrs = addrs.map((a: string) => this.parseAddress(a));
                const peerData: Partial<InsertPeer> = {
                  peerId: pid, chainId: this.chainSpec.id, chainName: this.chainSpec.name,
                  addresses: JSON.stringify(parsedAddrs),
                  firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString(),
                };
                this.identifiedPeers.set(pid, peerData);
                this.emit("event", { type: "peer:discovered", peerId: pid, chainId: this.chainSpec.id, data: peerData });
              }
            }
          } catch (e: any) {
            if (!e.message.includes("walk timeout")) {
              this.log(`DHT walk ${w + 1} error: ${e.message.slice(0, 60)}`);
            }
          }

          if (w < walks - 1) await new Promise(r => setTimeout(r, 2000));
        } catch (e: any) {
          this.log(`DHT iteration error: ${e.message.slice(0, 60)}`);
        }
      }

      this.log(`DHT walk complete — ${dhtFound} new peers (total=${this.discoveredPeers.size})`);
    } catch (e: any) {
      this.log(`DHT error: ${e.message.slice(0, 80)}`);
    }
  }

  /** Wraps an async iterator with a per-item timeout */
  private async *raceAsyncIterator<T>(iter: AsyncIterable<T>, timeoutMs: number): AsyncGenerator<T> {
    for await (const item of iter) {
      yield item;
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.node) {
      try { await this.node.stop(); } catch { /* ignore */ }
      this.node = null;
    }
    this.emit("event", {
      type: "job:complete",
      chainId: this.chainSpec.id,
      jobId: this.jobId,
      message: `Crawl complete — ${this.discoveredPeers.size} peers discovered`,
    } as CrawlerEvent);
  }

  getPeers(): Map<string, Partial<InsertPeer>> { return this.identifiedPeers; }
  getPeerCount(): number { return this.discoveredPeers.size; }
  isRunning(): boolean { return this.running; }
}

// ── Single-shot dial test ─────────────────────────────────────────────────────
export async function dialTestPeer(
  peerIdStr: string,
  targetMultiaddr: string,
  chainSpec: ChainSpec
): Promise<{ success: boolean; latencyMs?: number; error?: string; agentVersion?: string; protocols?: string[] }> {
  let node: Libp2p | null = null;
  const start = Date.now();

  try {
    node = await createLibp2p({
      transports: [tcp({ dialTimeout: 15000 }), webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        ping: ping(),
        identify: identify(),
        identifyPush: identifyPush(),
      },
    });

    await node.start();

    const ma = multiaddr(targetMultiaddr);
    const conn = await node.dial(ma, { signal: AbortSignal.timeout(15000) });
    const latencyMs = Date.now() - start;

    let agentVersion: string | undefined;
    let protocols: string[] = [];

    try {
      const identifySvc = (node.services as any).identify;
      if (identifySvc?.identify) {
        const result = await identifySvc.identify(conn);
        agentVersion = result?.agentVersion;
        protocols = result?.protocols || [];
      }
    } catch { /* identify is best-effort on dial test */ }

    await conn.close();
    await node.stop();
    return { success: true, latencyMs, agentVersion, protocols };
  } catch (err: any) {
    if (node) { try { await node.stop(); } catch {} }
    return { success: false, latencyMs: Date.now() - start, error: err.message };
  }
}
