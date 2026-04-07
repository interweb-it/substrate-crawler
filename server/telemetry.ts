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

    // NodeDetails tuple indices (from substrate-telemetry/frontend/src/common/types.ts):
    // [0] NodeName
    // [1] NodeImplementation
    // [2] NodeVersion
    // [3] Maybe<Address>        ← validator SS58
    // [4] Maybe<NetworkId>      ← libp2p peer ID (the join key)
    // [5] OperatingSystem
    // [6] CpuArchitecture
    // [7] TargetEnv
    // [8] undefined
    // [9] NodeSysInfo
    const [
      name,
      impl,
      version,
      validator,
      networkId,
      os,
      cpuArch,
      targetEnv,
      ,
      sysInfo,
    ] = details;

    const peerCount = Array.isArray(stats) ? (stats[0] ?? 0) : 0;
    const txCount   = Array.isArray(stats) ? (stats[1] ?? 0) : 0;
    const bestBlock = Array.isArray(block) ? (block[0] ?? null) : null;

    const existing = this.nodeMap.get(nodeId);
    const node: TelemetryNodeData = {
      telemetryNodeId:    nodeId,
      nodeName:           String(name ?? ""),
      nodeImplementation: String(impl ?? ""),
      agentVersion:       String(version ?? ""),
      validatorAddress:   validator ?? null,
      peerId:             networkId ?? null,
      operatingSystem:    os ?? null,
      cpuArchitecture:    cpuArch ?? null,
      targetEnv:          targetEnv ?? null,
      sysInfo:            sysInfo ? JSON.stringify(sysInfo) : null,
      telemetryPeers:     peerCount,
      txCount,
      bestBlock,
      genesisHash:        this.genesisHash,
      telemetryFirstSeen: existing?.telemetryFirstSeen ?? now,
      telemetryLastSeen:  now,
    };

    this.nodeMap.set(nodeId, node);
    this.emit("node:added", node);
  }
}
