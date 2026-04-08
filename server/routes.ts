import type { Express } from "express";
import type { Server } from "http";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { storage } from "./storage.js";
import { SubstrateCrawler, dialTestPeer, probePeerDht, type CrawlerEvent } from "./crawler.js";
import { TelemetryClient } from "./telemetry.js";
import { buildGraph } from "./graph.js";
import { CHAIN_SPECS, listChains } from "./chain-specs/index.js";
import type { InsertPeer, InsertDialTest } from "../shared/schema.js";
import type { WsStatsPayload, WsTelemetryPayload } from "../shared/ws-protocol.js";
import { isClientWsMessage } from "../shared/ws-protocol.js";

const MAX_CONCURRENT_JOBS = 2;

// Active crawlers: jobId -> crawler
const activeCrawlers = new Map<number, SubstrateCrawler>();

// Single telemetry client — persists independently of crawl jobs
let activeTelemetry: TelemetryClient | null = null;
let activeTelemetryChain: string | null = null;

// WebSocket clients
const wsClients = new Set<WebSocket>();

let statsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

/** High-volume or self-referential types: do not schedule state:stats after these. */
const STATS_DEBOUNCE_SKIP = new Set<string>(["log", "dht:edge", "telemetry:log", "state:stats", "pong", "error"]);

function buildStatsPayload(): WsStatsPayload {
  return {
    totalPeers: storage.countPeers(),
    activeJobs: activeCrawlers.size,
    telemetryChain: activeTelemetryChain,
    telemetryNodes: activeTelemetry?.getNodes().size ?? 0,
    chains: listChains().map((c) => ({
      id: c.id,
      name: c.name,
      peerCount: storage.countPeers({ chainId: c.id }),
    })),
  };
}

function buildTelemetryPayload(): WsTelemetryPayload {
  const nodes = activeTelemetry?.getNodes();
  let nodesWithNetworkId = 0;
  if (nodes) {
    for (const n of Array.from(nodes.values())) {
      if (n.peerId != null && String(n.peerId).trim() !== "") nodesWithNetworkId++;
    }
  }
  return {
    running: activeTelemetry?.isRunning() ?? false,
    chainId: activeTelemetryChain,
    nodeCount: nodes?.size ?? 0,
    nodesWithNetworkId,
  };
}

function buildStateSnapshot() {
  const jobs = storage
    .listCrawlJobs()
    .filter((j) => j.status === "running")
    .map((j) => ({
      id: j.id,
      chainId: j.chainId,
      status: j.status,
      peersFound: j.peersFound ?? null,
      startedAt: j.startedAt ?? null,
    }));
  return {
    serverTime: new Date().toISOString(),
    stats: buildStatsPayload(),
    telemetry: buildTelemetryPayload(),
    jobs,
  };
}

function rawBroadcast(data: object) {
  const msg = JSON.stringify(data);
  for (const ws of Array.from(wsClients)) {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }
}

function scheduleDebouncedStatsBroadcast() {
  if (statsDebounceTimer) return;
  statsDebounceTimer = setTimeout(() => {
    statsDebounceTimer = null;
    rawBroadcast({
      type: "state:stats",
      serverTime: new Date().toISOString(),
      ...buildStatsPayload(),
    });
  }, 600);
}

function broadcast(data: object) {
  rawBroadcast(data);
  const typ = (data as { type?: string }).type;
  if (typ && !STATS_DEBOUNCE_SKIP.has(typ)) scheduleDebouncedStatsBroadcast();
}

/** Persist DHT probe events (no crawl job row). Mirrors the crawl `event` handler subset. */
function persistProbeDhtEvent(evt: CrawlerEvent) {
  const persistAddressObservation = () => {
    if (!evt.chainId || !evt.addressObservation) return;
    try {
      storage.recordAddressObservations({
        chainId: evt.chainId,
        subjectPeerId: evt.addressObservation.subjectPeerId,
        sourceType: evt.addressObservation.sourceType,
        sourcePeerId: evt.addressObservation.sourcePeerId,
        multiaddrs: evt.addressObservation.multiaddrs,
        crawlJobId: null,
      });
    } catch { /* best effort */ }
  };

  if (evt.type === "address:observation" && evt.addressObservation && evt.chainId) {
    persistAddressObservation();
    return;
  }

  if ((evt.type === "peer:discovered" || evt.type === "peer:identified" || evt.type === "peer:connected") && evt.data) {
    try {
      const peerData = evt.data as InsertPeer;
      if (peerData.peerId && peerData.chainId) storage.upsertPeer(peerData);
      persistAddressObservation();
    } catch { /* best effort */ }
    return;
  }

  if (evt.type === "dht:edge" && evt.fromPeerId && evt.toPeerId && evt.chainId) {
    try {
      storage.recordDhtEdge(evt.chainId, evt.fromPeerId, evt.toPeerId);
    } catch { /* best effort */ }
  }
}

