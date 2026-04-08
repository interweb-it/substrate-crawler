import { useState, useEffect, useRef, useCallback } from "react";
import { useParams, useLocation } from "wouter";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { wsManager } from "@/lib/ws";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { ArrowLeft, CheckCircle, XCircle, Copy, Zap, Loader2, Network, Trash2, ScrollText, Radar } from "lucide-react";
import type { Peer, DialTest } from "@shared/schema";
import type { PeerAddress, IpInfo } from "@shared/schema";

interface DhtNeighborRow {
  peerId: string;
  lastSeen: string;
  nodeName: string | null;
}

interface AddressObservationRow {
  id: number;
  chainId: string;
  subjectPeerId: string;
  multiaddr: string;
  sourceType: string;
  sourcePeerId: string | null;
  validMultiaddr: boolean;
  crawlJobId: number | null;
  observedAt: string;
}

const DHT_OBSERVATION_SOURCES = new Set(["dht_final_peer", "dht_peer_response"]);

/** Latest observation time per multiaddr (from crawl / identify / DHT / dial log). */
function observationSummaryByMultiaddr(
  observations: AddressObservationRow[],
): Map<string, { lastReportedAt: string; lastDhtAt: string | null; lastSourceType: string }> {
  const map = new Map<string, { lastReportedAt: string; lastDhtAt: string | null; lastSourceType: string }>();
  for (const row of observations) {
    const key = row.multiaddr.trim();
    let e = map.get(key);
    if (!e) {
      map.set(key, {
        lastReportedAt: row.observedAt,
        lastDhtAt: DHT_OBSERVATION_SOURCES.has(row.sourceType) ? row.observedAt : null,
        lastSourceType: row.sourceType,
      });
      continue;
    }
    if (row.observedAt > e.lastReportedAt) {
      e.lastReportedAt = row.observedAt;
      e.lastSourceType = row.sourceType;
    }
    if (DHT_OBSERVATION_SOURCES.has(row.sourceType)) {
      if (!e.lastDhtAt || row.observedAt > e.lastDhtAt) e.lastDhtAt = row.observedAt;
    }
  }
  return map;
}

function shortSourceLabel(sourceType: string): string {
  switch (sourceType) {
    case "dht_final_peer":
      return "DHT";
    case "dht_peer_response":
      return "DHT";
    case "identify":
      return "Identify";
    case "discovery":
      return "Discovery";
    case "manual_dial":
      return "Dial";
    default:
      return sourceType;
  }
}

interface PeerDetailResponse {
  peer: Peer;
  dialHistory: DialTest[];
  dhtNeighbours: {
    reportedCloserTo: DhtNeighborRow[];
    listedUsAsCloser: DhtNeighborRow[];
  };
  addressObservations: AddressObservationRow[];
}

