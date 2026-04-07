import { useActiveChain } from "@/components/Layout";
import { NetworkGraph } from "@/components/NetworkGraph";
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

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-2">
        <GitBranch className="w-4 h-4 text-primary" />
        <h1 className="text-sm font-semibold">Network Graph</h1>
        <span className="text-xs text-muted-foreground">— {title}</span>
      </div>

      <p className="text-xs text-muted-foreground">
        Force-simulation graph of peers discovered on <strong>{chainInfo?.name ?? activeChain}</strong>.
        Drag nodes to reposition · scroll to zoom · drag canvas to pan.
        Use depth slider to expand connections.
      </p>

      <NetworkGraph
        rootId={activeChain}
        rootKind="chain"
        title={title}
        className="min-h-[600px]"
      />
    </div>
  );
}
