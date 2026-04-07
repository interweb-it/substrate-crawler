import { Switch, Route, Router } from "wouter";
import { useCustomHashLocation } from "@/lib/hashLocation";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import PeersPage from "@/pages/peers";
import PeerDetailPage from "@/pages/peer-detail";
import JobsPage from "@/pages/jobs";
import GraphPage from "@/pages/graph";
import NotFound from "@/pages/not-found";
import Layout from "@/components/Layout";
import { useEffect } from "react";
import { wsManager } from "@/lib/ws";

function AppInner() {
  useEffect(() => {
    wsManager.connect();
    return () => wsManager.disconnect();
  }, []);

  return (
    <Layout>
      <Switch>
        <Route path="/" component={PeersPage} />
        <Route path="/peers/:peerId" component={PeerDetailPage} />
        <Route path="/jobs" component={JobsPage} />
        <Route path="/graph" component={GraphPage} />
        <Route component={NotFound} />
      </Switch>
    </Layout>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <Router hook={useCustomHashLocation}>
        <AppInner />
      </Router>
      <Toaster />
    </QueryClientProvider>
  );
}
