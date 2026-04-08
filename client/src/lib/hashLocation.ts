/**
 * Custom hash location hook for wouter.
 *
 * Standard wouter `useHashLocation` uses the full hash (e.g. `#/?q=foo`) as
 * the route path, which breaks route matching when we embed query params in
 * the hash. This custom hook strips the `?…` query portion so wouter only
 * sees the path segment (e.g. `/`).
 *
 * Filter params are stored as `#/<path>?<params>` — peers.tsx reads/writes
 * the `?` portion directly via `getHashParams` / `setHashParams`.
 */

import { useState, useEffect, useCallback } from "react";

function getHashPath(): string {
  const hash = window.location.hash.slice(1) || "/";
  const qIdx = hash.indexOf("?");
  return qIdx === -1 ? hash : hash.slice(0, qIdx);
}

function getHashSearch(): string {
  const hash = window.location.hash.slice(1) || "";
  const qIdx = hash.indexOf("?");
  return qIdx === -1 ? "" : hash.slice(qIdx + 1);
}

/** Read a single param from the hash query string. */
export function getHashParam(key: string): string {
  return new URLSearchParams(getHashSearch()).get(key) ?? "";
}

/** Read all persisted filter params from the hash. */
export function readHashFilters(): {
  search: string;
  chain: string;
  sort: string;
  dir: string;
  hasTelemetry: boolean;
} {
  const p = new URLSearchParams(getHashSearch());
  return {
    search: p.get("q") ?? "",
    chain: p.get("chain") ?? "active",
    sort: p.get("sort") ?? "lastSeen",
    dir: p.get("dir") ?? "desc",
    hasTelemetry: p.get("tel") === "1",
  };
}

/** Write filter params into the hash without changing the path. */
export function writeHashFilters(
  search: string,
  chain: string,
  sort: string,
  dir: string,
  hasTelemetry: boolean,
): void {
  const path = getHashPath();
  const p = new URLSearchParams();
  if (search) p.set("q", search);
  if (chain && chain !== "active") p.set("chain", chain);
  if (sort && sort !== "lastSeen") p.set("sort", sort);
  if (dir && dir !== "desc") p.set("dir", dir);
  if (hasTelemetry) p.set("tel", "1");
  const qs = p.toString();
  const newHash = qs ? `#${path}?${qs}` : `#${path}`;
  // Replace without pushing history entry
  history.replaceState(null, "", newHash);
}

/** Custom wouter location hook — strips `?…` from hash before routing. */
export function useCustomHashLocation(): [string, (to: string) => void] {
  const [path, setPath] = useState(getHashPath);

  useEffect(() => {
    function onHashChange() {
      setPath(getHashPath());
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const navigate = useCallback((to: string) => {
    const p = new URLSearchParams(getHashSearch());
    const qs = p.toString();
    window.location.hash = qs ? `${to}?${qs}` : to;
  }, []);

  return [path, navigate];
}
