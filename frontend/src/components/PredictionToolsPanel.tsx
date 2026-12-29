import { useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Compass,
  Crosshair,
  Layers,
  Sparkles,
  Target,
  TrendingDown,
  TrendingUp,
  XCircle,
} from "lucide-react";
import type {
  CandleBar,
  Exchange,
  IndicatorSeries,
  OverlaySeries,
  TradeSetup,
} from "../types/contracts";
import { formatPct, formatPrice } from "../lib/format";
import { buildStockPredictionReport, type PlaybookTier } from "../lib/stockAnalysis";

export interface PredictionToolsPanelProps {
  symbol: string;
  exchange: Exchange;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  ltp: number;
  onLoadPlaybook?: (setup: TradeSetup) => void;
}

type ToolTab = "confluence" | "playbook" | "levels" | "fibs";

export function PredictionToolsPanel({
  symbol,
  exchange,
  bars,
  overlays,
  indicators,
  ltp,
  onLoadPlaybook,
}: PredictionToolsPanelProps) {
  const [tab, setTab] = useState<ToolTab>("confluence");

  const report = useMemo(
    () => buildStockPredictionReport({ bars, overlays, indicators, exchange, ltp }),
    [bars, overlays, indicators, exchange, ltp],
  );

  if (!report) return null;

  const verdictStyle =
    report.verdict === "STRONG BUY"
      ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
      : report.verdict === "BUY PULLBACK"
        ? "bg-emerald-500/12 border-emerald-500/35 text-emerald-300"
        : report.verdict === "STRONG SELL"
          ? "bg-rose-500/20 border-rose-400/50 text-rose-200"
          : report.verdict === "SELL RALLY"
            ? "bg-rose-500/12 border-rose-500/35 text-rose-300"
            : "bg-amber-500/12 border-amber-400/35 text-amber-200";

  const handleUseTier = (tier: PlaybookTier): void => {
    if (!onLoadPlaybook) return;
    const risk = Math.max(0.01, Math.abs(report.ltp - tier.slPrice));
    onLoadPlaybook({
      setup_type: "EMA_9_21_CROSS",
      direction: report.direction,
      confidence: report.direction === "LONG" ? report.longScorePct : report.shortScorePct,
      entry_zone: {
        low: Math.round((report.ltp - risk * 0.1) * 100) / 100,
        high: Math.round((report.ltp + risk * 0.1) * 100) / 100,
        ref: report.ltp,
      },
      stop_loss: tier.slPrice,
      target_1: tier.t1Price,
      target_2: tier.t2Price,
      rr_t1: tier.grossRrT1,
      rr_t2: Math.round((Math.abs(tier.t2Price - report.ltp) / risk) * 100) / 100,
      invalidation: `Close beyond ₹${formatPrice(tier.slPrice)}`,
      rationale: `${tier.name} ATR playbook (${tier.slMult}× ATR SL) · Net R:R ${tier.netRrT1.toFixed(2)}R after charges`,
    });
  };

  return (
    <section className="terminal-panel p-3.5 space-y-3" aria-label={`Prediction tools for ${symbol}`}>
      {/* Header & Verdict */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
            Smart Prediction Suite · {symbol}
          </h2>
          <p className="text-[11px] text-[#94a3b8]">
            MTF alignment, 8-point confluence checklist, patterns, ATR playbook &amp; key levels
          </p>
        </div>
        <span className={`px-2.5 py-1 rounded-full border text-[11px] font-bold tracking-wide whitespace-nowrap ${verdictStyle}`}>
          {report.verdict}
        </span>
      </div>

      {/* Long vs Short Conviction Bars + Volatility & Day Range Position */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-2.5 rounded-lg bg-[#0b0e14] border border-[#1f2937]">
        <div className="space-y-2">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-emerald-300 font-semibold inline-flex items-center gap-1">
              <TrendingUp className="w-3 h-3" aria-hidden="true" />
              Buy Confluence
            </span>
            <span className="num font-bold text-emerald-300">{report.longScorePct}%</span>
          </div>
          <div className="h-2 rounded-full bg-[#1f2937] overflow-hidden">
            <div
              className="h-full bg-emerald-500 rounded-full transition-[width] duration-300"
              style={{ width: `${report.longScorePct}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-rose-300 font-semibold inline-flex items-center gap-1">
              <TrendingDown className="w-3 h-3" aria-hidden="true" />
              Sell Confluence
            </span>
            <span className="num font-bold text-rose-300">{report.shortScorePct}%</span>
          </div>
          <div className="h-2 rounded-full bg-[#1f2937] overflow-hidden">
            <div
              className="h-full bg-rose-500 rounded-full transition-[width] duration-300"
              style={{ width: `${report.shortScorePct}%` }}
            />
          </div>
        </div>

        <div className="space-y-2 sm:border-l sm:border-[#1f2937] sm:pl-3">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#94a3b8]">Session Range Position</span>
            <span className="num font-semibold text-[#e5e7eb]">{report.dayPositionPct.toFixed(0)}%</span>
          </div>
          <div className="relative h-2 rounded-full bg-gradient-to-r from-rose-500/40 via-slate-600/40 to-emerald-500/40">
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-sky-400 border-2 border-[#0b0e14] shadow"
              style={{ left: `${report.dayPositionPct}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] text-[#94a3b8] num">
            <span>L ₹{formatPrice(report.dayLow)}</span>
            <span>H ₹{formatPrice(report.dayHigh)}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[10px]">
            <span className="text-[#94a3b8]">
              ATR(14): <strong className="num text-[#e5e7eb]">₹{formatPrice(report.atr)}</strong> ({report.atrPct.toFixed(2)}%)
            </span>
            <span
              className={`px-1.5 py-0.5 rounded border font-semibold ${
                report.volatilityRegime === "EXTREME"
                  ? "bg-rose-500/15 border-rose-400/40 text-rose-200"
                  : report.volatilityRegime === "HIGH"
                    ? "bg-amber-500/15 border-amber-400/40 text-amber-200"
                    : "bg-sky-500/12 border-sky-400/35 text-sky-200"
              }`}
            >
              {report.volatilityRegime} VOL
            </span>
          </div>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="flex overflow-x-auto no-scrollbar gap-1 border-b border-[#1f2937] pb-2" role="tablist">
        {(
          [
            { id: "confluence", label: "Confluence", icon: CheckCircle2 },
            { id: "playbook", label: "SL / Targets", icon: Target },
            { id: "levels", label: "Levels", icon: Layers },
            { id: "fibs", label: "Fibs", icon: Compass },
          ] as const
        ).map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium border transition-colors cursor-pointer ${
                active
                  ? "bg-sky-500/15 border-sky-400/40 text-sky-300"
                  : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              <Icon className="w-3.5 h-3.5" aria-hidden="true" />
              {t.label}
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      {tab === "confluence" && (
        <div className="space-y-3">
          {/* Multi-Timeframe Alignment */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-[#e5e7eb] inline-flex items-center gap-1">
                <Activity className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                Multi-Timeframe Trend Matrix
              </span>
              <span className="num text-[#94a3b8]">
                {report.mtfBullCount}↑ / {report.mtfBearCount}↓ of {report.mtfRows.length}
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              {report.mtfRows.map((row) => (
                <div
                  key={row.label}
                  className={`rounded-lg border p-2 text-[11px] ${
                    row.trend === "BULLISH"
                      ? "bg-emerald-500/10 border-emerald-500/35"
                      : row.trend === "BEARISH"
                        ? "bg-rose-500/10 border-rose-500/35"
                        : "bg-[#0b0e14] border-[#1f2937]"
                  }`}
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="num font-bold text-[#e5e7eb]">{row.label}</span>
                    <span
                      className={`text-[10px] font-bold ${
                        row.trend === "BULLISH"
                          ? "text-emerald-300"
                          : row.trend === "BEARISH"
                            ? "text-rose-300"
                            : "text-[#94a3b8]"
                      }`}
                    >
                      {row.trend}
                    </span>
                  </div>
                  <div className="mt-1 flex justify-between text-[10px] text-[#94a3b8] num">
                    <span>{row.emaState}</span>
                    <span>ST {row.supertrend}</span>
                  </div>
                  <div className="text-[10px] text-[#94a3b8] num mt-0.5">
                    RSI: <span className="text-[#e5e7eb]">{row.rsi ?? "—"}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* 8-Point Checklist */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {report.checklist.map((item) => {
              const hit = report.direction === "LONG" ? item.passedLong : item.passedShort;
              return (
                <div
                  key={item.label}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-[#0b0e14] border border-[#1f2937] text-[11px]"
                >
                  <span className="inline-flex items-center gap-1.5 text-[#e5e7eb] min-w-0 truncate">
                    {hit ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-slate-600 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">{item.label}</span>
                  </span>
                  <span className="num text-[10px] font-semibold text-[#94a3b8] shrink-0">
                    {item.reading}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Detected Price-Action Patterns & Divergences */}
          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-[#e5e7eb]">
              Detected Patterns &amp; Divergences
            </div>
            {report.patterns.length === 0 ? (
              <div className="text-[11px] text-[#94a3b8] px-2.5 py-2 rounded-md bg-[#0b0e14] border border-[#1f2937]">
                No textbook reversal or breakout candlestick pattern on the latest bar.
              </div>
            ) : (
              <div className="space-y-1.5">
                {report.patterns.map((p) => (
                  <div
                    key={p.name}
                    className="px-2.5 py-1.5 rounded-md bg-[#0b0e14] border border-[#1f2937] flex flex-wrap items-center justify-between gap-2 text-[11px]"
                  >
                    <div>
                      <span className="font-semibold text-[#e5e7eb]">{p.name}</span>
                      <span className="text-[#94a3b8] ml-1.5">{p.detail}</span>
                    </div>
                    <span
                      className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                        p.bias === "BULLISH"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : p.bias === "BEARISH"
                            ? "bg-rose-500/15 text-rose-300"
                            : "bg-slate-700/50 text-slate-200"
                      }`}
                    >
                      {p.bias}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "playbook" && (
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#94a3b8] bg-[#0b0e14] border border-[#1f2937] rounded-md px-2.5 py-2">
            <span>
              Expected Move (±1.5× ATR):{" "}
              <strong className="num text-[#e5e7eb]">
                ₹{formatPrice(report.expectedLow)} – ₹{formatPrice(report.expectedHigh)}
              </strong>
            </span>
            <span>
              Round-trip cost:{" "}
              <strong className="num text-amber-300">{report.roundTripCostPct.toFixed(2)}%</strong>
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            {report.playbooks.map((tier) => (
              <div
                key={tier.name}
                className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5 space-y-1.5 text-[11px]"
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-semibold text-[#e5e7eb]">{tier.name}</span>
                  <span className="num text-[10px] px-1.5 py-0.5 rounded bg-sky-500/12 text-sky-300">
                    {tier.slMult}× ATR
                  </span>
                </div>
                <dl className="space-y-1 num">
                  <div className="flex justify-between">
                    <dt className="text-[#94a3b8]">Stop-Loss</dt>
                    <dd className="text-rose-300 font-semibold">
                      ₹{formatPrice(tier.slPrice)} ({tier.riskPct.toFixed(2)}%)
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[#94a3b8]">Target 1</dt>
                    <dd className="text-emerald-300 font-semibold">₹{formatPrice(tier.t1Price)}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-[#94a3b8]">Target 2</dt>
                    <dd className="text-emerald-400 font-semibold">₹{formatPrice(tier.t2Price)}</dd>
                  </div>
                  <div className="flex justify-between pt-1 border-t border-[#1f2937]">
                    <dt className="text-[#94a3b8]">Net R:R (after fees)</dt>
                    <dd className={tier.netRrT1 >= 1.2 ? "text-emerald-300 font-bold" : "text-amber-300 font-bold"}>
                      {tier.netRrT1.toFixed(2)}R
                    </dd>
                  </div>
                </dl>
                {onLoadPlaybook && (
                  <button
                    type="button"
                    onClick={() => handleUseTier(tier)}
                    className="w-full mt-1 py-1.5 rounded-md border border-sky-400/35 bg-sky-500/12 hover:bg-sky-500/20 text-[11px] font-semibold text-sky-200 inline-flex items-center justify-center gap-1 cursor-pointer"
                  >
                    <Crosshair className="w-3 h-3" aria-hidden="true" />
                    Size in Risk Calc
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="text-[11px] text-[#94a3b8] px-2.5 py-1.5 rounded-md bg-[#0b0e14] border border-[#1f2937] flex flex-wrap justify-between gap-2 num">
            <span>
              Chandelier Trail (LONG): <strong className="text-emerald-300">₹{formatPrice(report.chandelierLongStop)}</strong>
            </span>
            <span>
              Chandelier Trail (SHORT): <strong className="text-rose-300">₹{formatPrice(report.chandelierShortStop)}</strong>
            </span>
          </div>
        </div>
      )}

      {tab === "levels" && (
        <div className="overflow-x-auto">
          <table className="w-full text-[11px] border-collapse">
            <thead>
              <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
                <th className="text-left py-1.5 pr-2 font-medium">Level</th>
                <th className="text-right py-1.5 px-2 font-medium">Price</th>
                <th className="text-right py-1.5 pl-2 font-medium">Dist %</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1f2937]/60 num">
              {report.levels.map((lv) => (
                <tr
                  key={`${lv.label}-${lv.price}`}
                  className={lv.kind === "CURRENT" ? "bg-sky-500/15 font-bold" : ""}
                >
                  <td className="py-1.5 pr-2 font-sans">
                    <span
                      className={
                        lv.kind === "CURRENT"
                          ? "text-sky-300"
                          : lv.kind === "RESISTANCE"
                            ? "text-rose-300"
                            : lv.kind === "SUPPORT"
                              ? "text-emerald-300"
                              : lv.kind === "BENCHMARK"
                                ? "text-amber-300"
                                : "text-[#e5e7eb]"
                      }
                    >
                      {lv.label}
                    </span>
                  </td>
                  <td className="text-right py-1.5 px-2 text-[#e5e7eb]">₹{formatPrice(lv.price)}</td>
                  <td
                    className={`text-right py-1.5 pl-2 ${
                      lv.kind === "CURRENT"
                        ? "text-sky-300"
                        : lv.distPct > 0
                          ? "text-rose-300"
                          : "text-emerald-300"
                    }`}
                  >
                    {lv.kind === "CURRENT" ? "NOW" : formatPct(lv.distPct)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === "fibs" && (
        <div className="space-y-2">
          <div className="text-[11px] text-[#94a3b8]">
            Session Swing Direction:{" "}
            <strong className={report.fibTrend === "UP" ? "text-emerald-300" : "text-rose-300"}>
              {report.fibTrend === "UP" ? "UPTREND RETRACEMENT" : "DOWNTREND BOUNCE"}
            </strong>{" "}
            — Golden pullback zone highlighted (<span className="num text-amber-300">0.382 – 0.618</span>).
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1.5">
            {report.fibLevels.map((fib) => (
              <div
                key={fib.ratio}
                className={`rounded-md border px-2.5 py-2 flex items-center justify-between text-[11px] num ${
                  fib.isGolden
                    ? "bg-amber-500/12 border-amber-400/40 text-amber-200"
                    : "bg-[#0b0e14] border-[#1f2937] text-[#e5e7eb]"
                }`}
              >
                <span className="font-semibold">{fib.ratio}</span>
                <span>₹{formatPrice(fib.price)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
