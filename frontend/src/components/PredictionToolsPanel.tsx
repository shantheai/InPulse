import { useMemo, useState } from "react";
import {
  Activity,
  Box,
  Calculator,
  CheckCircle2,
  Clock,
  Compass,
  Crosshair,
  Gauge,
  Layers,
  ShieldAlert,
  ShoppingCart,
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
import { formatINR, formatPct, formatPrice, formatSignedINR } from "../lib/format";
import { buildStockPredictionReport, type PlaybookTier } from "../lib/stockAnalysis";

export interface PredictionToolsPanelProps {
  symbol: string;
  exchange: Exchange;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  ltp: number;
  capital?: number;
  riskPct?: number;
  onLoadPlaybook?: (setup: TradeSetup) => void;
  onPaperTradeCall?: (setup: TradeSetup) => void;
}

type ToolTab = "call" | "pro" | "smc" | "ladder" | "fibs";

export function PredictionToolsPanel({
  symbol,
  exchange,
  bars,
  overlays,
  indicators,
  ltp,
  capital,
  riskPct,
  onLoadPlaybook,
  onPaperTradeCall,
}: PredictionToolsPanelProps) {
  const [tab, setTab] = useState<ToolTab>("call");

  const report = useMemo(
    () => buildStockPredictionReport({ bars, overlays, indicators, exchange, ltp, capital, riskPct }),
    [bars, overlays, indicators, exchange, ltp, capital, riskPct],
  );

  if (!report) return null;
  const cs = report.callSheet;

  const callBannerClass =
    cs.action === "BUY CALL"
      ? "border-emerald-400/45 bg-emerald-500/10"
      : cs.action === "SELL SHORT"
        ? "border-rose-400/45 bg-rose-500/10"
        : "border-amber-400/40 bg-amber-500/10";

  const callBadgeClass =
    cs.action === "BUY CALL"
      ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
      : cs.action === "SELL SHORT"
        ? "bg-rose-500/20 border-rose-400/50 text-rose-200"
        : "bg-amber-500/20 border-amber-400/45 text-amber-200";

  const windowBadgeClass =
    cs.sessionWindow.status === "PRIME"
      ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200"
      : cs.sessionWindow.status === "AVOID"
        ? "bg-rose-500/15 border-rose-400/40 text-rose-200"
        : "bg-slate-700/45 border-slate-600/55 text-slate-200";

  const handleUseTier = (tier: PlaybookTier): void => {
    if (!onLoadPlaybook) return;
    const risk = Math.max(0.01, Math.abs(report.ltp - tier.slPrice));
    onLoadPlaybook({
      setup_type: "EMA_9_21_CROSS",
      direction: report.direction,
      confidence: cs.confidencePct,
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
    <section className="terminal-panel p-3.5 space-y-3" aria-label={`Trade Call & Prediction Suite for ${symbol}`}>
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
            Trade Call Sheet &amp; Pro Suite · {symbol}
          </h2>
          <p className="text-[11px] text-[#94a3b8]">
            Entry, SL, TP1/TP2/TP3, net ₹ P&amp;L, SMC Order Blocks, FVG, Ichimoku, LinReg R² &amp; MFI
          </p>
        </div>
        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-semibold whitespace-nowrap ${windowBadgeClass}`}>
          <Clock className="w-3 h-3" aria-hidden="true" />
          {cs.sessionWindow.label}
        </span>
      </div>

      {/* Pinned Actionable Call Card */}
      <div className={`rounded-xl border p-3 space-y-2.5 ${callBannerClass}`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className={`px-2.5 py-1 rounded-full border text-xs font-extrabold tracking-wide ${callBadgeClass}`}>
              {cs.action}
            </span>
            <span className="num px-2 py-0.5 rounded-md bg-[#0b0e14]/80 border border-[#2c384b] text-[11px] font-bold text-[#e5e7eb]">
              Grade {cs.grade}
            </span>
            <span className="num text-[11px] font-semibold text-[#cbd5e1]">
              {cs.confidencePct}% conf
            </span>
          </div>
          <span className="num text-[11px] text-[#94a3b8]">
            Qty: <strong className="text-[#e5e7eb]">{cs.suggestedQty}</strong> · Max Risk{" "}
            <strong className="text-rose-300">{formatINR(cs.estMaxRiskInr)}</strong>
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5 num">
          <div className="rounded-lg bg-[#0b0e14]/85 border border-[#1f2937] p-2">
            <div className="text-[9px] uppercase font-sans text-[#94a3b8]">Entry Zone</div>
            <div className="text-xs font-bold text-sky-300 mt-0.5">₹{formatPrice(cs.entryRef)}</div>
            <div className="text-[9px] text-[#8494ab]">
              {formatPrice(cs.entryLow)}–{formatPrice(cs.entryHigh)}
            </div>
          </div>
          <div className="rounded-lg bg-[#0b0e14]/85 border border-rose-500/30 p-2">
            <div className="text-[9px] uppercase font-sans text-rose-300">Stop-Loss (SL)</div>
            <div className="text-xs font-bold text-rose-300 mt-0.5">₹{formatPrice(cs.stopLoss)}</div>
            <div className="text-[9px] text-[#8494ab]">-{cs.riskPct.toFixed(2)}% (₹{formatPrice(cs.riskPerShare)})</div>
          </div>
          <div className="rounded-lg bg-[#0b0e14]/85 border border-emerald-500/30 p-2">
            <div className="text-[9px] uppercase font-sans text-emerald-300">TP1 · Book 50%</div>
            <div className="text-xs font-bold text-emerald-300 mt-0.5">₹{formatPrice(cs.tp1)}</div>
            <div className="text-[9px] text-emerald-400/90">{formatSignedINR(cs.estNetProfitTp1)} net</div>
          </div>
          <div className="rounded-lg bg-[#0b0e14]/85 border border-emerald-500/30 p-2">
            <div className="text-[9px] uppercase font-sans text-emerald-300">TP2 · Book 30%</div>
            <div className="text-xs font-bold text-emerald-300 mt-0.5">₹{formatPrice(cs.tp2)}</div>
            <div className="text-[9px] text-emerald-400/90">{formatSignedINR(cs.estNetProfitTp2)} net</div>
          </div>
          <div className="col-span-2 sm:col-span-1 rounded-lg bg-[#0b0e14]/85 border border-emerald-500/30 p-2">
            <div className="text-[9px] uppercase font-sans text-emerald-300">TP3 · Runner 20%</div>
            <div className="text-xs font-bold text-emerald-400 mt-0.5">₹{formatPrice(cs.tp3)}</div>
            <div className="text-[9px] text-[#8494ab]">Trail ₹{formatPrice(cs.trailSl)}</div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#cbd5e1]">
          <span className="inline-flex items-start gap-1">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              <strong>Invalidation:</strong> {cs.invalidation}
            </span>
          </span>
          <span className="num text-[#94a3b8]">
            Fees est. ₹{cs.estCharges.toFixed(2)} · Net {cs.netRrTp1.toFixed(2)}R / {cs.netRrTp2.toFixed(2)}R
          </span>
        </div>

        <div className="flex flex-wrap gap-2 pt-0.5">
          {onLoadPlaybook && (
            <button
              type="button"
              onClick={() => onLoadPlaybook(cs.asSetup)}
              className="flex-1 min-w-[130px] py-1.5 px-3 rounded-md border border-sky-400/45 bg-sky-500/18 hover:bg-sky-500/28 text-xs font-semibold text-sky-200 inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Calculator className="w-3.5 h-3.5" aria-hidden="true" />
              Size in Risk Calc
            </button>
          )}
          {onPaperTradeCall && (
            <button
              type="button"
              onClick={() => onPaperTradeCall(cs.asSetup)}
              className="flex-1 min-w-[130px] py-1.5 px-3 rounded-md border border-emerald-400/45 bg-emerald-500/18 hover:bg-emerald-500/28 text-xs font-semibold text-emerald-200 inline-flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <ShoppingCart className="w-3.5 h-3.5" aria-hidden="true" />
              Paper Trade Call
            </button>
          )}
        </div>
      </div>

      {/* Buy vs Sell Conviction + Range Position */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-2.5 rounded-lg bg-[#0b0e14] border border-[#1f2937]">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-emerald-300 font-semibold inline-flex items-center gap-1">
              <TrendingUp className="w-3 h-3" aria-hidden="true" />
              Buy Score
            </span>
            <span className="num font-bold text-emerald-300">{report.longScorePct}%</span>
          </div>
          <div className="h-2 rounded-full bg-[#1f2937] overflow-hidden">
            <div className="h-full bg-emerald-500 rounded-full" style={{ width: `${report.longScorePct}%` }} />
          </div>
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-rose-300 font-semibold inline-flex items-center gap-1">
              <TrendingDown className="w-3 h-3" aria-hidden="true" />
              Sell Score
            </span>
            <span className="num font-bold text-rose-300">{report.shortScorePct}%</span>
          </div>
          <div className="h-2 rounded-full bg-[#1f2937] overflow-hidden">
            <div className="h-full bg-rose-500 rounded-full" style={{ width: `${report.shortScorePct}%` }} />
          </div>
        </div>

        <div className="space-y-1.5 sm:border-l sm:border-[#1f2937] sm:pl-3">
          <div className="flex items-center justify-between text-[11px]">
            <span className="text-[#94a3b8]">Session Range Position</span>
            <span className="num font-semibold text-[#e5e7eb]">{report.dayPositionPct.toFixed(0)}%</span>
          </div>
          <div className="relative h-2 rounded-full bg-gradient-to-r from-rose-500/40 via-slate-600/40 to-emerald-500/40">
            <div
              className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3 h-3 rounded-full bg-sky-400 border-2 border-[#0b0e14]"
              style={{ left: `${report.dayPositionPct}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] text-[#94a3b8] num">
            <span>L ₹{formatPrice(report.dayLow)}</span>
            <span>H ₹{formatPrice(report.dayHigh)}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] pt-0.5">
            <span className="text-[#94a3b8]">
              ATR(14): <strong className="num text-[#e5e7eb]">₹{formatPrice(report.atr)}</strong> ({report.atrPct.toFixed(2)}%)
            </span>
            <span className="px-1.5 py-0.5 rounded border border-sky-400/35 bg-sky-500/12 text-sky-200 font-semibold">
              {report.volatilityRegime} VOL · R²={report.pro.linRegR2?.toFixed(2) ?? "—"}
            </span>
          </div>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div className="flex overflow-x-auto no-scrollbar gap-1 border-b border-[#1f2937] pb-2" role="tablist">
        {(
          [
            { id: "call", label: "Checklist", icon: CheckCircle2 },
            { id: "pro", label: "Pro TA", icon: Gauge },
            { id: "smc", label: "SMC Zones", icon: Box },
            { id: "ladder", label: "Ladder", icon: Layers },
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
              className={`shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                active
                  ? "bg-sky-500/15 border-sky-400/40 text-sky-300"
                  : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              <Icon className="w-3 h-3" aria-hidden="true" />
              {t.label}
            </button>
          );
        })}
      </div>

      {tab === "call" && (
        <div className="space-y-3">
          <div className="text-[11px] text-[#94a3b8] bg-[#0b0e14] border border-[#1f2937] rounded-md px-2.5 py-2 leading-relaxed">
            <strong className="text-[#e5e7eb]">Why:</strong> {cs.rationale}{" "}
            <span className="block mt-1 text-[#8494ab]">{cs.sessionWindow.advice}</span>
          </div>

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
        </div>
      )}

      {tab === "pro" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px]">
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">Ichimoku Cloud</div>
              <div
                className={`font-bold mt-0.5 ${
                  report.pro.ichimokuBias === "BULLISH"
                    ? "text-emerald-300"
                    : report.pro.ichimokuBias === "BEARISH"
                      ? "text-rose-300"
                      : "text-amber-200"
                }`}
              >
                {report.pro.ichimokuBias}
              </div>
              <div className="num text-[10px] text-[#8494ab] mt-0.5">
                T {report.pro.ichimokuTenkan ?? "—"} · K {report.pro.ichimokuKijun ?? "—"}
              </div>
            </div>

            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">Trend Quality (LinReg R²)</div>
              <div
                className={`font-bold mt-0.5 ${
                  report.pro.trendQuality === "CLEAN TREND"
                    ? "text-emerald-300"
                    : report.pro.trendQuality === "CHOPPY / NOISE"
                      ? "text-amber-300"
                      : "text-sky-300"
                }`}
              >
                {report.pro.trendQuality}
              </div>
              <div className="num text-[10px] text-[#8494ab] mt-0.5">
                R²={report.pro.linRegR2?.toFixed(2) ?? "—"} · Slope {report.pro.linRegSlopePct ?? 0}%
              </div>
            </div>

            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">OBV Volume Flow</div>
              <div
                className={`font-bold mt-0.5 ${
                  report.pro.obvTrend === "ACCUMULATION"
                    ? "text-emerald-300"
                    : report.pro.obvTrend === "DISTRIBUTION"
                      ? "text-rose-300"
                      : "text-[#e5e7eb]"
                }`}
              >
                {report.pro.obvTrend}
              </div>
              <div className="text-[10px] text-[#8494ab] mt-0.5">Smart-money flow</div>
            </div>

            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">Stoch RSI (%K / %D)</div>
              <div className="num font-bold text-[#e5e7eb] mt-0.5">
                {report.pro.stochRsiK ?? "—"} / {report.pro.stochRsiD ?? "—"}
              </div>
              <div className="text-[10px] text-sky-300 mt-0.5">{report.pro.stochRsiState}</div>
            </div>

            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">Money Flow Index (MFI 14)</div>
              <div
                className={`num font-bold mt-0.5 ${
                  (report.pro.mfi14 ?? 50) >= 80
                    ? "text-rose-300"
                    : (report.pro.mfi14 ?? 50) <= 20
                      ? "text-emerald-300"
                      : "text-[#e5e7eb]"
                }`}
              >
                {report.pro.mfi14 ?? "—"}
              </div>
              <div className="text-[10px] text-[#8494ab] mt-0.5">Volume-weighted RSI</div>
            </div>

            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5">
              <div className="text-[10px] text-[#94a3b8]">Williams %R (14)</div>
              <div className="num font-bold text-[#e5e7eb] mt-0.5">{report.pro.williamsR ?? "—"}</div>
              <div className="text-[10px] text-[#8494ab] mt-0.5">
                {(report.pro.williamsR ?? -50) > -20
                  ? "Overbought"
                  : (report.pro.williamsR ?? -50) < -80
                    ? "Oversold"
                    : "Neutral"}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[11px] font-semibold text-[#e5e7eb]">
              Candlestick Patterns &amp; RSI Divergences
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

      {tab === "smc" && (
        <div className="space-y-3 text-[11px]">
          <div className="space-y-1.5">
            <div className="font-semibold text-[#e5e7eb]">Institutional Order Blocks (Demand / Supply)</div>
            {report.orderBlocks.length === 0 ? (
              <div className="text-[#94a3b8] bg-[#0b0e14] border border-[#1f2937] rounded-md px-2.5 py-2">
                No fresh impulsive Order Block (&ge;1.5× ATR) in recent bars.
              </div>
            ) : (
              <div className="space-y-1.5">
                {report.orderBlocks.map((ob, idx) => (
                  <div
                    key={`${ob.kind}-${idx}`}
                    className={`rounded-md border px-2.5 py-2 flex flex-wrap items-center justify-between gap-1.5 num ${
                      ob.kind === "DEMAND"
                        ? "bg-emerald-500/10 border-emerald-500/35"
                        : "bg-rose-500/10 border-rose-500/35"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className={`font-sans font-bold ${ob.kind === "DEMAND" ? "text-emerald-300" : "text-rose-300"}`}>
                        {ob.kind} OB
                      </span>
                      <span className="text-[#e5e7eb] whitespace-nowrap">
                        ₹{formatPrice(ob.low)} – ₹{formatPrice(ob.high)}
                      </span>
                    </div>
                    <span className="text-[10px] text-[#94a3b8] whitespace-nowrap">
                      {ob.barsAgo}b ago · {formatPct(ob.distPct)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <div className="font-semibold text-[#e5e7eb]">Fair Value Gaps (FVG Imbalances)</div>
            {report.fvgs.length === 0 ? (
              <div className="text-[#94a3b8] bg-[#0b0e14] border border-[#1f2937] rounded-md px-2.5 py-2">
                No open 3-candle price imbalances in recent bars.
              </div>
            ) : (
              <div className="space-y-1.5">
                {report.fvgs.map((gap, idx) => (
                  <div
                    key={`${gap.kind}-${idx}`}
                    className="rounded-md border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 flex flex-wrap items-center justify-between gap-1.5 num"
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className={`font-sans font-bold ${gap.kind === "BULLISH" ? "text-emerald-300" : "text-rose-300"}`}>
                        {gap.kind} FVG
                      </span>
                      <span className="text-[#e5e7eb] whitespace-nowrap">
                        ₹{formatPrice(gap.low)} – ₹{formatPrice(gap.high)}
                      </span>
                    </div>
                    <span className={`text-[10px] font-semibold whitespace-nowrap ${gap.mitigated ? "text-[#64748b]" : "text-amber-300"}`}>
                      {gap.mitigated ? "Filled" : "Open"} · {gap.sizePct.toFixed(2)}%
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {report.pro.linRegUpper !== null && report.pro.linRegLower !== null && (
            <div className="rounded-md border border-[#1f2937] bg-[#0b0e14] px-2.5 py-2 flex flex-wrap justify-between gap-2 num text-[10px] text-[#94a3b8]">
              <span>LinReg Lower (−2σ): <strong className="text-emerald-300">₹{formatPrice(report.pro.linRegLower)}</strong></span>
              <span>LinReg Upper (+2σ): <strong className="text-rose-300">₹{formatPrice(report.pro.linRegUpper)}</strong></span>
            </div>
          )}
        </div>
      )}

      {tab === "ladder" && (
        <div className="space-y-3">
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
                    <dt className="text-[#94a3b8]">Net R:R</dt>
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
                    Use This Plan
                  </button>
                )}
              </div>
            ))}
          </div>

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
        </div>
      )}

      {tab === "fibs" && (
        <div className="space-y-2">
          <div className="text-[11px] text-[#94a3b8]">
            Session Swing:{" "}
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
                <span className="font-semibold flex items-center gap-1">
                  <Target className="w-3 h-3 opacity-60" aria-hidden="true" />
                  {fib.ratio}
                </span>
                <span>₹{formatPrice(fib.price)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
