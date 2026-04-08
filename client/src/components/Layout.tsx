import { Link } from "wouter";
import { useCustomHashLocation } from "@/lib/hashLocation";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useEffect, useState } from "react";
import { wsManager } from "@/lib/ws";
import { Activity, ListChecks, Wifi, WifiOff, Play, Square, ChevronDown, Network, GitBranch } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";

interface Stats {
  totalPeers: number;
  activeJobs: number;
  telemetryChain?: string | null;
  telemetryNodes?: number;
  chains: { id: string; name: string; peerCount: number }[];
}

interface Chain {
  id: string;
  name: string;
  relayChain?: string;
  paraId?: number;
  peerCount: number;
  bootNodeCount: number;
}

interface CrawlJob {
  id: number;
  chainId: string;
  status: string;
  peersFound?: number;
}

// Shared state: active chain for crawling (broadcast across pages via module-level var + event)
let _activeChainId = "paseo";
const listeners = new Set<(id: string) => void>();
export function getActiveChain() { return _activeChainId; }
export function setActiveChain(id: string) {
  _activeChainId = id;
  listeners.forEach(l => l(id));
}
export function useActiveChain() {
  const [id, setId] = useState(_activeChainId);
  useEffect(() => {
    listeners.add(setId);
    return () => { listeners.delete(setId); };
  }, []);
  return [id, setActiveChain] as const;
}

