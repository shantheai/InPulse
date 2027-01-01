import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Download,
  Filter,
  Plus,
  Radar,
  RefreshCw,
  Save,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  Exchange,
  InstrumentInfo,
  Quote,
  ScannerRow,
  SignalRecord,
  SignalStats,
  SignalStatus,
} from "../types/contracts";
import { ValueAIScreener } from "../components/ValueAIScreener";
import {
  evaluateCustomScanRules,
  loadSavedScreenerPresets,
  saveCustomScreenerPresets,
  SCREENER_METRIC_META,
  STARTER_SCREENER_PRESETS,
  type CustomScreenerRule,
  type SavedScreenerPreset,
  type ScreenerMetricKey,
  type ScreenerOp,
} from "../lib/competitorTools";
import { parseNaturalLanguageScan } from "../lib/proCopilotEngine";
import { exportScannerCsv, STOCKEDGE_STRATEGIES } from "../lib/stockEdgeEngine";
import { api } from "../lib/api";
import {
  biasColorClass,
  deltaColorClass,
  formatIsoIstTime,
  formatPct,
  formatPrice,
  formatRatio,
  setupDisplayLabel,
} from "../lib/format";

import {
  NSE_MASTER_COUNTS,
  searchSecurityMaster,
  type SecuritySeriesClass,
} from "../lib/localEngine/nseMaster";

export interface ScannerViewProps {
  liveSignals: SignalRecord[];
  quotes?: Quote[];
  universe?: InstrumentInfo[];
  initialMode?: ScannerMode;
  onOpenSymbol: (symbol: string, exchange?: Exchange) => void;
  onNotifyError: (title: string, message: string) => void;
}

export type ScannerMode = "LIVE" | "VALUE" | "MASTER";

type SortKey =
  | "symbol"
  | "ltp"
  | "pct_change"
  | "rvol"
  | "rsi14"
  | "vwap_diff_pct"
  | "bias_score"
  | "nse_bse_spread_pct";

type FilterChipId =
  | "ALL"
  | "BULLISH"
  | "BEARISH"
  | "ORB"
  | "BREAKOUT"
  | "VWAP_RECLAIM"
  | "VOL_SHOCK"
  | "GAP_UP"
  | "GAP_DOWN"
  | "REVERSAL"
  | "MOMENTUM"
  | "HIGH_RR";

const FILTER_CHIPS: Array<{ id: FilterChipId; label: string }> = [
  { id: "ALL", label: "All" },
  { id: "BULLISH", label: "Bullish" },
  { id: "BEARISH", label: "Bearish" },
  { id: "BREAKOUT", label: "Breakout" },
  { id: "ORB", label: "ORB" },
  { id: "VWAP_RECLAIM", label: "VWAP Reclaim" },
  { id: "VOL_SHOCK", label: "Vol Shock" },
  { id: "GAP_UP", label: "Gap Up" },
  { id: "GAP_DOWN", label: "Gap Down" },
  { id: "REVERSAL", label: "Reversal" },
  { id: "MOMENTUM", label: "Momentum" },
  { id: "HIGH_RR", label: "High R:R (≥2)" },
];

const MASTER_SERIES_FILTERS: Array<{ id: "ALL" | SecuritySeriesClass; label: string }> = [
  { id: "ALL", label: `All (${NSE_MASTER_COUNTS.total})` },
  { id: "EQ", label: `EQ (${NSE_MASTER_COUNTS.eq})` },
  { id: "BE", label: `BE / T2T (${NSE_MASTER_COUNTS.be})` },
  { id: "OTHER", label: `Other (${NSE_MASTER_COUNTS.other})` },
];

const SIGNAL_STATUS_FILTERS: Array<"ALL" | SignalStatus> = [
  "ALL",
  "ACTIVE",
  "TARGET_HIT",
  "STOPPED_OUT",
  "EXPIRED",
];

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function signalBadgeClass(status: SignalStatus): string {
  switch (status) {
    case "ACTIVE":
      return "bg-sky-500/15 text-sky-300 border-sky-400/40";
    case "TARGET_HIT":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/40";
    case "STOPPED_OUT":
      return "bg-rose-500/15 text-rose-300 border-rose-500/40";
    case "EXPIRED":
      return "bg-slate-700/45 text-slate-300 border-slate-600/60";
  }
}