function DhtNeighborList({
  title,
  description,
  rows,
  emptyHint,
}: {
  title: string;
  description: string;
  rows: DhtNeighborRow[];
  emptyHint: string;
}) {
  return (
    <div className="space-y-2">
      <div>
        <p className="text-xs font-medium text-foreground/90">{title}</p>
        <p className="text-xs text-muted-foreground/70 mt-0.5">{description}</p>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground/60 py-2">{emptyHint}</p>
      ) : (
        <ul className="space-y-1.5 max-h-64 overflow-y-auto pr-1">
          {rows.map((row) => (
            <li key={`${row.peerId}-${row.lastSeen}`}>
              <Link
                href={`/peers/${row.peerId}`}
                title={row.peerId}
                className="flex flex-col gap-0.5 p-2 rounded-md border border-border/30 bg-muted/20 hover:bg-muted/40 hover:border-border/50 transition-colors"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-mono text-xs text-primary truncate">{row.peerId}</span>
                </div>
                {row.nodeName && (
                  <span className="text-xs text-muted-foreground truncate">{row.nodeName}</span>
                )}
                <span className="text-xs text-muted-foreground/50">
                  last seen {new Date(row.lastSeen).toLocaleString()}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function isPrivateIp(ip?: string): boolean {
  if (!ip) return false;
  return (
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    ip === "::1" ||
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("::ffff:10.") ||
    ip.startsWith("::ffff:127.") ||
    ip.startsWith("::ffff:192.168.") ||
    // Docker / Kubernetes common subnets
    ip.startsWith("172.16.") ||
    ip.startsWith("172.17.") ||
    ip.startsWith("172.18.") ||
    ip.startsWith("172.19.") ||
    ip.startsWith("172.20.") ||
    ip.startsWith("172.21.") ||
    ip.startsWith("172.22.") ||
    ip.startsWith("172.23.") ||
    ip.startsWith("172.24.") ||
    ip.startsWith("172.25.") ||
    ip.startsWith("172.26.") ||
    ip.startsWith("172.27.") ||
    ip.startsWith("172.28.") ||
    ip.startsWith("172.29.") ||
    ip.startsWith("172.30.") ||
    ip.startsWith("172.31.") ||
    // Test net / APIPA
    ip.startsWith("169.254.") ||
    ip.startsWith("128.0.") // sometimes used internally
  );
}

function isPrivateAddr(addr: PeerAddress): boolean {
  return isPrivateIp(addr.ip) || addr.ip === "::1";
}

function parsePeerAddressesJson(raw: string): PeerAddress[] {
  try {
    return JSON.parse(raw) as PeerAddress[];
  } catch {
    return [];
  }
}

function sortAddressesPublicFirst(addresses: PeerAddress[]): PeerAddress[] {
  return [...addresses].sort((a, b) => {
    const ap = isPrivateAddr(a) ? 1 : 0;
    const bp = isPrivateAddr(b) ? 1 : 0;
    return ap - bp;
  });
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      onClick={() => { navigator.clipboard.writeText(text).catch(() => {}); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
      className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
      title="Copy"
    >
      {copied ? <CheckCircle className="w-3.5 h-3.5 text-green-500" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
}

function DataRow({ label, value, mono = false, copyable = false }: { label: string; value?: string | null | number; mono?: boolean; copyable?: boolean }) {
  if (!value && value !== 0) return null;
  const strVal = String(value);
  return (
    <div className="flex items-start gap-2 py-2 border-b border-border/30 last:border-0">
      <span className="text-xs text-muted-foreground w-36 shrink-0 pt-0.5">{label}</span>
      <div className="flex items-start gap-1 flex-1 min-w-0">
        <span className={`text-xs text-foreground/90 break-all ${mono ? "font-mono" : ""}`}>{strVal}</span>
        {copyable && <CopyButton text={strVal} />}
      </div>
    </div>
  );
}

// ── Address row with private IP dimming ──────────────────────────────────────

function AddressRow({
  addr,
  index,
  isDialling,
  isRemoving,
  dialAllInProgress,
  observation,
  onDial,
  onRemove,
}: {
  addr: PeerAddress;
  index: number;
  isDialling: boolean;
  isRemoving: boolean;
  dialAllInProgress: boolean;
  observation?: { lastReportedAt: string; lastDhtAt: string | null; lastSourceType: string };
  onDial: (ma: string) => void;
  onRemove: (ma: string) => void;
}) {
  const isPrivate = isPrivateAddr(addr);
  const host = addr.hostname || addr.ip || "";
  const transportBadgeClass =
    addr.transport === "wss" ? "text-blue-400" :
    addr.transport === "ws"  ? "text-sky-400" :
    addr.transport === "quic" ? "text-purple-400" :
    "text-muted-foreground/50";

  return (
    <div
      data-testid={`addr-row-${index}`}
      className={`flex items-center gap-2 p-2.5 rounded-lg border transition-colors ${
        isPrivate
          ? "bg-muted/10 border-border/20 opacity-50"
          : "bg-muted/30 border-border/30"
      }`}
    >
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className={`font-mono text-xs break-all ${isPrivate ? "text-muted-foreground/60" : "text-foreground/80"}`}>
            {addr.multiaddr}
          </span>
          {isPrivate && (
            <span className="text-xs text-muted-foreground/40 italic shrink-0">private</span>
          )}
        </div>
        <div className="flex items-center gap-2 mt-0.5 flex-wrap">
          {addr.transport && (
            <span className={`text-xs font-mono uppercase ${transportBadgeClass}`}>{addr.transport}</span>
          )}
          {host && !isPrivate && (
            <span className="text-xs text-muted-foreground/50 font-mono">{host}</span>
          )}
          {addr.port && (
            <span className="text-xs text-muted-foreground/40 font-mono">:{addr.port}</span>
          )}
          {addr.family && (
            <span className="text-xs text-muted-foreground/30">IPv{addr.family}</span>
          )}
          {(addr.connectionErrorCount ?? 0) > 0 && (
            <span
              className="text-xs font-mono text-amber-500/90"
              title={
                addr.lastConnectionErrorAt
                  ? `Last failure: ${addr.lastConnectionErrorAt}`
                  : "Connection failures on this address"
              }
            >
              dial errors: {addr.connectionErrorCount}
            </span>
          )}
        </div>
        <div className="mt-1.5 space-y-0.5 text-[11px] text-muted-foreground/70 leading-snug">
          {observation ? (
            <>
              <p>
                <span className="text-muted-foreground/50">Last reported</span>{" "}
                {new Date(observation.lastReportedAt).toLocaleString()}
                <span className="text-muted-foreground/40"> · {shortSourceLabel(observation.lastSourceType)}</span>
              </p>
              <p>
                <span className="text-muted-foreground/50">Last from DHT</span>{" "}
                {observation.lastDhtAt
                  ? new Date(observation.lastDhtAt).toLocaleString()
                  : "—"}
              </p>
            </>
          ) : (
            <p className="text-muted-foreground/45 italic">No observation log for this multiaddr yet (crawl / dial to record).</p>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        <CopyButton text={addr.multiaddr} />
        {!isPrivate && (
          <Button
            data-testid={`button-dial-${index}`}
            size="sm"
            variant="outline"
            onClick={() => onDial(addr.multiaddr)}
            disabled={isDialling || isRemoving || dialAllInProgress}
            className="h-7 text-xs border-border/50 hover:border-primary/50 hover:text-primary disabled:opacity-40"
          >
            {isDialling ? (
              <><Loader2 className="w-3 h-3 mr-1 animate-spin" />Dialling…</>
            ) : (
              <><Zap className="w-3 h-3 mr-1" />Dial</>
            )}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          title="Remove this address from the peer (stale or wrong)"
          disabled={isDialling || isRemoving || dialAllInProgress}
          onClick={() => onRemove(addr.multiaddr)}
          className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive hover:border-destructive/40 disabled:opacity-40"
        >
          {isRemoving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
        </Button>
      </div>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function PeerDetailPage() {
  const params = useParams<{ peerId: string }>();
  const peerId = params.peerId;
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const [diallingAddr, setDiallingAddr] = useState<string | null>(null);
  const [latestResult, setLatestResult] = useState<{ multiaddr: string; success: boolean; latencyMs?: number; error?: string } | null>(null);
  const [dialAllRunning, setDialAllRunning] = useState(false);
  const [removingErrorAddrs, setRemovingErrorAddrs] = useState(false);
  const [dhtProbePending, setDhtProbePending] = useState(false);

  /** Completes when the matching `dial:result` WS event arrives (for sequential dial-all). */
  const dialAllWaitRef = useRef<{ multiaddr: string; resolveOutcome: (success: boolean) => void } | null>(null);
  const suppressDialToastsRef = useRef(false);

  const { data, isLoading, refetch } = useQuery<PeerDetailResponse>({
    queryKey: ["/api/peers", peerId],
    queryFn: () =>
      apiRequest("GET", `/api/peers/${peerId}`).then(async (r) => {
        const j = await r.json();
        if (!j.dhtNeighbours) {
          j.dhtNeighbours = { reportedCloserTo: [], listedUsAsCloser: [] };
        }
        if (!j.addressObservations) j.addressObservations = [];
        return j;
      }),
    enabled: !!peerId,
  });

  const deletePeerMutation = useMutation({
    mutationFn: () => apiRequest("DELETE", `/api/peers/${peerId}`).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
      queryClient.invalidateQueries({ queryKey: ["/api/chains"] });
      queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
      toast({ title: "Peer deleted" });
      setLocation("/");
    },
    onError: (e: any) => {
      toast({ title: "Delete failed", description: e.message, variant: "destructive" });
    },
  });

  const dhtProbeMutation = useMutation({
    mutationFn: () =>
      apiRequest("POST", "/api/dht-probe", { peerId }).then((r) => r.json()),
    onSuccess: () => {
      setDhtProbePending(true);
      toast({
        title: "DHT crawl started",
        description: "Connecting to bootnodes, then FIND_NODE toward this peer (~15–40s).",
      });
    },
    onError: (e: any) => {
      toast({ title: "Could not start DHT crawl", description: e.message, variant: "destructive" });
    },
  });

  const removeAddrMutation = useMutation({
    mutationFn: (multiaddr: string) =>
      apiRequest("DELETE", `/api/peers/${peerId}/address`, { multiaddr }).then((r) => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
      queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
      toast({ title: "Address removed" });
    },
    onError: (e: any) => {
      toast({ title: "Could not remove address", description: e.message, variant: "destructive" });
    },
  });

  // Receive dial results via WebSocket — update cache immediately
  useEffect(() => {
    const unsub = wsManager.subscribe((evt) => {
      if (evt.type === "dial:result" && evt.peerId === peerId) {
        const ma = typeof evt.multiaddr === "string" ? evt.multiaddr : "";
        const result = evt.result as { success: boolean; latencyMs?: number; error?: string; agentVersion?: string };
        const pending = dialAllWaitRef.current;
        if (pending && pending.multiaddr === ma) {
          pending.resolveOutcome(result.success);
        }
        setLatestResult({ multiaddr: ma, success: result.success, latencyMs: result.latencyMs, error: result.error });
        setDiallingAddr(null);
        queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
        if (!suppressDialToastsRef.current) {
          toast({
            title: result.success ? "Connected" : "Dial failed",
            description: result.success
              ? `${Math.round(result.latencyMs || 0)}ms · ${result.agentVersion || "unknown agent"}`
              : result.error,
            variant: result.success ? "default" : "destructive",
          });
        }
      }
      if (evt.type === "dial:start" && evt.peerId === peerId) {
        setDiallingAddr(typeof evt.multiaddr === "string" ? evt.multiaddr : null);
      }
      if (evt.type === "dht-probe:complete" && evt.peerId === peerId) {
        console.info("[peer-detail] dht-probe:complete", {
          peerId,
          chainId: evt.chainId,
          newFinalPeers: evt.newFinalPeers,
          error: evt.error,
          event: evt,
        });
        setDhtProbePending(false);
        void queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
        void queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
        void queryClient.invalidateQueries({ queryKey: ["/api/stats"] });
        const err = typeof evt.error === "string" ? evt.error : undefined;
        const n = typeof evt.newFinalPeers === "number" ? evt.newFinalPeers : 0;
        if (err) {
          toast({ title: "DHT crawl failed", description: err, variant: "destructive" });
        } else {
          toast({
            title: "DHT crawl complete",
            description: `DHT edges and observations updated; ${n} new peer(s) from FINAL_PEER.`,
          });
        }
      }
    });
    return unsub;
  }, [peerId, toast]);

  const handleDial = (addr: string) => {
    setDiallingAddr(addr);
    setLatestResult(null);
    apiRequest("POST", `/api/peers/${peerId}/dial`, { multiaddr: addr }).catch((e: any) => {
      setDiallingAddr(null);
      toast({ title: "Dial failed", description: e.message, variant: "destructive" });
    });
    setTimeout(() => setDiallingAddr((d: string | null) => d === addr ? null : d), 25000);
  };

  const handleRemoveAddress = (ma: string) => {
    const preview = ma.length > 140 ? `${ma.slice(0, 140)}…` : ma;
    if (
      !window.confirm(
        `Remove this address from the peer?\n\n${preview}\n\nIts observation log rows will be cleared. A later crawl may report it again.`,
      )
    ) {
      return;
    }
    removeAddrMutation.mutate(ma);
  };

  const waitForDialResultWs = useCallback((multiaddr: string, timeoutMs: number): Promise<{ success: boolean }> => {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (dialAllWaitRef.current?.multiaddr === multiaddr) {
          dialAllWaitRef.current = null;
        }
        resolve({ success: false });
      }, timeoutMs);
      dialAllWaitRef.current = {
        multiaddr,
        resolveOutcome: (success: boolean) => {
          clearTimeout(timer);
          dialAllWaitRef.current = null;
          resolve({ success });
        },
      };
    });
  }, []);

  const handleDialAll = useCallback(async () => {
    if (!peerId || !data?.peer) return;
    const sorted = sortAddressesPublicFirst(parsePeerAddressesJson(data.peer.addresses));
    const publicAddrs = sorted.filter((a) => !isPrivateAddr(a));
    if (publicAddrs.length === 0) {
      toast({ title: "No public addresses to dial", variant: "destructive" });
      return;
    }
    if (
      !window.confirm(
        `Dial ${publicAddrs.length} public address(es) one after another?\n\nEach dial can take up to ~25s. Toasts are summarized at the end.`,
      )
    ) {
      return;
    }
    suppressDialToastsRef.current = true;
    setDialAllRunning(true);
    let ok = 0;
    let fail = 0;
    try {
      for (const a of publicAddrs) {
        const ma = a.multiaddr;
        setDiallingAddr(ma);
        setLatestResult(null);
        const waitP = waitForDialResultWs(ma, 28000);
        try {
          await apiRequest("POST", `/api/peers/${peerId}/dial`, { multiaddr: ma });
        } catch {
          if (dialAllWaitRef.current?.multiaddr === ma) {
            dialAllWaitRef.current.resolveOutcome(false);
          }
        }
        const { success } = await waitP;
        if (success) ok++;
        else fail++;
        await new Promise((r) => setTimeout(r, 150));
      }
    } finally {
      suppressDialToastsRef.current = false;
      setDiallingAddr(null);
      setDialAllRunning(false);
      await queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
      toast({
        title: "Dial all finished",
        description: `${publicAddrs.length} tried · ${ok} succeeded · ${fail} failed (see banner / dial history).`,
      });
    }
  }, [peerId, data, toast, waitForDialResultWs]);

  const handleRemoveErrorAddresses = useCallback(async () => {
    if (!peerId || !data?.peer) return;
    const sorted = sortAddressesPublicFirst(parsePeerAddressesJson(data.peer.addresses));
    const targets = sorted.filter((a) => (a.connectionErrorCount ?? 0) > 0);
    if (targets.length === 0) {
      toast({ title: "No addresses with dial errors" });
      return;
    }
    if (
      !window.confirm(
        `Remove ${targets.length} address(es) that have recorded dial errors?\n\nObservation log rows for each will be cleared.`,
      )
    ) {
      return;
    }
    setRemovingErrorAddrs(true);
    let removed = 0;
    try {
      for (const a of targets) {
        try {
          await apiRequest("DELETE", `/api/peers/${peerId}/address`, { multiaddr: a.multiaddr });
          removed++;
        } catch {
          /* continue */
        }
      }
      await queryClient.invalidateQueries({ queryKey: ["/api/peers"], exact: false });
      await queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
      toast({
        title: removed === targets.length ? "Removed error addresses" : "Partially removed",
        description: `${removed} of ${targets.length} address(es) removed.`,
        variant: removed === targets.length ? "default" : "destructive",
      });
    } finally {
      setRemovingErrorAddrs(false);
    }
  }, [peerId, data, toast]);

  if (isLoading) return <PeerDetailSkeleton />;
  if (!data) return (
    <div className="text-center py-16 text-muted-foreground">
      <p>Peer not found</p>
      <Link href="/"><button className="mt-2 text-sm text-primary hover:underline">← Back to peers</button></Link>
    </div>
  );

  const { peer, dialHistory, dhtNeighbours, addressObservations } = data;

  const handleDeletePeer = () => {
    if (!peerId) return;
    if (!window.confirm(`Delete peer ${peerId.slice(0, 16)}… and all related dial tests, DHT edges, and address observation logs?`)) {
      return;
    }
    deletePeerMutation.mutate();
  };
  const addresses = parsePeerAddressesJson(peer.addresses);
  const sortedAddrs = sortAddressesPublicFirst(addresses);
  const protocols: string[] = (() => { try { return JSON.parse(peer.protocols); } catch { return []; } })();
  const ipInfo: IpInfo | null = (() => { try { return peer.ipInfo ? JSON.parse(peer.ipInfo) : null; } catch { return null; } })();

  const publicCount = sortedAddrs.filter(a => !isPrivateAddr(a)).length;
  const privateCount = sortedAddrs.length - publicCount;
  const dialErrorAddrCount = sortedAddrs.filter((a) => (a.connectionErrorCount ?? 0) > 0).length;
  const observationByMa = observationSummaryByMultiaddr(addressObservations);

  const chainClass =
    peer.chainId === "polkadot"
      ? "chain-polkadot"
      : peer.chainId === "kusama"
        ? "chain-kusama"
        : peer.chainId === "paseo" || peer.chainId === "assethub-paseo"
          ? "chain-paseo"
          : "chain-default";

  return (
    <div className="space-y-4 w-full min-w-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <Link href="/">
          <button className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors">
            <ArrowLeft className="w-3.5 h-3.5" />Back to peers
          </button>
        </Link>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-8 text-xs"
            data-testid="button-crawl-dht"
            disabled={
              !peer.chainId ||
              peer.chainId === "unknown" ||
              dhtProbePending ||
              dhtProbeMutation.isPending ||
              deletePeerMutation.isPending
            }
            title="Temporary node joins the chain DHT and runs FIND_NODE toward this peer id (stores edges & observations)."
            onClick={() => dhtProbeMutation.mutate()}
          >
            {dhtProbePending || dhtProbeMutation.isPending ? (
              <Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />
            ) : (
              <Radar className="w-3.5 h-3.5 mr-1.5" />
            )}
            Crawl DHT
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 text-xs border-destructive/30 text-destructive hover:bg-destructive/10"
            onClick={handleDeletePeer}
            disabled={deletePeerMutation.isPending || dhtProbePending}
          >
            <Trash2 className="w-3.5 h-3.5 mr-1.5" />
            Delete peer
          </Button>
        </div>
      </div>

      {/* Header */}
      <Card className="border-border/50 bg-card/60">
        <CardContent className="p-5">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div className="space-y-2 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`inline-flex items-center px-2 py-0.5 rounded border text-xs font-medium ${chainClass}`}>
                  {peer.chainName || peer.chainId}
                </span>
                {peer.isBootNode && (
                  <Badge variant="outline" className="border-yellow-500/30 text-yellow-500 text-xs">Boot Node</Badge>
                )}
                <div className="flex items-center gap-1.5">
                  {peer.isReachable === true ? (
                    <><CheckCircle className="w-3.5 h-3.5 text-green-500" /><span className="text-xs text-green-500">Reachable</span></>
                  ) : peer.isReachable === false ? (
                    <><XCircle className="w-3.5 h-3.5 text-red-400" /><span className="text-xs text-red-400">Unreachable</span></>
                  ) : (
                    <><span className="status-dot unknown" /><span className="text-xs text-muted-foreground">Unknown</span></>
                  )}
                </div>
                {peer.latencyMs != null && (
                  <span className={`text-xs font-mono ${peer.latencyMs < 100 ? "text-green-400" : peer.latencyMs < 500 ? "text-yellow-400" : "text-red-400"}`}>
                    {Math.round(peer.latencyMs)}ms
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                <p className="peer-id text-sm text-foreground/90 break-all">{peer.peerId}</p>
                <CopyButton text={peer.peerId} />
              </div>
              {peer.nodeName && (
                <p className="text-sm font-medium text-foreground/80">{peer.nodeName}</p>
              )}
              {peer.agentVersion && <p className="text-xs text-muted-foreground">{peer.agentVersion}</p>}
            </div>
            {ipInfo && (
              <div className="text-right text-xs text-muted-foreground shrink-0 space-y-0.5">
                {ipInfo.city && <p>{ipInfo.city}{ipInfo.country ? `, ${ipInfo.country}` : ""}</p>}
                {ipInfo.org && <p className="font-mono">{ipInfo.org}</p>}
                {ipInfo.timezone && <p>{ipInfo.timezone}</p>}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Identity */}
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4">
            <CardTitle className="text-sm font-medium">Identity</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <DataRow label="Peer ID" value={peer.peerId} mono copyable />
            <DataRow label="Key Type" value={peer.keyType} />
            <DataRow label="Agent" value={peer.agentVersion} />
            <DataRow label="Protocol Version" value={peer.protocolVersion} />
            <DataRow label="Chain" value={peer.chainName || peer.chainId} />
          </CardContent>
        </Card>

        {/* Timeline */}
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4">
            <CardTitle className="text-sm font-medium">Timeline</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <DataRow label="First Seen" value={peer.firstSeen ? new Date(peer.firstSeen).toLocaleString() : null} />
            <DataRow label="Last Seen" value={peer.lastSeen ? new Date(peer.lastSeen).toLocaleString() : null} />
            <DataRow label="Last Dialled" value={peer.lastDialed ? new Date(peer.lastDialed).toLocaleString() : null} />
            <DataRow label="Latency" value={peer.latencyMs != null ? `${Math.round(peer.latencyMs)}ms` : null} />
          </CardContent>
        </Card>
      </div>

      {/* DHT observations (FIND_NODE closer sets) */}
      <Card className="border-border/50 bg-card/60">
        <CardHeader className="pb-2 pt-4 px-4">
          <div className="flex items-center gap-2">
            <Network className="w-4 h-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">DHT neighbours</CardTitle>
            <span className="text-xs text-muted-foreground/50 font-normal">from crawl FIND_NODE responses</span>
          </div>
        </CardHeader>
        <CardContent className="px-4 pb-4">
          {peer.chainId === "unknown" ? (
            <p className="text-xs text-muted-foreground">
              Chain is not set for this peer yet. After a crawl associates a chain, DHT edges can appear here.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <DhtNeighborList
                title="Reported closer peers"
                description="Peers listed in the closer set when this node responded to a DHT query."
                rows={dhtNeighbours.reportedCloserTo}
                emptyHint="No recorded edges yet — run a crawl on this chain."
              />
              <DhtNeighborList
                title="Peers that listed us as closer"
                description="Other responders whose FIND_NODE results included this node in their closer set."
                rows={dhtNeighbours.listedUsAsCloser}
                emptyHint="No incoming observations yet."
              />
            </div>
          )}
        </CardContent>
      </Card>

      {/* Address multiaddr provenance (append-only log) */}
      <Card className="border-border/50 bg-card/60">
        <CardHeader className="pb-2 pt-4 px-4">
          <div className="flex items-center gap-2">
            <ScrollText className="w-4 h-4 text-muted-foreground" />
            <CardTitle className="text-sm font-medium">Address observation log</CardTitle>
            <span className="text-xs text-muted-foreground/50 font-normal">
              {addressObservations.length} row{addressObservations.length !== 1 ? "s" : ""} (newest first)
            </span>
          </div>
          <p className="text-xs text-muted-foreground/60 font-normal pt-1">
            Who reported each multiaddr for this peer (discovery, identify, DHT, manual dial). Cleared when this peer is deleted or when chain data is refreshed.
          </p>
        </CardHeader>
        <CardContent className="px-4 pb-4">
          {addressObservations.length === 0 ? (
            <p className="text-xs text-muted-foreground">No observations yet — run a crawl or dial an address.</p>
          ) : (
            <div className="overflow-auto max-h-72 rounded-lg border border-border/30">
              <table className="w-full text-[11px]">
                <thead className="sticky top-0 bg-muted/40 border-b border-border/40">
                  <tr className="text-left text-muted-foreground">
                    <th className="p-2 font-medium">Source</th>
                    <th className="p-2 font-medium">Reporter</th>
                    <th className="p-2 font-medium">Valid</th>
                    <th className="p-2 font-medium">Multiaddr</th>
                    <th className="p-2 font-medium">When</th>
                  </tr>
                </thead>
                <tbody>
                  {addressObservations.map((row) => (
                    <tr key={row.id} className="border-b border-border/20 font-mono align-top">
                      <td className="p-2 text-foreground/80 whitespace-nowrap">{row.sourceType}</td>
                      <td className="p-2 text-muted-foreground break-all max-w-[8rem]">
                        {row.sourcePeerId ? `${row.sourcePeerId.slice(0, 10)}…` : "—"}
                      </td>
                      <td className="p-2">{row.validMultiaddr ? "✓" : "✗"}</td>
                      <td className="p-2 break-all text-foreground/70">{row.multiaddr}</td>
                      <td className="p-2 text-muted-foreground/70 whitespace-nowrap">
                        {new Date(row.observedAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* IP Info */}
      {ipInfo && (
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4"><CardTitle className="text-sm font-medium">IP Information</CardTitle></CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
              <DataRow label="IP" value={ipInfo.ip} mono copyable />
              <DataRow label="Hostname" value={ipInfo.hostname} mono />
              <DataRow label="City" value={ipInfo.city} />
              <DataRow label="Region" value={ipInfo.region} />
              <DataRow label="Country" value={ipInfo.country} />
              <DataRow label="Organisation" value={ipInfo.org} />
              <DataRow label="Timezone" value={ipInfo.timezone} />
              <DataRow label="Coordinates" value={ipInfo.loc} mono />
            </div>
          </CardContent>
        </Card>
      )}

      {/* Addresses + Dial */}
      <Card className="border-border/50 bg-card/60">
        <CardHeader className="pb-2 pt-4 px-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <CardTitle className="text-sm font-medium">
              Addresses ({addresses.length})
              {privateCount > 0 && (
                <span className="ml-2 text-xs text-muted-foreground/50 font-normal">
                  {publicCount} public · {privateCount} private
                </span>
              )}
            </CardTitle>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs"
                disabled={
                  dialAllRunning ||
                  removingErrorAddrs ||
                  removeAddrMutation.isPending ||
                  publicCount === 0
                }
                onClick={() => void handleDialAll()}
              >
                {dialAllRunning ? (
                  <><Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />Dialling…</>
                ) : (
                  <><Zap className="w-3.5 h-3.5 mr-1.5" />Dial all (public)</>
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 text-xs border-amber-500/30 text-amber-600 hover:bg-amber-500/10 dark:text-amber-400"
                disabled={
                  dialAllRunning ||
                  removingErrorAddrs ||
                  removeAddrMutation.isPending ||
                  dialErrorAddrCount === 0
                }
                onClick={() => void handleRemoveErrorAddresses()}
                title="Remove every stored address that has a dial error count"
              >
                {removingErrorAddrs ? (
                  <><Loader2 className="w-3.5 h-3.5 mr-1.5 animate-spin" />Removing…</>
                ) : (
                  <><Trash2 className="w-3.5 h-3.5 mr-1.5" />Remove dial-error ({dialErrorAddrCount})</>
                )}
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground/50 font-normal pt-1">
            Last reported / DHT times from the observation log; per-row trash removes a single multiaddr
          </p>
        </CardHeader>
        <CardContent className="px-4 pb-4 space-y-2">
          {sortedAddrs.length === 0 && (
            <p className="text-xs text-muted-foreground">No addresses known</p>
          )}
          {sortedAddrs.map((addr, i) => (
            <AddressRow
              key={addr.multiaddr}
              addr={addr}
              index={i}
              isDialling={diallingAddr === addr.multiaddr}
              isRemoving={removeAddrMutation.isPending && removeAddrMutation.variables === addr.multiaddr}
              dialAllInProgress={dialAllRunning}
              observation={observationByMa.get(addr.multiaddr.trim())}
              onDial={handleDial}
              onRemove={handleRemoveAddress}
            />
          ))}

          {/* Live dial result banner */}
          {latestResult && (
            <div className={`flex items-center gap-2 p-2.5 rounded-lg text-xs mt-1 ${
              latestResult.success
                ? "bg-green-500/10 border border-green-500/20 text-green-400"
                : "bg-red-500/10 border border-red-500/20 text-red-400"
            }`}>
              {latestResult.success
                ? <CheckCircle className="w-4 h-4 shrink-0" />
                : <XCircle className="w-4 h-4 shrink-0" />}
              <div className="min-w-0">
                <span className="font-mono text-xs opacity-60 truncate block">{latestResult.multiaddr}</span>
                <span>
                  {latestResult.success
                    ? `Connected · ${Math.round(latestResult.latencyMs || 0)}ms`
                    : latestResult.error}
                </span>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Dial History */}
      <Card className="border-border/50 bg-card/60">
        <CardHeader className="pb-2 pt-4 px-4">
          <CardTitle className="text-sm font-medium">
            Dial History
            {dialHistory.length > 0 && <span className="ml-2 text-xs text-muted-foreground font-normal">({dialHistory.length} tests)</span>}
          </CardTitle>
        </CardHeader>
        <CardContent className="px-4 pb-4">
          {dialHistory.length === 0 ? (
            <div className="flex flex-col items-center gap-1.5 py-6 text-muted-foreground">
              <Zap className="w-6 h-6 opacity-20" />
              <p className="text-xs">No dial tests yet</p>
              <p className="text-xs opacity-50">Click Dial on any public address above</p>
            </div>
          ) : (
            <div className="space-y-2">
              {dialHistory.map((test) => (
                <div key={test.id} data-testid={`dial-history-${test.id}`}
                  className="flex items-start gap-3 p-2.5 rounded-lg bg-muted/30 border border-border/30">
                  {test.success
                    ? <CheckCircle className="w-4 h-4 text-green-500 shrink-0 mt-0.5" />
                    : <XCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />}
                  <div className="flex-1 min-w-0">
                    <p className="font-mono text-xs text-foreground/70 break-all">{test.multiaddr}</p>
                    {test.agentVersion && <p className="text-xs text-muted-foreground mt-0.5">{test.agentVersion}</p>}
                    {test.error && <p className="text-xs text-red-400 mt-0.5">{test.error}</p>}
                  </div>
                  <div className="text-right shrink-0">
                    {test.latencyMs != null && (
                      <p className={`text-xs font-mono ${test.latencyMs < 100 ? "text-green-400" : test.latencyMs < 500 ? "text-yellow-400" : "text-red-400"}`}>
                        {Math.round(test.latencyMs)}ms
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground/50 mt-0.5">
                      {new Date(test.testedAt).toLocaleTimeString()}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Telemetry data */}
      {(peer.nodeName || peer.validatorAddress || peer.operatingSystem || peer.telemetryPeers != null) && (
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4">
            <div className="flex items-center gap-2">
              <CardTitle className="text-sm font-medium">Telemetry</CardTitle>
              <span className="text-xs text-muted-foreground/50 font-normal">via telemetry.polkadot.io</span>
            </div>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
              <DataRow label="Node Name"      value={peer.nodeName} />
              <DataRow label="Implementation" value={peer.nodeImplementation} />
              <DataRow label="Telemetry ID"   value={peer.telemetryNodeId?.toString()} />
              <DataRow label="Best Block"     value={peer.bestBlock?.toLocaleString()} />
              <DataRow label="Peer Count"     value={peer.telemetryPeers?.toString()} />
              <DataRow label="Tx Count"       value={peer.txCount?.toString()} />
              <DataRow label="OS"             value={peer.operatingSystem} />
              <DataRow label="CPU Arch"       value={peer.cpuArchitecture} />
              <DataRow label="Target Env"     value={peer.targetEnv} />
              <DataRow label="Validator"      value={peer.validatorAddress} mono copyable />
              <DataRow label="Telemetry First" value={peer.telemetryFirstSeen ? new Date(peer.telemetryFirstSeen).toLocaleString() : null} />
              <DataRow label="Telemetry Last"  value={peer.telemetryLastSeen  ? new Date(peer.telemetryLastSeen).toLocaleString()  : null} />
            </div>
            {peer.sysInfo && (() => {
              try {
                const s = JSON.parse(peer.sysInfo);
                return (
                  <div className="mt-3 pt-3 border-t border-border/30">
                    <p className="text-xs text-muted-foreground mb-2">System Info</p>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8">
                      {s.cpu         && <DataRow label="CPU"      value={s.cpu} />}
                      {s.memory      && <DataRow label="Memory"   value={`${Math.round(s.memory / 1024 / 1024 / 1024)} GB`} />}
                      {s.core_count  && <DataRow label="Cores"    value={String(s.core_count)} />}
                      {s.linux_kernel && <DataRow label="Kernel"  value={s.linux_kernel} />}
                      {s.linux_distro && <DataRow label="Distro"  value={s.linux_distro} />}
                    </div>
                  </div>
                );
              } catch { return null; }
            })()}
          </CardContent>
        </Card>
      )}

      {/* Protocols — one row per protocol, full width for readability */}
      {protocols.length > 0 && (
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4">
            <CardTitle className="text-sm font-medium">Protocols ({protocols.length})</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <ul className="space-y-1.5 border border-border/30 rounded-lg bg-muted/20 divide-y divide-border/25 max-h-[min(24rem,50vh)] overflow-y-auto">
              {protocols.map((p, i) => (
                <li
                  key={i}
                  className="font-mono text-xs text-foreground/85 px-3 py-2 break-all leading-relaxed"
                >
                  {p}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function PeerDetailSkeleton() {
  return (
    <div className="space-y-4 w-full min-w-0">
      <Skeleton className="h-4 w-24" />
      <Skeleton className="h-24 w-full rounded-xl" />
      <div className="grid grid-cols-2 gap-4">
        <Skeleton className="h-40 rounded-xl" />
        <Skeleton className="h-40 rounded-xl" />
      </div>
      <Skeleton className="h-32 rounded-xl" />
      <Skeleton className="h-48 rounded-xl" />
    </div>
  );
}
