/**
 * Base URL for API + WebSocket (no trailing slash).
 *
 * Resolution order:
 * 1. `VITE_API_BASE` — full origin, e.g. `http://127.0.0.1:5050` (set in `.env`)
 * 2. `VITE_PORT` — same hostname as the page, chosen port (match server `PORT`)
 * 3. `""` — same origin as the browser (`fetch("/api/...")` / `ws(s)://current-host/ws`)
 *
 * When the computed URL matches `window.location.origin`, we return `""` and use **relative**
 * `/api/...` paths so the request always stays on the app you’re viewing (avoids subtle host/port
 * mismatches and ensures Express API routes run instead of the SPA shell).
 */

function collapseIfSamePageOrigin(candidate: string): string {
  if (!candidate || typeof window === "undefined") return candidate;
  try {
    if (new URL(candidate).origin === window.location.origin) {
      return "";
    }
  } catch {
    /* ignore */
  }
  return candidate;
}

export function getApiOrigin(): string {
  const explicit = (import.meta.env.VITE_API_BASE as string | undefined)?.trim();
  if (explicit) {
    return collapseIfSamePageOrigin(explicit.replace(/\/$/, ""));
  }

  const port = (import.meta.env.VITE_PORT as string | undefined)?.trim();
  if (port && typeof window !== "undefined") {
    const { protocol, hostname } = window.location;
    const candidate = `${protocol}//${hostname}:${port}`;
    return collapseIfSamePageOrigin(candidate);
  }

  return "";
}

/** WebSocket URL for the crawler server (`/ws`). */
export function getWsUrl(): string {
  const origin = getApiOrigin();
  if (origin) {
    const wsProto = origin.startsWith("https") ? "wss:" : "ws:";
    const hostPath = origin.replace(/^https?:\/\//, "");
    return `${wsProto}//${hostPath}/ws`;
  }
  const proto = typeof window !== "undefined" && window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = typeof window !== "undefined" ? window.location.host : "localhost";
  return `${proto}//${host}/ws`;
}
