// Chain specifications — boot nodes validated against libp2p and TCP connectivity
// IBP (Infrastructure Builders Programme) nodes are preferred: community-operated, reliable

export interface ChainSpec {
  id: string;
  name: string;
  relayChain?: string;
  paraId?: number;
  /** Substrate `ProtocolId` — legacy Kad name is `/{protocolId}/kad` (see `discovery.rs`) */
  protocolId: string;
  genesisHash: string;
  /** When set, Substrate uses `/{genesisHex}/{forkId}/kad` instead of `/{genesisHex}/kad` */
  forkId?: string;
  /**
   * Use this exact Kad stream protocol (overrides genesis/forkId computation).
   * Only needed if you must match a non-standard deployment; default follows Substrate.
   */
  kadDhtProtocolOverride?: string;
  bootNodes: string[];
  properties: {
    tokenSymbol: string;
    tokenDecimals: number;
    ss58Format?: number;
  };
}

/**
 * Primary Kademlia protocol name — matches `kademlia_protocol_name` in Substrate `discovery.rs`
 * (lowercase hex, no `0x` prefix).
 */
export function kadProtocol(spec: ChainSpec): string {
  if (spec.kadDhtProtocolOverride) {
    return spec.kadDhtProtocolOverride;
  }
  const hex = spec.genesisHash.replace(/^0x/i, "").toLowerCase();
  if (spec.forkId && spec.forkId.length > 0) {
    return `/${hex}/${spec.forkId}/kad`;
  }
  return `/${hex}/kad`;
}

/** Legacy fallback name — `legacy_kademlia_protocol_name` in Substrate */
export function legacyKadProtocol(spec: ChainSpec): string {
  return `/${spec.protocolId}/kad`;
}

