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
import { resolveApiUrl } from "./serverConfig";

export const PAPER_EXPORT_CSV_URL = "/api/paper/export.csv";

export function getPaperExportCsvUrl(): string {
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
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return request<HealthResponse>("/api/health", { signal });
  },

  getSnapshot(signal?: AbortSignal): Promise<MarketSnapshot> {
    return request<MarketSnapshot>("/api/snapshot", { signal });
  },

  // Market Endpoints
  async getQuotes(exchange: Exchange = "NSE", symbols?: string[], signal?: AbortSignal): Promise<QuotesResponse> {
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

  getQuoteDetail(symbol: string, exchange: Exchange = "NSE", signal?: AbortSignal): Promise<QuoteDetail> {
    return request<QuoteDetail>(`/api/quote-detail${qs({ symbol, exchange })}`, { signal });
  },

  getCandles(
    symbol: string,
    exchange: Exchange = "NSE",
    tf = "5m",
    limit = 300,
    signal?: AbortSignal,
  ): Promise<CandleResponse> {
    return request<CandleResponse>(`/api/candles${qs({ symbol, exchange, tf, limit })}`, { signal });
  },

  async getScanner(
    params: { exchange?: Exchange; filter?: string; sort?: string; dir?: "asc" | "desc" } = {},
    signal?: AbortSignal,
  ): Promise<ScannerRow[]> {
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
    const data = await request<SpreadRow[] | SpreadsResponse>("/api/spreads", { signal });
    return unwrapArray<SpreadRow>(data as SpreadRow[] | Record<string, unknown>, "spreads");
  },

  // Watchlists
  async getWatchlists(signal?: AbortSignal): Promise<Watchlist[]> {
    const data = await request<Watchlist[] | Record<string, unknown>>("/api/watchlists", { signal });
    return unwrapArray<Watchlist>(data, "watchlists");
  },

  createWatchlist(name: string): Promise<Watchlist> {
    return request<Watchlist>("/api/watchlists", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
  },

  deleteWatchlist(id: number): Promise<void> {
    return request<void>(`/api/watchlists/${id}`, { method: "DELETE" });
  },

  addWatchlistItem(watchlistId: number, symbol: string, exchange: Exchange = "NSE"): Promise<Watchlist> {
    return request<Watchlist>(`/api/watchlists/${watchlistId}/items`, {
      method: "POST",
      body: JSON.stringify({ symbol, exchange }),
    });
  },

  removeWatchlistItem(watchlistId: number, symbol: string, exchange?: Exchange): Promise<void> {
    return request<void>(
      `/api/watchlists/${watchlistId}/items/${encodeURIComponent(symbol)}${qs({ exchange })}`,
      { method: "DELETE" },
    );
  },

  // Alerts
  async getAlertRules(signal?: AbortSignal): Promise<AlertRule[]> {
    const data = await request<AlertRule[] | Record<string, unknown>>("/api/alerts/rules", { signal });
    return unwrapArray<AlertRule>(data, "rules");
  },

  createAlertRule(rule: Omit<AlertRule, "id" | "last_triggered_at_ms" | "created_at_ms">): Promise<AlertRule> {
    return request<AlertRule>("/api/alerts/rules", {
      method: "POST",
      body: JSON.stringify(rule),
    });
  },

  updateAlertRule(
    id: number,
    patch: Partial<Pick<AlertRule, "enabled" | "threshold" | "operator" | "metric" | "cooldown_sec" | "notes">>,
  ): Promise<AlertRule> {
    return request<AlertRule>(`/api/alerts/rules/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  deleteAlertRule(id: number): Promise<void> {
    return request<void>(`/api/alerts/rules/${id}`, { method: "DELETE" });
  },

  async getAlertLog(limit = 50, signal?: AbortSignal): Promise<TriggeredAlert[]> {
    const data = await request<TriggeredAlert[] | Record<string, unknown>>(
      `/api/alerts/log${qs({ limit })}`,
      { signal },
    );
    return unwrapArray<TriggeredAlert>(data, "alerts");
  },

  ackAlert(id: number): Promise<TriggeredAlert> {
    return request<TriggeredAlert>(`/api/alerts/log/${id}/ack`, { method: "POST" });
  },

  // Risk & Indian Charges Calculator
  calculateCharges(payload: ChargeCalcRequest, signal?: AbortSignal): Promise<ChargeCalcResponse> {
    return request<ChargeCalcResponse>("/api/calculator/charges", {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    });
  },

  // Paper Trading
  getPaperSummary(signal?: AbortSignal): Promise<PaperSummary> {
    return request<PaperSummary>("/api/paper/summary", { signal });
  },

  placePaperOrder(payload: PaperOrderRequest): Promise<PaperPosition> {
    return request<PaperPosition>("/api/paper/orders", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  closePaperPosition(id: number): Promise<PaperPosition> {
    return request<PaperPosition>(`/api/paper/positions/${id}/close`, {
      method: "POST",
    });
  },

  // System Controls & Settings
  getSystemStatus(signal?: AbortSignal): Promise<SystemStatus> {
    return request<SystemStatus>("/api/system/status", { signal });
  },

  setFeedMode(mode: FeedMode): Promise<SystemStatus> {
    return request<SystemStatus>("/api/system/mode", {
      method: "POST",
      body: JSON.stringify({ mode }),
    });
  },

  controlReplay(payload: ReplayControlRequest): Promise<SystemStatus> {
    return request<SystemStatus>("/api/system/replay", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  forceRefresh(): Promise<SystemStatus> {
    return request<SystemStatus>("/api/system/refresh", { method: "POST" });
  },

  async getUniverse(signal?: AbortSignal): Promise<InstrumentInfo[]> {
    const data = await request<InstrumentInfo[] | Record<string, unknown>>(
      "/api/system/universe",
      { signal },
    );
    return unwrapArray<InstrumentInfo>(data, "symbols");
  },

  addUniverseSymbol(payload: UniverseAddRequest): Promise<InstrumentInfo> {
    return request<InstrumentInfo>("/api/system/universe", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  removeUniverseSymbol(symbol: string): Promise<void> {
    return request<void>(`/api/system/universe/${encodeURIComponent(symbol)}`, {
      method: "DELETE",
    });
  },

  getSettings(signal?: AbortSignal): Promise<AppSettings> {
    return request<AppSettings>("/api/system/settings", { signal });
  },

  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return request<AppSettings>("/api/system/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },
};
