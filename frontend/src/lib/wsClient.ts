import type {
  Exchange,
  MarketSnapshot,
  WSClientMessage,
  WSEnvelope,
  WSEventType,
} from "../types/contracts";
import { api } from "./api";
import { resolveWsUrl, shouldUseLocalEngine } from "./serverConfig";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "polling" | "disconnected";

export interface WSClientCallbacks {
  onEvent: (envelope: WSEnvelope) => void;
  onSnapshotFallback: (snapshot: MarketSnapshot) => void;
  onStateChange: (state: ConnectionState) => void;
  onError?: (message: string) => void;
}

const BACKOFF_STEPS_MS = [1000, 2000, 4000, 8000, 15000] as const;
const MAX_FAILURES_BEFORE_POLL = 3;
const POLL_INTERVAL_MS = 3000;
const WS_UPGRADE_RETRY_MS = 30000;
const PING_INTERVAL_MS = 15000;

const VALID_EVENT_TYPES = new Set<WSEventType>([
  "tick_batch",
  "candle_update",
  "breadth",
  "signals",
  "alert_triggered",
  "paper_update",
  "status",
  "heartbeat",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: string): WSEnvelope | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    const type = parsed.type;
    if (typeof type !== "string" || !VALID_EVENT_TYPES.has(type as WSEventType)) {
      return null;
    }
    const ts = typeof parsed.ts === "number" ? parsed.ts : Date.now();
    const seq = typeof parsed.seq === "number" ? parsed.seq : 0;
    const isLive = typeof parsed.is_live === "boolean" ? parsed.is_live : false;
    const source =
      parsed.source === "NSE_LIVE" ||
      parsed.source === "BSE_LIVE" ||
      parsed.source === "YAHOO_FALLBACK" ||
      parsed.source === "HISTORICAL_REPLAY" ||
      parsed.source === "SIMULATION"
        ? parsed.source
        : "SIMULATION";
    const payload = isRecord(parsed.payload) ? parsed.payload : {};
    return {
      type: type as WSEventType,
      ts,
      source,
      seq,
      is_live: isLive,
      payload,
    };
  } catch {
    return null;
  }
}

function buildWsUrl(): string {
  return resolveWsUrl("/ws/stream");
}

/**
 * Managed WebSocket client for `/ws/stream`:
 * - Exponential backoff + jitter (1s -> 2s -> 4s -> 8s -> 15s max)
 * - After 3 consecutive WS failures, seamlessly falls back to 3s REST snapshot polling
 *   and retries WS upgrade every 30s.
 */
export class MarketWSClient {
  private ws: WebSocket | null = null;
  private callbacks: WSClientCallbacks;
  private destroyed = false;
  private consecutiveFailures = 0;
  private pollingActive = false;
  private reconnectTimer: number | null = null;
  private pollTimer: number | null = null;
  private upgradeTimer: number | null = null;
  private pingTimer: number | null = null;
  private lastSubscription: { symbol: string; exchange: Exchange; timeframe: string } | null = null;
  private state: ConnectionState = "disconnected";

  constructor(callbacks: WSClientCallbacks) {
    this.callbacks = callbacks;
  }

  start(): void {
    if (this.destroyed) return;
    if (shouldUseLocalEngine()) {
      this.setState("polling");
      if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
      this.pollTimer = window.setInterval(() => {
        if (this.destroyed) return;
        api
          .getSnapshot()
          .then((snap) => {
            if (!this.destroyed) this.callbacks.onSnapshotFallback(snap);
          })
          .catch(() => {
            // Keep last snapshot displayed on transient mobile network blip.
          });
      }, 8000);
      return;
    }
    this.connect();
  }