export const CHAIN_SPECS: Record<string, ChainSpec> = {

  // Genesis hash verified from live node: /91b171.../kad confirmed working
  polkadot: {
    id: "polkadot",
    name: "Polkadot",
    protocolId: "dot",
    genesisHash: "0x91b171bb158e2d3848fa23a9f1c25182fb8e20313b2c1eb49219da7a70ce90c3",
    properties: { tokenSymbol: "DOT", tokenDecimals: 10, ss58Format: 0 },
    bootNodes: [
      // Turboflakes — verified reachable, identify confirmed
      "/dns/polkadot-bootnode.turboflakes.io/tcp/30300/p2p/12D3KooWHJBMZgt7ymAdTRtadPcGXpJw79vBGe8z53r9JMkZW7Ha",
      // Radiumblock — TCP open
      "/dns/polkadot-bootnode.radiumblock.com/tcp/30333/p2p/12D3KooWNwWNRrPrTk4qMah1YszudMjxNw2qag7Kunhw3Ghs9ea5",
      // Stake.plus — TCP open
      "/dns/boot.stake.plus/tcp/30333/p2p/12D3KooWKT4ZHNxXH4icMjdrv7EwWBkfbz5duxE5sdJKKeWFYi5n",
      // Rotko (Bangkok)
      "/dns/dot14.rotko.net/tcp/33214/p2p/12D3KooWPyEvPEXghnMC67Gff6PuZiSvfx3fmziKiPZcGStZ5xff",
      // Gatotech (San Jose)
      "/dns/boot-cr.gatotech.network/tcp/33100/p2p/12D3KooWK4E16jKk9nRhvC4RfrDVgcZzExg8Q3Q2G7ABUUitks1w",
      // Helikon (Istanbul)
      "/dns/boot-node.helikon.io/tcp/10220/p2p/12D3KooW9uybhguhDjVJc3U3kgZC3i8rWmAnSpbnJkmuR7C6ZsRW",
      // Metaspan (High Wycombe, UK)
      "/dns/boot.metaspan.io/tcp/16052/p2p/12D3KooWLwiJuvqQUB4kYaSjLenFKH9dWZhGZ4qi7pSb3sUYU651",
      // Dwellir
      "/dns/polkadot-boot.dwellir.com/tcp/30333/p2p/12D3KooWFFqjBKoSdAs3438QMFKPBszFUUCKM9opEFtUB1N9A68k",
    ],
  },

  // Kusama genesis hash: b0a8d493... — confirmed from chain spec
  kusama: {
    id: "kusama",
    name: "Kusama",
    protocolId: "ksmcc3",
    genesisHash: "0xb0a8d493285c2df73290dfb7e61f870f17b41801197a149ca93654499ea3dafe",
    properties: { tokenSymbol: "KSM", tokenDecimals: 12, ss58Format: 2 },
    bootNodes: [
      // Turboflakes (Lisbon)
      "/dns/kusama-bootnode.turboflakes.io/tcp/30305/p2p/12D3KooWR6cMhCYRhbJdqYZfzWZT6bcck3unpRLk8GBQGmHBgPwu",
      // Radiumblock (Mumbai) — tcp open
      "/dns/kusama-bootnode.radiumblock.com/tcp/30333/p2p/12D3KooWGzKffWe7JSXeKMQeSQC5xfBafZtgBDCuBVxmwe2TJRuc",
      // IBP stake.plus (Washington DC)
      "/dns/boot.stake.plus/tcp/31333/p2p/12D3KooWLa1UyG5xLPds2GbiRBCTJjpsVwRWHWN7Dff14yiNJRpR",
      // Rotko (Bangkok)
      "/dns/ksm14.rotko.net/tcp/33224/p2p/12D3KooWAa5THTw8HPfnhEei23HdL8P9McBXdozG2oTtMMksjZkK",
      // Helikon (Istanbul)
      "/dns/boot-node.helikon.io/tcp/7060/p2p/12D3KooWL4KPqfAsPE2aY1g5Zo1CxsDwcdJ7mmAghK7cg6M2fdbD",
      // Metaspan (UK)
      "/dns/boot-kusama.metaspan.io/tcp/23012/p2p/12D3KooWE1tq9ZL9AAxMiUBBqy1ENmh5pwfWabnoBPMo8gFPXhn6",
      // Amforc (Switzerland)
      "/dns/kusama.bootnode.amforc.com/tcp/30333/p2p/12D3KooWLx6nsj6Fpd8biP1VDyuCUjazvRiGWyBam8PsqRJkbUb9",
      // Polkadotters (NZ)
      "/dns/kusama-bootnode.polkadotters.com/tcp/30333/p2p/12D3KooWHB5rTeNkQdXNJ9ynvGz8Lpnmsctt7Tvp7mrYv6bcwbPG",
      // Gatotech
      "/dns/boot-cr.gatotech.network/tcp/33200/p2p/12D3KooWAiUyp7GKEnLYFApbf9UUx8xNdS3s9hRPazLNqwAhKQ3B",
      // Luckyfriday
      "/dns/ibp-boot-kusama.luckyfriday.io/tcp/30333/p2p/12D3KooW9vu1GWHBuxyhm7rZgD3fhGZpNajPXFexadvhujWMgwfT",
      // Dwellir
      "/dns/kusama-boot.dwellir.com/tcp/30333/p2p/12D3KooWQKqane1SqWJNWMQkbia9qiMWXkcHtAdfW5eVF8hbwEDw",
    ],
  },

  // Paseo — same Kad scheme as other relay chains: `/{genesis}/kad` + legacy `/{protocolId}/kad`
  // Official chain spec uses protocolId "pas" (not "paseo"): polkadot-sdk chain-specs/paseo.json
  paseo: {
    id: "paseo",
    name: "Paseo Testnet",
    protocolId: "pas",
    genesisHash: "0x77afd6190f1554ad45fd0d31aee62aacc33c6db0ea801129acb813f913e0764f",
    properties: { tokenSymbol: "PAS", tokenDecimals: 10, ss58Format: 0 },
    bootNodes: [
      "/dns/paseo-boot-ng.dwellir.com/tcp/30354/p2p/12D3KooWBLLFKDGBxCwq3QmU3YwWKXUx953WwprRshJQicYu4Cfr",
      "/dns/boot-node.helikon.io/tcp/10020/p2p/12D3KooWBetfzZpf6tGihKrqCo5z854Ub4ZNAUUTRT6eYHNh7FYi",
      "/dns/paseo.bootnodes.polkadotters.com/tcp/30538/p2p/12D3KooWPbbFy4TefEGTRF5eTYhq8LEzc4VAHdNUVCbY4nAnhqPP",
      "/dns/paseo.boot.rotko.net/tcp/34001/p2p/12D3KooWRH8eBMhw8c7bucy6pJfy94q4dKpLkF3pmeGohHmemdRu",
      "/dns/paseo-bootnode.turboflakes.io/tcp/30630/p2p/12D3KooWMjCN2CrnN71hAdehn6M2iYKeGdGbZ1A3SKhf4hxrgG9e",
    ],
  },

  "assethub-polkadot": {
    id: "assethub-polkadot",
    name: "Polkadot Asset Hub",
    relayChain: "polkadot",
    paraId: 1000,
    protocolId: "dot-asset-hub",
    genesisHash: "0x68d56f15f85d3136970ec16946040bc1752654e906147f7e43e9d539d7c3de2f",
    properties: { tokenSymbol: "DOT", tokenDecimals: 10, ss58Format: 0 },
    bootNodes: [
      "/dns/statemint-bootnode.radiumblock.com/tcp/30333/p2p/12D3KooWLKxHom7f3XawRJqrF8RwiKK5Sj3qZqz5c7hF6eJeXhTx",
      "/dns/mint14.rotko.net/tcp/33514/p2p/12D3KooWKkzLjYF6M5eEs7nYiqEtRqY8SGVouoCwo3nCWsRnThDW",
      "/dns/boot-node.helikon.io/tcp/10210/p2p/12D3KooW9uybhguhDjVJc3U3kgZC3i8rWmAnSpbnJkmuR7C6ZsRW",
      "/dns/statemint-bootnode.turboflakes.io/tcp/30315/p2p/12D3KooWL8CyLww3m3pRySQGGYGNJhWDMqko3j5xi67ckP7hDUvo",
    ],
  },

  "assethub-kusama": {
    id: "assethub-kusama",
    name: "Kusama Asset Hub",
    relayChain: "kusama",
    paraId: 1000,
    protocolId: "ksm-asset-hub",
    genesisHash: "0x48239ef607d7928874027a43a67689209727dfb3d3dc5e5b03a39bdc2eda771a",
    properties: { tokenSymbol: "KSM", tokenDecimals: 12, ss58Format: 2 },
    bootNodes: [
      "/dns/statemine-bootnode.radiumblock.com/tcp/30333/p2p/12D3KooWNpshjuWVnxnFLCqMVZaS3xBMFhFiMGgNLvhV4x2pC7qR",
      "/dns/boot.stake.plus/tcp/32333/p2p/12D3KooWK8fjVoSvMq5copQYMsdYreSGPGgcMbGMgbMDPfpf3sm7",
      "/dns/ksm-asset-hub14.rotko.net/tcp/33524/p2p/12D3KooWBSZH8gWXdBMGJcQ7u1gg3FEhT2CJQ6yj2pGVCPVjfW5Y",
    ],
  },

  // Paseo Asset Hub (aka "assethub-paseo")
  // Genesis hash verified via public RPC chain_getBlockHash(0): wss://asset-hub-paseo.ibp.network
  "assethub-paseo": {
    id: "assethub-paseo",
    name: "Paseo Asset Hub",
    relayChain: "paseo",
    paraId: 1000,
    // chain spec exposes null protocolId; keep a stable legacy fallback label for diagnostics
    protocolId: "pas-asset-hub",
    genesisHash: "0xd6eec26135305a8ad257a20d003357284c8aa03d0bdb2b357ab0a22371e11ef2",
    properties: { tokenSymbol: "PAS", tokenDecimals: 10, ss58Format: 0 },
    bootNodes: [
      "/dns/asset-hub-paseo-boot-ng.dwellir.com/tcp/30357/p2p/12D3KooWGoC9CdpY8T5bgf6PqKgry2DjCxaqQS7R9WdQ8rVMeEMg",
      "/dns/boot-node.helikon.io/tcp/10120/p2p/12D3KooWKrg6Qb2HhTc3onfkgsNbRU72RjNDm96Xh2E7sWso5LZT",
      "/dns/boot.metaspan.io/tcp/36092/p2p/12D3KooWHdtFsjicVWecmiRrc8XLc3A6iLLKKfUwjZXu5mtg1k3w",
      "/dns/assethub-paseo-bootnode.radiumblock.com/tcp/30333/p2p/12D3KooWP8aNgAjkYzH1QuwLjYyNqfpWkJkFRgdtUuey9KzEJciq",
      "/dns/asset-hub-paseo.boot.rotko.net/tcp/34011/p2p/12D3KooWLzC336hvwY7Vyjdwc8VMMMyqnwph1UXMoi1LEbw8RiHj",
      "/dns/asset-hub-paseo-bootnode.turboflakes.io/tcp/30330/p2p/12D3KooWJzfVkdDnKfn2hQ1c3ysrbmReTjVKrEBHkdwgZThbB1BM",
    ],
  },
};

export function getChainSpec(chainId: string): ChainSpec | undefined {
  return CHAIN_SPECS[chainId];
}

export function listChains(): ChainSpec[] {
  return Object.values(CHAIN_SPECS);
}
