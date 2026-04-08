# SubScan — Substrate P2P Network Explorer

A full-stack tool for crawling and visualising the peer-to-peer topology of any Substrate-based blockchain network (Polkadot, Kusama, Paseo, and their Asset Hubs).

It combines a **libp2p crawler** (identifies peers via Kademlia DHT + identify protocol) with a **telemetry listener** (subscribes to `wss://feed.telemetry.polkadot.io/feed`) to build a rich picture of each node — agent version, validator status, best block, peer count, location, and more.

---

## Features

- **Multi-network support** — Polkadot, Kusama, Paseo, Asset Hub Polkadot, Asset Hub Kusama, Asset Hub Paseo
- **P2P crawler** — libp2p Kademlia DHT discovery + identify protocol; stores all known addresses, protocols, agent version, latency
- **Telemetry listener** — real-time WebSocket feed; upserts node name, validator address, best block, peer count, OS, CPU, system info
- **Persistent SQLite database** — peers survive restarts; tracks `firstSeen`, `lastDialed`, `lastSeen`
- **Live UI refresh** — WebSocket push from server keeps the peer table up-to-date during a crawl
- **Network graph** — SVG force-simulation graph of the peer topology (drag, zoom, pan, depth slider)
- **Peer detail page** — all known info per peer, per-address dial test, private IP dimming
- **Job management** — start/stop crawl jobs, cancel/delete, auto-cleanup of stale jobs on restart
- **Sort & filter** — 8 sort fields, search by peer ID / name / agent / address / validator; persisted to URL hash params

---

## Requirements

| Tool | Version |
|------|---------|
| Node.js | 20 or 22 |
| npm | 9+ |

No other external dependencies — the database is SQLite (bundled via `better-sqlite3`).

---

## Quick Start

```bash
# 1. Clone
git clone https://github.com/interweb-it/substrate-crawler.git
cd substrate-crawler

# 2. Install dependencies
npm install

# 3. Start the development server (builds client + watches for changes)
npm run dev
```

Open [http://localhost:5000](http://localhost:5000) in your browser.

---

## Production Build

```bash
# Build client (Vite) + server (esbuild)
npm run build

# Run the built server
node dist/index.mjs
```

The server serves the compiled React frontend as static files from `dist/public/` and exposes the REST + WebSocket API on the same port (default **5000**).

To change the port:

```bash
PORT=8080 node dist/index.mjs
```

---

## Project Structure

```
substrate-crawler/
├── client/                  # React 18 frontend (Vite + Tailwind + shadcn/ui)
│   └── src/
│       ├── components/      # Layout, NetworkGraph, shadcn primitives
│       ├── lib/             # API client, WebSocket manager, hash-location hook
│       └── pages/           # peers.tsx, peer-detail.tsx, jobs.tsx, graph.tsx
├── server/                  # Express 5 backend
│   ├── crawler.ts           # libp2p SubstrateCrawler
│   ├── telemetry.ts         # Telemetry WebSocket listener
│   ├── routes.ts            # All API routes
│   ├── storage.ts           # SQLite query layer (Drizzle ORM)
│   ├── db.ts                # Database setup + migrations + indexes
│   └── chain-specs/         # Boot nodes and genesis hashes per network
├── shared/
│   └── schema.ts            # Drizzle schema (peers, crawl_jobs, dial_tests tables)
├── script/
│   └── build.ts             # Unified build script
├── data/                    # SQLite database files (gitignored)
├── package.json
├── vite.config.ts
└── tsconfig.json
```

---

## How It Works

### Crawler

The crawler uses [js-libp2p](https://github.com/libp2p/js-libp2p) v3 with:

- **TCP + WebSocket transports**
- **Noise encryption** + **Yamux multiplexer**
- **Bootstrap** — seeds from known IBP community boot nodes
- **Identify protocol** (`/ipfs/id/1.0.0`) — retrieves agent version, supported protocols, listen addresses
- **Kademlia DHT** — protocol string derived from the chain's genesis hash (e.g. `/77afd6.../kad` for Paseo), discovers peers across the full DHT

Each discovered peer is upserted into SQLite. A crawl job runs for up to 10 minutes or until stopped manually.

### Telemetry

The telemetry listener connects to `wss://feed.telemetry.polkadot.io/feed` and subscribes using the chain's genesis hash. It receives real-time node events (add, update, remove) and upserts telemetry data into the same peer record, joining on the libp2p peer ID (`NetworkId` field in the telemetry feed).

Reconnects automatically with exponential backoff (2 s → 60 s, ×1.5).

### Key Technical Notes

- **Kademlia protocol** uses genesis hash prefix, not `/substrate/<chain>/kad`
- **Identify** uses the default `/ipfs/id/1.0.0` (not a substrate-prefixed variant)
- **`Promise.withResolvers` polyfill** is applied at startup for Node 20 compatibility
- **`globalThis.WebSocket`** is patched to the `ws` package for the libp2p WebSocket transport in Node.js
- **Filter/sort state** is persisted to URL hash query params (`#/?q=…&sort=…&dir=…`) using a custom wouter location hook that strips the `?` portion before routing

---

## API Reference

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/peers` | List peers — supports `chainId`, `search`, `sortBy`, `sortDir`, `limit`, `offset` |
| `GET` | `/api/peers/:peerId` | Single peer detail |
| `GET` | `/api/chains` | All chains with peer/boot-node counts |
| `GET` | `/api/stats` | Global stats (total peers, active jobs, telemetry status) |
| `GET` | `/api/jobs` | All crawl jobs |
| `POST` | `/api/jobs/start` | Start a crawl — body: `{ chainId }` |
| `POST` | `/api/jobs/:id/stop` | Stop a running crawl |
| `DELETE` | `/api/jobs/:id` | Delete a single job |
| `DELETE` | `/api/jobs` | Bulk delete all completed/failed jobs |
| `POST` | `/api/dial` | Dial-test a single peer — body: `{ peerId, multiaddr }` |
| `POST` | `/api/telemetry/start` | Start telemetry listener — body: `{ chainId }` |
| `POST` | `/api/telemetry/stop` | Stop telemetry listener |
| `POST` | `/api/graph/network` | Network graph data — body: `{ root: { id, kind }, depth }` |

WebSocket endpoint: `ws://localhost:5000` — emits `peer:discovered`, `peer:identified`, `peer:connected`, `telemetry:node`, `telemetry:update`, `job:complete`, `job:stopped`, `job:failed`.

---

## Supported Networks

| Network | Chain ID | Type |
|---------|----------|------|
| Polkadot | `polkadot` | Relay chain |
| Kusama | `kusama` | Relay chain |
| Paseo Testnet | `paseo` | Relay chain (testnet) |
| Asset Hub Polkadot | `assethub-polkadot` | Parachain |
| Asset Hub Kusama | `assethub-kusama` | Parachain |
| Asset Hub Paseo | `assethub-paseo` | Parachain (testnet) |

Switch networks using the dropdown in the toolbar. Only one network is crawled / telemetry-subscribed at a time.

---

## License

MIT
