import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Calculator,
  Search,
  ShoppingCart,
  Star,
  Target,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type {
  CandleBar,
  CandleResponse,
  Exchange,
  QuoteDetail,
  SpreadRow,
  TradeSetup,
} from "../types/contracts";
import { api } from "../lib/api";
import {
  biasColorClass,
  biasDisplayLabel,
  deltaColorClass,
  formatCrores,
  formatPct,
  formatPrice,
  formatRatio,
  setupDisplayLabel,
  sourceShortLabel,
} from "../lib/format";
import { AILabPanel } from "../components/AILabPanel";
import { ChronosForecastPanel } from "../components/ChronosForecastPanel";
import { OrderBookDepth } from "../components/OrderBookDepth";
import { PredictionToolsPanel } from "../components/PredictionToolsPanel";
import { StockEdgePatternsCard } from "../components/StockEdgePatternsCard";
import { TechnicalGaugePanel } from "../components/TechnicalGaugePanel";
import { UnifiedConfluenceCard } from "../components/UnifiedConfluenceCard";
import {
  TradingChart,
  type ChartOverlayConfig,
  type SubPaneIndicator,
} from "../components/TradingChart";

export interface TerminalViewProps {
  symbol: string;
  exchange: Exchange;
  timeframe: string;
  liveBarUpdate: { symbol: string; exchange: Exchange; timeframe: string; bar: CandleBar } | null;
  spreadRow: SpreadRow | null;
  flashDirection: "up" | "down" | undefined;
  isStarred: boolean;
  onToggleStar: (symbol: string, exchange: Exchange) => void;
  onChangeExchange: (exchange: Exchange) => void;
  onChangeTimeframe: (tf: string) => void;
  onOpenSearch: () => void;
  onLoadInRiskCalc: (symbol: string, exchange: Exchange, setup: TradeSetup, ltp: number) => void;
  onQuickPaperTrade: (symbol: string, exchange: Exchange, setup: TradeSetup | null, ltp: number) => void;
  onNotifyError: (title: string, message: string) => void;
  capital?: number;
  riskPct?: number;
}

const TIMEFRAMES = ["1m", "5m", "15m"] as const;

type TerminalSuiteTab = "call_sheet" | "quant_ai" | "patterns" | "chronos" | "depth";

const TERMINAL_SUITE_TABS: ReadonlyArray<{ id: TerminalSuiteTab; label: string }> = [
  { id: "call_sheet", label: "Call Sheet & TA" },
  { id: "quant_ai", label: "Quant AI" },
  { id: "patterns", label: "Patterns & Edge" },
  { id: "chronos", label: "Chronos-3" },
  { id: "depth", label: "Depth & Stats" },
];

const OVERLAY_CHIPS: Array<{ key: keyof ChartOverlayConfig; label: string; color: string }> = [
  { key: "vwap", label: "VWAP ±1σ", color: "#38bdf8" },
  { key: "ema", label: "EMA 9/21/50", color: "#facc15" },
  { key: "supertrend", label: "Supertrend", color: "#10b981" },
  { key: "bb", label: "Bollinger", color: "#94a3b8" },
  { key: "orb", label: "ORB 15m", color: "#38bdf8" },
  { key: "cpr", label: "CPR/Pivots", color: "#c084fc" },
  { key: "markers", label: "Signals", color: "#10b981" },
];

