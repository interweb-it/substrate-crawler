import { useActiveChain } from "@/components/Layout";
import { NetworkGraph } from "@/components/NetworkGraph";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { GitBranch } from "lucide-react";

interface Chain { id: string; name: string; peerCount: number; }

export default function GraphPage() {
  const [activeChain] = useActiveChain();

  const { data: chains } = useQuery<Chain[]>({
    queryKey: ["/api/chains"],
    queryFn: () => apiRequest("GET", "/api/chains").then(r => r.json()),
  });

  const chainInfo = chains?.find(c => c.id === activeChain);
  const title = chainInfo ? `${chainInfo.name} network · ${chainInfo.peerCount} peers` : activeChain;

  const graphHelpText = [
    `Peers on ${chainInfo?.name ?? activeChain} (current network only).`,
    "Green dht_peer edges are FIND_NODE “closer” links from crawls; peer_similar links connect peers with the same client version, country, or boot-node flag.",
    "The graph is a bounded sample (thousands of nodes would overwhelm the layout): up to ~4k “core” peers plus DHT-linked neighbours, from the most recent 15k peer rows. The subtitle total is everyone on chain.",
    "Run a crawl to populate DHT edges. Drag · zoom · pan.",
  ].join(" ");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <GitBranch className="w-4 h-4 text-primary shrink-0" />
        <TooltipProvider delayDuration={200}>
          <Tooltip>
            <TooltipTrigger asChild>
              <h1 className="text-sm font-semibold cursor-help border-b border-dotted border-muted-foreground/40 hover:border-muted-foreground/70">
                Network Graph
              </h1>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="start" className="max-w-md text-xs leading-relaxed">
              {graphHelpText}
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
        <span className="text-xs text-muted-foreground">— {title}</span>
      </div>

      <NetworkGraph
        rootId={activeChain}
        rootKind="chain"
        title={title}
        className="min-h-[420px]"
      />
    </div>
  );
}
