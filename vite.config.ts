import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";

const root = path.resolve(import.meta.dirname);
const env = loadEnv("development", root, "");
const apiPort = env.PORT || env.VITE_PORT || "5000";
const apiTarget = `http://127.0.0.1:${apiPort}`;

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  root: path.resolve(import.meta.dirname, "client"),
  base: "./",
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
    /**
     * If you run `vite` alone, proxy `/api` and `/ws` to the API (port from `.env`: `PORT` / `VITE_PORT`).
     * With `yarn dev`, Express serves everything on one port — proxy is unused.
     */
    proxy: {
      "/api": { target: apiTarget, changeOrigin: true },
      "/ws": { target: `ws://127.0.0.1:${apiPort}`, ws: true },
    },
  },
});
