import { type Express, type Request } from "express";
import { createServer as createViteServer, createLogger } from "vite";
import { type Server } from "http";
import viteConfig from "../vite.config";
import fs from "fs";
import path from "path";
import { nanoid } from "nanoid";

const viteLogger = createLogger();

export async function setupVite(server: Server, app: Express) {
  const port = parseInt(process.env.PORT || "5000", 10);
  const serverOptions = {
    middlewareMode: true,
    hmr: {
      server,
      path: "/vite-hmr",
      // Browser loads the app on this port (Express); avoid falling back to Vite’s default 5173
      clientPort: port,
    },
    allowedHosts: true as const,
  };

  const vite = await createViteServer({
    ...viteConfig,
    configFile: false,
    customLogger: {
      ...viteLogger,
      error: (msg, options) => {
        viteLogger.error(msg, options);
        process.exit(1);
      },
    },
    server: serverOptions,
    appType: "custom",
  });

  /** Stable pathname for routing checks (req.path is wrong inside some `app.use("/{*path}")` handlers in Express 5). */
  function pathnameOnly(req: Request): string {
    try {
      return new URL(req.originalUrl || "/", "http://localhost").pathname;
    } catch {
      return req.path ?? "";
    }
  }

  app.use((req, res, next) => {
    const p = pathnameOnly(req);
    if (p === "/api" || p.startsWith("/api/")) {
      return next();
    }
    return vite.middlewares(req, res, next);
  });

  app.use("/{*path}", async (req, res, next) => {
    const p = pathnameOnly(req);
    if (p === "/api" || p.startsWith("/api/")) {
      return res.status(404).json({ error: "Not found", path: req.originalUrl });
    }
    const url = req.originalUrl;

    try {
      const clientTemplate = path.resolve(
        import.meta.dirname,
        "..",
        "client",
        "index.html",
      );

      // always reload the index.html file from disk incase it changes
      let template = await fs.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid()}"`,
      );
      const page = await vite.transformIndexHtml(url, template);
      res.status(200).set({ "Content-Type": "text/html" }).end(page);
    } catch (e) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}