export function ScannerView({
  liveSignals,
  quotes = [],
  universe = [],
  initialMode = "LIVE",
  onOpenSymbol,
  onNotifyError,
}: ScannerViewProps) {
  const [scannerMode, setScannerMode] = useState<ScannerMode>(initialMode);
  useEffect(() => {
    setScannerMode(initialMode);
  }, [initialMode]);
  const [masterQuery, setMasterQuery] = useState("");
  const [masterSeries, setMasterSeries] = useState<"ALL" | SecuritySeriesClass>("ALL");
  const [rows, setRows] = useState<ScannerRow[]>([]);
  const [signals, setSignals] = useState<SignalRecord[]>(liveSignals);
  const [stats, setStats] = useState<SignalStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [exchange, setExchange] = useState<Exchange>("NSE");
  const [filterChip, setFilterChip] = useState<FilterChipId>("ALL");
  const [searchText, setSearchText] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("bias_score");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [signalStatus, setSignalStatus] = useState<"ALL" | SignalStatus>("ALL");
  const [sortAnnouncement, setSortAnnouncement] = useState("");
  const [showRuleBuilder, setShowRuleBuilder] = useState(false);
  const [customRules, setCustomRules] = useState<CustomScreenerRule[]>([]);
  const [matchAllRules, setMatchAllRules] = useState(true);
  const [savedPresets, setSavedPresets] = useState<SavedScreenerPreset[]>(() =>
    loadSavedScreenerPresets(),
  );
  const [presetName, setPresetName] = useState("");
  const [nlQuery, setNlQuery] = useState("");
  const [nlFeedback, setNlFeedback] = useState<string | null>(null);
  const onNotifyErrorRef = useRef(onNotifyError);
  onNotifyErrorRef.current = onNotifyError;

  const masterResults = useMemo(
    () =>
      searchSecurityMaster(masterQuery, {
        limit: 120,
        seriesFilter: masterSeries,
      }),
    [masterQuery, masterSeries],
  );

  const fetchScanner = useCallback(
    (signal?: AbortSignal): void => {
      Promise.all([
        api.getScanner({ exchange, filter: "ALL", sort: sortKey, dir: sortDir }, signal),
        api.getSignals(signalStatus, 50, signal),
      ])
        .then(([scannerRows, sigRes]) => {
          if (signal?.aborted) return;
          setRows(scannerRows);
          setSignals(sigRes.signals);
          setStats(sigRes.stats);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (signal?.aborted || isAbortError(err)) return;
          const msg = err instanceof Error ? err.message : "Failed to load scanner";
          setLoading(false);
          onNotifyErrorRef.current("Scanner fetch failed", msg);
        });
    },
    [exchange, sortKey, sortDir, signalStatus],
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchScanner(controller.signal);
    const timer = window.setInterval(() => fetchScanner(controller.signal), 6000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [fetchScanner]);

  // Merge newly streamed signals without dropping fetched history
  useEffect(() => {
    if (liveSignals.length === 0) return;
    setSignals((prev) => {
      const byId = new Map<string, SignalRecord>();
      for (const s of liveSignals) byId.set(s.id, s);
      for (const s of prev) {
        if (!byId.has(s.id)) byId.set(s.id, s);
      }
      return Array.from(byId.values())
        .sort((a, b) => b.created_at_ms - a.created_at_ms)
        .slice(0, 60);
    });
  }, [liveSignals]);

  const filteredAndSorted = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    const list = rows.filter((row) => {
      if (q) {
        const hit =
          row.symbol.toLowerCase().includes(q) ||
          (row.company_name?.toLowerCase().includes(q) ?? false) ||
          (row.sector?.toLowerCase().includes(q) ?? false);
        if (!hit) return false;
      }
      switch (filterChip) {
        case "BULLISH":
          return row.bias_score >= 15;
        case "BEARISH":
          return row.bias_score <= -15;
        case "BREAKOUT":
          return (
            row.active_setup === "ORB_BREAKOUT" ||
            row.active_setup === "BB_SQUEEZE_BREAKOUT" ||
            row.active_setup === "CPR_BREAKOUT" ||
            row.orb_status === "BREAKOUT_LONG" ||
            row.orb_status === "BREAKOUT_SHORT"
          );
        case "ORB":
          return (
            row.active_setup === "ORB_BREAKOUT" ||
            row.orb_status === "BREAKOUT_LONG" ||
            row.orb_status === "BREAKOUT_SHORT"
          );
        case "VWAP_RECLAIM":
          return row.active_setup === "VWAP_RECLAIM";
        case "VOL_SHOCK":
          return (row.rvol ?? 0) >= 1.5;
        case "GAP_UP":
          return row.pct_change >= 1.5;
        case "GAP_DOWN":
          return row.pct_change <= -1.5;
        case "REVERSAL":
          return row.rsi14 !== null && (row.rsi14 < 35 || row.rsi14 > 65);
        case "MOMENTUM":
          return (row.adx14 ?? 0) >= 22 && Math.abs(row.bias_score) >= 35;
        case "HIGH_RR":
          return (row.setup_rr ?? 0) >= 2.0;
        case "ALL":
          return true;
      }
    }).filter((row) => evaluateCustomScanRules(row, customRules, matchAllRules));

    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    const dirFactor = sortDir === "asc" ? 1 : -1;

    return [...list].sort((a, b) => {
      if (sortKey === "symbol") {
        return dirFactor * collator.compare(a.symbol, b.symbol);
      }
      const av = a[sortKey] ?? Number.NEGATIVE_INFINITY;
      const bv = b[sortKey] ?? Number.NEGATIVE_INFINITY;
      return dirFactor * (av - bv);
    });
  }, [rows, searchText, filterChip, sortKey, sortDir, customRules, matchAllRules]);

  const visibleSignals = useMemo(() => {
    if (signalStatus === "ALL") return signals;
    return signals.filter((s) => s.status === signalStatus);
  }, [signals, signalStatus]);

  const handleSort = (key: SortKey, label: string): void => {
    let nextDir: "asc" | "desc" = "desc";
    if (sortKey === key) {
      nextDir = sortDir === "asc" ? "desc" : "asc";
    } else if (key === "symbol") {
      nextDir = "asc";
    }
    setSortKey(key);
    setSortDir(nextDir);
    setSortAnnouncement(
      `Sorted by ${label}, ${nextDir === "asc" ? "ascending" : "descending"}, ${filteredAndSorted.length} rows`,
    );
  };

  const renderSortHeader = (key: SortKey, label: string, align: "left" | "right" = "right") => {
    const isSorted = sortKey === key;
    const ariaSort = isSorted ? (sortDir === "asc" ? "ascending" : "descending") : undefined;
    return (
      <th scope="col" aria-sort={ariaSort} className="p-0 font-medium whitespace-nowrap">
        <button
          type="button"
          onClick={() => handleSort(key, label)}
          aria-description="Sortable"
          className={`w-full px-2.5 py-2 flex items-center gap-1 text-[10px] uppercase tracking-wider hover:text-[#e5e7eb] hover:bg-[#161d2a] transition-colors cursor-pointer ${
            align === "right" ? "justify-end" : "justify-start"
          } ${isSorted ? "text-sky-300" : "text-[#94a3b8]"}`}
        >
          <span>{label}</span>
          {isSorted ? (
            sortDir === "asc" ? (
              <ArrowUp className="w-3 h-3 shrink-0" aria-hidden="true" />
            ) : (
              <ArrowDown className="w-3 h-3 shrink-0" aria-hidden="true" />
            )
          ) : (
            <ArrowUpDown className="w-3 h-3 shrink-0 opacity-50" aria-hidden="true" />
          )}
        </button>
      </th>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[#e5e7eb] flex items-center gap-2">
            <Radar className="w-5 h-5 text-sky-400" aria-hidden="true" />
            Intraday Scanner &amp; Signal Feed
          </h1>
          <p className="text-xs text-[#94a3b8]">
            Full-universe technical screener with real-time Bias Score, RVOL, Supertrend, setups &amp; outcome tracker.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold" role="group" aria-label="Scanner mode">
            <button
              type="button"
              onClick={() => setScannerMode("LIVE")}
              aria-pressed={scannerMode === "LIVE"}
              className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                scannerMode === "LIVE" ? "bg-sky-500/20 text-sky-300" : "text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              Live Scanner
            </button>
            <button
              type="button"
              onClick={() => setScannerMode("VALUE")}
              aria-pressed={scannerMode === "VALUE"}
              className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                scannerMode === "VALUE" ? "bg-emerald-500/22 text-emerald-200" : "text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              Value AI
            </button>
            <button
              type="button"
              onClick={() => setScannerMode("MASTER")}
              aria-pressed={scannerMode === "MASTER"}
              className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                scannerMode === "MASTER" ? "bg-purple-500/20 text-purple-200" : "text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              All NSE ({NSE_MASTER_COUNTS.total.toLocaleString("en-IN")})
            </button>
          </div>
          {scannerMode === "LIVE" && (
            <>
              <div className="inline-flex rounded-lg border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
                {(["NSE", "BSE"] as const).map((ex) => (
                  <button
                    key={ex}
                    type="button"
                    onClick={() => setExchange(ex)}
                    aria-pressed={exchange === ex}
                    className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                      exchange === ex ? "bg-sky-500/20 text-sky-300" : "text-[#94a3b8] hover:text-[#e5e7eb]"
                    }`}
                  >
                    {ex}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => fetchScanner()}
                aria-label="Refresh scanner table"
                className="p-1.5 rounded-lg border border-[#2c384b] bg-[#11161f] hover:bg-[#161d2a] text-[#94a3b8] hover:text-[#e5e7eb] cursor-pointer"
              >
                <RefreshCw className="w-4 h-4" aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {scannerMode === "VALUE" ? (
        <ValueAIScreener quotes={quotes} universe={universe} onOpenSymbol={onOpenSymbol} />
      ) : scannerMode === "MASTER" ? (
        <section className="terminal-panel flex flex-col min-w-0">
          <div className="p-3 border-b border-[#1f2937] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative flex-1 min-w-[200px] max-w-md">
                <Search
                  className="w-3.5 h-3.5 text-[#94a3b8] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={masterQuery}
                  onChange={(e) => setMasterQuery(e.target.value)}
                  placeholder="Search symbol, company name, or ISIN (e.g. INE002A01018)…"
                  aria-label="Search NSE Security Master"
                  className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </div>
              <span className="num text-xs text-[#94a3b8]">
                Showing {masterResults.length} · {NSE_MASTER_COUNTS.total.toLocaleString("en-IN")} ISIN-deduped NSE equities
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Security series filter">
                <Filter className="w-3.5 h-3.5 text-[#94a3b8] mr-1" aria-hidden="true" />
                {MASTER_SERIES_FILTERS.map((sf) => {
                  const active = masterSeries === sf.id;
                  return (
                    <button
                      key={sf.id}
                      type="button"
                      onClick={() => setMasterSeries(sf.id)}
                      aria-pressed={active}
                      className={`px-2.5 py-1 rounded-full border text-[11px] font-medium transition-colors cursor-pointer ${
                        active
                          ? "bg-emerald-500/20 text-emerald-300 border-emerald-400/45"
                          : "bg-[#0b0e14] text-[#94a3b8] border-[#2c384b] hover:text-[#e5e7eb]"
                      }`}
                    >
                      {sf.label}
                    </button>
                  );
                })}
              </div>
              <span className="text-[10px] text-[#94a3b8]">
                Official NSE EQUITY_L master · BE (T2T) &amp; SME are excluded from auto intraday calls
              </span>
            </div>
          </div>

          <div className="overflow-x-auto" role="region" aria-label="NSE Security Master table" tabIndex={0}>
            <table className="w-full text-xs border-collapse min-w-[680px]">
              <thead className="border-b border-[#1f2937] bg-[#0e131b]">
                <tr className="text-[10px] uppercase tracking-wider text-[#94a3b8]">
                  <th scope="col" className="px-3 py-2 text-left font-medium">Symbol</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">Company Name</th>
                  <th scope="col" className="px-3 py-2 text-left font-medium">ISIN</th>
                  <th scope="col" className="px-3 py-2 text-center font-medium">Series</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Lot</th>
                  <th scope="col" className="px-3 py-2 text-center font-medium">Intraday Eligibility</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/60">
                {masterResults.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-10 text-center text-[#94a3b8]">
                      No securities match your query.
                    </td>
                  </tr>
                ) : (
                  masterResults.map((entry) => (
                    <tr
                      key={entry.isin}
                      onClick={() => onOpenSymbol(entry.symbol, "NSE")}
                      className="hover:bg-[#161d2a] transition-colors cursor-pointer"
                    >
                      <td className="px-3 py-2 num font-semibold text-[#e5e7eb] whitespace-nowrap">
                        {entry.symbol}
                      </td>
                      <td className="px-3 py-2 text-[#cbd5e1] max-w-[280px] truncate">
                        {entry.companyName}
                      </td>
                      <td className="px-3 py-2 num text-[#94a3b8] whitespace-nowrap">
                        {entry.isin}
                      </td>
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        {entry.seriesClass === "EQ" ? (
                          <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[10px] font-semibold">
                            {entry.series}
                          </span>
                        ) : entry.seriesClass === "BE" ? (
                          <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 text-[10px] font-semibold">
                            {entry.series}
                          </span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded bg-slate-700/50 text-slate-300 text-[10px] font-semibold">
                            {entry.series}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 num text-right text-[#94a3b8] whitespace-nowrap">
                        {entry.lotSize}
                      </td>
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        {entry.intradayEligible ? (
                          <span className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 text-[10px] font-semibold">
                            Intraday Eligible
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] font-semibold">
                            Excluded (T2T/Non-EQ)
                          </span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
      <>
      {/* Main Split: Screener Table + Signal Timeline */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-3 items-start">
        {/* Screener Table */}
        <section className="terminal-panel xl:col-span-8 flex flex-col min-w-0">
          <div className="p-3 border-b border-[#1f2937] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search
                  className="w-3.5 h-3.5 text-[#94a3b8] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Filter symbol, company or sector…"
                  aria-label="Filter scanner symbols"
                  className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#8494ab]"
                />
              </div>
              <div className="flex items-center gap-2">
                <span className="num text-xs text-[#94a3b8]">
                  {filteredAndSorted.length} / {rows.length} symbols
                </span>
                <button
                  type="button"
                  onClick={() => exportScannerCsv(filteredAndSorted)}
                  disabled={filteredAndSorted.length === 0}
                  aria-label="Export scanner results to CSV"
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[#2c384b] bg-[#0b0e14] hover:border-sky-400/45 text-[11px] font-semibold text-[#cbd5e1] disabled:opacity-50 cursor-pointer"
                >
                  <Download className="w-3 h-3" aria-hidden="true" />
                  CSV
                </button>
              </div>
            </div>

            {/* Plain-English AI Screener (Offline Trendlyne-style parser — 0 API key) */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const parsed = parseNaturalLanguageScan(nlQuery);
                setNlFeedback(parsed.explanation);
                if (parsed.rules.length > 0) {
                  setFilterChip("ALL");
                  setMatchAllRules(parsed.matchAll);
                  setCustomRules(parsed.rules);
                  setShowRuleBuilder(true);
                }
              }}
              className="space-y-1"
            >
              <div className="flex gap-1.5">
                <div className="relative flex-1 min-w-0">
                  <Sparkles
                    className="w-3.5 h-3.5 text-purple-300 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={nlQuery}
                    onChange={(e) => setNlQuery(e.target.value)}
                    placeholder="Ask in English: e.g. 'bullish momentum above vwap with high vol'…"
                    aria-label="Natural language stock scanner query"
                    className="w-full pl-8 pr-2.5 py-1.5 rounded-md border border-purple-400/35 bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#8494ab]"
                  />
                </div>
                <button
                  type="submit"
                  className="px-2.5 py-1.5 rounded-md border border-purple-400/45 bg-purple-500/20 hover:bg-purple-500/30 text-purple-100 text-[11px] font-semibold cursor-pointer whitespace-nowrap"
                >
                  Apply
                </button>
              </div>
              {nlFeedback && (
                <div className="text-[10px] text-purple-200 px-1">{nlFeedback}</div>
              )}
            </form>

            {/* StockEdge-style Trading Strategies (One-Tap Combo Scans) */}
            <div className="flex overflow-x-auto no-scrollbar items-center gap-1.5 pb-0.5" role="group" aria-label="Pre-built trading strategies">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-emerald-300 shrink-0 mr-0.5">
                Strategies:
              </span>
              {STOCKEDGE_STRATEGIES.map((st) => (
                <button
                  key={st.id}
                  type="button"
                  onClick={() => {
                    setFilterChip("ALL");
                    setMatchAllRules(st.matchAll);
                    setCustomRules(st.rules.map((r, i) => ({ ...r, id: `${st.id}_${i}` })));
                    setShowRuleBuilder(true);
                  }}
                  className="shrink-0 px-2 py-0.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-200 text-[10px] font-semibold cursor-pointer whitespace-nowrap"
                >
                  {st.name}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Scanner filters">
              <Filter className="w-3.5 h-3.5 text-[#94a3b8] mr-1" aria-hidden="true" />
              {FILTER_CHIPS.map((chip) => {
                const active = filterChip === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => setFilterChip(chip.id)}
                    aria-pressed={active}
                    className={`px-2.5 py-1 rounded-full border text-[11px] font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-sky-500/20 text-sky-300 border-sky-400/45"
                        : "bg-[#0b0e14] text-[#94a3b8] border-[#2c384b] hover:text-[#e5e7eb]"
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
              <button
                type="button"
                onClick={() => setShowRuleBuilder((v) => !v)}
                aria-expanded={showRuleBuilder}
                className={`px-2.5 py-1 rounded-full border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                  showRuleBuilder || customRules.length > 0
                    ? "bg-purple-500/22 text-purple-200 border-purple-400/45"
                    : "bg-[#0b0e14] text-[#cbd5e1] border-[#2c384b] hover:text-[#e5e7eb]"
                }`}
              >
                <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
                Custom Scan{customRules.length > 0 ? ` (${customRules.length})` : ""}
              </button>
            </div>

            {showRuleBuilder && (
              <div className="rounded-lg bg-[#0b0e14] border border-purple-400/35 p-2.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] font-semibold text-purple-200">
                    Custom Rule Builder (Chartink-style)
                  </div>
                  <div className="flex items-center gap-1.5 text-[10px]">
                    <button
                      type="button"
                      onClick={() => setMatchAllRules(true)}
                      className={`px-2 py-0.5 rounded border cursor-pointer ${
                        matchAllRules
                          ? "bg-sky-500/20 border-sky-400/45 text-sky-200 font-bold"
                          : "bg-[#11161f] border-[#2c384b] text-[#94a3b8]"
                      }`}
                    >
                      Match ALL (AND)
                    </button>
                    <button
                      type="button"
                      onClick={() => setMatchAllRules(false)}
                      className={`px-2 py-0.5 rounded border cursor-pointer ${
                        !matchAllRules
                          ? "bg-sky-500/20 border-sky-400/45 text-sky-200 font-bold"
                          : "bg-[#11161f] border-[#2c384b] text-[#94a3b8]"
                      }`}
                    >
                      Match ANY (OR)
                    </button>
                    {customRules.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setCustomRules([])}
                        className="px-2 py-0.5 rounded border border-rose-500/35 bg-rose-500/10 text-rose-200 cursor-pointer"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                {/* Starter & Saved Presets */}
                <div className="flex flex-wrap gap-1">
                  {[...STARTER_SCREENER_PRESETS, ...savedPresets].map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => {
                        setMatchAllRules(preset.matchAll);
                        setCustomRules(preset.rules.map((r, i) => ({ ...r, id: `${preset.id}_${i}` })));
                      }}
                      className="px-2 py-0.5 rounded bg-[#11161f] border border-[#2c384b] hover:border-purple-400/45 text-[10px] text-[#cbd5e1] cursor-pointer"
                    >
                      {preset.name}
                    </button>
                  ))}
                </div>

                {/* Rules List */}
                <div className="space-y-1.5">
                  {customRules.map((rule) => (
                    <div key={rule.id} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <select
                        value={rule.metric}
                        onChange={(e) => {
                          const nextMetric = e.target.value as ScreenerMetricKey;
                          setCustomRules((prev) =>
                            prev.map((r) =>
                              r.id === rule.id
                                ? { ...r, metric: nextMetric, value: SCREENER_METRIC_META[nextMetric].defaultVal }
                                : r,
                            ),
                          );
                        }}
                        aria-label="Rule metric"
                        className="px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[#e5e7eb]"
                      >
                        {(Object.keys(SCREENER_METRIC_META) as ScreenerMetricKey[]).map((k) => (
                          <option key={k} value={k}>
                            {SCREENER_METRIC_META[k].label}
                          </option>
                        ))}
                      </select>
                      <select
                        value={rule.op}
                        onChange={(e) => {
                          const nextOp = e.target.value as ScreenerOp;
                          setCustomRules((prev) =>
                            prev.map((r) => (r.id === rule.id ? { ...r, op: nextOp } : r)),
                          );
                        }}
                        aria-label="Rule operator"
                        className="px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[#e5e7eb]"
                      >
                        <option value="GT">&gt;</option>
                        <option value="GTE">&ge;</option>
                        <option value="LT">&lt;</option>
                        <option value="LTE">&le;</option>
                      </select>
                      <input
                        type="number"
                        step="any"
                        value={rule.value}
                        onChange={(e) => {
                          const num = Number(e.target.value);
                          setCustomRules((prev) =>
                            prev.map((r) => (r.id === rule.id ? { ...r, value: Number.isFinite(num) ? num : 0 } : r)),
                          );
                        }}
                        aria-label="Rule threshold"
                        className="num w-20 px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[#e5e7eb]"
                      />
                      <button
                        type="button"
                        onClick={() => setCustomRules((prev) => prev.filter((r) => r.id !== rule.id))}
                        aria-label="Delete rule"
                        className="p-1 rounded border border-[#2c384b] text-[#94a3b8] hover:text-rose-300 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>

                {/* Add Rule / Save Preset */}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      setCustomRules((prev) => [
                        ...prev,
                        { id: `r_${Date.now()}`, metric: "rvol", op: "GTE", value: 1.5 },
                      ])
                    }
                    className="inline-flex items-center gap-1 px-2 py-1 rounded bg-sky-500/18 border border-sky-400/40 text-sky-200 text-[11px] font-semibold cursor-pointer"
                  >
                    <Plus className="w-3 h-3" aria-hidden="true" />
                    Add Condition
                  </button>
                  {customRules.length > 0 && (
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={presetName}
                        onChange={(e) => setPresetName(e.target.value)}
                        placeholder="Save preset name…"
                        className="px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[11px] text-[#e5e7eb] placeholder:text-[#8494ab] w-36"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          const nm = presetName.trim();
                          if (!nm) return;
                          const next: SavedScreenerPreset[] = [
                            ...savedPresets.filter((p) => p.name.toLowerCase() !== nm.toLowerCase()),
                            { id: `u_${Date.now()}`, name: nm, matchAll: matchAllRules, rules: customRules },
                          ];
                          setSavedPresets(next);
                          saveCustomScreenerPresets(next);
                          setPresetName("");
                        }}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-emerald-500/18 border border-emerald-400/40 text-emerald-200 text-[11px] font-semibold cursor-pointer"
                      >
                        <Save className="w-3 h-3" aria-hidden="true" />
                        Save
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <div role="status" aria-live="polite" className="sr-only-status">
            {sortAnnouncement}
          </div>

          <div
            className="overflow-x-auto"
            role="region"
            aria-label="Intraday scanner results"
            tabIndex={0}
          >
            <table className="w-full text-xs border-collapse min-w-[820px]">
              <caption className="sr-only-status">
                Intraday technical scanner across tracked NSE/BSE universe
              </caption>
              <thead className="border-b border-[#1f2937] bg-[#0e131b]">
                <tr>
                  {renderSortHeader("symbol", "Symbol", "left")}
                  {renderSortHeader("ltp", "LTP")}
                  {renderSortHeader("pct_change", "% Chg")}
                  {renderSortHeader("rvol", "RVOL")}
                  {renderSortHeader("rsi14", "RSI(14)")}
                  {renderSortHeader("vwap_diff_pct", "VWAP Δ%")}
                  <th scope="col" className="px-2.5 py-2 text-center text-[10px] uppercase tracking-wider text-[#94a3b8] font-medium">
                    ST
                  </th>
                  {renderSortHeader("bias_score", "Bias")}
                  <th scope="col" className="px-2.5 py-2 text-left text-[10px] uppercase tracking-wider text-[#94a3b8] font-medium">
                    Active Setup
                  </th>
                  {renderSortHeader("nse_bse_spread_pct", "Spread")}
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/60">
                {loading && rows.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-3 py-10 text-center text-[#94a3b8]">
                      Scanning tracked universe…
                    </td>
                  </tr>
                ) : filteredAndSorted.length === 0 ? (
                  <tr>
                    <td colSpan={10} className="px-3 py-10 text-center text-[#94a3b8]">
                      No symbols match the selected filter criteria.
                    </td>
                  </tr>
                ) : (
                  filteredAndSorted.map((row) => (
                    <tr
                      key={`${row.exchange}-${row.symbol}`}
                      onClick={() => onOpenSymbol(row.symbol, exchange)}
                      className="hover:bg-[#161d2a] transition-colors cursor-pointer"
                    >
                      <td className="px-2.5 py-2 max-w-[140px]">
                        <div className="flex items-center gap-1.5">
                          <span className="num font-semibold text-[#e5e7eb]">{row.symbol}</span>
                          {row.is_fno && (
                            <span className="text-[9px] px-1 rounded bg-sky-500/15 text-sky-300 font-semibold">
                              F&amp;O
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-[#94a3b8] truncate">
                          {row.sector ?? row.company_name ?? ""}
                        </div>
                      </td>
                      <td className="num text-right px-2.5 py-2 text-[#e5e7eb] whitespace-nowrap">
                        ₹{formatPrice(row.ltp)}
                      </td>
                      <td className={`num text-right px-2.5 py-2 font-semibold whitespace-nowrap ${deltaColorClass(row.pct_change)}`}>
                        {formatPct(row.pct_change)}
                      </td>
                      <td className="num text-right px-2.5 py-2 whitespace-nowrap">
                        <span
                          className={
                            (row.rvol ?? 0) >= 1.5
                              ? "text-amber-300 font-semibold"
                              : "text-[#94a3b8]"
                          }
                        >
                          {formatRatio(row.rvol)}
                        </span>
                      </td>
                      <td className="num text-right px-2.5 py-2 whitespace-nowrap">
                        <span
                          className={
                            row.rsi14 !== null && row.rsi14 >= 70
                              ? "text-rose-300"
                              : row.rsi14 !== null && row.rsi14 <= 30
                                ? "text-emerald-300"
                                : "text-[#e5e7eb]"
                          }
                        >
                          {row.rsi14 !== null ? row.rsi14.toFixed(1) : "—"}
                        </span>
                      </td>
                      <td className={`num text-right px-2.5 py-2 whitespace-nowrap ${deltaColorClass(row.vwap_diff_pct)}`}>
                        {formatPct(row.vwap_diff_pct)}
                      </td>
                      <td className="text-center px-2 py-2">
                        {row.supertrend_dir === 1 ? (
                          <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 text-[10px] font-semibold">
                            UP
                          </span>
                        ) : row.supertrend_dir === -1 ? (
                          <span className="px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 text-[10px] font-semibold">
                            DN
                          </span>
                        ) : (
                          <span className="text-[#94a3b8]">—</span>
                        )}
                      </td>
                      <td className={`num text-right px-2.5 py-2 font-bold whitespace-nowrap ${biasColorClass(row.bias_score)}`}>
                        {row.bias_score > 0 ? `+${row.bias_score.toFixed(0)}` : row.bias_score.toFixed(0)}
                      </td>
                      <td className="px-2.5 py-2 whitespace-nowrap">
                        {row.active_setup ? (
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                row.setup_direction === "LONG"
                                  ? "bg-emerald-500/15 text-emerald-300"
                                  : "bg-rose-500/15 text-rose-300"
                              }`}
                            >
                              {setupDisplayLabel(row.active_setup)}
                            </span>
                            {row.setup_rr !== null && (
                              <span className="num text-[10px] text-[#94a3b8]">
                                {row.setup_rr.toFixed(1)}R
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-[#8494ab]">—</span>
                        )}
                      </td>
                      <td className="num text-right px-2.5 py-2 whitespace-nowrap">
                        {row.nse_bse_spread_pct !== null ? (
                          <span className="inline-flex items-center gap-1 text-[#e5e7eb]">
                            <span>{row.nse_bse_spread_pct.toFixed(2)}%</span>
                            {row.spread_async && (
                              <span
                                title="DELAYED COMPARISON: NSE and BSE quote timestamps are skewed (e.g. 15m delayed BSE feed)"
                                className="inline-flex items-center gap-0.5 px-1 py-0.5 rounded bg-purple-500/20 text-purple-200 border border-purple-400/35 text-[9px] font-semibold"
                              >
                                <AlertTriangle className="w-2.5 h-2.5" aria-hidden="true" />
                                15m del
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="text-[#8494ab]">—</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Companion Signal Feed Timeline */}
        <aside className="terminal-panel xl:col-span-4 flex flex-col min-w-0">
          <div className="p-3 border-b border-[#1f2937] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Signal Feed Timeline
              </h2>
              {stats?.win_rate_pct !== null && stats?.win_rate_pct !== undefined && (
                <span className="num px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/35 text-[10px] font-semibold">
                  Hit Rate {stats.win_rate_pct.toFixed(0)}%
                </span>
              )}
            </div>

            {stats && (
              <div className="grid grid-cols-4 gap-1.5 text-center">
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] py-1.5 px-1">
                  <div className="text-[10px] text-[#94a3b8]">Active</div>
                  <div className="num text-xs font-bold text-sky-300">{stats.active}</div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] py-1.5 px-1">
                  <div className="text-[10px] text-[#94a3b8]">Target</div>
                  <div className="num text-xs font-bold text-emerald-400">{stats.target_hit}</div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] py-1.5 px-1">
                  <div className="text-[10px] text-[#94a3b8]">Stopped</div>
                  <div className="num text-xs font-bold text-rose-400">{stats.stopped_out}</div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] py-1.5 px-1">
                  <div className="text-[10px] text-[#94a3b8]">Expired</div>
                  <div className="num text-xs font-bold text-[#94a3b8]">{stats.expired}</div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-1">
              {SIGNAL_STATUS_FILTERS.map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setSignalStatus(st)}
                  aria-pressed={signalStatus === st}
                  className={`px-2 py-0.5 rounded border text-[10px] font-semibold transition-colors cursor-pointer ${
                    signalStatus === st
                      ? "bg-sky-500/20 text-sky-300 border-sky-400/45"
                      : "bg-[#0b0e14] text-[#94a3b8] border-[#2c384b] hover:text-[#e5e7eb]"
                  }`}
                >
                  {st.replace(/_/g, " ")}
                </button>
              ))}
            </div>
          </div>

          <div className="divide-y divide-[#1f2937]/70 max-h-[620px] overflow-y-auto">
            {visibleSignals.length === 0 ? (
              <div className="px-3 py-10 text-center text-xs text-[#94a3b8]">
                No signals logged for this status filter yet.
              </div>
            ) : (
              visibleSignals.map((sig) => (
                <button
                  key={sig.id}
                  type="button"
                  onClick={() => onOpenSymbol(sig.symbol, sig.exchange)}
                  className="w-full text-left p-3 hover:bg-[#161d2a] transition-colors cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="num text-xs font-bold text-[#e5e7eb]">{sig.symbol}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                          sig.direction === "LONG"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-rose-500/15 text-rose-300"
                        }`}
                      >
                        {sig.direction}
                      </span>
                      <span className="text-[11px] text-[#94a3b8] truncate">
                        {setupDisplayLabel(sig.setup_type)}
                      </span>
                    </div>
                    <span
                      className={`shrink-0 px-1.5 py-0.5 rounded-full border text-[9px] font-semibold ${signalBadgeClass(sig.status)}`}
                    >
                      {sig.status.replace(/_/g, " ")}
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-2 mt-2 text-[11px] num">
                    <div>
                      <span className="text-[#94a3b8] block text-[10px]">Entry</span>
                      <span className="text-sky-300">₹{formatPrice(sig.entry_zone.ref)}</span>
                    </div>
                    <div>
                      <span className="text-[#94a3b8] block text-[10px]">SL</span>
                      <span className="text-rose-400">₹{formatPrice(sig.stop_loss)}</span>
                    </div>
                    <div>
                      <span className="text-[#94a3b8] block text-[10px]">T1 ({sig.rr_t1.toFixed(1)}R)</span>
                      <span className="text-emerald-400">₹{formatPrice(sig.target_1)}</span>
                    </div>
                  </div>

                  <div className="flex items-center justify-between mt-1.5 text-[10px] text-[#94a3b8]">
                    <span className="num">{formatIsoIstTime(sig.created_at_ist)} · {sig.timeframe}</span>
                    {sig.outcome_pnl_pct !== null ? (
                      <span className={`num font-semibold ${deltaColorClass(sig.outcome_pnl_pct)}`}>
                        Outcome {formatPct(sig.outcome_pnl_pct)}
                      </span>
                    ) : (
                      <span className="num">Conf {Math.round(sig.confidence)}%</span>
                    )}
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>
      </div>
      </>
      )}
    </div>
  );
}
