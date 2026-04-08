import { WebSocket } from "ws";
import { EventEmitter } from "events";

// ── Types matching the substrate-telemetry frontend/src/common/types.ts ─────

export interface TelemetryNodeData {
  telemetryNodeId: number;
  nodeName: string;
  nodeImplementation: string;
  agentVersion: string;         // version string e.g. "1.22.0-2e4dd0bc223"
  validatorAddress: string | null;
  peerId: string | null;        // NetworkId — the libp2p peer ID (join key)
  operatingSystem: string | null;
  cpuArchitecture: string | null;
  targetEnv: string | null;
  sysInfo: string | null;       // JSON blob
  telemetryPeers: number;
  txCount: number;
  bestBlock: number | null;
  genesisHash: string;
  telemetryFirstSeen: string;
  telemetryLastSeen: string;
}

// Feed action IDs (from substrate-telemetry/frontend/src/common/feed.ts)
const ACTIONS = {
  FeedVersion:         0,
  BestBlock:           1,
  BestFinalized:       2,
  AddedNode:           3,
  RemovedNode:         4,
  LocatedNode:         5,
  ImportedBlock:       6,
  FinalizedBlock:      7,
  NodeStats:           8,
  NodeHardware:        9,
  TimeSync:            10,
  AddedChain:          11,
  RemovedChain:        12,
  SubscribedTo:        13,
  UnsubscribedFrom:    14,
  Pong:                15,
  AfgFinalized:        16,
  AfgReceivedPrevote:  17,
  AfgReceivedPrecommit:18,
  AfgAuthoritySet:     19,
  StaleNode:           20,
  NodeIO:              21,
  ChainStatsUpdate:    22,
  TelemetryInfo:       23,
} as const;

const TELEMETRY_URL = "wss://feed.telemetry.polkadot.io/feed";
const INITIAL_RECONNECT_MS = 2000;
const MAX_RECONNECT_MS = 60000;
const RECONNECT_BACKOFF = 1.5;

