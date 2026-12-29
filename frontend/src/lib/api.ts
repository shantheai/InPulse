import type {
  AlertRule,
  AppSettings,
  CandleResponse,
  ChargeCalcRequest,
  ChargeCalcResponse,
  Exchange,
  FeedMode,
  InstrumentInfo,
  MarketSnapshot,
  PaperOrderRequest,
  PaperPosition,
  PaperSummary,
  Quote,
  QuoteDetail,
  ReplayControlRequest,
  ScannerRow,
  SignalRecord,
  SignalStats,
  SpreadRow,
  SystemStatus,
  TriggeredAlert,
  UniverseAddRequest,
  Watchlist,
} from "../types/contracts";
import { localEngine } from "./localEngine";
import { resolveApiUrl, shouldUseLocalEngine } from "./serverConfig";

export const PAPER_EXPORT_CSV_URL = "/api/paper/export.csv";

export function getPaperExportCsvUrl(): string {
  if (shouldUseLocalEngine()) return localEngine.getPaperCsvUrl();
  return resolveApiUrl(PAPER_EXPORT_CSV_URL);
}

export class ApiError extends Error {
  readonly status: number;
  readonly path: string;

  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.path = path;
  }
}

export interface HealthResponse {
  status: string;
  uptime_sec: number;
  db_ok: boolean;
  ws_clients: number;
  market_session?: string;
  data_source?: string;
}

export interface SignalsResponse {
  signals: SignalRecord[];
  stats: SignalStats;
}

export interface ScannerResponse {
  rows: ScannerRow[];
  exchange?: Exchange;
  total?: number;
}

export interface QuotesResponse {
  quotes: Quote[];
  spreads?: SpreadRow[];
}

export interface SpreadsResponse {
  spreads: SpreadRow[];
}

function extractErrorDetail(raw: unknown, fallback: string): string {
  if (typeof raw === "string" && raw.trim().length > 0) return raw;
  if (typeof raw === "object" && raw !== null) {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.detail === "string") return rec.detail;
    if (typeof rec.message === "string") return rec.message;
    if (Array.isArray(rec.detail) && rec.detail.length > 0) {
      const first = rec.detail[0];
      if (typeof first === "object" && first !== null && "msg" in first) {
        const msg = (first as Record<string, unknown>).msg;
        if (typeof msg === "string") return msg;
      }
    }
  }
  return fallback;
}