export default function Layout({ children }: { children: React.ReactNode }) {
  const [location] = useCustomHashLocation();
  const [wsConnected, setWsConnected] = useState(false);
  const [liveMsg, setLiveMsg] = useState<string | null>(null);
  const [activeChain, setActiveChainState] = useActiveChain();
  const { toast } = useToast();

  const { data: chains } = useQuery<Chain[]>({
    queryKey: ["/api/chains"],
    queryFn: () => apiRequest("GET", "/api/chains").then((r) => r.json()),
  });

  const { data: stats, refetch: refetchStats } = useQuery<Stats>({
    queryKey: ["/api/stats"],
    queryFn: () => apiRequest("GET", "/api/stats").then((r) => r.json()),
    refetchInterval: wsConnected ? false : 8000,
  });

  interface TelemetryApiStatus {
    running: boolean;
    chainId: string | null;
    nodeCount: number;
    nodesWithNetworkId?: number;
  }

  const { data: telemetryStatus } = useQuery<TelemetryApiStatus>({
    queryKey: ["/api/telemetry"],
    queryFn: () => apiRequest("GET", "/api/telemetry").then((r) => r.json()),
    refetchInterval: wsConnected ? false : 5000,
  });

  const startTelemetry = useMutation({
    mutationFn: (chainId: string) =>
      apiRequest("POST", "/api/telemetry/start", { chainId }).then((r) => r.json()),
    onSuccess: (_data, chainId) => {
      queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
      const name = chains?.find((c) => c.id === chainId)?.name ?? chainId;
      toast({ title: "Telemetry started", description: `Subscribed to ${name}` });
    },
    onError: (e: any) => {
      toast({ title: "Telemetry failed", description: e.message, variant: "destructive" });
    },
  });

  const stopTelemetry = useMutation({
    mutationFn: () => apiRequest("POST", "/api/telemetry/stop").then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      toast({ title: "Telemetry stopped" });
    },
  });

  const { data: jobs, refetch: refetchJobs } = useQuery<CrawlJob[]>({
    queryKey: ["/api/jobs"],
    queryFn: () => apiRequest("GET", "/api/jobs").then((r) => r.json()),
    refetchInterval: wsConnected ? false : 4000,
  });

  useEffect(() => {
    const pollingActive = !wsConnected;
    console.info("[layout] ws connection changed", {
      wsConnected,
      pollingFallbackActive: pollingActive,
      statsPollMs: pollingActive ? 8000 : null,
      telemetryPollMs: pollingActive ? 5000 : null,
      jobsPollMs: pollingActive ? 4000 : null,
      at: new Date().toISOString(),
    });
  }, [wsConnected]);

  const startCrawl = useMutation({
    mutationFn: (chainId: string) =>
      apiRequest("POST", "/api/jobs/start", { chainId }).then((r) => r.json()),
    onSuccess: (job) => {
      toast({ title: `Crawl started`, description: `${job.chainId} · Job #${job.id}` });
      refetchJobs();
      refetchStats();
    },
    onError: (e: any) => {
      const msg = e.message?.includes('429') || e.message?.toLowerCase().includes('too many')
        ? "Max 2 concurrent jobs. Stop an existing crawl first."
        : e.message;
      toast({ title: "Failed to start", description: msg, variant: "destructive" });
    },
  });

  const stopCrawl = useMutation({
    mutationFn: (jobId: number) =>
      apiRequest("POST", `/api/jobs/${jobId}/stop`).then((r) => r.json()),
    onSuccess: () => {
      toast({ title: "Crawl stopped" });
      refetchJobs();
      refetchStats();
    },
  });

  // WS live feed + server-pushed state (state:stats / state:snapshot)
  useEffect(() => {
    const mergeChainPeerCounts = (statsPayload: unknown) => {
      if (!statsPayload || typeof statsPayload !== "object") return;
      const s = statsPayload as Stats;
      if (!Array.isArray(s.chains)) return;
      queryClient.setQueryData(["/api/chains"], (old: Chain[] | undefined) => {
        if (!old) return old;
        const counts = new Map(s.chains.map((c) => [c.id, c.peerCount]));
        return old.map((c) => ({ ...c, peerCount: counts.get(c.id) ?? c.peerCount }));
      });
    };

    let teleDebounce: ReturnType<typeof setTimeout> | null = null;
    let peerDebounce: ReturnType<typeof setTimeout> | null = null;

    const unsub = wsManager.subscribe((evt) => {
      if (evt.type === "ws:connected") setWsConnected(true);
      if (evt.type === "ws:disconnected") setWsConnected(false);

      if (evt.type === "connected" && evt.stats && typeof evt.stats === "object") {
        queryClient.setQueryData(["/api/stats"], evt.stats);
        mergeChainPeerCounts(evt.stats);
      }
      if (evt.type === "state:stats") {
        const { type: _t, serverTime: _s, ...stats } = evt as Record<string, unknown> & {
          type: string;
          serverTime?: string;
        };
        queryClient.setQueryData(["/api/stats"], stats);
        mergeChainPeerCounts(stats);
      }
      if (evt.type === "state:snapshot") {
        const snap = evt as Record<string, unknown> & {
          stats?: Stats;
          telemetry?: Record<string, unknown>;
        };
        if (snap.stats) {
          queryClient.setQueryData(["/api/stats"], snap.stats);
          mergeChainPeerCounts(snap.stats);
        }
        if (snap.telemetry) queryClient.setQueryData(["/api/telemetry"], snap.telemetry);
        queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
        queryClient.invalidateQueries({ queryKey: ["/api/chains"] });
      }
      if (evt.type === "telemetry:started" || evt.type === "telemetry:stopped") {
        queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] });
        queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      }

      if (evt.type === "peer:discovered" || evt.type === "peer:identified") {
        setLiveMsg(`+${String(evt.peerId ?? "").slice(0, 10)}…`);
        setTimeout(() => setLiveMsg(null), 2500);
        if (peerDebounce) clearTimeout(peerDebounce);
        peerDebounce = setTimeout(() => {
          peerDebounce = null;
          queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
        }, 400);
      }
      if (["job:complete", "job:stopped", "job:failed"].includes(evt.type)) {
        void queryClient.refetchQueries({ queryKey: ["/api/jobs"] });
        void queryClient.refetchQueries({ queryKey: ["/api/stats"] });
      }
      if (evt.type === "telemetry:node" || evt.type === "telemetry:update") {
        if (teleDebounce) clearTimeout(teleDebounce);
        teleDebounce = setTimeout(() => {
          teleDebounce = null;
          queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
          queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
          queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] });
        }, 500);
      }
      if (evt.type === "peer:deleted" || evt.type === "chain:peers-cleared") {
        queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
        queryClient.invalidateQueries({ queryKey: ["/api/chains"] });
        queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      }
    });
    return () => {
      unsub();
      if (teleDebounce) clearTimeout(teleDebounce);
      if (peerDebounce) clearTimeout(peerDebounce);
    };
  }, []);

  // Derive active job for the current chain
  const activeJob = jobs?.find((j) => j.status === "running" && j.chainId === activeChain);
  const isRunning = !!activeJob;

  const activeChainInfo = chains?.find((c) => c.id === activeChain);

  const navItems = [
    { href: "/", label: "Peers", icon: Network },
    { href: "/jobs", label: "Jobs", icon: ListChecks },
    { href: "/graph", label: "Graph", icon: GitBranch },
  ];

  function getChainDot(id: string) {
    if (id === "polkadot") return "bg-[hsl(339,90%,65%)]";
    if (id === "kusama") return "bg-[hsl(265,100%,70%)]";
    if (id === "paseo" || id === "assethub-paseo") return "bg-[hsl(200,100%,60%)]";
    return "bg-muted-foreground";
  }

  return (
    <div className="min-h-screen flex flex-col">
      {/* Header */}
      <header className="border-b border-border/50 bg-card/60 backdrop-blur-sm sticky top-0 z-50">
        <div className="max-w-screen-2xl mx-auto px-4 h-14 flex items-center gap-3">

          {/* Logo */}
          <Link href="/" className="flex items-center gap-2 shrink-0 mr-1">
            <svg aria-label="SubScan" viewBox="0 0 28 28" fill="none" className="w-6 h-6">
              <circle cx="14" cy="14" r="12" stroke="hsl(339,90%,65%)" strokeWidth="1.5" />
              <circle cx="14" cy="14" r="5" fill="hsl(339,90%,65%)" opacity="0.2" />
              <path d="M7 14a7 7 0 0 1 7-7M21 14a7 7 0 0 1-7 7"
                stroke="hsl(339,90%,65%)" strokeWidth="1.5" strokeLinecap="round" />
              <circle cx="14" cy="7" r="1.5" fill="hsl(339,90%,65%)" />
              <circle cx="14" cy="21" r="1.5" fill="hsl(339,90%,65%)" />
              <circle cx="7" cy="14" r="1.5" fill="hsl(265,100%,72%)" />
              <circle cx="21" cy="14" r="1.5" fill="hsl(265,100%,72%)" />
            </svg>
            <span className="font-semibold text-sm">SubScan</span>
          </Link>

          {/* ── Network selector dropdown ────────────────────── */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                data-testid="network-selector"
                className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-border/50 bg-background/60 hover:bg-muted/60 hover:border-border transition-colors text-sm font-medium"
              >
                <span className={`w-2 h-2 rounded-full shrink-0 ${getChainDot(activeChain)}`} />
                <span>{activeChainInfo?.name ?? activeChain}</span>
                {isRunning && (
                  <span className="status-dot online pulsing" style={{ width: 6, height: 6 }} />
                )}
                <ChevronDown className="w-3.5 h-3.5 text-muted-foreground ml-0.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-60">
              <div className="px-2 py-1.5 text-xs text-muted-foreground font-medium uppercase tracking-wide">
                Select Network
              </div>
              <DropdownMenuSeparator />
              <DropdownMenuRadioGroup value={activeChain} onValueChange={setActiveChainState}>
                {chains?.map((chain) => (
                  <DropdownMenuRadioItem
                    key={chain.id}
                    value={chain.id}
                    data-testid={`chain-option-${chain.id}`}
                    className="flex items-center justify-between cursor-pointer"
                  >
                    <div className="flex items-center gap-2">
                      <span className={`w-2 h-2 rounded-full ${getChainDot(chain.id)}`} />
                      <div>
                        <span className="text-sm">{chain.name}</span>
                        {chain.relayChain && (
                          <span className="text-xs text-muted-foreground ml-1.5">para</span>
                        )}
                      </div>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {chain.peerCount > 0 ? `${chain.peerCount} peers` : `${chain.bootNodeCount} boots`}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* ── Start / Stop button ──────────────────────────── */}
          {isRunning ? (
            <Button
              data-testid="btn-stop-crawl"
              variant="outline"
              size="sm"
              onClick={() => stopCrawl.mutate(activeJob!.id)}
              disabled={stopCrawl.isPending}
              className="h-8 text-xs border-red-500/30 text-red-400 hover:bg-red-500/10 hover:text-red-400 hover:border-red-500/50"
            >
              <Square className="w-3 h-3 mr-1.5 fill-current" />
              Stop
              <span className="ml-1.5 opacity-70">({activeJob?.peersFound ?? 0})</span>
            </Button>
          ) : (
            <Button
              data-testid="btn-start-crawl"
              size="sm"
              onClick={() => startCrawl.mutate(activeChain)}
              disabled={startCrawl.isPending}
              className="h-8 text-xs bg-primary hover:bg-primary/90 text-primary-foreground"
            >
              <Play className="w-3 h-3 mr-1.5 fill-current" />
              Crawl
            </Button>
          )}

          {/* ── Separator ───────────────────────────────────── */}
          <div className="h-5 w-px bg-border/50 mx-1" />

          {/* ── Nav ─────────────────────────────────────────── */}
          <nav className="flex items-center gap-0.5">
            {navItems.map(({ href, label, icon: Icon }) => (
              <Link key={href} href={href}>
                <button
                  data-testid={`nav-${label.toLowerCase()}`}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm transition-colors ${
                    location === href
                      ? "bg-primary/10 text-primary"
                      : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {label}
                </button>
              </Link>
            ))}
          </nav>

          {/* ── Right side spacer + stats ────────────────────── */}
          <div className="flex-1" />

          {/* Live discovery ticker */}
          {liveMsg && (
            <span className="text-xs font-mono live-indicator hidden md:block">
              {liveMsg}
            </span>
          )}

          {/* Total peers */}
          {stats && stats.totalPeers > 0 && (
            <div className="hidden sm:flex items-center gap-1.5 text-xs text-muted-foreground">
              <Activity className="w-3.5 h-3.5" />
              <span>{stats.totalPeers.toLocaleString()} peers</span>
            </div>
          )}

          {/* Telemetry: control + feed vs DB-linked counts */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="telemetry-menu-trigger"
                className="flex items-center gap-1.5 max-w-[11rem] sm:max-w-none px-2 py-1 rounded-md text-xs border border-border/40 bg-background/40 hover:bg-muted/50 transition-colors shrink-0"
                title={
                  telemetryStatus?.running
                    ? `Telemetry · ${telemetryStatus.chainId}`
                    : "Telemetry feed"
                }
              >
                {telemetryStatus?.running ? (
                  <Wifi className="w-3.5 h-3.5 shrink-0 text-green-500" />
                ) : (
                  <WifiOff className="w-3.5 h-3.5 shrink-0 text-muted-foreground/50" />
                )}
                <span className="truncate text-muted-foreground hidden sm:inline">
                  {telemetryStatus?.running ? (
                    <>
                      <span className="text-foreground/90">{telemetryStatus.nodeCount}</span>
                      <span className="text-muted-foreground/55"> /{telemetryStatus.nodesWithNetworkId ?? 0} db</span>
                    </>
                  ) : (
                    "Telemetry"
                  )}
                </span>
                <ChevronDown className="w-3 h-3 text-muted-foreground/50 shrink-0 hidden sm:block" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              <div className="px-2 py-2 text-xs text-muted-foreground space-y-1.5">
                {telemetryStatus?.running ? (
                  <>
                    <p>
                      <span className="text-foreground font-medium">Live</span>
                      {" · "}
                      <span className="font-mono">{telemetryStatus.chainId}</span>
                      {" · "}
                      <span className="text-foreground">{telemetryStatus.nodeCount}</span> nodes in feed
                    </p>
                    <p className="text-[11px] leading-relaxed opacity-85">
                      <span className="text-foreground">{telemetryStatus.nodesWithNetworkId ?? 0}</span> nodes include a
                      libp2p Network ID and are upserted into the peers table. The rest are visible in the feed only
                      until they report an ID.
                    </p>
                  </>
                ) : (
                  <p>
                    Connect to telemetry.polkadot.io for the selected network. Crawl auto-starts telemetry for that
                    chain, or use Start below.
                  </p>
                )}
              </div>
              <DropdownMenuSeparator />
              {telemetryStatus?.running ? (
                <div className="px-1 pb-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full h-8 text-xs justify-center border-border/50 text-muted-foreground hover:text-destructive"
                    onClick={() => stopTelemetry.mutate()}
                    disabled={stopTelemetry.isPending}
                  >
                    <Square className="w-3 h-3 mr-1.5 fill-current" />
                    Stop telemetry
                  </Button>
                </div>
              ) : (
                <div className="px-1 pb-1.5">
                  <Button
                    size="sm"
                    className="w-full h-8 text-xs justify-center"
                    onClick={() => startTelemetry.mutate(activeChain)}
                    disabled={startTelemetry.isPending || !chains?.length}
                  >
                    <Play className="w-3 h-3 mr-1 fill-current" />
                    Start for {activeChainInfo?.name ?? activeChain}
                  </Button>
                </div>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* WS status */}
          <div
            className="flex items-center gap-1.5 text-xs"
            title={wsConnected ? "Live WebSocket connected" : "Disconnected"}
          >
            {wsConnected ? (
              <Wifi className="w-3.5 h-3.5 text-green-500" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-muted-foreground/50" />
            )}
            <span className={`hidden sm:block ${wsConnected ? "text-green-500" : "text-muted-foreground/40"}`}>
              {wsConnected ? "Live" : "Offline"}
            </span>
          </div>
        </div>
      </header>

      {/* Running banner */}
      {isRunning && (
        <div className="bg-primary/5 border-b border-primary/15 px-4 py-1.5">
          <div className="max-w-screen-2xl mx-auto flex items-center gap-2 text-xs text-primary/80">
            <span className="status-dot online pulsing" />
            <span>
              Crawling <strong>{activeChainInfo?.name}</strong> — {activeJob?.peersFound ?? 0} peers found so far
            </span>
          </div>
        </div>
      )}

      {/* Main content */}
      <main className="flex-1 max-w-screen-2xl mx-auto w-full px-4 py-6">
        {children}
      </main>
    </div>
  );
}