export class TelemetryClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private genesisHash: string;
  private chainId: string;
  private running = false;
  private reconnectDelay = INITIAL_RECONNECT_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private nodeMap = new Map<number, TelemetryNodeData>();

  constructor(genesisHash: string, chainId: string) {
    super();
    this.genesisHash = genesisHash;
    this.chainId = chainId;
  }

  start() {
    this.running = true;
    this.reconnectDelay = INITIAL_RECONNECT_MS;
    this.connect();
  }

  stop() {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.terminate(); } catch {}
      this.ws = null;
    }
    this.emit("log", `[Telemetry:${this.chainId}] Stopped`);
  }

  getNodes(): Map<number, TelemetryNodeData> {
    return this.nodeMap;
  }

  isRunning() { return this.running; }

  private connect() {
    if (!this.running) return;
    this.emit("log", `[Telemetry:${this.chainId}] Connecting to ${TELEMETRY_URL}…`);

    try {
      this.ws = new WebSocket(TELEMETRY_URL, {
        handshakeTimeout: 15000,
      });
    } catch (e: any) {
      this.scheduleReconnect(`Failed to create socket: ${e.message}`);
      return;
    }

    this.ws.on("open", () => {
      this.reconnectDelay = INITIAL_RECONNECT_MS;
      this.emit("log", `[Telemetry:${this.chainId}] Connected — subscribing to ${this.genesisHash.slice(0, 12)}…`);
      this.ws!.send(`subscribe:${this.genesisHash}`);
    });

    this.ws.on("message", (data: Buffer | string) => {
      try {
        this.handleMessage(data.toString());
      } catch (e: any) {
        // Parse errors are non-fatal
      }
    });

    this.ws.on("close", (code, reason) => {
      if (!this.running) return;
      const msg = `Connection closed (${code}${reason?.length ? `: ${reason}` : ""})`;
      this.scheduleReconnect(msg);
    });

    this.ws.on("error", (err: Error) => {
      if (!this.running) return;
      this.scheduleReconnect(`Socket error: ${err.message}`);
    });
  }

  private scheduleReconnect(reason: string) {
    if (!this.running) return;
    this.emit("log", `[Telemetry:${this.chainId}] ${reason} — reconnecting in ${Math.round(this.reconnectDelay / 1000)}s`);
    if (this.ws) {
      try { this.ws.terminate(); } catch {}
      this.ws = null;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectDelay = Math.min(this.reconnectDelay * RECONNECT_BACKOFF, MAX_RECONNECT_MS);
      this.connect();
    }, this.reconnectDelay);
  }

  private handleMessage(raw: string) {
    const msg = JSON.parse(raw);
    if (!Array.isArray(msg)) return;

    let i = 0;
    while (i < msg.length) {
      const action: number = msg[i++];
      const payload: any  = msg[i++];

      switch (action) {
        case ACTIONS.SubscribedTo:
          this.emit("log", `[Telemetry:${this.chainId}] Subscribed — hash=${payload?.slice(0,12)}…`);
          break;

        case ACTIONS.AddedNode:
          // Payload is a flat array of node entries
          // Each entry: nodeId, nodeDetails, nodeStats, nodeIO, nodeHardware, blockDetails, nodeLocation?, timestamp?
          if (Array.isArray(payload)) {
            let j = 0;
            while (j < payload.length) {
              const nodeId   = payload[j++];  // number
              const details  = payload[j++];  // NodeDetails tuple
              const stats    = payload[j++];  // NodeStats [peerCount, txCount]
              j++;                             // NodeIO (skip)
              j++;                             // NodeHardware (skip)
              const block    = payload[j++];  // BlockDetails or null
              j++;                             // NodeLocation (skip)
              j++;                             // timestamp (skip)

              this.processNode(nodeId, details, stats, block);
            }
          }
          break;

        case ACTIONS.RemovedNode:
          this.nodeMap.delete(payload as number);
          this.emit("node:removed", { nodeId: payload, genesisHash: this.genesisHash });
          break;

        case ACTIONS.NodeStats:
          // [nodeId, [peers, txCount]]
          if (Array.isArray(payload) && payload.length >= 2) {
            const [nodeId, statsPair] = payload;
            const node = this.nodeMap.get(nodeId);
            if (node && Array.isArray(statsPair)) {
              const now = new Date().toISOString();
              node.telemetryPeers = statsPair[0] ?? node.telemetryPeers;
              node.txCount        = statsPair[1] ?? node.txCount;
              node.telemetryLastSeen = now;
              this.emit("node:updated", node);
            }
          }
          break;

        case ACTIONS.ImportedBlock:
          // [nodeId, blockDetails]
          if (Array.isArray(payload) && payload.length >= 2) {
            const [nodeId, blockDetails] = payload;
            const node = this.nodeMap.get(nodeId);
            if (node && Array.isArray(blockDetails) && blockDetails[0]) {
              node.bestBlock = blockDetails[0];
              node.telemetryLastSeen = new Date().toISOString();
              this.emit("node:updated", node);
            }
          }
          break;

        // All other actions are informational — emit for logging if needed
        default:
          break;
      }
    }
  }

  private processNode(nodeId: number, details: any[], stats: any, block: any) {
    if (!Array.isArray(details)) return;

    const now = new Date().toISOString();

    // NodeDetails tuple — backend/telemetry_core/src/feed_message.rs (FEED_VERSION 33+):
    // name, implementation, version, validator, network_id, target_os, target_arch,
    // target_env, ip, sysinfo, hwbench
    const [
      name,
      impl,
      version,
      validator,
      networkId,
      os,
      cpuArch,
      targetEnv,
      _ip,
      sysInfo,
      _hwbench,
    ] = details;

    const peerCount = Array.isArray(stats) ? (stats[0] ?? 0) : 0;
    const txCount   = Array.isArray(stats) ? (stats[1] ?? 0) : 0;
    const bestBlock = Array.isArray(block) ? (block[0] ?? null) : null;

    const peerIdStr =
      networkId != null && String(networkId).trim() !== "" ? String(networkId).trim() : null;

    const prev = this.nodeMap.get(nodeId);
    const incomingName = name != null ? String(name).trim() : "";
    const incomingImpl = impl != null ? String(impl).trim() : "";
    const incomingVer = version != null ? String(version).trim() : "";
    const incomingVal =
      validator != null && String(validator).trim() !== "" ? String(validator).trim() : null;

    const node: TelemetryNodeData = {
      telemetryNodeId:    nodeId,
      nodeName:           incomingName || prev?.nodeName || "",
      nodeImplementation: incomingImpl || prev?.nodeImplementation || "",
      agentVersion:       incomingVer || prev?.agentVersion || "",
      validatorAddress:   incomingVal ?? prev?.validatorAddress ?? null,
      peerId:             peerIdStr ?? prev?.peerId ?? null,
      operatingSystem:    os ?? prev?.operatingSystem ?? null,
      cpuArchitecture:    cpuArch ?? prev?.cpuArchitecture ?? null,
      targetEnv:          targetEnv ?? prev?.targetEnv ?? null,
      sysInfo:            sysInfo ? JSON.stringify(sysInfo) : prev?.sysInfo ?? null,
      telemetryPeers:     peerCount,
      txCount,
      bestBlock:          bestBlock ?? prev?.bestBlock ?? null,
      genesisHash:        this.genesisHash,
      telemetryFirstSeen: prev?.telemetryFirstSeen ?? now,
      telemetryLastSeen:  now,
    };

    this.nodeMap.set(nodeId, node);
    this.emit("node:added", node);
  }
}
