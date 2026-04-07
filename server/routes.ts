import type { Express } from "express";
import type { Server } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { storage } from "./storage.js";
import { SubstrateCrawler, dialTestPeer } from "./crawler.js";
import { TelemetryClient } from "./telemetry.js";
import { buildGraph } from "./graph.js";
import { CHAIN_SPECS, listChains } from "./chain-specs/index.js";
import type { InsertPeer, InsertDialTest } from "../shared/schema.js";

const MAX_CONCURRENT_JOBS = 2;

// Active crawlers: jobId -> crawler
const activeCrawlers = new Map<number, SubstrateCrawler>();

// Single telemetry client — persists independently of crawl jobs
let activeTelemetry: TelemetryClient | null = null;
let activeTelemetryChain: string | null = null;

// WebSocket clients
const wsClients = new Set<WebSocket>();

function broadcast(data: object) {
  const msg = JSON.stringify(data);
  wsClients.forEach((ws) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  });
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
  }

  const client = new TelemetryClient(spec.genesisHash, chainId);
  activeTelemetry = client;
  activeTelemetryChain = chainId;

  client.on("log", (msg: string) => {
    broadcast({ type: "telemetry:log", chainId, message: msg });
  });

  client.on("node:added", (node: any) => {
    try {
      const peer = storage.upsertTelemetryNode(node);
      if (peer) broadcast({ type: "telemetry:node", chainId, data: peer });
    } catch { /* best effort */ }
  });

  client.on("node:updated", (node: any) => {
    try {
      const peer = storage.upsertTelemetryNode(node);
      if (peer) broadcast({ type: "telemetry:update", chainId, peerId: peer.peerId, data: peer });
    } catch { /* best effort */ }
  });

  client.on("node:removed", ({ nodeId }: any) => {
    broadcast({ type: "telemetry:removed", chainId, nodeId });
  });

  client.start();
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

  // ── WebSocket server ─────────────────────────────────────────────────────
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  wss.on("connection", (ws) => {
    wsClients.add(ws);
    ws.on("close", () => wsClients.delete(ws));
    ws.on("error", () => wsClients.delete(ws));
    ws.send(JSON.stringify({
      type: "connected",
      stats: {
        totalPeers: storage.countPeers(),
        activeJobs: activeCrawlers.size,
        telemetryChain: activeTelemetryChain,
      },
    }));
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

  // ── Peers ─────────────────────────────────────────────────────────────────
  app.get("/api/peers", (req, res) => {
    const { chainId, search, limit, offset, sortBy, sortDir } = req.query;
    const peers = storage.listPeers({
      chainId: chainId as string,
      search:  search  as string,
      limit:   limit  ? parseInt(limit  as string) : 200,
      offset:  offset ? parseInt(offset as string) : 0,
      sortBy:  sortBy  as any,
      sortDir: sortDir as any,
    });
    const total = storage.countPeers({
      chainId: chainId as string,
      search:  search  as string,
    });
    res.json({ peers, total });
  });

  app.get("/api/peers/:peerId", (req, res) => {
    const peer = storage.getPeer(req.params.peerId);
    if (!peer) return res.status(404).json({ error: "Peer not found" });
    const dialHistory = storage.listDialTests(peer.peerId);
    return res.json({ peer, dialHistory });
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
      if ((evt.type === "peer:discovered" || evt.type === "peer:identified" || evt.type === "peer:connected") && evt.data) {
        try {
          const peerData = evt.data as InsertPeer;
          if (peerData.peerId && peerData.chainId) storage.upsertPeer(peerData);
        } catch { /* best effort */ }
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
    res.json({
      running:    activeTelemetry?.isRunning() ?? false,
      chainId:    activeTelemetryChain,
      nodeCount:  activeTelemetry?.getNodes().size ?? 0,
    });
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
    res.json({
      totalPeers:     storage.countPeers(),
      activeJobs:     activeCrawlers.size,
      telemetryChain: activeTelemetryChain,
      telemetryNodes: activeTelemetry?.getNodes().size ?? 0,
      chains: listChains().map((c) => ({
        id: c.id, name: c.name,
        peerCount: storage.countPeers({ chainId: c.id }),
      })),
    });
  });
}
