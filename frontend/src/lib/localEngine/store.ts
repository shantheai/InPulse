import type {
  AlertRule,
  AppSettings,
  InstrumentInfo,
  PaperPosition,
  SignalRecord,
  TriggeredAlert,
  Watchlist,
} from "../../types/contracts";
import universeJson from "./universeData.json";

const KEY_PREFIX = "inpulse_local_v1_";

export const DEFAULT_SETTINGS: AppSettings = {
  mode: "AUTO",
  replay_scenario: "TREND_UP",
  replay_speed: 1,
  brokerage_mode: "DISCOUNT_FLAT_20",
  broker_flat_cap: 20,
  broker_pct: 0.0003,
  default_capital: 100000,
  default_risk_pct: 1,
  default_leverage: 5,
  bse_date_override: null,
  signal_min_confidence: 55,
  desktop_notifications: true,
};

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(KEY_PREFIX + key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson<T>(key: string, value: T): void {
  try {
    window.localStorage.setItem(KEY_PREFIX + key, JSON.stringify(value));
  } catch {
    // Ignore storage quota issues.
  }
}

const BASE_UNIVERSE: InstrumentInfo[] = (universeJson as Array<Record<string, unknown>>).map((u) => ({
  symbol: String(u.symbol ?? ""),
  bse_code: typeof u.bse_code === "string" ? u.bse_code : null,
  company_name: String(u.company_name ?? u.symbol ?? ""),
  sector: String(u.sector ?? "Equity"),
  isin: typeof u.isin === "string" ? u.isin : null,
  is_fno: Boolean(u.is_fno),
  lot_size: typeof u.lot_size === "number" ? u.lot_size : null,
  indices: Array.isArray(u.indices) ? u.indices.map(String) : [],
  yahoo_nse: String(u.yahoo_nse ?? `${u.symbol}.NS`),
  yahoo_bse: String(u.yahoo_bse ?? `${u.symbol}.BO`),
  tick_size: 0.05,
  alias_from: typeof u.alias_from === "string" ? u.alias_from : null,
}));

export const SYMBOL_ALIASES: Readonly<Record<string, string>> = {
  TATAMOTORS: "TMPV",
};

export const SYMBOL_ALIAS_NOTES: Readonly<Record<string, string>> = {
  TATAMOTORS:
    "Tata Motors demerged effective Oct 1, 2025 into TMPV (Passenger Vehicles, BSE 500570) and TMCV (Commercial Vehicles, BSE 544569).",
};

export interface LocalStoreState {
  settings: AppSettings;
  customUniverse: InstrumentInfo[];
  removedSymbols: string[];
  watchlists: Watchlist[];
  alertRules: AlertRule[];
  alertLog: TriggeredAlert[];
  paperPositions: PaperPosition[];
  signals: SignalRecord[];
  nextId: number;
}

function defaultWatchlists(nowMs: number): Watchlist[] {
  return [
    {
      id: 1,
      name: "Core Intraday",
      is_default: true,
      created_at_ms: nowMs,
      items: ["RELIANCE", "HDFCBANK", "ICICIBANK", "INFY", "TCS", "TMPV"].map((sym, i) => ({
        id: i + 1,
        watchlist_id: 1,
        symbol: sym,
        exchange: "NSE" as const,
        sort_order: i,
        added_at_ms: nowMs,
      })),
    },
  ];
}

export function loadStore(): LocalStoreState {
  const nowMs = Date.now();
  return {
    settings: { ...DEFAULT_SETTINGS, ...readJson<Partial<AppSettings>>("settings", {}) },
    customUniverse: readJson<InstrumentInfo[]>("custom_universe", []),
    removedSymbols: readJson<string[]>("removed_symbols", []),
    watchlists: readJson<Watchlist[]>("watchlists", defaultWatchlists(nowMs)),
    alertRules: readJson<AlertRule[]>("alert_rules", []),
    alertLog: readJson<TriggeredAlert[]>("alert_log", []),
    paperPositions: readJson<PaperPosition[]>("paper_positions", []),
    signals: readJson<SignalRecord[]>("signals", []),
    nextId: readJson<number>("next_id", 100),
  };
}

export function saveStore(state: LocalStoreState): void {
  writeJson("settings", state.settings);
  writeJson("custom_universe", state.customUniverse);
  writeJson("removed_symbols", state.removedSymbols);
  writeJson("watchlists", state.watchlists);
  writeJson("alert_rules", state.alertRules);
  writeJson("alert_log", state.alertLog.slice(0, 200));
  writeJson("paper_positions", state.paperPositions);
  writeJson("signals", state.signals.slice(0, 150));
  writeJson("next_id", state.nextId);
}

export function getEffectiveUniverse(state: LocalStoreState): InstrumentInfo[] {
  const removed = new Set(state.removedSymbols.map((s) => s.toUpperCase()));
  const bySym = new Map<string, InstrumentInfo>();
  for (const item of BASE_UNIVERSE) {
    if (!removed.has(item.symbol.toUpperCase())) bySym.set(item.symbol.toUpperCase(), item);
  }
  for (const item of state.customUniverse) {
    if (!removed.has(item.symbol.toUpperCase())) bySym.set(item.symbol.toUpperCase(), item);
  }
  return Array.from(bySym.values());
}

export function allocateId(state: LocalStoreState): number {
  state.nextId += 1;
  return state.nextId;
}

export function csvEscape(val: unknown): string {
  const raw = String(val ?? "");
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

export function buildPaperCsvDataUrl(positions: PaperPosition[]): string {
  const header = [
    "id",
    "symbol",
    "exchange",
    "side",
    "qty",
    "entry_price",
    "exit_price",
    "entry_charges",
    "exit_charges",
    "realized_pnl",
    "net_pnl",
    "exit_reason",
    "opened_at_ist",
    "closed_at_ist",
    "notes",
  ].join(",");
  const rows = positions
    .filter((p) => p.status === "CLOSED")
    .map((p) =>
      [
        p.id,
        p.symbol,
        p.exchange,
        p.side,
        p.qty,
        p.entry_price,
        p.exit_price ?? "",
        p.entry_charges,
        p.exit_charges,
        p.realized_pnl,
        p.net_pnl,
        p.exit_reason ?? "",
        p.opened_at_ist,
        p.closed_at_ist ?? "",
        p.notes ?? "",
      ]
        .map(csvEscape)
        .join(","),
    );
  const csv = [header, ...rows].join("\n");
  return `data:text/csv;charset=utf-8,${encodeURIComponent(csv)}`;
}
