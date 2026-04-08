import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { wsManager } from "@/lib/ws";
import { useActiveChain } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import {
  Search, RefreshCw, Globe, CheckCircle, Server, Network, Wifi,
  ArrowUpDown, ArrowUp, ArrowDown, Trash2,
} from "lucide-react";
import type { Peer } from "@shared/schema";
import type { PeerAddress, IpInfo } from "@shared/schema";

// ── Types ─────────────────────────────────────────────────────────────────────

type SortField =
  | "lastSeen"
  | "firstSeen"
  | "peerId"
  | "nodeName"
  | "agentVersion"
  | "latencyMs"
  | "telemetryPeers"
  | "bestBlock"
  | "chainId";
type SortDir = "asc" | "desc";

interface PeersResponse { peers: Peer[]; total: number; }
interface Chain { id: string; name: string; relayChain?: string; bootNodeCount: number; peerCount: number; }

// ── State persistence via hash params ────────────────────────────────────────
// Filters are stored in the URL hash after a '?' separator, e.g. #/?q=foo
// The custom useCustomHashLocation hook in App.tsx strips the '?...' portion
// before handing the path to wouter, so route matching still works correctly.
import { readHashFilters, writeHashFilters } from "@/lib/hashLocation";

function loadPersistedFilters() { return readHashFilters(); }
function saveFilters(
  search: string,
  chain: string,
  sort: string,
  dir: string,
  hasTelemetry: boolean,
) {
  writeHashFilters(search, chain, sort, dir, hasTelemetry);
}

// ── Sort config ───────────────────────────────────────────────────────────────

const SORT_OPTIONS: { value: SortField; label: string }[] = [
  { value: "lastSeen",       label: "Last seen" },
  { value: "firstSeen",      label: "First seen" },
  { value: "peerId",         label: "Peer ID" },
  { value: "nodeName",       label: "Node name" },
  { value: "agentVersion",   label: "Client version" },
  { value: "latencyMs",      label: "Latency" },
  { value: "telemetryPeers", label: "Peer count" },
  { value: "bestBlock",      label: "Best block" },
  { value: "chainId",        label: "Chain" },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function ChainBadge({ chainId, name }: { chainId: string; name?: string | null }) {
  const cls =
    chainId === "polkadot"
      ? "chain-polkadot"
      : chainId === "kusama"
        ? "chain-kusama"
        : chainId === "paseo" || chainId === "assethub-paseo"
          ? "chain-paseo"
          : "chain-default";
  return <span className={`inline-flex items-center px-2 py-0.5 rounded border text-xs font-medium ${cls}`}>{name || chainId}</span>;
}

function StatusDot({ isReachable }: { isReachable?: boolean | null }) {
  if (isReachable === true)  return <span className="status-dot online"  title="Reachable" />;
  if (isReachable === false) return <span className="status-dot offline" title="Unreachable" />;
  return <span className="status-dot unknown" title="Unknown" />;
}

function truncatePeerId(id: string) {
  return id.length <= 22 ? id : `${id.slice(0, 9)}…${id.slice(-7)}`;
}

function parseAddresses(raw: string): PeerAddress[] {
  try { return JSON.parse(raw); } catch { return []; }
}

function primaryAddress(addrs: PeerAddress[]): string {
  const a = addrs.find(x => x.ip || x.hostname) || addrs[0];
  if (!a) return "—";
  const host = a.hostname || a.ip || "?";
  return a.port ? `${host}:${a.port}` : host;
}

function formatRelTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return hrs < 24 ? `${hrs}h ago` : `${Math.floor(hrs / 24)}d ago`;
}

function useDebounce<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}

// ── Sort header cell ──────────────────────────────────────────────────────────

