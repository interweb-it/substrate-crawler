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
    refetchInterval: 8000,
  });

  const { data: jobs, refetch: refetchJobs } = useQuery<CrawlJob[]>({
    queryKey: ["/api/jobs"],
    queryFn: () => apiRequest("GET", "/api/jobs").then((r) => r.json()),
    refetchInterval: 4000,
  });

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

  // WS live feed
  useEffect(() => {
    const unsub = wsManager.subscribe((evt) => {
      if (evt.type === "ws:connected") setWsConnected(true);
      if (evt.type === "ws:disconnected") setWsConnected(false);
      if (evt.type === "peer:discovered" || evt.type === "peer:identified") {
        setLiveMsg(`+${evt.peerId?.slice(0, 10)}…`);
        setTimeout(() => setLiveMsg(null), 2500);
        queryClient.invalidateQueries({ queryKey: ["/api/stats"], exact: false });
        queryClient.invalidateQueries({ queryKey: ["/api/chains"], exact: false });
      }
      if (["job:complete", "job:stopped", "job:failed"].includes(evt.type)) {
        refetchJobs();
        refetchStats();
      }
    });
    return unsub;
  }, [refetchJobs, refetchStats]);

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
    if (id === "paseo") return "bg-[hsl(200,100%,60%)]";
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

          {/* Telemetry indicator */}
          {stats?.telemetryChain && (
            <div className="hidden sm:flex items-center gap-1.5 text-xs text-muted-foreground" title={`Telemetry active for ${stats.telemetryChain}`}>
              <span className="status-dot online" style={{ width: 6, height: 6 }} />
              <span className="text-muted-foreground/60">tel:{stats.telemetryNodes ?? 0}</span>
            </div>
          )}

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
