import { useState, useEffect } from "react";
import { useParams } from "wouter";
import { Link } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { wsManager } from "@/lib/ws";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { ArrowLeft, CheckCircle, XCircle, Copy, Zap, Loader2 } from "lucide-react";
import type { Peer, DialTest } from "@shared/schema";
import type { PeerAddress, IpInfo } from "@shared/schema";

interface PeerDetailResponse { peer: Peer; dialHistory: DialTest[]; }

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
  onDial,
}: {
  addr: PeerAddress;
  index: number;
  isDialling: boolean;
  onDial: (ma: string) => void;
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
            disabled={isDialling}
            className="h-7 text-xs border-border/50 hover:border-primary/50 hover:text-primary disabled:opacity-40"
          >
            {isDialling ? (
              <><Loader2 className="w-3 h-3 mr-1 animate-spin" />Dialling…</>
            ) : (
              <><Zap className="w-3 h-3 mr-1" />Dial</>
            )}
          </Button>
        )}
      </div>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

export default function PeerDetailPage() {
  const params = useParams<{ peerId: string }>();
  const peerId = params.peerId;
  const { toast } = useToast();
  const [diallingAddr, setDiallingAddr] = useState<string | null>(null);
  const [latestResult, setLatestResult] = useState<{ multiaddr: string; success: boolean; latencyMs?: number; error?: string } | null>(null);

  const { data, isLoading, refetch } = useQuery<PeerDetailResponse>({
    queryKey: ["/api/peers", peerId],
    queryFn: () => apiRequest("GET", `/api/peers/${peerId}`).then(r => r.json()),
    enabled: !!peerId,
  });

  // Receive dial results via WebSocket — update cache immediately
  useEffect(() => {
    const unsub = wsManager.subscribe((evt) => {
      if (evt.type === "dial:result" && evt.peerId === peerId) {
        setLatestResult(evt.result);
        setDiallingAddr(null);
        // Invalidate to refresh dial history
        queryClient.invalidateQueries({ queryKey: ["/api/peers", peerId] });
        toast({
          title: evt.result.success ? "Connected" : "Dial failed",
          description: evt.result.success
            ? `${Math.round(evt.result.latencyMs || 0)}ms · ${evt.result.agentVersion || "unknown agent"}`
            : evt.result.error,
          variant: evt.result.success ? "default" : "destructive",
        });
      }
      if (evt.type === "dial:start" && evt.peerId === peerId) {
        setDiallingAddr(evt.multiaddr || null);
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

  if (isLoading) return <PeerDetailSkeleton />;
  if (!data) return (
    <div className="text-center py-16 text-muted-foreground">
      <p>Peer not found</p>
      <Link href="/"><button className="mt-2 text-sm text-primary hover:underline">← Back to peers</button></Link>
    </div>
  );

  const { peer, dialHistory } = data;
  const addresses: PeerAddress[] = (() => { try { return JSON.parse(peer.addresses); } catch { return []; } })();
  const protocols: string[] = (() => { try { return JSON.parse(peer.protocols); } catch { return []; } })();
  const ipInfo: IpInfo | null = (() => { try { return peer.ipInfo ? JSON.parse(peer.ipInfo) : null; } catch { return null; } })();

  // Sort: public first, private dimmed at bottom
  const sortedAddrs = [...addresses].sort((a, b) => {
    const ap = isPrivateAddr(a) ? 1 : 0;
    const bp = isPrivateAddr(b) ? 1 : 0;
    return ap - bp;
  });

  const publicCount = sortedAddrs.filter(a => !isPrivateAddr(a)).length;
  const privateCount = sortedAddrs.length - publicCount;

  const chainClass = peer.chainId === "polkadot" ? "chain-polkadot" : peer.chainId === "kusama" ? "chain-kusama" : peer.chainId === "paseo" ? "chain-paseo" : "chain-default";

  return (
    <div className="space-y-4 max-w-4xl">
      <Link href="/">
        <button className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors">
          <ArrowLeft className="w-3.5 h-3.5" />Back to peers
        </button>
      </Link>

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
          <div className="flex items-center justify-between">
            <CardTitle className="text-sm font-medium">
              Addresses ({addresses.length})
              {privateCount > 0 && (
                <span className="ml-2 text-xs text-muted-foreground/50 font-normal">
                  {publicCount} public · {privateCount} private
                </span>
              )}
            </CardTitle>
            <span className="text-xs text-muted-foreground/50">Private/internal addresses are dimmed</span>
          </div>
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
              onDial={handleDial}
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

      {/* Protocols */}
      {protocols.length > 0 && (
        <Card className="border-border/50 bg-card/60">
          <CardHeader className="pb-2 pt-4 px-4">
            <CardTitle className="text-sm font-medium">Protocols ({protocols.length})</CardTitle>
          </CardHeader>
          <CardContent className="px-4 pb-4">
            <div className="flex flex-wrap gap-1.5">
              {protocols.map((p, i) => (
                <span key={i} className="font-mono text-xs px-2 py-0.5 rounded bg-muted/50 border border-border/30 text-muted-foreground" title={p}>
                  {p.length > 55 ? `${p.slice(0, 53)}…` : p}
                </span>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function PeerDetailSkeleton() {
  return (
    <div className="space-y-4 max-w-4xl">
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
