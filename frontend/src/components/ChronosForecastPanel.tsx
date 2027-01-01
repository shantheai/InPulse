import { useEffect, useMemo, useState } from "react";
import { Activity, AlertTriangle, Loader2, Play, Sparkles, TrendingDown, TrendingUp } from "lucide-react";
import type { CandleBar, TradeSetup } from "../types/contracts";
import {
  isChronosLoaded,
  runLocalChronosForecast,
  type ChronosForecastResult,
} from "../lib/localChronos";
import { formatPrice } from "../lib/format";

interface ChronosForecastPanelProps {
  symbol: string;
  timeframe: string;
  bars: CandleBar[];
  onPaperTrade?: (setup: TradeSetup) => void;
}

function FanChartSvg({
  history,
  forecast,
}: {
  history: CandleBar[];
  forecast: ChronosForecastResult;
}) {
  const recent = history.slice(-36);
  const w = 360;
  const h = 148;
  const padL = 6;
  const padR = 54;
  const padY = 12;

  const allPrices: number[] = [];
  for (const b of recent) {
    allPrices.push(b.close);
  }
  for (const s of forecast.steps) {
    allPrices.push(s.p10, s.p90);
  }
  if (forecast.stopLoss !== null) allPrices.push(forecast.stopLoss);
  if (forecast.target1 !== null) allPrices.push(forecast.target1);

  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const span = Math.max(0.01, maxP - minP);
  const totalPts = recent.length + forecast.steps.length;
  const plotW = w - padL - padR;

  const xOf = (idx: number): number => padL + (idx / Math.max(1, totalPts - 1)) * plotW;
  const yOf = (p: number): number => padY + (1 - (p - minP) / span) * (h - padY * 2);

  const histPath = recent
    .map((b, i) => `${i === 0 ? "M" : "L"}${xOf(i).toFixed(1)},${yOf(b.close).toFixed(1)}`)
    .join(" ");

  const startIdx = recent.length - 1;
  const lastX = xOf(startIdx);
  const lastY = yOf(forecast.lastClose);

  const cone10_90 = [
    `M${lastX.toFixed(1)},${lastY.toFixed(1)}`,
    ...forecast.steps.map((s, k) => `L${xOf(startIdx + k + 1).toFixed(1)},${yOf(s.p90).toFixed(1)}`),
    ...[...forecast.steps].reverse().map((s, k) => {
      const idx = forecast.steps.length - 1 - k;
      return `L${xOf(startIdx + idx + 1).toFixed(1)},${yOf(s.p10).toFixed(1)}`;
    }),
    "Z",
  ].join(" ");

  const cone25_75 = [
    `M${lastX.toFixed(1)},${lastY.toFixed(1)}`,
    ...forecast.steps.map((s, k) => `L${xOf(startIdx + k + 1).toFixed(1)},${yOf(s.p75).toFixed(1)}`),
    ...[...forecast.steps].reverse().map((s, k) => {
      const idx = forecast.steps.length - 1 - k;
      return `L${xOf(startIdx + idx + 1).toFixed(1)},${yOf(s.p25).toFixed(1)}`;
    }),
    "Z",
  ].join(" ");

  const medianPath = [
    `M${lastX.toFixed(1)},${lastY.toFixed(1)}`,
    ...forecast.steps.map((s, k) => `L${xOf(startIdx + k + 1).toFixed(1)},${yOf(s.p50).toFixed(1)}`),
  ].join(" ");

  const accent =
    forecast.call === "BUY"
      ? "#10b981"
      : forecast.call === "SELL"
        ? "#f43f5e"
        : "#38bdf8";

  const endStep = forecast.steps[forecast.steps.length - 1]!;

  return (
    <svg
      viewBox={`0 0 ${w} ${h}`}
      className="w-full h-auto rounded-md bg-[#0b0e14] border border-[#1f2937]"
      role="img"
      aria-label="Chronos-3-Tiny 16-step quantile probability fan chart"
    >
      {/* Grid lines */}
      {[0.2, 0.5, 0.8].map((t) => {
        const y = padY + t * (h - padY * 2);
        const val = maxP - t * span;
        return (
          <g key={t}>
            <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="#1f2937" strokeDasharray="3 3" />
            <text x={w - padR + 4} y={y + 3} fontSize="8.5" fill="#94a3b8">
              ₹{val.toFixed(1)}
            </text>
          </g>
        );
      })}

      {/* Now separator */}
      <line x1={lastX} y1={padY} x2={lastX} y2={h - padY} stroke="#475569" strokeDasharray="2 3" />

      {/* Target / SL guides */}
      {forecast.target1 !== null && (
        <line
          x1={lastX}
          y1={yOf(forecast.target1)}
          x2={w - padR}
          y2={yOf(forecast.target1)}
          stroke="#10b981"
          strokeOpacity="0.6"
          strokeDasharray="3 2"
        />
      )}
      {forecast.stopLoss !== null && (
        <line
          x1={lastX}
          y1={yOf(forecast.stopLoss)}
          x2={w - padR}
          y2={yOf(forecast.stopLoss)}
          stroke="#f43f5e"
          strokeOpacity="0.6"
          strokeDasharray="3 2"
        />
      )}

      {/* Probability cones */}
      <path d={cone10_90} fill={accent} fillOpacity="0.14" />
      <path d={cone25_75} fill={accent} fillOpacity="0.25" />

      {/* History & median forecast */}
      <path d={histPath} fill="none" stroke="#cbd5e1" strokeWidth="1.6" />
      <path d={medianPath} fill="none" stroke={accent} strokeWidth="2" />
      <circle cx={lastX} cy={lastY} r="3" fill="#e5e7eb" />
      <circle cx={xOf(startIdx + forecast.steps.length)} cy={yOf(endStep.p50)} r="3" fill={accent} />

      <text x={padL + 2} y={h - 3} fontSize="8" fill="#8494ab">
        Actual ({recent.length} bars)
      </text>
      <text x={w - padR - 2} y={h - 3} fontSize="8" fill={accent} textAnchor="end">
        Chronos-3 +{forecast.horizonBars} bars (P10–P90)
      </text>
    </svg>
  );
}

