// WebSocket connection manager for real-time crawler events

type WSEventHandler = (evt: any) => void;

class WSManager {
  private ws: WebSocket | null = null;
  private handlers: Set<WSEventHandler> = new Set();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 1000;
  private url: string;

  constructor() {
    // When running via the Perplexity proxy (deployed), the WS path
    // must be rewritten through the same port-proxy as the API.
    // __PORT_5000__ is substituted at deploy time with the proxy base URL.
    const proxyBase = "__PORT_5000__";
    if (!proxyBase.startsWith("__")) {
      // Deployed: convert the HTTP proxy URL to a WSS URL
      // e.g. https://sites.pplx.app/proxy/port/5000 -> wss://sites.pplx.app/proxy/port/5000/ws
      this.url = proxyBase.replace(/^https?:\/\//, (m) =>
        m.startsWith("https") ? "wss://" : "ws://"
      ) + "/ws";
    } else {
      // Local dev: connect directly
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      this.url = `${proto}//${window.location.host}/ws`;
    }
  }

  connect() {
    if (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING) return;

    try {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => {
        this.reconnectDelay = 1000;
        this.emit({ type: "ws:connected" });
      };

      this.ws.onmessage = (msg) => {
        try {
          const data = JSON.parse(msg.data);
          this.emit(data);
        } catch {}
      };

      this.ws.onclose = () => {
        this.emit({ type: "ws:disconnected" });
        this.scheduleReconnect();
      };

      this.ws.onerror = () => {
        this.ws?.close();
      };
    } catch {}
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 30000);
      this.connect();
    }, this.reconnectDelay);
  }

  disconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
    this.ws = null;
  }

  private emit(data: any) {
    this.handlers.forEach((h) => h(data));
  }

  subscribe(handler: WSEventHandler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

export const wsManager = new WSManager();