  destroy(): void {
    this.destroyed = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onerror = null;
      this.ws.onclose = null;
      try {
        this.ws.close(1000, "client_unmount");
      } catch {
        // ignore close errors on unmount
      }
      this.ws = null;
    }
    this.setState("disconnected");
  }

  subscribe(symbol: string, exchange: Exchange, timeframe: string): void {
    this.lastSubscription = { symbol, exchange, timeframe };
    this.send({ action: "subscribe", symbol, exchange, timeframe });
  }

  sendPing(): void {
    this.send({ action: "ping" });
  }

  getConnectionState(): ConnectionState {
    return this.state;
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.callbacks.onStateChange(next);
  }

  private send(msg: WSClientMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(msg));
      } catch {
        // handled by close/error lifecycle
      }
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.upgradeTimer !== null) {
      window.clearTimeout(this.upgradeTimer);
      this.upgradeTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private stopPolling(): void {
    this.pollingActive = false;
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.upgradeTimer !== null) {
      window.clearTimeout(this.upgradeTimer);
      this.upgradeTimer = null;
    }
  }

  private startPollingFallback(): void {
    if (this.destroyed || this.pollingActive) return;
    this.pollingActive = true;
    this.setState("polling");

    const runPoll = (): void => {
      if (this.destroyed || !this.pollingActive) return;
      api
        .getSnapshot()
        .then((snapshot) => {
          if (!this.destroyed && this.pollingActive) {
            this.callbacks.onSnapshotFallback(snapshot);
          }
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : "Snapshot polling failed";
          this.callbacks.onError?.(msg);
        });
    };

    runPoll();
    this.pollTimer = window.setInterval(runPoll, POLL_INTERVAL_MS);
    this.scheduleUpgradeRetry();
  }

  private scheduleUpgradeRetry(): void {
    if (this.destroyed) return;
    if (this.upgradeTimer !== null) {
      window.clearTimeout(this.upgradeTimer);
    }
    this.upgradeTimer = window.setTimeout(() => {
      this.upgradeTimer = null;
      if (!this.destroyed && this.pollingActive) {
        this.connect(true);
      }
    }, WS_UPGRADE_RETRY_MS);
  }

  private startPingLoop(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendPing();
      }
    }, PING_INTERVAL_MS);
  }

  private connect(isUpgradeAttempt = false): void {
    if (this.destroyed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    if (!isUpgradeAttempt) {
      this.setState(this.consecutiveFailures === 0 ? "connecting" : "reconnecting");
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildWsUrl());
    } catch {
      this.handleFailure(isUpgradeAttempt);
      return;
    }

    this.ws = socket;
    let opened = false;

    socket.onopen = (): void => {
      if (this.destroyed) {
        socket.close(1000, "destroyed");
        return;
      }
      opened = true;
      this.consecutiveFailures = 0;
      this.stopPolling();
      this.setState("connected");
      this.startPingLoop();
      if (this.lastSubscription) {
        this.send({
          action: "subscribe",
          symbol: this.lastSubscription.symbol,
          exchange: this.lastSubscription.exchange,
          timeframe: this.lastSubscription.timeframe,
        });
      }
    };

    socket.onmessage = (event: MessageEvent<unknown>): void => {
      if (this.destroyed || typeof event.data !== "string") return;
      const envelope = parseEnvelope(event.data);
      if (envelope) {
        this.callbacks.onEvent(envelope);
      }
    };

    socket.onerror = (): void => {
      // onclose will always follow; avoid double counting
    };

    socket.onclose = (): void => {
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.ws === socket) {
        this.ws = null;
      }
      if (this.destroyed) return;

      if (opened) {
        this.consecutiveFailures = 1;
        this.scheduleReconnect();
      } else {
        this.handleFailure(isUpgradeAttempt);
      }
    };
  }

  private handleFailure(isUpgradeAttempt: boolean): void {
    this.consecutiveFailures += 1;
    if (isUpgradeAttempt || this.consecutiveFailures >= MAX_FAILURES_BEFORE_POLL) {
      if (!this.pollingActive) {
        this.startPollingFallback();
      } else {
        this.scheduleUpgradeRetry();
      }
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
    }
    const idx = Math.min(Math.max(this.consecutiveFailures - 1, 0), BACKOFF_STEPS_MS.length - 1);
    const baseDelay = BACKOFF_STEPS_MS[idx] ?? 15000;
    const jitter = Math.floor(Math.random() * 400);
    this.setState("reconnecting");
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(false);
    }, baseDelay + jitter);
  }
}
