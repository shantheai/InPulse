import { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Gauge, Layers, Sparkles } from "lucide-react";
import type { CandleBar, IndicatorSeries, OverlaySeries } from "../types/contracts";
import {
  computeTechnicalRatingGauge,
  detectCandlestickAndNRPatterns,
  type GaugeBucket,
  type GaugeVerdict,
} from "../lib/competitorTools";
import { formatPrice } from "../lib/format";

interface TechnicalGaugePanelProps {
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  timeframe: string;
}

function verdictStyle(v: GaugeVerdict): { color: string; text: string; bg: string; border: string } {
  switch (v) {
    case "STRONG_BUY":
      return { color: "#10b981", text: "text-emerald-300", bg: "bg-emerald-500/18", border: "border-emerald-400/45" };
    case "BUY":
      return { color: "#34d399", text: "text-emerald-200", bg: "bg-emerald-500/12", border: "border-emerald-500/35" };
    case "STRONG_SELL":
      return { color: "#f43f5e", text: "text-rose-300", bg: "bg-rose-500/18", border: "border-rose-400/45" };
    case "SELL":
      return { color: "#fb7185", text: "text-rose-200", bg: "bg-rose-500/12", border: "border-rose-500/35" };
    case "NEUTRAL":
      return { color: "#94a3b8", text: "text-slate-300", bg: "bg-slate-700/40", border: "border-slate-500/40" };
  }
}

function MiniSpeedometer({ title, bucket, primary = false }: { title: string; bucket: GaugeBucket; primary?: boolean }) {
  const st = verdictStyle(bucket.verdict);
  const angle = (bucket.score / 100) * 85;
  return (
    <div
      className={`rounded-lg bg-[#0b0e14] border p-2 flex flex-col items-center min-w-0 ${
        primary ? "border-sky-400/40" : "border-[#1f2937]"
      }`}
    >
      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] mb-0.5 truncate w-full text-center">
        {title}
      </div>
      <svg viewBox="0 0 120 70" className="w-full max-w-[116px] h-auto" role="img" aria-label={`${title} ${bucket.label}`}>
        <path d="M 14 60 A 46 46 0 0 1 34 22" fill="none" stroke="rgba(244,63,94,0.65)" strokeWidth="8" strokeLinecap="round" />
        <path d="M 38 19 A 46 46 0 0 1 82 19" fill="none" stroke="rgba(148,163,184,0.4)" strokeWidth="8" />
        <path d="M 86 22 A 46 46 0 0 1 106 60" fill="none" stroke="rgba(16,185,129,0.65)" strokeWidth="8" strokeLinecap="round" />
        <g transform={`translate(60 60) rotate(${angle})`}>
          <line x1="0" y1="0" x2="0" y2="-38" stroke={st.color} strokeWidth="2.5" strokeLinecap="round" />
          <circle cx="0" cy="0" r="3.5" fill="#e5e7eb" />
        </g>
      </svg>
      <div className={`text-[11px] font-bold leading-tight -mt-1 ${st.text}`}>{bucket.label}</div>
      <div className="grid grid-cols-3 gap-1.5 text-[9px] num mt-1 w-full text-center">
        <span className="text-rose-300">S:{bucket.sell}</span>
        <span className="text-[#94a3b8]">N:{bucket.neutral}</span>
        <span className="text-emerald-300">B:{bucket.buy}</span>
      </div>
    </div>
  );
}

