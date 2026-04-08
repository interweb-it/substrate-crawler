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
import { ChainSpec, kadProtocol, legacyKadProtocol } from "./chain-specs/index.js";
import type { PeerAddress, IpInfo, InsertPeer, AddressObservationSource } from "../shared/schema.js";
import { lastP2pPeerIdFromMultiaddr, peerIdFromMultiaddr } from "./peer-addresses.js";

const resolveDns4 = promisify(dns.resolve4);

export interface AddressObservationPayload {
  subjectPeerId: string;
  sourceType: AddressObservationSource;
  sourcePeerId: string | null;
  multiaddrs: string[];
}

export interface CrawlerEvent {
  type:
    | "peer:discovered"
    | "peer:connected"
    | "peer:identified"
    | "peer:disconnected"
    | "dht:edge"
    | "address:observation"
    | "address:dial-failed"
    | "address:dial-success"
    | "log"
    | "job:complete";
  peerId?: string;
  chainId?: string;
  data?: Partial<InsertPeer>;
  message?: string;
  jobId?: number;
  /** Responder in FIND_NODE; `toPeerId` appeared in its closer set */
  fromPeerId?: string;
  toPeerId?: string;
  /** Transport dial failed to this multiaddr (crawl). */
  multiaddr?: string;
  errorMessage?: string;
  /** Multiaddr provenance for `subjectPeerId` (same chain as event). */
  addressObservation?: AddressObservationPayload;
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

function parseMultiaddrString(ma: string): PeerAddress {
  try {
    const addr = multiaddr(ma);
    const comps = addr.getComponents();
    let ip: string | undefined;
    let port: number | undefined;
    let transport: string = "tcp";
    let family: 4 | 6 | undefined;
    let hostname: string | undefined;

    for (const { code, name, value } of comps) {
      if (code === 4) {
        ip = value;
        family = 4;
      } else if (code === 41) {
        ip = value;
        family = 6;
      } else if (code === 53 || name === "dns" || name === "dns4") {
        hostname = value;
        family = 4;
      } else if (code === 54 || name === "dns6") {
        hostname = value;
        family = 6;
      } else if (code === 55 || name === "dnsaddr") {
        hostname = value;
      } else if (code === 6 || name === "tcp") {
        port = parseInt(value ?? "0");
        transport = "tcp";
      } else if (code === 273 || name === "udp") {
        port = parseInt(value ?? "0");
      } else if (code === 477 || name === "ws") {
        transport = "ws";
      } else if (code === 478 || name === "wss") {
        transport = "wss";
      } else if (name === "quic" || name === "quic-v1") {
        transport = "quic";
      }
    }

    return { multiaddr: ma, ip, hostname, port, transport, family };
  } catch {
    return { multiaddr: ma };
  }
}

export interface DhtWalkHooks {
  discoveredPeers: Set<string>;
  identifiedPeers?: Map<string, Partial<InsertPeer>>;
  enqueueFollowup?: (pid: string) => void;
  isRunning: () => boolean;
  onLog?: (msg: string) => void;
}

/**
 * One Kad `getClosestPeers` walk — emits `dht:edge`, `address:observation`, `peer:discovered` (FINAL_PEER).
 */
export async function runDhtGetClosestPeersWalk(
  node: Libp2p,
  chainSpec: ChainSpec,
  jobId: number | null,
  target: Uint8Array,
  opts: { maxEdgesPerWalk: number; abortMs: number },
  emit: (e: CrawlerEvent) => void,
  hooks: DhtWalkHooks,
): Promise<number> {
  const dht = (node.services as any).dht;
  if (!dht) return 0;

  let dhtFound = 0;
  const edgeKeys = new Set<string>();
  let edgesThisWalk = 0;
  const ac = new AbortController();
  const walkTimer = setTimeout(() => ac.abort(), opts.abortMs);

  try {
    for await (const event of dht.getClosestPeers(target, { signal: ac.signal })) {
      if (!hooks.isRunning()) break;

      if (event.name === "PEER_RESPONSE") {
        const from = event.from?.toString?.();
        if (!from) continue;
        for (const c of event.closer ?? []) {
          if (edgesThisWalk >= opts.maxEdgesPerWalk) break;
          const to = c.id?.toString?.();
          if (!to || from === to) continue;
          const ek = `${from}\0${to}`;
          if (edgeKeys.has(ek)) continue;
          edgeKeys.add(ek);
          edgesThisWalk++;
          emit({
            type: "dht:edge",
            chainId: chainSpec.id,
            jobId: jobId ?? undefined,
            fromPeerId: from,
            toPeerId: to,
          } as CrawlerEvent);

          const closerMas = (c.multiaddrs || [])
            .map((ma: Multiaddr) => ma.toString())
            .slice(0, 32);
          if (closerMas.length > 0) {
            emit({
              type: "address:observation",
              chainId: chainSpec.id,
              jobId: jobId ?? undefined,
              addressObservation: {
                subjectPeerId: to,
                sourceType: "dht_peer_response",
                sourcePeerId: from,
                multiaddrs: closerMas,
              },
            } as CrawlerEvent);
          }
        }
      }

      if (event.name === "FINAL_PEER") {
        const peer = event.peer;
        const pid = peer?.id?.toString?.();
        const dhtFrom =
          "from" in event && event.from != null ? event.from.toString?.() ?? null : null;
        if (pid && !hooks.discoveredPeers.has(pid)) {
          hooks.discoveredPeers.add(pid);
          dhtFound++;
          const addrs = (peer.multiaddrs || []).map((ma: Multiaddr) => ma.toString());
          const parsedAddrs = addrs.map((a: string) => parseMultiaddrString(a));
          const peerData: Partial<InsertPeer> = {
            peerId: pid,
            chainId: chainSpec.id,
            chainName: chainSpec.name,
            addresses: JSON.stringify(parsedAddrs),
            firstSeen: new Date().toISOString(),
            lastSeen: new Date().toISOString(),
          };
          hooks.identifiedPeers?.set(pid, peerData);
          emit({
            type: "peer:discovered",
            peerId: pid,
            chainId: chainSpec.id,
            jobId: jobId ?? undefined,
            data: peerData,
            addressObservation: {
              subjectPeerId: pid,
              sourceType: "dht_final_peer",
              sourcePeerId: dhtFrom,
              multiaddrs: addrs,
            },
          } as CrawlerEvent);
          hooks.enqueueFollowup?.(pid);
        }
      }
    }
  } catch (e: any) {
    if (e?.name !== "AbortError" && !ac.signal.aborted) {
      hooks.onLog?.(`getClosestPeers error: ${String(e?.message ?? e).slice(0, 60)}`);
    }
  } finally {
    clearTimeout(walkTimer);
  }
  return dhtFound;
}

export class SubstrateCrawler extends EventEmitter {
  private node: Libp2p | null = null;
  private chainSpec: ChainSpec;
  private jobId: number;
  private running = false;
  private discoveredPeers = new Set<string>();
  private identifiedPeers = new Map<string, Partial<InsertPeer>>();
  /** Per-job FIND_NODE lookups keyed by target peer (Kademlia key = multihash bytes). */
  private dhtQueryQueue: string[] = [];
  private dhtNodeQueryScheduled = new Set<string>();
  /** Serialize Kad queries — libp2p DHT is not safe to query concurrently from one node. */
  private dhtSerialChain: Promise<void> = Promise.resolve();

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
      const parsedAddrs = addrs.map((a: string) => parseMultiaddrString(a));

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
        jobId: this.jobId,
        data: updated,
        addressObservation: {
          subjectPeerId: peerIdStr,
          sourceType: "identify",
          sourcePeerId: peerIdStr,
          multiaddrs: addrs,
        },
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
            // Without this, the query manager blocks all non-self queries until
            // the initial self-query completes — which may never happen in time
            // on small parachain networks. See @libp2p/kad-dht query/manager.js.
            allowQueryWithZeroPeers: true,
          }),
        },
        connectionManager: {
          maxConnections: 80,
          minConnections: 5,
        },
      });

      const tm = (this.node as unknown as {
        components: { transportManager: { dial: (ma: Multiaddr, opts?: object) => Promise<unknown> } };
      }).components.transportManager;
      const origDial = tm.dial.bind(tm);
      tm.dial = async (ma, opts) => {
        try {
          return await origDial(ma, opts);
        } catch (err: any) {
          const maStr = ma.toString();
          const pid = peerIdFromMultiaddr(maStr);
          if (pid) {
            this.emit("event", {
              type: "address:dial-failed",
              chainId: this.chainSpec.id,
              jobId: this.jobId,
              peerId: pid,
              multiaddr: maStr,
              errorMessage: String(err?.message ?? err).slice(0, 240),
            } as CrawlerEvent);
          }
          throw err;
        }
      };

      this.node.addEventListener("connection:open", (evt) => {
        const conn = evt.detail;
        if (conn.direction !== "outbound") return;
        const maStr = conn.remoteAddr.toString();
        const pid = conn.remotePeer.toString();
        this.emit("event", {
          type: "address:dial-success",
          chainId: this.chainSpec.id,
          jobId: this.jobId,
          peerId: pid,
          multiaddr: maStr,
        } as CrawlerEvent);
        this.enqueueNodeDhtQuery(pid);
      });

      // ── peer:discovery ───────────────────────────────────────────────────
      this.node.addEventListener("peer:discovery", async (evt) => {
        const peerInfo = evt.detail;
        const peerId = peerInfo.id.toString();
        if (this.discoveredPeers.has(peerId)) return;
        this.discoveredPeers.add(peerId);

        const addrs = peerInfo.multiaddrs.map((ma: Multiaddr) => ma.toString());
        const parsedAddrs = addrs.map((a: string) => parseMultiaddrString(a));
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
        this.emit("event", {
          type: "peer:discovered",
          peerId,
          chainId: this.chainSpec.id,
          jobId: this.jobId,
          data: peerData,
          addressObservation: {
            subjectPeerId: peerId,
            sourceType: "discovery",
            sourcePeerId: null,
            multiaddrs: addrs,
          },
        } as CrawlerEvent);
        this.enqueueNodeDhtQuery(peerId);
        this.log(`Discovered ${peerId.slice(0, 16)}… (${addrs.length} addr${addrs.length !== 1 ? "s" : ""}${ipInfo?.country ? `, ${ipInfo.country}` : ""})`);
      });

      // ── peer:connect — trigger identify immediately ───────────────────────
      this.node.addEventListener("peer:connect", async (evt) => {
        const peerId = evt.detail;
        const peerIdStr = peerId.toString();
        this.log(`\nConnected ${peerIdStr.slice(0, 16)}… — running identify`);
        this.enqueueNodeDhtQuery(peerIdStr);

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
      this.log(
        `Kad DHT protocol: ${kadProtocol(this.chainSpec)} (Substrate legacy alt: ${legacyKadProtocol(this.chainSpec)})`,
      );

      // ── DHT walk + per-node FIND_NODE queue (parallel) ───────────────────
      void this.processDhtQueryLoop();
      this.scheduleDhtWalk();
    } catch (err: any) {
      this.log(`ERROR: ${err.message}`);
      this.running = false;
      throw err;
    }
  }

  private runDhtSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.dhtSerialChain.then(() => fn());
    this.dhtSerialChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Schedule a FIND_NODE-style walk toward this peer’s Kademlia key (at most once per peer per job). */
  private enqueueNodeDhtQuery(peerIdStr: string): void {
    if (!this.running || !peerIdStr?.trim()) return;
    try {
      peerIdFromString(peerIdStr.trim());
    } catch {
      return;
    }
    const id = peerIdStr.trim();
    if (this.dhtNodeQueryScheduled.has(id)) return;
    if (this.dhtQueryQueue.length >= 800) return;
    this.dhtNodeQueryScheduled.add(id);
    this.dhtQueryQueue.push(id);
  }

  /**
   * Single getClosestPeers iteration — emits dht:edge, address:observation, peer:discovered (FINAL_PEER).
   */
  private async runDhtGetClosestPeersIteration(
    target: Uint8Array,
    opts: { maxEdgesPerWalk: number; abortMs: number },
  ): Promise<number> {
    const node = this.node;
    if (!node || !this.running) return 0;
    return runDhtGetClosestPeersWalk(
      node,
      this.chainSpec,
      this.jobId,
      target,
      opts,
      (e) => this.emit("event", e),
      {
        discoveredPeers: this.discoveredPeers,
        identifiedPeers: this.identifiedPeers,
        enqueueFollowup: (pid) => this.enqueueNodeDhtQuery(pid),
        isRunning: () => this.running && !!this.node,
        onLog: (msg) => this.log(msg),
      },
    );
  }

  /** Drain enqueued per-peer DHT lookups for the lifetime of the crawl job. */
  private async processDhtQueryLoop(): Promise<void> {
    while (this.running) {
      await new Promise((r) => setTimeout(r, 120));
      if (!this.running) break;
      const node = this.node;
      if (!node) continue;
      const dht = (node.services as any).dht;
      if (!dht) continue;
      if (this.dhtQueryQueue.length === 0) continue;

      const peerIdStr = this.dhtQueryQueue.shift()!;
      if (!this.running) break;
      try {
        const pid = peerIdFromString(peerIdStr);
        const target = pid.toMultihash().bytes;
        this.log(
          `DHT node query → ${peerIdStr.slice(0, 16)}… (${this.dhtQueryQueue.length} queued, ${node.getConnections().length} conns)`,
        );
        await this.runDhtSerialized(() =>
          this.runDhtGetClosestPeersIteration(target, { maxEdgesPerWalk: 1200, abortMs: 12000 }),
        );
      } catch (e: any) {
        if (this.running) {
          this.log(`DHT node query err ${peerIdStr.slice(0, 12)}…: ${String(e?.message ?? e).slice(0, 72)}`);
        }
      }
      await new Promise((r) => setTimeout(r, 40));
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

      await this.runDhtSerialized(async () => {
        if (dht.refreshRoutingTable) await dht.refreshRoutingTable();
      });

      let dhtFound = 0;
      const walks = 3;

      for (let w = 0; w < walks; w++) {
        if (!this.running) break;
        try {
          const target = randomBytes(32);
          const n = await this.runDhtSerialized(() =>
            this.runDhtGetClosestPeersIteration(target, {
              maxEdgesPerWalk: 4000,
              abortMs: 15000,
            }),
          );
          dhtFound += n;
          if (w < walks - 1) await new Promise(r => setTimeout(r, 2000));
        } catch (e: any) {
          this.log(`DHT iteration error: ${e.message.slice(0, 60)}`);
        }
      }

      this.log(`DHT walk complete — ${dhtFound} new peers this pass (total=${this.discoveredPeers.size})`);
    } catch (e: any) {
      this.log(`DHT error: ${e.message.slice(0, 80)}`);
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

/**
 * Ephemeral libp2p node: bootstrap into the chain DHT, then one FIND_NODE walk toward `targetPeerId`’s key.
 * Emits the same `CrawlerEvent` shapes as a crawl (edges + observations + FINAL_PEER discoveries).
 */
export async function probePeerDht(
  chainSpec: ChainSpec,
  targetPeerIdStr: string,
  emit: (e: CrawlerEvent) => void,
): Promise<{ newFinalPeers: number; error?: string }> {
  let node: Libp2p | null = null;
  try {
    peerIdFromString(targetPeerIdStr.trim());
  } catch {
    return { newFinalPeers: 0, error: "Invalid peer id" };
  }

  const validBootNodes = chainSpec.bootNodes.filter((addr) => validateBootNode(addr));
  if (validBootNodes.length === 0) {
    return { newFinalPeers: 0, error: "No valid boot nodes for chain" };
  }

  try {
    node = await createLibp2p({
      transports: [tcp({ dialTimeout: 12000 }), webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      peerDiscovery: [bootstrap({ list: validBootNodes, timeout: 10000 })],
      services: {
        ping: ping(),
        identify: identify(),
        identifyPush: identifyPush(),
        dht: kadDHT({
          protocol: kadProtocol(chainSpec),
          clientMode: true,
          allowQueryWithZeroPeers: true,
        }),
      },
      connectionManager: {
        maxConnections: 50,
        minConnections: 5,
      },
    });

    await node.start();

    const waitStart = Date.now();
    while (node && Date.now() - waitStart < 25000) {
      if (node.getConnections().length >= 3) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    const dht = (node.services as any).dht;
    if (dht?.refreshRoutingTable) {
      await dht.refreshRoutingTable();
    }

    const target = peerIdFromString(targetPeerIdStr.trim()).toMultihash().bytes;
    const discoveredPeers = new Set<string>();
    const n = await runDhtGetClosestPeersWalk(
      node,
      chainSpec,
      null,
      target,
      { maxEdgesPerWalk: 1200, abortMs: 15000 },
      emit,
      {
        discoveredPeers,
        isRunning: () => !!node,
      },
    );

    try {
      await node.stop();
    } catch {
      /* ignore */
    }
    node = null;
    return { newFinalPeers: n };
  } catch (e: any) {
    if (node) {
      try {
        await node.stop();
      } catch {
        /* ignore */
      }
    }
    return { newFinalPeers: 0, error: e?.message ?? String(e) };
  }
}

// ── Single-shot dial test ─────────────────────────────────────────────────────
export async function dialTestPeer(
  peerIdStr: string,
  targetMultiaddr: string,
  chainSpec: ChainSpec
): Promise<{ success: boolean; latencyMs?: number; error?: string; agentVersion?: string; protocols?: string[] }> {
  let node: Libp2p | null = null;
  const start = Date.now();
  const expected = peerIdStr.trim();
  const embeddedP2p = lastP2pPeerIdFromMultiaddr(targetMultiaddr);
  if (embeddedP2p != null && embeddedP2p !== expected) {
    return {
      success: false,
      latencyMs: Date.now() - start,
      error: `Multiaddr /p2p/ is ${embeddedP2p.slice(0, 16)}… but this peer is ${expected.slice(0, 16)}…`,
    };
  }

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
    const actual = conn.remotePeer.toString();
    if (actual !== expected) {
      try {
        await conn.close();
      } catch {
        /* ignore */
      }
      try {
        await node.stop();
      } catch {
        /* ignore */
      }
      return {
        success: false,
        latencyMs: Date.now() - start,
        error: `Remote peer is ${actual.slice(0, 16)}… (expected ${expected.slice(0, 16)}… for this record)`,
      };
    }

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
