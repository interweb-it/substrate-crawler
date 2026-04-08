// WebSocket connection manager — bidirectional messages with substrate-crawler server

import type { ClientWsMessage } from "@shared/ws-protocol";
import { getWsUrl } from "./apiOrigin";

type WSEventHandler = (evt: Record<string, unknown> & { type: string }) => void;

class WSManager {
  private ws: WebSocket | null = null;
  private handlers = new Set<WSEventHandler>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 1000;
  private url: string;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.url = getWsUrl();
  }

  /** Send a protocol message to the server (no-op if not connected). */
  send(message: ClientWsMessage): boolean {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  /** Ask server for a full state snapshot (stats, telemetry, running jobs). */
  requestSync(): boolean {
    return this.send({ type: "sync" });
  }

  connect() {
    if (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING) return;

    try {
      this.ws = new WebSocket(this.url);

      this.ws.onopen = () => {
        this.reconnectDelay = 1000;
        this.emit({ type: "ws:connected" });
        this.requestSync();
        this.startHeartbeat();
      };

      this.ws.onmessage = (msg) => {
        try {
          const data = JSON.parse(msg.data) as Record<string, unknown> & { type: string };
          if (data.type === "error" && typeof data.message === "string") {
            this.emit({ type: "ws:server-error", message: data.message, serverTime: data.serverTime });
          }
          this.emit(data);
        } catch {
          /* ignore */
        }
      };

      this.ws.onclose = () => {
        this.stopHeartbeat();
        this.emit({ type: "ws:disconnected" });
        this.scheduleReconnect();
      };

      this.ws.onerror = () => {
        this.ws?.close();
      };
    } catch {
      /* ignore */
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      this.send({ type: "ping", id: `c-${Date.now()}` });
    }, 45000);
  }

  private stopHeartbeat() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 30000);
      this.connect();
    }, this.reconnectDelay);
  }

  disconnect() {
    this.stopHeartbeat();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ws?.close();
    this.ws = null;
  }

  private emit(data: Record<string, unknown> & { type: string }) {
    this.handlers.forEach((h) => h(data));
  }

  subscribe(handler: WSEventHandler) {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  isConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }
}

export const wsManager = new WSManager();
