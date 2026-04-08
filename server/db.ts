import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "../shared/schema.js";
import path from "path";
import fs from "fs";

const dataDir = path.join(process.cwd(), "data");
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const sqlite = new Database(path.join(dataDir, "substrate-crawler.db"));

// Enable WAL mode for better concurrent reads
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("foreign_keys = ON");

export const db = drizzle(sqlite, { schema });

// Run migrations inline — additive, safe to re-run on every start
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS peers (
    peer_id TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL,
    chain_name TEXT,
    key_type TEXT,
    addresses TEXT NOT NULL DEFAULT '[]',
    agent_version TEXT,
    protocol_version TEXT,
    protocols TEXT NOT NULL DEFAULT '[]',
    ip_info TEXT,
    is_boot_node INTEGER DEFAULT 0,
    is_reachable INTEGER,
    latency_ms REAL,
    first_seen TEXT NOT NULL,
    last_dialed TEXT,
    last_seen TEXT,
    raw_meta TEXT
  );

  CREATE TABLE IF NOT EXISTS crawl_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    started_at TEXT,
    completed_at TEXT,
    peers_found INTEGER DEFAULT 0,
    peers_dialed INTEGER DEFAULT 0,
    error TEXT,
    log TEXT DEFAULT '[]'
  );

  CREATE TABLE IF NOT EXISTS dial_tests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    peer_id TEXT NOT NULL,
    multiaddr TEXT NOT NULL,
    success INTEGER NOT NULL,
    latency_ms REAL,
    error TEXT,
    tested_at TEXT NOT NULL,
    agent_version TEXT,
    protocols TEXT DEFAULT '[]'
  );
`);

// Additive column migrations — ALTER TABLE IF NOT EXISTS column is not standard SQLite,
// so we check individually and add only missing columns
const existingCols = new Set(
  sqlite.prepare("PRAGMA table_info(peers)").all().map((r: any) => r.name)
);

const newCols: Array<[string, string]> = [
  ["node_name",          "TEXT"],
  ["node_implementation","TEXT"],
  ["validator_address",  "TEXT"],
  ["telemetry_peers",    "INTEGER"],
  ["tx_count",           "INTEGER"],
  ["operating_system",   "TEXT"],
  ["cpu_architecture",   "TEXT"],
  ["target_env",         "TEXT"],
  ["telemetry_node_id",  "INTEGER"],
  ["sys_info",           "TEXT"],
  ["best_block",         "INTEGER"],
  ["telemetry_first_seen","TEXT"],
  ["telemetry_last_seen","TEXT"],
];

for (const [col, type] of newCols) {
  if (!existingCols.has(col)) {
    sqlite.exec(`ALTER TABLE peers ADD COLUMN ${col} ${type}`);
  }
}

// ── Performance indexes — CREATE INDEX IF NOT EXISTS is idempotent ───────────
sqlite.exec(`
  -- Primary sort: default listing ordered by last_seen descending
  CREATE INDEX IF NOT EXISTS idx_peers_last_seen
    ON peers (last_seen DESC);

  -- Filtered listing by chain + sort: the hottest query path
  CREATE INDEX IF NOT EXISTS idx_peers_chain_last_seen
    ON peers (chain_id, last_seen DESC);

  -- Count(*) per chain for /api/stats: avoids full scans for each chain
  CREATE INDEX IF NOT EXISTS idx_peers_chain_id
    ON peers (chain_id);

  -- Name search: LIKE '%...%' still scans but covering index avoids row fetch
  CREATE INDEX IF NOT EXISTS idx_peers_node_name
    ON peers (node_name)
    WHERE node_name IS NOT NULL;

  -- Telemetry join by peerId (already PK but make lookup explicit)
  CREATE INDEX IF NOT EXISTS idx_peers_telemetry_node_id
    ON peers (telemetry_node_id)
    WHERE telemetry_node_id IS NOT NULL;

  -- Reachability filter (for future dial-result views)
  CREATE INDEX IF NOT EXISTS idx_peers_reachable_chain
    ON peers (chain_id, is_reachable)
    WHERE is_reachable IS NOT NULL;

  -- Jobs table: most queries filter by status or chain
  CREATE INDEX IF NOT EXISTS idx_jobs_chain_id
    ON crawl_jobs (chain_id);

  CREATE INDEX IF NOT EXISTS idx_jobs_status
    ON crawl_jobs (status);

  -- Dial tests: always fetched by peer_id
  CREATE INDEX IF NOT EXISTS idx_dial_tests_peer_id
    ON dial_tests (peer_id, id DESC);

  CREATE TABLE IF NOT EXISTS peer_dht_edges (
    chain_id TEXT NOT NULL,
    from_peer_id TEXT NOT NULL,
    to_peer_id TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    PRIMARY KEY (chain_id, from_peer_id, to_peer_id)
  );

  CREATE INDEX IF NOT EXISTS idx_peer_dht_edges_chain
    ON peer_dht_edges (chain_id);

  CREATE INDEX IF NOT EXISTS idx_peer_dht_edges_from
    ON peer_dht_edges (chain_id, from_peer_id);

  CREATE INDEX IF NOT EXISTS idx_peer_dht_edges_to
    ON peer_dht_edges (chain_id, to_peer_id);

  CREATE TABLE IF NOT EXISTS peer_address_observations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL,
    subject_peer_id TEXT NOT NULL,
    multiaddr TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_peer_id TEXT,
    valid_multiaddr INTEGER NOT NULL DEFAULT 1,
    crawl_job_id INTEGER,
    observed_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_paddr_obs_subject
    ON peer_address_observations (subject_peer_id, observed_at DESC);

  CREATE INDEX IF NOT EXISTS idx_paddr_obs_chain
    ON peer_address_observations (chain_id, observed_at DESC);

  CREATE INDEX IF NOT EXISTS idx_paddr_obs_source
    ON peer_address_observations (source_peer_id)
    WHERE source_peer_id IS NOT NULL;
`);