async function request<T>(
  path: string,
  options?: RequestInit,
  timeoutMs = 15000,
): Promise<T> {
  const externalSignal = options?.signal;
  if (externalSignal?.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }

  const controller = new AbortController();
  let didTimeout = false;
  const onExternalAbort = (): void => controller.abort();
  if (externalSignal) {
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = window.setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  try {
    const headers = new Headers(options?.headers);
    if (options?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(resolveApiUrl(path), {
      ...options,
      headers,
      signal: controller.signal,
    });

    if (!res.ok) {
      let errPayload: unknown = null;
      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        try {
          errPayload = (await res.json()) as unknown;
        } catch {
          errPayload = null;
        }
      } else {
        try {
          errPayload = await res.text();
        } catch {
          errPayload = null;
        }
      }
      throw new ApiError(
        extractErrorDetail(errPayload, `HTTP ${res.status} on ${path}`),
        res.status,
        path,
      );
    }

    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    const isAbortError =
      (err instanceof DOMException && err.name === "AbortError") ||
      (err instanceof Error && err.name === "AbortError");
    if (isAbortError) {
      if (didTimeout && !externalSignal?.aborted) {
        throw new ApiError(`Request timed out (${path})`, 408, path);
      }
      throw err;
    }
    if (externalSignal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }
    const message = err instanceof Error ? err.message : "Network request failed";
    throw new ApiError(message, 0, path);
  } finally {
    window.clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str.length > 0 ? `?${str}` : "";
}

function unwrapArray<T>(data: T[] | Record<string, unknown>, key: string): T[] {
  if (Array.isArray(data)) return data;
  const val = data[key];
  return Array.isArray(val) ? (val as T[]) : [];
}

export const api = {
  // Health & Bootstrap
  async getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    if (shouldUseLocalEngine()) {
      const s = localEngine.getSystemStatus();
      return {
        status: "ok",
        uptime_sec: s.uptime_sec,
        db_ok: true,
        ws_clients: 1,
        market_session: s.market_clock.market_state,
        data_source: s.active_source,
      };
    }
    return request<HealthResponse>("/api/health", { signal });
  },

  async getSnapshot(signal?: AbortSignal): Promise<MarketSnapshot> {
    if (shouldUseLocalEngine()) return localEngine.getSnapshot();
    return request<MarketSnapshot>("/api/snapshot", { signal });
  },

  // Market Endpoints
  async getQuotes(exchange: Exchange = "NSE", symbols?: string[], signal?: AbortSignal): Promise<QuotesResponse> {
    if (shouldUseLocalEngine()) return localEngine.getQuotes(exchange, symbols);
    const data = await request<Quote[] | QuotesResponse>(
      `/api/quotes${qs({ exchange, symbols: symbols && symbols.length > 0 ? symbols.join(",") : undefined })}`,
      { signal },
    );
    if (Array.isArray(data)) return { quotes: data };
    return {
      quotes: Array.isArray(data.quotes) ? data.quotes : [],
      spreads: Array.isArray(data.spreads) ? data.spreads : undefined,
    };
  },

  async getQuoteDetail(symbol: string, exchange: Exchange = "NSE", signal?: AbortSignal): Promise<QuoteDetail> {
    if (shouldUseLocalEngine()) return localEngine.getQuoteDetail(symbol, exchange);
    return request<QuoteDetail>(`/api/quote-detail${qs({ symbol, exchange })}`, { signal });
  },

  async getCandles(
    symbol: string,
    exchange: Exchange = "NSE",
    tf = "5m",
    limit = 300,
    signal?: AbortSignal,
  ): Promise<CandleResponse> {
    if (shouldUseLocalEngine()) return localEngine.getCandles(symbol, exchange, tf, limit);
    return request<CandleResponse>(`/api/candles${qs({ symbol, exchange, tf, limit })}`, { signal });
  },

  async getScanner(
    params: { exchange?: Exchange; filter?: string; sort?: string; dir?: "asc" | "desc" } = {},
    signal?: AbortSignal,
  ): Promise<ScannerRow[]> {
    if (shouldUseLocalEngine()) return localEngine.getScanner(params);
    const data = await request<ScannerRow[] | ScannerResponse>(
      `/api/scanner${qs({
        exchange: params.exchange ?? "NSE",
        filter: params.filter ?? "ALL",
        sort: params.sort ?? "bias_score",
        dir: params.dir ?? "desc",
      })}`,
      { signal },
    );
    return unwrapArray<ScannerRow>(data as ScannerRow[] | Record<string, unknown>, "rows");
  },

  async getSignals(status = "ALL", limit = 50, signal?: AbortSignal): Promise<SignalsResponse> {
    if (shouldUseLocalEngine()) return localEngine.getSignals(status, limit);
    const data = await request<SignalRecord[] | SignalsResponse>(
      `/api/signals${qs({ status, limit })}`,
      { signal },
    );
    if (Array.isArray(data)) {
      const total = data.length;
      const active = data.filter((s) => s.status === "ACTIVE").length;
      const targetHit = data.filter((s) => s.status === "TARGET_HIT").length;
      const stoppedOut = data.filter((s) => s.status === "STOPPED_OUT").length;
      const expired = data.filter((s) => s.status === "EXPIRED").length;
      const resolved = targetHit + stoppedOut;
      return {
        signals: data,
        stats: {
          total,
          active,
          target_hit: targetHit,
          stopped_out: stoppedOut,
          expired,
          win_rate_pct: resolved > 0 ? (targetHit / resolved) * 100 : null,
        },
      };
    }
    return data;
  },

  async getSpreads(signal?: AbortSignal): Promise<SpreadRow[]> {
    if (shouldUseLocalEngine()) return localEngine.getSpreads();
    const data = await request<SpreadRow[] | SpreadsResponse>("/api/spreads", { signal });
    return unwrapArray<SpreadRow>(data as SpreadRow[] | Record<string, unknown>, "spreads");
  },

  // Watchlists
  async getWatchlists(signal?: AbortSignal): Promise<Watchlist[]> {
    if (shouldUseLocalEngine()) return localEngine.getWatchlists();
    const data = await request<Watchlist[] | Record<string, unknown>>("/api/watchlists", { signal });
    return unwrapArray<Watchlist>(data, "watchlists");
  },

  async createWatchlist(name: string): Promise<Watchlist> {
    if (shouldUseLocalEngine()) return localEngine.createWatchlist(name);
    return request<Watchlist>("/api/watchlists", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  },

  async deleteWatchlist(id: number): Promise<void> {
    if (shouldUseLocalEngine()) {
      localEngine.deleteWatchlist(id);
      return;
    }
    return request<void>(`/api/watchlists/${id}`, { method: "DELETE" });
  },

  async addWatchlistItem(watchlistId: number, symbol: string, exchange: Exchange = "NSE"): Promise<Watchlist> {
    if (shouldUseLocalEngine()) return localEngine.addWatchlistItem(watchlistId, symbol, exchange);
    return request<Watchlist>(`/api/watchlists/${watchlistId}/items`, {
      method: "POST",
      body: JSON.stringify({ symbol, exchange }),
    });
  },

  async removeWatchlistItem(watchlistId: number, symbol: string, exchange?: Exchange): Promise<void> {
    if (shouldUseLocalEngine()) {
      localEngine.removeWatchlistItem(watchlistId, symbol, exchange);
      return;
    }
    return request<void>(
      `/api/watchlists/${watchlistId}/items/${encodeURIComponent(symbol)}${qs({ exchange })}`,
      { method: "DELETE" },
    );
  },

  // Alerts
  async getAlertRules(signal?: AbortSignal): Promise<AlertRule[]> {
    if (shouldUseLocalEngine()) return localEngine.getAlertRules();
    const data = await request<AlertRule[] | Record<string, unknown>>("/api/alerts/rules", { signal });
    return unwrapArray<AlertRule>(data, "rules");
  },

  async createAlertRule(rule: Omit<AlertRule, "id" | "last_triggered_at_ms" | "created_at_ms">): Promise<AlertRule> {
    if (shouldUseLocalEngine()) return localEngine.createAlertRule(rule);
    return request<AlertRule>("/api/alerts/rules", {
      method: "POST",
      body: JSON.stringify(rule),
    });
  },

  async updateAlertRule(
    id: number,
    patch: Partial<Pick<AlertRule, "enabled" | "threshold" | "operator" | "metric" | "cooldown_sec" | "notes">>,
  ): Promise<AlertRule> {
    if (shouldUseLocalEngine()) return localEngine.updateAlertRule(id, patch);
    return request<AlertRule>(`/api/alerts/rules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  async deleteAlertRule(id: number): Promise<void> {
    if (shouldUseLocalEngine()) {
      localEngine.deleteAlertRule(id);
      return;
    }
    return request<void>(`/api/alerts/rules/${id}`, { method: "DELETE" });
  },

  async getAlertLog(limit = 50, signal?: AbortSignal): Promise<TriggeredAlert[]> {
    if (shouldUseLocalEngine()) return localEngine.getAlertLog(limit);
    const data = await request<TriggeredAlert[] | Record<string, unknown>>(
      `/api/alerts/log${qs({ limit })}`,
      { signal },
    );
    return unwrapArray<TriggeredAlert>(data, "alerts");
  },

  async ackAlert(id: number): Promise<TriggeredAlert> {
    if (shouldUseLocalEngine()) return localEngine.ackAlert(id);
    return request<TriggeredAlert>(`/api/alerts/log/${id}/ack`, { method: "POST" });
  },

  // Risk & Indian Charges Calculator
  async calculateCharges(payload: ChargeCalcRequest, signal?: AbortSignal): Promise<ChargeCalcResponse> {
    if (shouldUseLocalEngine()) return localEngine.calculateCharges(payload);
    return request<ChargeCalcResponse>("/api/calculator/charges", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  },

  // Paper Trading
  async getPaperSummary(signal?: AbortSignal): Promise<PaperSummary> {
    if (shouldUseLocalEngine()) return localEngine.getPaperSummary();
    return request<PaperSummary>("/api/paper/summary", { signal });
  },

  async placePaperOrder(payload: PaperOrderRequest): Promise<PaperPosition> {
    if (shouldUseLocalEngine()) return localEngine.placePaperOrder(payload);
    return request<PaperPosition>("/api/paper/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async closePaperPosition(id: number): Promise<PaperPosition> {
    if (shouldUseLocalEngine()) return localEngine.closePaperPosition(id);
    return request<PaperPosition>(`/api/paper/positions/${id}/close`, {
      method: "POST",
    });
  },

  // System Controls & Settings
  async getSystemStatus(signal?: AbortSignal): Promise<SystemStatus> {
    if (shouldUseLocalEngine()) return localEngine.getSystemStatus();
    return request<SystemStatus>("/api/system/status", { signal });
  },

  async setFeedMode(mode: FeedMode): Promise<SystemStatus> {
    if (shouldUseLocalEngine()) return localEngine.setFeedMode(mode);
    return request<SystemStatus>("/api/system/mode", {
      method: "POST",
      body: JSON.stringify({ mode }),
    });
  },

  async controlReplay(payload: ReplayControlRequest): Promise<SystemStatus> {
    if (shouldUseLocalEngine()) return localEngine.controlReplay(payload);
    return request<SystemStatus>("/api/system/replay", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async forceRefresh(): Promise<SystemStatus> {
    if (shouldUseLocalEngine()) return localEngine.forceRefresh();
    return request<SystemStatus>("/api/system/refresh", { method: "POST" });
  },

  async getUniverse(signal?: AbortSignal): Promise<InstrumentInfo[]> {
    if (shouldUseLocalEngine()) return localEngine.getUniverse();
    const data = await request<InstrumentInfo[] | Record<string, unknown>>(
      "/api/system/universe",
      { signal },
    );
    return unwrapArray<InstrumentInfo>(data, "symbols");
  },

  async addUniverseSymbol(payload: UniverseAddRequest): Promise<InstrumentInfo> {
    if (shouldUseLocalEngine()) return localEngine.addUniverseSymbol(payload);
    return request<InstrumentInfo>("/api/system/universe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async removeUniverseSymbol(symbol: string): Promise<void> {
    if (shouldUseLocalEngine()) {
      localEngine.removeUniverseSymbol(symbol);
      return;
    }
    return request<void>(`/api/system/universe/${encodeURIComponent(symbol)}`, {
      method: "DELETE",
    });
  },

  async getSettings(signal?: AbortSignal): Promise<AppSettings> {
    if (shouldUseLocalEngine()) return localEngine.getSettings();
    return request<AppSettings>("/api/system/settings", { signal });
  },

  async updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    if (shouldUseLocalEngine()) return localEngine.updateSettings(patch);
    return request<AppSettings>("/api/system/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
};