function handleWsClientMessage(ws: WebSocket, raw: RawData) {
  let msg: unknown;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    ws.send(
      JSON.stringify({
        type: "error",
        message: "Invalid JSON",
        serverTime: new Date().toISOString(),
      }),
    );
    return;
  }
  if (!isClientWsMessage(msg)) {
    ws.send(
      JSON.stringify({
        type: "error",
        message: "Unsupported message",
        serverTime: new Date().toISOString(),
      }),
    );
    return;
  }
  if (msg.type === "ping") {
    ws.send(JSON.stringify({ type: "pong", id: msg.id, serverTime: new Date().toISOString() }));
    return;
  }
  if (msg.type === "sync") {
    ws.send(JSON.stringify({ type: "state:snapshot", ...buildStateSnapshot() }));
    return;
  }
  if (msg.type === "subscribe") {
    ws.send(
      JSON.stringify({
        type: "subscribed",
        channels: msg.channels ?? [],
        serverTime: new Date().toISOString(),
      }),
    );
  }
}

function startTelemetryForChain(chainId: string) {
  const spec = CHAIN_SPECS[chainId];
  if (!spec) return;

  // Already running for this chain — do nothing
  if (activeTelemetry && activeTelemetryChain === chainId && activeTelemetry.isRunning()) {
    return;
  }

  // Stop any existing client for a different chain
  if (activeTelemetry) {
    activeTelemetry.stop();
    activeTelemetry = null;
    activeTelemetryChain = null;
    rawBroadcast({ type: "telemetry:stopped", serverTime: new Date().toISOString() });
    scheduleDebouncedStatsBroadcast();
  }

  const client = new TelemetryClient(spec.genesisHash, chainId);
  activeTelemetry = client;
  activeTelemetryChain = chainId;

  client.on("log", (msg: string) => {
    broadcast({ type: "telemetry:log", chainId, message: msg });
  });

  client.on("node:added", (node: any) => {
    try {
      const peer = storage.upsertTelemetryNode(node, chainId);
      if (peer) broadcast({ type: "telemetry:node", chainId, data: peer });
    } catch { /* best effort */ }
  });

  client.on("node:updated", (node: any) => {
    try {
      const peer = storage.upsertTelemetryNode(node, chainId);
      if (peer) broadcast({ type: "telemetry:update", chainId, peerId: peer.peerId, data: peer });
    } catch { /* best effort */ }
  });

  client.on("node:removed", ({ nodeId }: any) => {
    broadcast({ type: "telemetry:removed", chainId, nodeId });
  });

  client.start();
  broadcast({
    type: "telemetry:started",
    chainId,
    serverTime: new Date().toISOString(),
  });
}

