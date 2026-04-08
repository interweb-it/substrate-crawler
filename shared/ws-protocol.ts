/**
 * WebSocket message shapes between browser and substrate-crawler server.
 * Keep in sync with server/routes.ts handlers and client/src/lib/ws.ts.
 */

// ── Client → server ─────────────────────────────────────────────────────────

export type ClientWsMessage =
  | { type: "ping"; id?: string }
  | { type: "sync" }
  | { type: "subscribe"; channels?: string[] };

// ── Server → client (documented subset; server also emits crawl/telemetry events) ──

/** Mirrors GET /api/stats when delivered as state:stats (flat fields). */
export interface WsStatsPayload {
  totalPeers: number;
  activeJobs: number;
  telemetryChain: string | null;
  telemetryNodes: number;
  chains: { id: string; name: string; peerCount: number }[];
}

export interface WsTelemetryPayload {
  running: boolean;
  chainId: string | null;
  nodeCount: number;
  nodesWithNetworkId: number;
}

export interface WsRunningJobSummary {
  id: number;
  chainId: string;
  status: string;
  peersFound: number | null;
  startedAt: string | null;
}

export type ServerWsMessage =
  | ({ type: "connected"; serverTime: string } & { stats: WsStatsPayload })
  | { type: "pong"; id?: string; serverTime: string }
  | { type: "state:stats"; serverTime: string } & WsStatsPayload
  | {
      type: "state:snapshot";
      serverTime: string;
      stats: WsStatsPayload;
      telemetry: WsTelemetryPayload;
      jobs: WsRunningJobSummary[];
    }
  | { type: "telemetry:started"; chainId: string; serverTime: string }
  | { type: "telemetry:stopped"; serverTime: string }
  | { type: "subscribed"; channels: string[]; serverTime: string }
  | { type: "error"; message: string; serverTime: string };

export function isClientWsMessage(raw: unknown): raw is ClientWsMessage {
  if (raw === null || typeof raw !== "object") return false;
  const t = (raw as { type?: unknown }).type;
  if (t === "ping" || t === "sync") return true;
  if (t === "subscribe") return true;
  return false;
}