export function TechnicalGaugePanel({
  bars,
  overlays,
  indicators,
  timeframe,
}: TechnicalGaugePanelProps) {
  const [showVotes, setShowVotes] = useState(false);

  const report = useMemo(
    () => computeTechnicalRatingGauge(bars, overlays, indicators, timeframe),
    [bars, overlays, indicators, timeframe],
  );
  const patterns = useMemo(() => detectCandlestickAndNRPatterns(bars), [bars]);

  if (bars.length < 15) return null;

  return (
    <section className="terminal-panel p-3.5 space-y-3" aria-label="Technical Rating Gauges and Patterns">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
          <Gauge className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
          Technical Ratings &amp; Multi-Timeframe Summary
        </h2>
        <span className="num text-[10px] text-[#94a3b8]">
          {report.summary.items.length} indicators · {timeframe}
        </span>
      </div>

      {/* 3 Speedometer Gauges */}
      <div className="grid grid-cols-3 gap-2">
        <MiniSpeedometer title="Oscillators" bucket={report.oscillators} />
        <MiniSpeedometer title="Summary" bucket={report.summary} primary />
        <MiniSpeedometer title="Moving Avg" bucket={report.movingAverages} />
      </div>

      {/* MTF Alignment Matrix */}
      {report.mtfMatrix.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
            <Layers className="w-3 h-3 text-sky-400" aria-hidden="true" />
            Multi-Timeframe Alignment (Resampled)
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 num">
            {report.mtfMatrix.map((row) => {
              const st = verdictStyle(row.verdict);
              return (
                <div
                  key={row.timeframe}
                  className={`rounded-md border px-2 py-1.5 text-[10px] ${st.bg} ${st.border}`}
                >
                  <div className="flex items-center justify-between gap-1 font-bold">
                    <span className="text-[#e5e7eb]">{row.timeframe}</span>
                    <span className={st.text}>{row.label}</span>
                  </div>
                  <div className="flex items-center justify-between text-[9px] text-[#cbd5e1] mt-0.5">
                    <span>RSI {row.rsi !== null ? row.rsi.toFixed(0) : "—"}</span>
                    <span>
                      B{row.buy}/N{row.neutral}/S{row.sell}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* NR4 / NR7 & Candlestick Patterns */}
      <div className="space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
          <Sparkles className="w-3 h-3 text-amber-300" aria-hidden="true" />
          Live Candlestick &amp; NR4/NR7 Patterns
        </div>
        {patterns.length === 0 ? (
          <p className="text-[11px] text-[#94a3b8] rounded-md bg-[#0b0e14] border border-[#1f2937] px-2.5 py-2">
            No classic NR4/NR7 squeeze or reversal candlestick on the latest bar.
          </p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {patterns.map((pat) => {
              const tone =
                pat.direction === "BULLISH"
                  ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                  : pat.direction === "BEARISH"
                    ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
                    : "border-amber-400/35 bg-amber-500/10 text-amber-200";
              return (
                <div key={pat.id} className={`rounded-md border px-2.5 py-2 text-[10px] space-y-0.5 ${tone}`}>
                  <div className="flex items-center justify-between gap-2 font-bold">
                    <span>{pat.name}</span>
                    <span className="text-[9px] uppercase opacity-90">{pat.direction}</span>
                  </div>
                  <p className="text-[10px] text-[#cbd5e1] leading-snug">{pat.description}</p>
                  {pat.triggerHigh !== null && pat.triggerLow !== null && (
                    <div className="num text-[9px] text-[#e5e7eb] pt-0.5">
                      Break ↑ ₹{formatPrice(pat.triggerHigh)} · ↓ ₹{formatPrice(pat.triggerLow)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Expandable vote sheet */}
      <button
        type="button"
        onClick={() => setShowVotes((v) => !v)}
        className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-300 hover:text-sky-200 cursor-pointer"
      >
        {showVotes ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
        {showVotes ? "Hide" : "Show"} all {report.summary.items.length} indicator votes
      </button>

      {showVotes && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[10px] num">
          {report.summary.items.map((it) => (
            <div
              key={it.name}
              className="flex items-center justify-between gap-2 rounded bg-[#0b0e14] border border-[#1f2937] px-2 py-1"
            >
              <span className="font-sans text-[#cbd5e1] truncate">{it.name}</span>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-[#94a3b8]">{it.valueLabel}</span>
                <span
                  className={`font-bold ${
                    it.vote === "BUY"
                      ? "text-emerald-300"
                      : it.vote === "SELL"
                        ? "text-rose-300"
                        : "text-[#94a3b8]"
                  }`}
                >
                  {it.vote}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
