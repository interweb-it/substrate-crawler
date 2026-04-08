import { sqliteTable, text, integer, real, primaryKey } from "drizzle-orm/sqlite-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Peer address sub-record (stored as JSON text)
export interface PeerAddress {
  multiaddr: string;
  ip?: string;
  hostname?: string;
  port?: number;
  transport?: string; // tcp, ws, wss, quic
  family?: 4 | 6;
  /** Incremented when a crawl or manual dial fails to this multiaddr for this peer. */
  connectionErrorCount?: number;
  lastConnectionErrorAt?: string;
  /** Set when an outbound connection succeeds via this multiaddr. */
  lastConnectionOkAt?: string;
}

// IP geo/org info sub-record (stored as JSON text)
export interface IpInfo {
  ip: string;
  city?: string;
  region?: string;
  country?: string;
  continent?: string;
  isEU?: boolean;
  loc?: string; // "lat,lon"
  org?: string; // ASN + org name
  postal?: string;
  timezone?: string;
  hostname?: string;
}

// Main peer record
export const peers = sqliteTable("peers", {
  // libp2p PeerId (e.g. 12D3KooW...)
  peerId: text("peer_id").primaryKey(),

  // Which chain this peer was discovered on
  chainId: text("chain_id").notNull(),
  chainName: text("chain_name"),

  // Peer key type: Ed25519, secp256k1, etc
  keyType: text("key_type"),

  // All known multiaddrs — JSON array of PeerAddress
  addresses: text("addresses").notNull().default("[]"),

  // libp2p Identify protocol data
  agentVersion: text("agent_version"),
  protocolVersion: text("protocol_version"),
  // JSON array of protocol strings
  protocols: text("protocols").notNull().default("[]"),

  // IP info for primary address — JSON IpInfo
  ipInfo: text("ip_info"),

  // ── Telemetry fields ──────────────────────────────────────────────────────
  // Human-readable node name set by the operator (--name flag)
  nodeName: text("node_name"),
  // Substrate client implementation name ("Parity Polkadot", "Smoldot", etc.)
  nodeImplementation: text("node_implementation"),
  // Validator SS58 address, if this node is a validator
  validatorAddress: text("validator_address"),
  // Peer count as reported by the node itself via telemetry
  telemetryPeers: integer("telemetry_peers"),
  // Pending transaction count
  txCount: integer("tx_count"),
  // Operating system ("linux", "windows", "macos")
  operatingSystem: text("operating_system"),
  // CPU architecture ("x86_64", "aarch64")
  cpuArchitecture: text("cpu_architecture"),
  // Target environment ("substrate", etc.)
  targetEnv: text("target_env"),
  // Telemetry internal node ID (for live updates correlation)
  telemetryNodeId: integer("telemetry_node_id"),
  // System info JSON blob (cpu, memory, core count, disk)
  sysInfo: text("sys_info"),
  // Best block number as reported by telemetry
  bestBlock: integer("best_block"),
  // When telemetry first/last saw this node
  telemetryFirstSeen: text("telemetry_first_seen"),
  telemetryLastSeen: text("telemetry_last_seen"),

  // ── Connectivity ──────────────────────────────────────────────────────────
  isBootNode: integer("is_boot_node", { mode: "boolean" }).default(false),
  isReachable: integer("is_reachable", { mode: "boolean" }),
  latencyMs: real("latency_ms"),

  // Discovery timestamps
  firstSeen: text("first_seen").notNull(),
  lastDialed: text("last_dialed"),
  lastSeen: text("last_seen"),

  // Raw metadata blob for anything extra
  rawMeta: text("raw_meta"),
});

export const insertPeerSchema = createInsertSchema(peers).omit({});
export type InsertPeer = z.infer<typeof insertPeerSchema>;
export type Peer = typeof peers.$inferSelect;

// Crawl jobs
export const crawlJobs = sqliteTable("crawl_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chainId: text("chain_id").notNull(),
  status: text("status").notNull().default("pending"), // pending | running | completed | failed
  startedAt: text("started_at"),
  completedAt: text("completed_at"),
  peersFound: integer("peers_found").default(0),
  peersDialed: integer("peers_dialed").default(0),
  error: text("error"),
  log: text("log").default("[]"), // JSON array of log lines
});

export const insertCrawlJobSchema = createInsertSchema(crawlJobs).omit({ id: true });
export type InsertCrawlJob = z.infer<typeof insertCrawlJobSchema>;
export type CrawlJob = typeof crawlJobs.$inferSelect;

// Dial test results
export const dialTests = sqliteTable("dial_tests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  peerId: text("peer_id").notNull(),
  multiaddr: text("multiaddr").notNull(),
  success: integer("success", { mode: "boolean" }).notNull(),
  latencyMs: real("latency_ms"),
  error: text("error"),
  testedAt: text("tested_at").notNull(),
  agentVersion: text("agent_version"),
  protocols: text("protocols").default("[]"),
});

export const insertDialTestSchema = createInsertSchema(dialTests).omit({ id: true });
export type InsertDialTest = z.infer<typeof insertDialTestSchema>;
export type DialTest = typeof dialTests.$inferSelect;

/** Directed DHT observation: responder `from_peer_id` returned `to_peer_id` in FIND_NODE closer set */
export const peerDhtEdges = sqliteTable(
  "peer_dht_edges",
  {
    chainId: text("chain_id").notNull(),
    fromPeerId: text("from_peer_id").notNull(),
    toPeerId: text("to_peer_id").notNull(),
    lastSeen: text("last_seen").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.chainId, t.fromPeerId, t.toPeerId] }),
  }),
);

export type PeerDhtEdge = typeof peerDhtEdges.$inferSelect;

/** Provenance for a multiaddr seen for `subjectPeerId`. */
export const addressObservationSources = [
  "discovery",
  "identify",
  "dht_final_peer",
  "dht_peer_response",
  "manual_dial",
] as const;
export type AddressObservationSource = (typeof addressObservationSources)[number];

export const peerAddressObservations = sqliteTable("peer_address_observations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chainId: text("chain_id").notNull(),
  subjectPeerId: text("subject_peer_id").notNull(),
  multiaddr: text("multiaddr").notNull(),
  sourceType: text("source_type").notNull(),
  sourcePeerId: text("source_peer_id"),
  validMultiaddr: integer("valid_multiaddr", { mode: "boolean" }).notNull().default(true),
  crawlJobId: integer("crawl_job_id"),
  observedAt: text("observed_at").notNull(),
});

export type PeerAddressObservation = typeof peerAddressObservations.$inferSelect;