function BiasGauge({ score, label, completeness }: { score: number; label: string; completeness: number }) {
  const clamped = Math.max(-100, Math.min(100, score));
  // Map -100..+100 to angle -90deg..+90deg on semicircle
  const angleDeg = (clamped / 100) * 90;
  const strokeColor =
    clamped >= 25 ? "#10b981" : clamped <= -25 ? "#f43f5e" : "#94a3b8";

  return (
    <div className="flex flex-col items-center">
      <svg
        viewBox="0 0 200 112"
        className="w-full max-w-[210px] h-auto"
        role="img"
        aria-label={`Composite Bias Score ${clamped.toFixed(0)} out of 100, ${label}`}
      >
        {/* Background track */}
        <path
          d="M 20 96 A 80 80 0 0 1 180 96"
          fill="none"
          stroke="#1f2937"
          strokeWidth="12"
          strokeLinecap="round"
        />
        {/* Bearish segment */}
        <path
          d="M 20 96 A 80 80 0 0 1 68 23"
          fill="none"
          stroke="rgba(244,63,94,0.45)"
          strokeWidth="12"
          strokeLinecap="round"
        />
        {/* Neutral segment */}
        <path
          d="M 74 20 A 80 80 0 0 1 126 20"
          fill="none"
          stroke="rgba(148,163,184,0.35)"
          strokeWidth="12"
        />
        {/* Bullish segment */}
        <path
          d="M 132 23 A 80 80 0 0 1 180 96"
          fill="none"
          stroke="rgba(16,185,129,0.45)"
          strokeWidth="12"
          strokeLinecap="round"
        />
        {/* Needle */}
        <g transform={`translate(100 96) rotate(${angleDeg})`}>
          <line
            x1="0"
            y1="0"
            x2="0"
            y2="-68"
            stroke={strokeColor}
            strokeWidth="3"
            strokeLinecap="round"
          />
          <circle cx="0" cy="0" r="5" fill="#e5e7eb" />
        </g>
        <text x="18" y="110" fontSize="10" fill="#94a3b8" textAnchor="middle">-100</text>
        <text x="100" y="110" fontSize="10" fill="#94a3b8" textAnchor="middle">0</text>
        <text x="182" y="110" fontSize="10" fill="#94a3b8" textAnchor="middle">+100</text>
      </svg>

      <div className={`num text-2xl font-bold leading-none -mt-1 ${biasColorClass(clamped)}`}>
        {clamped > 0 ? `+${clamped.toFixed(0)}` : clamped.toFixed(0)}
      </div>
      <div className={`text-xs font-semibold mt-1 ${biasColorClass(clamped)}`}>{label}</div>
      <div className="num text-[10px] text-[#94a3b8] mt-0.5">
        Data completeness: {Math.round(completeness)}%
      </div>
    </div>
  );
}

function FactorBar({ name, value }: { name: string; value: number }) {
  const clamped = Math.max(-100, Math.min(100, value));
  const widthPct = Math.abs(clamped) / 2; // 0..50% from center
  const isPos = clamped >= 0;

  return (
    <div>
      <div className="flex items-center justify-between text-[11px] mb-1">
        <span className="text-[#94a3b8]">{name}</span>
        <span className={`num font-semibold ${isPos ? "text-emerald-400" : "text-rose-400"}`}>
          {clamped > 0 ? `+${clamped.toFixed(0)}` : clamped.toFixed(0)}
        </span>
      </div>
      <div className="relative h-2 rounded-full bg-[#1f2937] overflow-hidden">
        <div className="absolute inset-y-0 left-1/2 w-px bg-[#475569]" aria-hidden="true" />
        <div
          className={`absolute inset-y-0 ${isPos ? "bg-emerald-500 left-1/2" : "bg-rose-500 right-1/2"} transition-[width] duration-300`}
          style={{ width: `${widthPct}%` }}
        />
      </div>
    </div>
  );
}