function SortableHeader({
  field, label, current, dir, onSort, className = "",
}: {
  field: SortField; label: string; current: SortField; dir: SortDir;
  onSort: (f: SortField) => void; className?: string;
}) {
  const active = current === field;
  return (
    <TableHead
      className={`text-xs text-muted-foreground cursor-pointer select-none hover:text-foreground transition-colors ${className}`}
      onClick={() => onSort(field)}
    >
      <span className="flex items-center gap-1">
        {label}
        {active ? (
          dir === "desc" ? <ArrowDown className="w-3 h-3 text-primary" /> : <ArrowUp className="w-3 h-3 text-primary" />
        ) : (
          <ArrowUpDown className="w-3 h-3 opacity-30" />
        )}
      </span>
    </TableHead>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default function PeersPage() {
  const [activeChain] = useActiveChain();
  const { toast } = useToast();

  // Restore persisted filter/sort state
  const persisted = useMemo(() => loadPersistedFilters(), []);

  const [search,      setSearch]      = useState(persisted.search);
  const [chainFilter, setChainFilter] = useState(persisted.chain);
  const [hasTelemetryOnly, setHasTelemetryOnly] = useState(persisted.hasTelemetry);
  const [sortBy,      setSortBy]      = useState<SortField>(persisted.sort as SortField);
  const [sortDir,     setSortDir]     = useState<SortDir>(persisted.dir as SortDir);
  const [page,        setPage]        = useState(0);

  const PAGE_SIZE = 100;
  const debouncedSearch = useDebounce(search, 300);
  const lastInvalidate  = useRef(0);
  const [isActivelyCrawling, setIsActivelyCrawling] = useState(false);

  // Reset page on filter/sort change
  useEffect(() => { setPage(0); }, [chainFilter, activeChain, debouncedSearch, sortBy, sortDir, hasTelemetryOnly]);

  // Persist filters to sessionStorage whenever they change
  useEffect(() => {
    saveFilters(debouncedSearch, chainFilter, sortBy, sortDir, hasTelemetryOnly);
  }, [debouncedSearch, chainFilter, sortBy, sortDir, hasTelemetryOnly]);

  const handleSort = useCallback((field: SortField) => {
    if (field === sortBy) {
      setSortDir(d => d === "desc" ? "asc" : "desc");
    } else {
      setSortBy(field);
      setSortDir("desc");
    }
  }, [sortBy]);

  const { data: chains } = useQuery<Chain[]>({
    queryKey: ["/api/chains"],
    queryFn: () => apiRequest("GET", "/api/chains").then(r => r.json()),
  });

  const { data: statsData } = useQuery<any>({
    queryKey: ["/api/stats"],
    queryFn:  () => apiRequest("GET", "/api/stats").then(r => r.json()),
    refetchInterval: 8000,
  });
  // Derive crawl state from query data, not via setState inside select
  useEffect(() => {
    if (statsData) setIsActivelyCrawling(statsData.activeJobs > 0);
  }, [statsData]);

  const effectiveChainId = chainFilter === "active" ? activeChain : chainFilter === "all" ? undefined : chainFilter;

  const clearChainMutation = useMutation({
    mutationFn: (chainId: string) =>
      apiRequest("DELETE", `/api/chains/${chainId}/peers`).then((r) => r.json()),
    onSuccess: (data: { deletedPeers: number }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
      queryClient.invalidateQueries({ queryKey: ["/api/chains"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      toast({
        title: "Chain data cleared",
        description: `Removed ${data.deletedPeers} peer${data.deletedPeers !== 1 ? "s" : ""}, DHT edges, dial tests, and address logs.`,
      });
    },
    onError: (e: any) => {
      toast({ title: "Clear failed", description: e.message, variant: "destructive" });
    },
  });

  const { data: peersData, isLoading, refetch } = useQuery<PeersResponse>({
    queryKey: ["/api/peers", effectiveChainId ?? "all", debouncedSearch, page, sortBy, sortDir, hasTelemetryOnly],
    queryFn: () => {
      const params = new URLSearchParams({
        limit:  String(PAGE_SIZE),
        offset: String(page * PAGE_SIZE),
        sortBy,
        sortDir,
      });
      if (effectiveChainId) params.set("chainId", effectiveChainId);
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (hasTelemetryOnly) params.set("hasTelemetry", "1");
      return apiRequest("GET", `/api/peers?${params}`).then(r => r.json());
    },
    placeholderData: (prev) => prev,
    refetchInterval: isActivelyCrawling ? 3000 : 30000,
    refetchIntervalInBackground: false,
  });

  // WS live updates
  useEffect(() => {
    const unsub = wsManager.subscribe((evt) => {
      if (["peer:discovered","peer:identified","peer:connected","peer:address-removed","telemetry:node","telemetry:update"].includes(evt.type)) {
        if (evt.type === "peer:discovered") setIsActivelyCrawling(true);
        const now = Date.now();
        if (now - lastInvalidate.current > 2000) {
          lastInvalidate.current = now;
          queryClient.invalidateQueries({ queryKey: ["/api/peers"],  exact: false });
          queryClient.invalidateQueries({ queryKey: ["/api/chains"], exact: false });
          queryClient.invalidateQueries({ queryKey: ["/api/stats"],  exact: false });
        }
      }
      if (["job:complete","job:stopped","job:failed"].includes(evt.type)) {
        setIsActivelyCrawling(false);
        queryClient.invalidateQueries({ queryKey: ["/api/peers"],  exact: false });
        queryClient.invalidateQueries({ queryKey: ["/api/stats"],  exact: false });
      }
      if (evt.type === "peer:deleted" || evt.type === "chain:peers-cleared") {
        queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
        queryClient.invalidateQueries({ queryKey: ["/api/chains"] });
        queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      }
    });
    return unsub;
  }, []);

  const peers       = peersData?.peers || [];
  const total       = peersData?.total || 0;
  const totalPages  = Math.ceil(total / PAGE_SIZE);
  const reachable   = peers.filter(p => p.isReachable === true).length;
  const namedCount  = peers.filter(p => p.nodeName).length;

  return (
    <div className="space-y-4">
      {/* Stats row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <StatsCard icon={<Server    className="w-4 h-4 text-primary"    />} label="Peers"     value={total.toLocaleString()} />
        <StatsCard icon={<Globe     className="w-4 h-4 text-blue-400"   />} label="Networks"  value={String(chains?.length || 0)} />
        <StatsCard icon={<CheckCircle className="w-4 h-4 text-green-400"/>} label="Reachable" value={String(reachable)} />
        <StatsCard icon={<Wifi      className="w-4 h-4 text-yellow-400" />} label="Named"     value={String(namedCount)} />
      </div>

      {/* Filter + Sort bar */}
      <Card className="border-border/50 bg-card/60">
        <CardContent className="p-3">
          <div className="flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative flex-1 min-w-44">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground" />
              <Input
                data-testid="input-search"
                placeholder="Peer ID, name, agent, address, validator…"
                value={search}
                onChange={e => setSearch(e.target.value)}
                className="pl-8 bg-background/50 border-border/50 text-sm h-8"
              />
            </div>

            {/* Chain filter */}
            <Select value={chainFilter} onValueChange={setChainFilter}>
              <SelectTrigger data-testid="select-chain" className="w-44 bg-background/50 border-border/50 text-sm h-8">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active network</SelectItem>
                <SelectItem value="all">All networks</SelectItem>
                {chains?.map(c => (
                  <SelectItem key={c.id} value={c.id}>{c.name} ({c.peerCount})</SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Select
              value={hasTelemetryOnly ? "telemetry" : "all"}
              onValueChange={v => setHasTelemetryOnly(v === "telemetry")}
            >
              <SelectTrigger data-testid="select-telemetry" className="w-44 bg-background/50 border-border/50 text-sm h-8">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All peers</SelectItem>
                <SelectItem value="telemetry">With telemetry</SelectItem>
              </SelectContent>
            </Select>

            {/* Sort field */}
            <Select value={sortBy} onValueChange={v => { setSortBy(v as SortField); }}>
              <SelectTrigger data-testid="select-sort" className="w-40 bg-background/50 border-border/50 text-sm h-8">
                <ArrowUpDown className="w-3 h-3 mr-1.5 text-muted-foreground" />
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORT_OPTIONS.map(o => (
                  <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* Sort direction toggle */}
            <Button
              data-testid="button-sort-dir"
              variant="outline"
              size="sm"
              className="h-8 px-2.5 border-border/50 text-xs gap-1.5"
              onClick={() => setSortDir(d => d === "desc" ? "asc" : "desc")}
              title={sortDir === "desc" ? "Descending — click for ascending" : "Ascending — click for descending"}
            >
              {sortDir === "desc" ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{sortDir === "desc" ? "Desc" : "Asc"}</span>
            </Button>

            <Button data-testid="button-refresh" variant="outline" size="sm"
              onClick={() => refetch()} className="h-8 border-border/50 text-xs">
              <RefreshCw className="w-3 h-3 mr-1.5" />Refresh
            </Button>

            {effectiveChainId &&
              chains?.some((c) => c.id === effectiveChainId) &&
              effectiveChainId !== "unknown" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 border-border/50 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                  disabled={clearChainMutation.isPending}
                  onClick={() => {
                    const name = chains?.find((c) => c.id === effectiveChainId)?.name ?? effectiveChainId;
                    if (
                      !window.confirm(
                        `Delete ALL peers, DHT edges, dial tests, and address observation logs for ${name}? This cannot be undone.`,
                      )
                    ) {
                      return;
                    }
                    clearChainMutation.mutate(effectiveChainId);
                  }}
                  title="Remove all stored data for this network"
                >
                  <Trash2 className="w-3 h-3 mr-1.5" />
                  Clear chain
                </Button>
              )}

            {/* Active sort label */}
            <div className="ml-auto text-xs text-muted-foreground hidden md:block">
              {SORT_OPTIONS.find(o => o.value === sortBy)?.label}
              {" "}{sortDir === "desc" ? "↓" : "↑"}
              {hasTelemetryOnly && <span className="ml-2">· telemetry only</span>}
              {chainFilter !== "active" && chainFilter !== "all" && (
                <span className="ml-2">· {chains?.find(c => c.id === chainFilter)?.name}</span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Table */}
      <Card className="border-border/50 bg-card/60">
        <CardHeader className="pb-2 pt-3 px-4">
          <div className="flex items-center justify-between">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              {isLoading && !peersData ? "Loading…" : `${total.toLocaleString()} peer${total !== 1 ? "s" : ""}`}
              {hasTelemetryOnly && <span className="ml-1.5 text-muted-foreground">· with telemetry</span>}
              {debouncedSearch && <span className="ml-1.5 text-primary">· "{debouncedSearch}"</span>}
            </CardTitle>
            {totalPages > 1 && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={page === 0}
                  className="px-2 py-0.5 rounded hover:bg-muted disabled:opacity-30">‹</button>
                <span>{page + 1} / {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))} disabled={page >= totalPages - 1}
                  className="px-2 py-0.5 rounded hover:bg-muted disabled:opacity-30">›</button>
              </div>
            )}
          </div>
        </CardHeader>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-border/40 hover:bg-transparent">
                  <TableHead className="w-6 pl-4" />
                  <SortableHeader field="peerId" label="Peer ID" current={sortBy} dir={sortDir} onSort={handleSort} />
                  <SortableHeader field="nodeName"       label="Name"      current={sortBy} dir={sortDir} onSort={handleSort} />
                  <SortableHeader field="chainId"        label="Chain"     current={sortBy} dir={sortDir} onSort={handleSort} className="hidden sm:table-cell" />
                  <TableHead className="text-xs text-muted-foreground hidden md:table-cell">Address</TableHead>
                  <SortableHeader field="agentVersion"   label="Agent"     current={sortBy} dir={sortDir} onSort={handleSort} className="hidden lg:table-cell" />
                  <SortableHeader field="telemetryPeers" label="Peers"     current={sortBy} dir={sortDir} onSort={handleSort} className="hidden xl:table-cell" />
                  <SortableHeader field="latencyMs"      label="Latency"   current={sortBy} dir={sortDir} onSort={handleSort} className="hidden lg:table-cell" />
                  <SortableHeader field="bestBlock"      label="Block"     current={sortBy} dir={sortDir} onSort={handleSort} className="hidden xl:table-cell" />
                  <SortableHeader field="lastSeen"       label="Seen"      current={sortBy} dir={sortDir} onSort={handleSort} className="hidden md:table-cell" />
                  <TableHead className="text-xs text-muted-foreground">Flags</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isLoading && !peersData
                  ? Array.from({ length: 10 }).map((_, i) => (
                      <TableRow key={i} className="border-border/20">
                        {Array.from({ length: 10 }).map((_, j) => (
                          <TableCell key={j} className={j <= 1 ? "" : j >= 7 ? "hidden xl:table-cell" : j >= 5 ? "hidden lg:table-cell" : j >= 3 ? "hidden md:table-cell" : "hidden sm:table-cell"}>
                            <Skeleton className="h-3 w-full max-w-[100px]" />
                          </TableCell>
                        ))}
                      </TableRow>
                    ))
                  : peers.map(peer => {
                      const addrs  = parseAddresses(peer.addresses);
                      const ipInfo: IpInfo | null = (() => { try { return peer.ipInfo ? JSON.parse(peer.ipInfo) : null; } catch { return null; } })();

                      return (
                        <TableRow key={peer.peerId} data-testid={`row-peer-${peer.peerId}`}
                          className="border-border/20 hover:bg-muted/20 cursor-pointer transition-colors">
                          <TableCell className="pl-4 pr-2"><StatusDot isReachable={peer.isReachable} /></TableCell>

                          {/* Peer ID */}
                          <TableCell>
                            <Link href={`/peers/${peer.peerId}`}>
                              <span className="peer-id hover:text-primary transition-colors">{truncatePeerId(peer.peerId)}</span>
                            </Link>
                          </TableCell>

                          {/* Name */}
                          <TableCell>
                            {peer.nodeName
                              ? <span className="text-xs text-foreground/80 font-medium max-w-[130px] truncate block" title={peer.nodeName}>{peer.nodeName}</span>
                              : <span className="text-xs text-muted-foreground/30">—</span>}
                          </TableCell>

                          {/* Chain */}
                          <TableCell className="hidden sm:table-cell">
                            <ChainBadge chainId={peer.chainId} name={peer.chainName} />
                          </TableCell>

                          {/* Address */}
                          <TableCell className="hidden md:table-cell">
                            <span className="text-xs font-mono text-muted-foreground" title={addrs.map(a => a.multiaddr).join("\n")}>
                              {primaryAddress(addrs)}
                              {addrs.length > 1 && <span className="opacity-40 ml-1">+{addrs.length - 1}</span>}
                            </span>
                          </TableCell>

                          {/* Agent */}
                          <TableCell className="hidden lg:table-cell">
                            {peer.agentVersion
                              ? <span className="text-xs text-muted-foreground truncate max-w-[180px] block" title={peer.agentVersion}>{peer.agentVersion}</span>
                              : <span className="text-xs text-muted-foreground/30">—</span>}
                          </TableCell>

                          {/* Telemetry peer count */}
                          <TableCell className="hidden xl:table-cell">
                            <span className="text-xs text-muted-foreground/60 font-mono">
                              {peer.telemetryPeers != null ? peer.telemetryPeers : "—"}
                            </span>
                          </TableCell>

                          {/* Latency */}
                          <TableCell className="hidden lg:table-cell">
                            {peer.latencyMs != null
                              ? <span className={`text-xs font-mono ${peer.latencyMs < 100 ? "text-green-400" : peer.latencyMs < 500 ? "text-yellow-400" : "text-red-400"}`}>{Math.round(peer.latencyMs)}ms</span>
                              : <span className="text-xs text-muted-foreground/30">—</span>}
                          </TableCell>

                          {/* Best block */}
                          <TableCell className="hidden xl:table-cell">
                            <span className="text-xs font-mono text-muted-foreground/60">
                              {peer.bestBlock != null ? peer.bestBlock.toLocaleString() : "—"}
                            </span>
                          </TableCell>

                          {/* Last seen */}
                          <TableCell className="hidden md:table-cell">
                            <span className="text-xs text-muted-foreground">{peer.lastSeen ? formatRelTime(peer.lastSeen) : "—"}</span>
                          </TableCell>

                          {/* Flags */}
                          <TableCell>
                            <div className="flex items-center gap-1.5">
                              {peer.isBootNode && (
                                <Badge variant="outline" className="text-xs py-0 px-1 border-yellow-500/30 text-yellow-500 hidden sm:inline-flex">boot</Badge>
                              )}
                              {peer.validatorAddress && (
                                <Badge variant="outline" className="text-xs py-0 px-1 border-purple-500/30 text-purple-400 hidden sm:inline-flex">val</Badge>
                              )}
                              {ipInfo?.country && (
                                <span className="text-xs text-muted-foreground/50" title={[ipInfo.city, ipInfo.country].filter(Boolean).join(", ")}>{ipInfo.country}</span>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                {!isLoading && peers.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={11} className="py-20 text-center">
                      <div className="flex flex-col items-center gap-2 text-muted-foreground">
                        <Network className="w-8 h-8 opacity-20" />
                        <p className="text-sm">No peers found</p>
                        <p className="text-xs opacity-50">
                          {debouncedSearch
                            ? "Try a different search term"
                            : hasTelemetryOnly
                              ? 'No peers matched telemetry yet — try "All peers", run a crawl, or start telemetry from the header'
                              : "Use the Crawl button to start discovering"}
                        </p>
                        {(debouncedSearch || hasTelemetryOnly) && (
                          <div className="flex flex-wrap gap-2 justify-center mt-1">
                            {debouncedSearch && (
                              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setSearch("")}>
                                Clear search
                              </Button>
                            )}
                            {hasTelemetryOnly && (
                              <Button size="sm" variant="outline" className="h-7 text-xs" onClick={() => setHasTelemetryOnly(false)}>
                                Show all peers
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function StatsCard({ icon, label, value }: { icon: React.ReactNode; label: string; value: string }) {
  return (
    <Card className="border-border/50 bg-card/60">
      <CardContent className="p-3 flex items-center gap-3">
        <div className="p-1.5 rounded-lg bg-muted/40">{icon}</div>
        <div>
          <p className="text-xs text-muted-foreground">{label}</p>
          <p className="text-lg font-semibold">{value}</p>
        </div>
      </CardContent>
    </Card>
  );
}