export async function registerRoutes(httpServer: Server, app: Express) {
  // ── On startup: clean up stale jobs & resume telemetry ───────────────────
  const staleJobs = storage.listCrawlJobs().filter(j => j.status === "running");
  for (const job of staleJobs) {
    storage.updateCrawlJob(job.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
      error: "Server restarted — job marked completed",
    });
  }
  if (staleJobs.length > 0) {
    console.log(`[startup] Cleaned up ${staleJobs.length} stale running job(s)`);
  }

  // Auto-start telemetry for the most recently crawled chain
  const recentJob = storage.listCrawlJobs().find(j => j.chainId && CHAIN_SPECS[j.chainId]);
  if (recentJob) {
    console.log(`[startup] Auto-starting telemetry for ${recentJob.chainId}`);
    startTelemetryForChain(recentJob.chainId);
  }

  // ── WebSocket server (app /ws only) ─────────────────────────────────────
  // Do NOT use { server, path } here: `ws` handles *every* upgrade and aborts
  // non-matching paths, which breaks Vite HMR on /vite-hmr (same http.Server).
  const wss = new WebSocketServer({ noServer: true });

  wss.on("connection", (ws) => {
    wsClients.add(ws);
    ws.on("close", () => wsClients.delete(ws));
    ws.on("error", () => wsClients.delete(ws));
    ws.send(
      JSON.stringify({
        type: "connected",
        serverTime: new Date().toISOString(),
        stats: buildStatsPayload(),
      }),
    );
    ws.on("message", (buf) => handleWsClientMessage(ws, buf));
  });

  httpServer.on("upgrade", (request, socket, head) => {
    const host = request.headers.host ?? "127.0.0.1";
    const pathname = new URL(request.url ?? "/", `http://${host}`).pathname;
    if (pathname === "/ws") {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit("connection", ws, request);
      });
    }
  });

  // ── Chains ────────────────────────────────────────────────────────────────
  app.get("/api/chains", (_req, res) => {
    res.json(listChains().map((c) => ({
      id: c.id,
      name: c.name,
      relayChain: c.relayChain,
      paraId: c.paraId,
      protocolId: c.protocolId,
      genesisHash: c.genesisHash,
      bootNodeCount: c.bootNodes.length,
      peerCount: storage.countPeers({ chainId: c.id }),
    })));
  });

  // ── DHT probe — `POST /api/dht-probe` only (not under `/api/peers/:id/...` so Vite/Express never serve SPA HTML)
  app.get("/api/dht-probe", (_req, res) => {
    res.status(405).set("Allow", "POST").json({
      error: "Method Not Allowed",
      message: 'Use POST with JSON body { "peerId": "<libp2p peer id>" }.',
    });
  });

  app.post("/api/dht-probe", (req, res) => {
    const peerId = typeof req.body?.peerId === "string" ? req.body.peerId.trim() : "";
    console.log("POST /api/dht-probe peerId", peerId);
    if (!peerId) {
      return res.status(400).json({ error: "JSON body must include peerId: string" });
    }
    const peer = storage.getPeer(peerId);
    if (!peer) return res.status(404).json({ error: "Peer not found" });
    const chainId = peer.chainId;
    if (!chainId || chainId === "unknown" || !CHAIN_SPECS[chainId]) {
      return res.status(400).json({ error: "Peer has no known chain — cannot run DHT probe" });
    }
    const chainSpec = CHAIN_SPECS[chainId];
    const subjectPeerId = peer.peerId;

    res.json({ ok: true, status: "started", peerId: subjectPeerId, chainId });

    void (async () => {
      broadcast({
        type: "dht-probe:start",
        peerId: subjectPeerId,
        chainId,
        serverTime: new Date().toISOString(),
      });
      const result = await probePeerDht(chainSpec, subjectPeerId, (evt) => {
        persistProbeDhtEvent(evt);
        if (evt.type === "dht:edge" || evt.type === "address:observation") return;
        broadcast({ ...evt, jobId: undefined });
      });
      broadcast({
        type: "dht-probe:complete",
        peerId: subjectPeerId,
        chainId,
        newFinalPeers: result.newFinalPeers,
        error: result.error,
        serverTime: new Date().toISOString(),
      });
      scheduleDebouncedStatsBroadcast();
    })();
  });

  // ── Peers ─────────────────────────────────────────────────────────────────
  app.get("/api/peers", (req, res) => {
    const { chainId, search, limit, offset, sortBy, sortDir, hasTelemetry } = req.query;
    const telemetryFilter =
      hasTelemetry === "1" || hasTelemetry === "true" || hasTelemetry === "yes";
    const peers = storage.listPeers({
      chainId: chainId as string,
      search: search as string,
      hasTelemetry: telemetryFilter,
      limit: limit ? parseInt(limit as string) : 200,
      offset: offset ? parseInt(offset as string) : 0,
      sortBy: sortBy as any,
      sortDir: sortDir as any,
    });
    const total = storage.countPeers({
      chainId: chainId as string,
      search: search as string,
      hasTelemetry: telemetryFilter,
    });
    res.json({ peers, total });
  });

  app.get("/api/peers/:peerId", (req, res) => {
    const peer = storage.getPeer(req.params.peerId);
    if (!peer) return res.status(404).json({ error: "Peer not found" });
    const dialHistory = storage.listDialTests(peer.peerId);
    const dhtNeighbors =
      peer.chainId && peer.chainId !== "unknown"
        ? storage.listDhtNeighborsForPeer(peer.chainId, peer.peerId)
        : { reportedCloserTo: [], listedUsAsCloser: [] };
    const addressObservations = storage.listAddressObservationsForPeer(peer.peerId, 200);
    return res.json({ peer, dialHistory, dhtNeighbors, addressObservations });
  });

  /** Remove one stored multiaddr for this peer (stale/incorrect) and clear its observation log rows. */
  app.delete("/api/peers/:peerId/address", (req, res) => {
    const multiaddr =
      typeof req.body?.multiaddr === "string" ? req.body.multiaddr.trim() : "";
    if (!multiaddr) {
      return res.status(400).json({ error: "Body must include { multiaddr: string }" });
    }
    const updated = storage.removePeerMultiaddr(req.params.peerId, multiaddr);
    if (!updated) {
      const p = storage.getPeer(req.params.peerId);
      if (!p) return res.status(404).json({ error: "Peer not found" });
      return res.status(404).json({ error: "Multiaddr not found on this peer" });
    }
    broadcast({
      type: "peer:address-removed",
      peerId: req.params.peerId,
      multiaddr,
      serverTime: new Date().toISOString(),
    });
    scheduleDebouncedStatsBroadcast();
    return res.json({ ok: true, peer: updated });
  });

  app.delete("/api/peers/:peerId", (req, res) => {
    const ok = storage.deletePeer(req.params.peerId);
    if (!ok) return res.status(404).json({ error: "Peer not found" });
    broadcast({ type: "peer:deleted", peerId: req.params.peerId });
    return res.json({ ok: true });
  });

  /** Remove all peers, DHT edges, dial tests, and address observations for a chain. */
  app.delete("/api/chains/:chainId/peers", (req, res) => {
    const chainId = req.params.chainId;
    if (!CHAIN_SPECS[chainId]) {
      return res.status(400).json({ error: "Unknown chainId" });
    }
    const { deletedPeers } = storage.deletePeersForChain(chainId);
    broadcast({ type: "chain:peers-cleared", chainId, deletedPeers });
    return res.json({ ok: true, deletedPeers });
  });

  // ── Crawl Jobs ────────────────────────────────────────────────────────────
  app.get("/api/jobs", (req, res) => {
    res.json(storage.listCrawlJobs(req.query.chainId as string));
  });

  app.get("/api/jobs/:id", (req, res) => {
    const job = storage.getCrawlJob(parseInt(req.params.id));
    if (!job) return res.status(404).json({ error: "Job not found" });
    return res.json(job);
  });

  app.post("/api/jobs/start", async (req, res) => {
    const { chainId } = req.body;
    if (!chainId || !CHAIN_SPECS[chainId]) {
      return res.status(400).json({ error: "Invalid chainId" });
    }

    const runningCount = [...activeCrawlers.values()].filter(c => c.isRunning()).length;
    if (runningCount >= MAX_CONCURRENT_JOBS) {
      return res.status(429).json({
        error: `Too many active jobs (max ${MAX_CONCURRENT_JOBS}). Stop an existing job first.`,
        activeJobs: runningCount,
      });
    }

    const job = storage.createCrawlJob({
      chainId,
      status: "running",
      startedAt: new Date().toISOString(),
      peersFound: 0,
      peersDialed: 0,
    });

    const chainSpec = CHAIN_SPECS[chainId];
    const crawler = new SubstrateCrawler(chainSpec, job.id);
    activeCrawlers.set(job.id, crawler);

    // Switch telemetry to match the crawl chain
    startTelemetryForChain(chainId);

    crawler.on("event", (evt) => {
      const persistAddressObservation = () => {
        if (!evt.chainId || !evt.addressObservation) return;
        try {
          storage.recordAddressObservations({
            chainId: evt.chainId,
            subjectPeerId: evt.addressObservation.subjectPeerId,
            sourceType: evt.addressObservation.sourceType,
            sourcePeerId: evt.addressObservation.sourcePeerId,
            multiaddrs: evt.addressObservation.multiaddrs,
            crawlJobId: evt.jobId ?? null,
          });
        } catch { /* best effort */ }
      };

      if (evt.type === "address:observation" && evt.addressObservation && evt.chainId) {
        persistAddressObservation();
        return;
      }

      if ((evt.type === "peer:discovered" || evt.type === "peer:identified" || evt.type === "peer:connected") && evt.data) {
        try {
          const peerData = evt.data as InsertPeer;
          if (peerData.peerId && peerData.chainId) storage.upsertPeer(peerData);
          persistAddressObservation();
        } catch { /* best effort */ }
      }

      if (evt.type === "address:dial-failed" && evt.peerId && evt.multiaddr) {
        try {
          storage.recordAddressDialFailure(evt.peerId, evt.multiaddr);
        } catch { /* best effort */ }
        return;
      }
      if (evt.type === "address:dial-success" && evt.peerId && evt.multiaddr) {
        try {
          storage.recordAddressDialSuccess(evt.peerId, evt.multiaddr);
        } catch { /* best effort */ }
        return;
      }

      if (evt.type === "dht:edge" && evt.fromPeerId && evt.toPeerId && evt.chainId) {
        try {
          storage.recordDhtEdge(evt.chainId, evt.fromPeerId, evt.toPeerId);
        } catch { /* best effort */ }
        return; // high volume — persist only, do not WS-broadcast each edge
      }

      if (evt.type === "peer:discovered") {
        storage.updateCrawlJob(job.id, { peersFound: crawler.getPeerCount() });
        broadcast({ ...evt, jobId: job.id });
        return;
      }

      if (evt.type === "log" && evt.message) storage.appendJobLog(job.id, evt.message);

      if (evt.type === "job:complete") {
        storage.updateCrawlJob(job.id, {
          status: "completed",
          completedAt: new Date().toISOString(),
          peersFound: crawler.getPeerCount(),
        });
        activeCrawlers.delete(job.id);
      }

      broadcast({ ...evt, jobId: job.id });
    });

    crawler.start().catch((err) => {
      storage.updateCrawlJob(job.id, {
        status: "failed",
        error: err.message,
        completedAt: new Date().toISOString(),
      });
      activeCrawlers.delete(job.id);
      broadcast({ type: "job:failed", jobId: job.id, error: err.message });
    });

    // Auto-stop crawler after 10 minutes (telemetry keeps running)
    setTimeout(async () => {
      if (activeCrawlers.has(job.id)) {
        await crawler.stop();
        activeCrawlers.delete(job.id);
      }
    }, 10 * 60 * 1000);

    return res.json({ ...job, telemetryStarted: true });
  });

  app.post("/api/jobs/:id/stop", async (req, res) => {
    const id = parseInt(req.params.id);
    const crawler = activeCrawlers.get(id);
    if (crawler) {
      await crawler.stop();
      activeCrawlers.delete(id);
    }
    storage.updateCrawlJob(id, { status: "completed", completedAt: new Date().toISOString() });
    broadcast({ type: "job:stopped", jobId: id });
    return res.json({ ok: true });
  });

  // ── Delete a job record (and stop if running) ─────────────────────────────
  app.delete("/api/jobs/:id", async (req, res) => {
    const id = parseInt(req.params.id);
    const crawler = activeCrawlers.get(id);
    if (crawler) {
      await crawler.stop();
      activeCrawlers.delete(id);
    }
    storage.deleteCrawlJob(id);
    broadcast({ type: "job:deleted", jobId: id });
    return res.json({ ok: true });
  });

  // ── Delete ALL completed/failed jobs ─────────────────────────────────────
  app.delete("/api/jobs", async (_req, res) => {
    const jobs = storage.listCrawlJobs();
    let deleted = 0;
    for (const job of jobs) {
      if (job.status !== "running") {
        storage.deleteCrawlJob(job.id);
        deleted++;
      }
    }
    broadcast({ type: "jobs:cleared", count: deleted });
    return res.json({ deleted });
  });

  // ── Telemetry control ─────────────────────────────────────────────────────
  app.get("/api/telemetry", (_req, res) => {
    res.json(buildTelemetryPayload());
  });

  app.post("/api/telemetry/start", (req, res) => {
    const { chainId } = req.body;
    if (!chainId || !CHAIN_SPECS[chainId]) {
      return res.status(400).json({ error: "Invalid chainId" });
    }
    startTelemetryForChain(chainId);
    return res.json({ ok: true, chainId });
  });

  app.post("/api/telemetry/stop", (_req, res) => {
    if (activeTelemetry) {
      activeTelemetry.stop();
      activeTelemetry = null;
      activeTelemetryChain = null;
    }
    rawBroadcast({ type: "telemetry:stopped", serverTime: new Date().toISOString() });
    scheduleDebouncedStatsBroadcast();
    return res.json({ ok: true });
  });

  // ── Dial Test ─────────────────────────────────────────────────────────────
  app.post("/api/peers/:peerId/dial", async (req, res) => {
    const { multiaddr } = req.body;
    const peer = storage.getPeer(req.params.peerId);
    if (!peer) return res.status(404).json({ error: "Peer not found" });
    if (!multiaddr) return res.status(400).json({ error: "multiaddr required" });

    const chainSpec = CHAIN_SPECS[peer.chainId] || CHAIN_SPECS["polkadot"];
    const testedAt = new Date().toISOString();

    res.json({ status: "dialing", peerId: peer.peerId, multiaddr });

    (async () => {
      broadcast({ type: "dial:start", peerId: peer.peerId, multiaddr });
      try {
        const result = await dialTestPeer(peer.peerId, multiaddr, chainSpec);
        try {
          storage.recordAddressObservations({
            chainId: peer.chainId,
            subjectPeerId: peer.peerId,
            sourceType: "manual_dial",
            sourcePeerId: null,
            multiaddrs: [multiaddr],
            crawlJobId: null,
          });
        } catch { /* best effort */ }
        if (result.success) {
          storage.recordAddressDialSuccess(peer.peerId, multiaddr);
        } else {
          storage.recordAddressDialFailure(peer.peerId, multiaddr);
        }
        storage.createDialTest({
          peerId: peer.peerId, multiaddr,
          success: result.success, latencyMs: result.latencyMs,
          error: result.error, testedAt,
          agentVersion: result.agentVersion,
          protocols: JSON.stringify(result.protocols || []),
        });
        storage.upsertPeer({
          ...peer,
          isReachable: result.success, latencyMs: result.latencyMs,
          lastDialed: testedAt,
          agentVersion: result.agentVersion || peer.agentVersion || undefined,
        } as any);
        broadcast({ type: "dial:result", peerId: peer.peerId, multiaddr, result });
      } catch (e: any) {
        try {
          storage.recordAddressObservations({
            chainId: peer.chainId,
            subjectPeerId: peer.peerId,
            sourceType: "manual_dial",
            sourcePeerId: null,
            multiaddrs: [multiaddr],
            crawlJobId: null,
          });
        } catch { /* best effort */ }
        storage.recordAddressDialFailure(peer.peerId, multiaddr);
        storage.createDialTest({
          peerId: peer.peerId,
          multiaddr,
          success: false,
          latencyMs: undefined,
          error: e.message,
          testedAt,
          agentVersion: undefined,
          protocols: "[]",
        });
        broadcast({ type: "dial:result", peerId: peer.peerId, multiaddr, result: { success: false, error: e.message } });
      }
    })();
  });

  // ── Graph ─────────────────────────────────────────────────────────────────
  app.post("/api/graph/network", (req, res) => {
    const { root, depth } = req.body;
    if (!root?.id || !root?.kind) {
      return res.status(400).json({ success: false, error: "root.id and root.kind required" });
    }
    try {
      const graph = buildGraph({ root, depth });
      return res.json({ success: true, ...graph });
    } catch (e: any) {
      return res.status(500).json({ success: false, error: e.message });
    }
  });

  // ── Stats ─────────────────────────────────────────────────────────────────
  app.get("/api/stats", (_req, res) => {
    res.json(buildStatsPayload());
  });

  /** Any /api path not handled above → JSON 404 (never fall through to Vite’s index.html).
   * Use pathname from originalUrl — `app.use("/api", …)` can miss some requests once Vite mounts run. */
  app.use((req, res, next) => {
    const pathname = (req.originalUrl || "/").split("?")[0] || "/";
    if (pathname !== "/api" && !pathname.startsWith("/api/")) {
      return next();
    }
    res.status(404).json({ error: "Not found", method: req.method, path: req.originalUrl });
  });
}
