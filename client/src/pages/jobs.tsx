import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { wsManager } from "@/lib/ws";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { CheckCircle, XCircle, Clock, Play, Loader2, Square, Trash2, RefreshCw, Wifi, WifiOff } from "lucide-react";
import type { CrawlJob } from "@shared/schema";

export default function JobsPage() {
  const { toast } = useToast();
  const [expandedJob, setExpandedJob] = useState<number | null>(null);
  const [liveLogs, setLiveLogs] = useState<Record<number, string[]>>({});
  // Telemetry status read directly from query data — no separate useState
  const { data: telemetryStatus } = useQuery<{ running: boolean; chainId: string | null; nodeCount: number } | null>({
    queryKey: ["/api/telemetry"],
    queryFn: () => apiRequest("GET", "/api/telemetry").then(r => r.json()),
    refetchInterval: 5000,
    initialData: null,
  });

  const { data: jobs, isLoading, refetch } = useQuery<CrawlJob[]>({
    queryKey: ["/api/jobs"],
    queryFn: () => apiRequest("GET", "/api/jobs").then(r => r.json()),
    refetchInterval: 4000,
  });

  // Stop a running job
  const stopJob = useMutation({
    mutationFn: (id: number) => apiRequest("POST", `/api/jobs/${id}/stop`).then(r => r.json()),
    onSuccess: () => { refetch(); toast({ title: "Job stopped" }); },
  });

  // Delete a single job
  const deleteJob = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/jobs/${id}`).then(r => r.json()),
    onSuccess: (_, id) => {
      setLiveLogs(prev => { const n = { ...prev }; delete n[id]; return n; });
      refetch();
    },
    onError: (e: any) => toast({ title: "Delete failed", description: e.message, variant: "destructive" }),
  });

  // Clear all non-running jobs
  const clearAll = useMutation({
    mutationFn: () => apiRequest("DELETE", "/api/jobs").then(r => r.json()),
    onSuccess: (data: any) => {
      setLiveLogs({});
      refetch();
      toast({ title: `Cleared ${data.deleted} job${data.deleted !== 1 ? "s" : ""}` });
    },
  });

  // Telemetry controls
  const startTelemetry = useMutation({
    mutationFn: (chainId: string) => apiRequest("POST", "/api/telemetry/start", { chainId }).then(r => r.json()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] }),
  });

  const stopTelemetry = useMutation({
    mutationFn: () => apiRequest("POST", "/api/telemetry/stop").then(r => r.json()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/telemetry"] }),
  });

  // Live log streaming
  useEffect(() => {
    const unsub = wsManager.subscribe((evt) => {
      if (evt.type === "log" && evt.jobId && evt.message) {
        setLiveLogs(prev => {
          const existing = prev[evt.jobId] || [];
          return { ...prev, [evt.jobId]: [...existing, evt.message].slice(-300) };
        });
      }
      if (["job:complete", "job:stopped", "job:failed", "job:deleted", "jobs:cleared", "peer:discovered"].includes(evt.type)) {
        refetch();
      }
    });
    return unsub;
  }, [refetch]);

  const runningJobs = jobs?.filter(j => j.status === "running") || [];
  const completedJobs = jobs?.filter(j => j.status !== "running") || [];

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Crawl Jobs</h1>
          <p className="text-xs text-muted-foreground mt-0.5">Monitor, cancel, and remove crawl tasks</p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => refetch()}
            className="h-8 text-xs border-border/50"
          >
            <RefreshCw className="w-3 h-3 mr-1.5" />Refresh
          </Button>
          {completedJobs.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => clearAll.mutate()}
              disabled={clearAll.isPending}
              className="h-8 text-xs border-border/50 text-muted-foreground hover:text-destructive hover:border-destructive/50"
            >
              <Trash2 className="w-3 h-3 mr-1.5" />
              Clear {completedJobs.length} finished
            </Button>
          )}
        </div>
      </div>

      {/* Telemetry status card */}
      {telemetryStatus && (
        <Card className="border-border/50 bg-card/60">
          <CardContent className="p-3 flex items-center justify-between gap-4">
            <div className="flex items-center gap-2.5">
              {telemetryStatus.running ? (
                <Wifi className="w-4 h-4 text-green-500" />
              ) : (
                <WifiOff className="w-4 h-4 text-muted-foreground/50" />
              )}
              <div>
                <p className="text-xs font-medium">
                  Telemetry feed —{" "}
                  {telemetryStatus.running ? (
                    <span className="text-green-500">
                      live · {telemetryStatus.chainId} · {telemetryStatus.nodeCount} nodes
                    </span>
                  ) : (
                    <span className="text-muted-foreground">not running</span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground/50">
                  {telemetryStatus.running
                    ? "Continuously correlating node names, validator addresses and peer counts"
                    : "Start a crawl job to auto-start telemetry, or start manually below"}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {!telemetryStatus.running && (
                <>
                  {/* Quick-start for most recently used chain */}
                  {jobs?.[0]?.chainId && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 text-xs"
                      onClick={() => startTelemetry.mutate(jobs![0].chainId)}
                      disabled={startTelemetry.isPending}
                    >
                      <Play className="w-3 h-3 mr-1 fill-current" />
                      Start ({jobs?.[0]?.chainId})
                    </Button>
                  )}
                </>
              )}
              {telemetryStatus.running && (
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs border-border/50 text-muted-foreground hover:text-destructive"
                  onClick={() => stopTelemetry.mutate()}
                  disabled={stopTelemetry.isPending}
                >
                  <Square className="w-3 h-3 mr-1 fill-current" />
                  Stop
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Job list */}
      {isLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map(i => <Skeleton key={i} className="h-16 rounded-xl" />)}
        </div>
      ) : !jobs?.length ? (
        <Card className="border-border/50 bg-card/60">
          <CardContent className="py-16 text-center">
            <Play className="w-8 h-8 mx-auto mb-2 opacity-40 text-primary" />
            <p className="text-sm font-medium">No crawl jobs yet</p>
            <p className="text-xs text-muted-foreground mt-1">Start a crawl from the Peers page</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {jobs.map(job => {
            const isRunning = job.status === "running";
            const isExpanded = expandedJob === job.id;
            const logs: string[] = (() => {
              const live = liveLogs[job.id];
              if (live?.length) return live;
              try { return JSON.parse(job.log || "[]"); } catch { return []; }
            })();

            return (
              <Card
                key={job.id}
                data-testid={`job-card-${job.id}`}
                className="border-border/50 bg-card/60 card-hover"
              >
                <CardContent className="p-3.5">
                  {/* Job header row */}
                  <div
                    className="flex items-center justify-between gap-3 cursor-pointer"
                    onClick={() => setExpandedJob(isExpanded ? null : job.id)}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <StatusIcon status={job.status} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium">{job.chainId}</span>
                          <StatusBadge status={job.status} />
                          <span className="text-xs text-muted-foreground/50">#{job.id}</span>
                        </div>
                        <div className="flex items-center gap-3 mt-0.5 text-xs text-muted-foreground/60 flex-wrap">
                          {job.startedAt && (
                            <span className="flex items-center gap-1">
                              <Clock className="w-3 h-3" />
                              {new Date(job.startedAt).toLocaleString()}
                            </span>
                          )}
                          {(job.peersFound ?? 0) > 0 && (
                            <span>{(job.peersFound ?? 0).toLocaleString()} peers</span>
                          )}
                          {job.completedAt && job.startedAt && (
                            <span>
                              {Math.round((new Date(job.completedAt).getTime() - new Date(job.startedAt).getTime()) / 1000)}s
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Action buttons */}
                    <div className="flex items-center gap-1.5 shrink-0" onClick={e => e.stopPropagation()}>
                      {isRunning && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs border-red-500/30 text-red-400 hover:bg-red-500/10 hover:border-red-500/50"
                          onClick={() => stopJob.mutate(job.id)}
                          disabled={stopJob.isPending}
                          title="Stop crawl"
                        >
                          <Square className="w-3 h-3 mr-1 fill-current" />
                          Stop
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0 text-muted-foreground/40 hover:text-destructive hover:bg-destructive/10"
                        onClick={() => deleteJob.mutate(job.id)}
                        disabled={deleteJob.isPending}
                        title={isRunning ? "Stop and delete" : "Delete job"}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                      <span className="text-muted-foreground/30 text-xs pl-1">{isExpanded ? "▲" : "▼"}</span>
                    </div>
                  </div>

                  {/* Error banner */}
                  {job.error && (
                    <div className="mt-2.5 text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded px-2.5 py-2">
                      {job.error}
                    </div>
                  )}

                  {/* Expanded log */}
                  {isExpanded && (
                    <div className="mt-3.5" onClick={e => e.stopPropagation()}>
                      <p className="text-xs font-medium text-muted-foreground mb-2 flex items-center gap-2">
                        Logs
                        {isRunning && (
                          <span className="flex items-center gap-1 text-primary">
                            <Loader2 className="w-3 h-3 animate-spin" />live
                          </span>
                        )}
                        <span className="ml-auto text-muted-foreground/40">{logs.length} lines</span>
                      </p>
                      <ScrollArea className="h-56 rounded-lg bg-background/50 border border-border/30">
                        <div className="p-3 space-y-0.5">
                          {logs.length === 0 ? (
                            <p className="text-xs text-muted-foreground/40">No logs yet…</p>
                          ) : (
                            logs.map((line, i) => (
                              <p key={i} className="font-mono text-xs text-muted-foreground leading-5">{line}</p>
                            ))
                          )}
                        </div>
                      </ScrollArea>
                    </div>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

function StatusIcon({ status }: { status: string }) {
  if (status === "running")   return <Loader2 className="w-4 h-4 text-primary animate-spin shrink-0" />;
  if (status === "completed") return <CheckCircle className="w-4 h-4 text-green-500 shrink-0" />;
  if (status === "failed")    return <XCircle    className="w-4 h-4 text-red-400 shrink-0" />;
  return <Clock className="w-4 h-4 text-muted-foreground shrink-0" />;
}

function StatusBadge({ status }: { status: string }) {
  const cls =
    status === "running"   ? "bg-primary/10 text-primary border-primary/20" :
    status === "completed" ? "bg-green-500/10 text-green-500 border-green-500/20" :
    status === "failed"    ? "bg-red-500/10 text-red-400 border-red-500/20" :
                             "bg-muted text-muted-foreground border-border";
  return (
    <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-xs font-medium ${cls}`}>
      {status}
    </span>
  );
}
