import { config as loadEnv } from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import express, { type Request, Response, NextFunction } from "express";

loadEnv({
  path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env"),
});
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";

// Prevent unhandled WebSocket/TCP errors from crashing the process.
// The libp2p WebSocket transport emits ECONNRESET / ETIMEDOUT on broken
// connections which propagate as uncaught exceptions if not handled.
process.on("uncaughtException", (err: any) => {
  const msg = err?.message ?? "";
  if (
    msg.includes("ECONNRESET") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("EPIPE") ||
    msg.includes("socket hang up")
  ) {
    // Expected during libp2p crawl — ignore
    return;
  }
  console.error("Uncaught exception:", err);
});

const app = express();
const httpServer = createServer(app);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

/** Full JSON bodies on every /api line — very noisy; enable with VERBOSE_HTTP=1 */
const verboseHttpLog =
  process.env.VERBOSE_HTTP === "1" || process.env.SUBSTRATE_CRAWLER_VERBOSE_HTTP === "1";

function summarizeApiJsonBody(body: unknown): string {
  if (body === null || typeof body !== "object") return "";
  const o = body as Record<string, unknown>;

  if (Array.isArray(o.peers) && typeof o.total === "number") {
    return ` :: {peers:${o.peers.length},total:${o.total}}`;
  }
  if (o.peer && typeof o.peer === "object") {
    const p = o.peer as { peerId?: string };
    const id = p.peerId ? `${String(p.peerId).slice(0, 12)}…` : "?";
    const dh = Array.isArray(o.dialHistory) ? o.dialHistory.length : 0;
    const obs = Array.isArray(o.addressObservations) ? o.addressObservations.length : 0;
    return ` :: {peer:${id},dialHistory:${dh},obs:${obs}}`;
  }
  if (Array.isArray(body) && body.length > 0) {
    const first = body[0] as Record<string, unknown>;
    if (first && typeof first === "object" && "chainId" in first && "name" in first) {
      return ` :: {chains:${body.length}}`;
    }
    if (first && typeof first === "object" && "id" in first && "chainId" in first && "status" in first) {
      return ` :: {jobs:${body.length}}`;
    }
  }
  if (typeof o.totalPeers === "number") {
    return ` :: {totalPeers:${o.totalPeers},activeJobs:${o.activeJobs ?? 0}}`;
  }
  if (typeof o.running === "boolean" && typeof o.nodeCount === "number") {
    return ` :: {telemetryRunning:${o.running},nodes:${o.nodeCount}}`;
  }
  if (o.success === true && Array.isArray(o.nodes)) {
    const edges = Array.isArray(o.edges) ? o.edges.length : 0;
    return ` :: {graphNodes:${o.nodes.length},edges:${edges}}`;
  }
  if (typeof o.ok === "boolean") {
    const extra =
      typeof o.deletedPeers === "number"
        ? `,deletedPeers:${o.deletedPeers}`
        : typeof o.deleted === "number"
          ? `,deleted:${o.deleted}`
          : "";
    return ` :: {ok:${o.ok}${extra}}`;
  }
  if (typeof o.status === "string" && o.peerId) {
    return ` :: {dial:${o.status}}`;
  }

  const raw = JSON.stringify(body);
  if (raw.length <= 120) return ` :: ${raw}`;
  return ` :: ${raw.slice(0, 117)}…`;
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse !== undefined) {
        if (verboseHttpLog) {
          logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
        } else {
          logLine += summarizeApiJsonBody(capturedJsonResponse);
        }
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // PORT from .env (loaded above) or shell; default 5000 for hosted envs that firewall other ports.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      // SO_REUSEPORT is not reliably supported on macOS/Windows; ENOTSUP on listen.
      ...(process.platform === "linux" ? { reusePort: true } : {}),
    },
    () => {
      log(`serving on port ${port}`);
    },
  );
})();
