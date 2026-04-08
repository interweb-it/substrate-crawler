import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { getApiOrigin } from "./apiOrigin";

function looksLikeHtml(body: string): boolean {
  const t = body.trimStart().slice(0, 16).toLowerCase();
  return t.startsWith("<!doctype html") || t.startsWith("<html");
}

async function throwIfResNotOk(res: Response, requestUrl: string) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    if (looksLikeHtml(text)) {
      throw new Error(
        `${res.status}: API returned HTML (not JSON). Run \`yarn dev\` on one port, or set VITE_PORT / VITE_API_BASE so /api hits Express (not the SPA).`,
      );
    }
    throw new Error(`${res.status}: ${text}`);
  }
  // Do not gate successful responses on Content-Type — some proxies omit or alter it; wrong routes are rare once same-origin collapse is applied in getApiOrigin().
}

export async function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
): Promise<Response> {
  const res = await fetch(`${getApiOrigin()}${url}`, {
    method,
    headers: data ? { "Content-Type": "application/json" } : {},
    body: data ? JSON.stringify(data) : undefined,
  });

  await throwIfResNotOk(res, url);
  return res;
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey }) => {
    const path = queryKey.join("/");
    const res = await fetch(`${getApiOrigin()}${path}`);

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res, path);
    return await res.json();
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: Infinity,
      retry: false,
    },
    mutations: {
      retry: false,
    },
  },
});