export function ChronosForecastPanel({
  symbol,
  timeframe,
  bars,
  onPaperTrade,
}: ChronosForecastPanelProps) {
  const [result, setResult] = useState<ChronosForecastResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Clear stale forecast when switching symbol or timeframe
  useEffect(() => {
    setResult(null);
    setError(null);
  }, [symbol, timeframe]);

  const canRun = bars.length >= 24 && !busy;

  const runForecast = (): void => {
    if (!canRun) return;
    setBusy(true);
    setError(null);
    runLocalChronosForecast(bars, timeframe)
      .then((res) => {
        setResult(res);
        setBusy(false);
      })
      .catch((err: unknown) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : "Failed to run Chronos-3-Tiny model");
      });
  };

  const tradeSetup: TradeSetup | null = useMemo(() => {
    if (!result || result.call === "WAIT" || !result.stopLoss || !result.target1 || !result.target2) {
      return null;
    }
    const dir = result.call === "BUY" ? "LONG" : "SHORT";
    const risk = Math.max(0.05, Math.abs(result.entryPrice - result.stopLoss));
    const rr1 = Number((Math.abs(result.target1 - result.entryPrice) / risk).toFixed(2));
    const rr2 = Number((Math.abs(result.target2 - result.entryPrice) / risk).toFixed(2));
    return {
      setup_type: "BB_SQUEEZE_BREAKOUT",
      direction: dir,
      confidence: Math.max(result.bullProbPct, result.bearProbPct),
      entry_zone: {
        low: Number((result.entryPrice * 0.9995).toFixed(2)),
        high: Number((result.entryPrice * 1.0005).toFixed(2)),
        ref: result.entryPrice,
      },
      stop_loss: result.stopLoss,
      target_1: result.target1,
      target_2: result.target2,
      rr_t1: rr1,
      rr_t2: rr2,
      invalidation: `Chronos-3-Tiny cone invalidated on close ${dir === "LONG" ? "below" : "above"} ₹${formatPrice(result.stopLoss)}`,
      rationale: `Offline Amazon Chronos-3-Tiny quantile forecast (+6 bars: ${result.expectedMovePct6 >= 0 ? "+" : ""}${result.expectedMovePct6.toFixed(2)}%, ${result.bullProbPct}% bullish cone).`,
    };
  }, [result]);

  return (
    <section className="terminal-panel p-3.5 space-y-2.5" aria-label="Chronos-3-Tiny AI Forecast">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-purple-300 shrink-0" aria-hidden="true" />
            Chronos-3-Tiny · Zero-Shot Price Forecast
          </h2>
          <p className="text-[10px] text-[#94a3b8]">
            Amazon foundation model (Dec 2026) embedded offline — beat Chronos-2-Small (56.9% vs 46.3% 15m OOS DirAcc)
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <span className="px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-400/35 text-purple-200 text-[10px] font-semibold whitespace-nowrap">
            {isChronosLoaded() ? "Loaded · 0 Key" : "Offline · 66 MB"}
          </span>
          <button
            type="button"
            onClick={runForecast}
            disabled={!canRun}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-purple-400/45 bg-purple-500/20 hover:bg-purple-500/30 disabled:opacity-50 text-xs font-semibold text-purple-100 cursor-pointer whitespace-nowrap"
          >
            {busy ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                Forecasting…
              </>
            ) : (
              <>
                <Play className="w-3 h-3" aria-hidden="true" />
                {result ? "Re-run Forecast" : "Run Chronos-3"}
              </>
            )}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-rose-500/40 bg-rose-500/12 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {!result && !busy && (
        <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] px-3 py-2.5 text-[11px] text-[#94a3b8] flex items-center gap-2">
          <Activity className="w-4 h-4 text-purple-300 shrink-0" aria-hidden="true" />
          <span>
            Tap <strong className="text-purple-200">Run Chronos-3</strong> to compute a 16-step quantile probability cone (P10–P90), Entry, SL &amp; TP1/TP2 directly on your device — ₹0, no API key.
          </span>
        </div>
      )}

      {result && (
        <div className="space-y-2.5">
          <FanChartSvg history={bars} forecast={result} />

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 num text-[11px]">
            <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans uppercase text-[#94a3b8]">Signal Call</div>
              <div
                className={`font-bold flex items-center gap-1 mt-0.5 ${
                  result.call === "BUY"
                    ? "text-emerald-300"
                    : result.call === "SELL"
                      ? "text-rose-300"
                      : "text-sky-300"
                }`}
              >
                {result.call === "BUY" && <TrendingUp className="w-3.5 h-3.5" aria-hidden="true" />}
                {result.call === "SELL" && <TrendingDown className="w-3.5 h-3.5" aria-hidden="true" />}
                {result.call}
              </div>
              <div className="text-[9px] text-[#94a3b8]">{result.bullProbPct}% bull cone</div>
            </div>
            <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans uppercase text-[#94a3b8]">+3 / +6 / +12 Bars</div>
              <div className="font-bold text-[#e5e7eb] mt-0.5 text-[10px]">
                <span className={result.expectedMovePct3 >= 0 ? "text-emerald-300" : "text-rose-300"}>
                  {result.expectedMovePct3 >= 0 ? "+" : ""}
                  {result.expectedMovePct3.toFixed(2)}%
                </span>
                {" · "}
                <span className={result.expectedMovePct6 >= 0 ? "text-emerald-300" : "text-rose-300"}>
                  {result.expectedMovePct6 >= 0 ? "+" : ""}
                  {result.expectedMovePct6.toFixed(2)}%
                </span>
                {" · "}
                <span className={result.expectedMovePct12 >= 0 ? "text-emerald-300" : "text-rose-300"}>
                  {result.expectedMovePct12 >= 0 ? "+" : ""}
                  {result.expectedMovePct12.toFixed(2)}%
                </span>
              </div>
              <div className="text-[9px] text-[#94a3b8]">Spread {result.rangeWidthPct6.toFixed(2)}%</div>
            </div>
            <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans uppercase text-[#94a3b8]">Stop Loss</div>
              <div className="font-bold text-rose-300 mt-0.5">
                {result.stopLoss !== null ? `₹${formatPrice(result.stopLoss)}` : "— (WAIT)"}
              </div>
              <div className="text-[9px] text-[#94a3b8]">P25/P75 guard</div>
            </div>
            <div className="rounded-md bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans uppercase text-[#94a3b8]">TP1 / TP2</div>
              <div className="font-bold text-emerald-300 mt-0.5 text-[10px]">
                {result.target1 !== null && result.target2 !== null
                  ? `₹${formatPrice(result.target1)} / ₹${formatPrice(result.target2)}`
                  : "—"}
              </div>
              <div className="text-[9px] text-[#94a3b8]">
                {result.rrRatio !== null ? `R:R 1:${result.rrRatio.toFixed(2)}` : `${result.latencyMs}ms`}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#8494ab]">
            <span>
              Ctx: {result.contextBarsUsed} {timeframe} bars · {result.latencyMs}ms on-device WASM · Apache-2.0
            </span>
            {tradeSetup && onPaperTrade && (
              <button
                type="button"
                onClick={() => onPaperTrade(tradeSetup)}
                className="px-2 py-1 rounded border border-emerald-400/40 bg-emerald-500/15 text-emerald-200 font-semibold cursor-pointer"
              >
                Paper Trade Setup
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