export function TerminalView({
  symbol,
  exchange,
  timeframe,
  liveBarUpdate,
  spreadRow,
  flashDirection,
  isStarred,
  onToggleStar,
  onChangeExchange,
  onChangeTimeframe,
  onOpenSearch,
  onLoadInRiskCalc,
  onQuickPaperTrade,
  onNotifyError,
  capital,
  riskPct,
}: TerminalViewProps) {
  const [candlesData, setCandlesData] = useState<CandleResponse | null>(null);
  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [subPane, setSubPane] = useState<SubPaneIndicator>("rsi");
  const [suiteTab, setSuiteTab] = useState<TerminalSuiteTab>("call_sheet");
  const [overlayConfig, setOverlayConfig] = useState<ChartOverlayConfig>({
    vwap: true,
    ema: true,
    supertrend: true,
    bb: false,
    orb: true,
    cpr: false,
    markers: true,
  });

  const loadData = useCallback(
    (signal?: AbortSignal): void => {
      setLoading(true);
      setErrorMsg(null);
      Promise.all([
        api.getCandles(symbol, exchange, timeframe, 300, signal),
        api.getQuoteDetail(symbol, exchange, signal),
      ])
        .then(([candlesRes, detailRes]) => {
          setCandlesData(candlesRes);
          setDetail(detailRes);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (err instanceof DOMException && err.name === "AbortError") return;
          const msg = err instanceof Error ? err.message : "Failed to load terminal data";
          if (msg.includes("timed out") && signal?.aborted) return;
          setErrorMsg(msg);
          setLoading(false);
          onNotifyError(`Terminal load failed (${symbol})`, msg);
        });
    },
    [symbol, exchange, timeframe, onNotifyError],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadData(controller.signal);
    const timer = window.setInterval(() => {
      api
        .getQuoteDetail(symbol, exchange, controller.signal)
        .then(setDetail)
        .catch(() => {
          // Non-fatal background detail refresh failure
        });
    }, 5000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [symbol, exchange, timeframe, loadData]);

  // Apply incremental live candle update from WebSocket stream
  useEffect(() => {
    if (!liveBarUpdate) return;
    if (
      liveBarUpdate.symbol !== symbol ||
      liveBarUpdate.exchange !== exchange ||
      liveBarUpdate.timeframe !== timeframe
    ) {
      return;
    }
    setCandlesData((prev) => {
      if (!prev) return prev;
      const incoming = liveBarUpdate.bar;
      const nextBars = [...prev.bars];
      const last = nextBars[nextBars.length - 1];
      if (last && last.time === incoming.time) {
        nextBars[nextBars.length - 1] = incoming;
      } else if (!last || incoming.time > last.time) {
        nextBars.push(incoming);
      } else {
        return prev;
      }
      return { ...prev, bars: nextBars };
    });
  }, [liveBarUpdate, symbol, exchange, timeframe]);

  const toggleOverlay = (key: keyof ChartOverlayConfig): void => {
    setOverlayConfig((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const quote = detail?.quote ?? null;
  const insight = candlesData?.insight ?? null;
  const setup = insight?.setup ?? null;
  const isBseDelayed =
    exchange === "BSE" &&
    ((detail?.meta.delay_minutes ?? 0) > 0 ||
      detail?.meta.source === "YAHOO_FALLBACK" ||
      (candlesData?.meta.delay_minutes ?? 0) > 0);
  const flashClass =
    flashDirection === "up" ? "flash-up" : flashDirection === "down" ? "flash-down" : "";

  const ltp = quote?.ltp ?? candlesData?.bars[candlesData.bars.length - 1]?.close ?? 0;
  const range52Pct =
    detail?.year_low !== null &&
    detail?.year_low !== undefined &&
    detail?.year_high !== null &&
    detail?.year_high !== undefined &&
    detail.year_high > detail.year_low
      ? Math.max(
          0,
          Math.min(100, ((ltp - detail.year_low) / (detail.year_high - detail.year_low)) * 100),
        )
      : null;

  return (
    <div className="space-y-3">
      {/* Alias notice if legacy ticker mapped (e.g. TATAMOTORS -> TMPV) */}
      {(candlesData?.alias_notice || detail?.alias_notice) && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/12 px-3 py-2 text-xs text-amber-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 text-amber-400" aria-hidden="true" />
          <span>{candlesData?.alias_notice ?? detail?.alias_notice}</span>
        </div>
      )}

      {/* Symbol & Controls Header */}
      <header className="terminal-panel px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenSearch}
            className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-[#2c384b] bg-[#0b0e14] hover:border-sky-400/50 transition-colors cursor-pointer"
          >
            <Search className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
            <h1 className="num text-base font-bold text-[#e5e7eb] leading-none">{symbol}</h1>
            <span className="text-[11px] text-[#94a3b8] max-w-[160px] truncate hidden sm:inline">
              {quote?.company_name ?? ""}
            </span>
          </button>

          {/* NSE / BSE Toggle */}
          <div className="inline-flex rounded-lg border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
            {(["NSE", "BSE"] as const).map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => onChangeExchange(ex)}
                aria-pressed={exchange === ex}
                className={`px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                  exchange === ex
                    ? "bg-sky-500/20 text-sky-300"
                    : "text-[#94a3b8] hover:text-[#e5e7eb]"
                }`}
              >
                {ex}
              </button>
            ))}
          </div>

          {isBseDelayed && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-purple-500/15 text-purple-200 border border-purple-400/45 text-[11px] font-semibold">
              <AlertTriangle className="w-3 h-3" aria-hidden="true" />
              15m delayed
            </span>
          )}

          {/* Live Price & Change */}
          <div className={`px-2 py-0.5 ${flashClass}`}>
            <div className="flex items-baseline gap-2">
              <span className="num text-xl font-bold text-[#e5e7eb]">
                {ltp > 0 ? `₹${formatPrice(ltp)}` : "—"}
              </span>
              {quote && (
                <span className={`num text-xs font-semibold ${deltaColorClass(quote.change)}`}>
                  {quote.change > 0 ? "+" : ""}
                  {formatPrice(quote.change)} ({formatPct(quote.pct_change)})
                </span>
              )}
            </div>
          </div>

          {/* NSE/BSE spread pill */}
          {spreadRow && (
            <span
              title={spreadRow.delay_warning ?? spreadRow.async_reason ?? "Dual-listed price spread"}
              className="hidden xl:inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[11px] text-[#94a3b8]"
            >
              Spread:
              <span className="num text-[#e5e7eb] font-medium">
                ₹{formatPrice(spreadRow.spread_abs)} ({spreadRow.spread_pct.toFixed(2)}%)
              </span>
              {(spreadRow.delayed_comparison || spreadRow.async_quotes) && (
                <span className="text-purple-200 font-semibold">· 15m del</span>
              )}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onToggleStar(symbol, exchange)}
            aria-label={isStarred ? `Remove ${symbol} from watchlist` : `Add ${symbol} to watchlist`}
            aria-pressed={isStarred}
            className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
              isStarred
                ? "border-amber-400/50 bg-amber-500/15 text-amber-300"
                : "border-[#2c384b] bg-[#0b0e14] text-[#94a3b8] hover:text-[#e5e7eb]"
            }`}
          >
            <Star className={`w-3.5 h-3.5 ${isStarred ? "fill-amber-400" : ""}`} aria-hidden="true" />
            <span className="hidden sm:inline">{isStarred ? "Watched" : "Watch"}</span>
          </button>

          {/* Timeframe Pills */}
          <div className="inline-flex rounded-lg border border-[#2c384b] bg-[#0b0e14] p-0.5 text-xs font-semibold">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onChangeTimeframe(tf)}
                aria-pressed={timeframe === tf}
                className={`num px-2.5 py-1 rounded-md transition-colors cursor-pointer ${
                  timeframe === tf
                    ? "bg-sky-500/20 text-sky-300"
                    : "text-[#94a3b8] hover:text-[#e5e7eb]"
                }`}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* Main Grid: Chart Area + Right Insights Rail */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
        {/* Left: Chart & Overlay Chips */}
        <div className="lg:col-span-8 xl:col-span-8 space-y-2.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex overflow-x-auto no-scrollbar sm:flex-wrap items-center gap-1.5 max-w-full pb-0.5" role="group" aria-label="Chart overlays">
              {OVERLAY_CHIPS.map((chip) => {
                const active = overlayConfig[chip.key];
                return (
                  <button
                    key={chip.key}
                    type="button"
                    onClick={() => toggleOverlay(chip.key)}
                    aria-pressed={active}
                    className={`shrink-0 inline-flex items-center gap-1.5 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer ${
                      active
                        ? "bg-[#161d2a] text-[#e5e7eb] border-sky-400/45"
                        : "bg-[#0d1118] text-[#94a3b8] border-[#1f2937] hover:text-[#e5e7eb]"
                    }`}
                  >
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: active ? chip.color : "#475569" }}
                      aria-hidden="true"
                    />
                    {chip.label}
                  </button>
                );
              })}
            </div>

            <div className="inline-flex rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-[11px] font-semibold">
              {(["rsi", "macd"] as const).map((pane) => (
                <button
                  key={pane}
                  type="button"
                  onClick={() => setSubPane(pane)}
                  aria-pressed={subPane === pane}
                  className={`px-2 py-0.5 rounded uppercase transition-colors cursor-pointer ${
                    subPane === pane
                      ? "bg-sky-500/20 text-sky-300"
                      : "text-[#94a3b8] hover:text-[#e5e7eb]"
                  }`}
                >
                  {pane === "rsi" ? "RSI(14)" : "MACD"}
                </button>
              ))}
            </div>
          </div>

          {errorMsg && (
            <div className="rounded-lg border border-rose-500/40 bg-rose-500/12 px-3 py-2 text-xs text-rose-200 flex items-center justify-between gap-2">
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => loadData()}
                className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-400/40 text-rose-100 hover:bg-rose-500/30 cursor-pointer"
              >
                Retry
              </button>
            </div>
          )}

          <div className="h-[340px] sm:h-[440px] lg:h-[540px] relative">
            {loading && !candlesData ? (
              <div className="w-full h-full rounded-lg border border-[#1f2937] bg-[#0d121a] flex items-center justify-center text-sm text-[#94a3b8]">
                Loading intraday chart for {symbol}…
              </div>
            ) : (
              <TradingChart
                symbol={symbol}
                exchange={exchange}
                timeframe={timeframe}
                bars={candlesData?.bars ?? []}
                overlays={candlesData?.overlays ?? null}
                indicators={candlesData?.indicators ?? null}
                signals={candlesData?.signals ?? []}
                activeSetup={setup}
                overlayConfig={overlayConfig}
                subPane={subPane}
              />
            )}
          </div>

          {/* Unified Multi-Engine Trade Verdict, Copy Plan, Offline Copilot & Research Notes */}
          <UnifiedConfluenceCard
            symbol={symbol}
            exchange={exchange}
            timeframe={timeframe}
            bars={candlesData?.bars ?? []}
            overlays={candlesData?.overlays ?? null}
            indicators={candlesData?.indicators ?? null}
            capital={capital}
            riskPct={riskPct}
            onPaperTrade={(confSetup) =>
              onQuickPaperTrade(symbol, exchange, confSetup, ltp)
            }
          />

          {/* Segmented Analysis Suite Tabs — eliminates vertical dump, 0 features removed */}
          <div
            role="tablist"
            aria-label="Stock analysis suites"
            className="flex overflow-x-auto no-scrollbar items-center gap-1 rounded-lg border border-[#1e2736] bg-[#0b0f16] p-1"
          >
            {TERMINAL_SUITE_TABS.map((tab) => {
              const active = suiteTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setSuiteTab(tab.id)}
                  className={`shrink-0 px-3 py-1.5 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? "bg-[#151b26] text-[#e6ebf2] border border-[#2c384a]"
                      : "text-[#94a3b8] border border-transparent hover:text-[#e6ebf2]"
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          {suiteTab === "call_sheet" && (
            <PredictionToolsPanel
              symbol={symbol}
              exchange={exchange}
              bars={candlesData?.bars ?? []}
              overlays={candlesData?.overlays ?? null}
              indicators={candlesData?.indicators ?? null}
              ltp={
                candlesData && candlesData.bars.length > 0
                  ? candlesData.bars[candlesData.bars.length - 1]!.close
                  : ltp
              }
              capital={capital}
              riskPct={riskPct}
              onLoadPlaybook={(playbookSetup) =>
                onLoadInRiskCalc(symbol, exchange, playbookSetup, ltp)
              }
              onPaperTradeCall={(callSetup) =>
                onQuickPaperTrade(symbol, exchange, callSetup, ltp)
              }
            />
          )}

          {suiteTab === "chronos" && (
            <ChronosForecastPanel
              symbol={symbol}
              timeframe={timeframe}
              bars={candlesData?.bars ?? []}
              onPaperTrade={(chronosSetup) =>
                onQuickPaperTrade(symbol, exchange, chronosSetup, ltp)
              }
            />
          )}

          {suiteTab === "patterns" && (
            <div className="space-y-3">
              <StockEdgePatternsCard
                symbol={symbol}
                bars={candlesData?.bars ?? []}
                overlays={candlesData?.overlays ?? null}
                indicators={candlesData?.indicators ?? null}
                onPaperTrade={(patSetup) =>
                  onQuickPaperTrade(symbol, exchange, patSetup, ltp)
                }
              />
              <TechnicalGaugePanel
                bars={candlesData?.bars ?? []}
                overlays={candlesData?.overlays ?? null}
                indicators={candlesData?.indicators ?? null}
                timeframe={timeframe}
              />
            </div>
          )}

          {suiteTab === "quant_ai" && (
            <AILabPanel
              symbol={symbol}
              exchange={exchange}
              timeframe={timeframe}
              bars={candlesData?.bars ?? []}
              overlays={candlesData?.overlays ?? null}
              indicators={candlesData?.indicators ?? null}
              ltp={
                candlesData && candlesData.bars.length > 0
                  ? candlesData.bars[candlesData.bars.length - 1]!.close
                  : ltp
              }
              capital={capital}
              riskPct={riskPct}
            />
          )}

          {suiteTab === "depth" && (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              <OrderBookDepth
                orderBook={detail?.order_book ?? null}
                sourceLabel={detail ? sourceShortLabel(detail.meta.source, detail.meta.delay_minutes) : undefined}
              />

              <div className="terminal-panel p-3.5 space-y-2.5">
                <h3 className="section-title">
                  Session &amp; Fundamentals
                </h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <div>
                    <dt className="kpi-label">Open / Prev Close</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {quote ? `₹${formatPrice(quote.open)} / ₹${formatPrice(quote.previous_close)}` : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Day Range</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {quote ? `₹${formatPrice(quote.low)} – ₹${formatPrice(quote.high)}` : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">VWAP</dt>
                    <dd className="num text-sky-300 font-medium mt-0.5">
                      {quote?.vwap ? `₹${formatPrice(quote.vwap)}` : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Delivery %</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {detail?.delivery_pct !== null && detail?.delivery_pct !== undefined
                        ? `${detail.delivery_pct.toFixed(2)}%`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Daily / Annual Vol</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {detail?.daily_volatility !== null && detail?.daily_volatility !== undefined
                        ? `${detail.daily_volatility.toFixed(2)}%`
                        : "—"}{" "}
                      /{" "}
                      {detail?.annual_volatility !== null && detail?.annual_volatility !== undefined
                        ? `${detail.annual_volatility.toFixed(1)}%`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Impact Cost</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {detail?.impact_cost !== null && detail?.impact_cost !== undefined
                        ? `${detail.impact_cost.toFixed(3)}%`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Market Cap</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">{formatCrores(detail?.market_cap_cr)}</dd>
                  </div>
                  <div>
                    <dt className="kpi-label">Symbol / Sector P/E</dt>
                    <dd className="num text-[#e6ebf2] mt-0.5">
                      {detail?.symbol_pe ? detail.symbol_pe.toFixed(1) : "—"} /{" "}
                      {detail?.sector_pe ? detail.sector_pe.toFixed(1) : "—"}
                    </dd>
                  </div>
                </dl>

                {range52Pct !== null && detail && detail.year_low !== null && detail.year_high !== null && (
                  <div className="pt-2 border-t border-[#1e2736]">
                    <div className="flex justify-between text-[11px] text-[#94a3b8] mb-1 num">
                      <span>52W L ₹{formatPrice(detail.year_low)}</span>
                      <span>52W Range</span>
                      <span>52W H ₹{formatPrice(detail.year_high)}</span>
                    </div>
                    <div className="relative h-1.5 rounded-full bg-[#1e2736]">
                      <div
                        className="absolute top-1/2 -translate-y-1/2 w-2.5 h-2.5 rounded-full bg-sky-400 border border-[#090c12]"
                        style={{ left: `calc(${range52Pct}% - 5px)` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Right Insights Sidebar — sticky on desktop so zero vertical void */}
        <aside className="lg:col-span-4 xl:col-span-4 space-y-3 min-w-0 lg:sticky lg:top-16 self-start">
          {/* Composite Bias Gauge */}
          <section className="terminal-panel p-3.5">
            <div className="flex items-center justify-between gap-2 mb-1">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Composite Bias Score
              </h2>
              {insight?.trend_regime && (
                <span className="px-1.5 py-0.5 rounded bg-[#161d2a] border border-[#2c384b] text-[10px] font-medium text-[#94a3b8]">
                  {insight.trend_regime.replace(/_/g, " ")}
                </span>
              )}
            </div>

            {insight ? (
              <>
                <BiasGauge
                  score={insight.bias_score}
                  label={biasDisplayLabel(insight.bias_label)}
                  completeness={insight.data_completeness_pct}
                />
                {insight.summary && (
                  <p className="mt-2.5 text-[11px] text-[#94a3b8] leading-snug text-center">
                    {insight.summary}
                  </p>
                )}

                <div className="mt-3.5 pt-3 border-t border-[#1f2937] space-y-2">
                  <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#94a3b8]">
                    5-Factor Breakdown
                  </h3>
                  <FactorBar name="Trend (EMA 9/21/50)" value={insight.factors.trend} />
                  <FactorBar name="VWAP Position & Slope" value={insight.factors.vwap} />
                  <FactorBar name="Momentum (RSI + MACD)" value={insight.factors.momentum} />
                  <FactorBar name="Volume Participation" value={insight.factors.volume} />
                  <FactorBar name="ADX / Directional Strength" value={insight.factors.adx} />
                </div>
              </>
            ) : (
              <div className="py-6 text-center text-xs text-[#94a3b8]">
                Awaiting candles for quantitative analysis…
              </div>
            )}
          </section>

          {/* Actionable Trade Setup Card */}
          <section className="terminal-panel p-3.5">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
                <Target className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                Actionable Setup
              </h2>
              {setup && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                    setup.direction === "LONG"
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/40"
                      : "bg-rose-500/15 text-rose-300 border-rose-500/40"
                  }`}
                >
                  {setup.direction === "LONG" ? (
                    <TrendingUp className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <TrendingDown className="w-3 h-3" aria-hidden="true" />
                  )}
                  {setup.direction}
                </span>
              )}
            </div>

            {setup ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-bold text-[#e5e7eb]">
                    {setupDisplayLabel(setup.setup_type)}
                  </span>
                  <span className="num text-[11px] font-semibold text-sky-300">
                    Conf {Math.round(setup.confidence)}%
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Entry Zone</div>
                    <div className="num font-semibold text-sky-300 mt-0.5">
                      ₹{formatPrice(setup.entry_zone.low)}–{formatPrice(setup.entry_zone.high)}
                    </div>
                  </div>
                  <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">Stop Loss</div>
                    <div className="num font-semibold text-rose-400 mt-0.5">
                      ₹{formatPrice(setup.stop_loss)}
                    </div>
                  </div>
                  <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">
                      Target 1 ({formatRatio(setup.rr_t1, "R")})
                    </div>
                    <div className="num font-semibold text-emerald-400 mt-0.5">
                      ₹{formatPrice(setup.target_1)}
                    </div>
                  </div>
                  <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
                    <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">
                      Target 2 ({formatRatio(setup.rr_t2, "R")})
                    </div>
                    <div className="num font-semibold text-emerald-300 mt-0.5">
                      ₹{formatPrice(setup.target_2)}
                    </div>
                  </div>
                </div>

                <div className="text-[11px] space-y-1.5 text-[#94a3b8] leading-snug">
                  <p>
                    <strong className="text-[#e5e7eb]">Rationale:</strong> {setup.rationale}
                  </p>
                  <p>
                    <strong className="text-amber-300">Invalidation:</strong> {setup.invalidation}
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => onLoadInRiskCalc(symbol, exchange, setup, ltp)}
                    className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg border border-sky-400/45 bg-sky-500/15 hover:bg-sky-500/25 text-xs font-semibold text-sky-200 transition-colors cursor-pointer"
                  >
                    <Calculator className="w-3.5 h-3.5" aria-hidden="true" />
                    Load in Risk Calc
                  </button>
                  <button
                    type="button"
                    onClick={() => onQuickPaperTrade(symbol, exchange, setup, ltp)}
                    className={`inline-flex items-center justify-center gap-1.5 px-2.5 py-2 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                      setup.direction === "LONG"
                        ? "border-emerald-400/45 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200"
                        : "border-rose-400/45 bg-rose-500/15 hover:bg-rose-500/25 text-rose-200"
                    }`}
                  >
                    <ShoppingCart className="w-3.5 h-3.5" aria-hidden="true" />
                    Quick Paper Trade
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-xs text-[#94a3b8] leading-relaxed">
                  No high-conviction intraday setup active right now. Monitor VWAP reclaim, ORB
                  breakout, or Supertrend flip levels on the chart.
                </p>
                <button
                  type="button"
                  onClick={() => onQuickPaperTrade(symbol, exchange, null, ltp)}
                  disabled={ltp <= 0}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-[#2c384b] bg-[#161d2a] hover:border-sky-400/45 text-xs font-semibold text-[#e5e7eb] disabled:opacity-50 transition-colors cursor-pointer"
                >
                  <ShoppingCart className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                  Open Paper Ticket for {symbol}
                </button>
              </div>
            )}
          </section>

          {/* Key Levels Summary (ORB + CPR) */}
          {candlesData?.overlays && (candlesData.overlays.orb_15m || candlesData.overlays.cpr) && (
            <section className="terminal-panel p-3.5 space-y-2.5">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb]">
                Key Intraday Levels
              </h3>
              {candlesData.overlays.orb_15m && (
                <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2.5 text-xs">
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-sky-300">ORB 15m</span>
                    <span className="text-[10px] font-semibold text-[#94a3b8]">
                      {candlesData.overlays.orb_15m.status.replace(/_/g, " ")}
                    </span>
                  </div>
                  <div className="flex justify-between num text-[11px] text-[#e5e7eb]">
                    <span>H: ₹{formatPrice(candlesData.overlays.orb_15m.high)}</span>
                    <span>L: ₹{formatPrice(candlesData.overlays.orb_15m.low)}</span>
                  </div>
                </div>
              )}
              {candlesData.overlays.cpr && (
                <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2.5 text-xs">
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-purple-200">CPR / Pivots</span>
                    <span className="text-[10px] font-semibold text-[#94a3b8]">
                      {candlesData.overlays.cpr.classification} ({candlesData.overlays.cpr.cpr_width_pct.toFixed(2)}%)
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1 num text-[11px]">
                    <span className="text-rose-300">R1 ₹{formatPrice(candlesData.overlays.cpr.r1)}</span>
                    <span className="text-center text-[#e5e7eb]">P ₹{formatPrice(candlesData.overlays.cpr.pivot)}</span>
                    <span className="text-right text-emerald-300">S1 ₹{formatPrice(candlesData.overlays.cpr.s1)}</span>
                  </div>
                </div>
              )}
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}
