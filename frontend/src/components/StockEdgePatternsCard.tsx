import { useMemo } from "react";
import { Compass, Radar, TrendingDown, TrendingUp } from "lucide-react";
import type { CandleBar, IndicatorSeries, OverlaySeries, TradeSetup } from "../types/contracts";
import {
  computeEdgeMeter,
  detectChartPatterns,
  type ChartPatternResult,
} from "../lib/stockEdgeEngine";
import { getSnapshotFundamentals } from "../lib/fundamentalsEngine";
import { formatPrice } from "../lib/format";

interface StockEdgePatternsCardProps {
  symbol: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  onPaperTrade?: (setup: TradeSetup) => void;
}

function scoreColor(score: number): string {
  if (score >= 61) return "text-emerald-300";
  if (score <= 40) return "text-rose-300";
  return "text-sky-300";
}

function barColor(score: number): string {
  if (score >= 61) return "bg-emerald-400";
  if (score <= 40) return "bg-rose-400";
  return "bg-sky-400";
}

function toTradeSetup(pat: ChartPatternResult): TradeSetup {
  const dir = pat.direction === "BULLISH" ? "LONG" : "SHORT";
  return {
    setup_type: "BB_SQUEEZE_BREAKOUT",
    direction: dir,
    confidence: pat.confidence,
    entry_zone: {
      low: Number((pat.entry * 0.9995).toFixed(2)),
      high: Number((pat.entry * 1.0005).toFixed(2)),
      ref: pat.entry,
    },
    stop_loss: pat.stopLoss,
    target_1: pat.target,
    target_2: Number((pat.entry + (pat.target - pat.entry) * 1.35).toFixed(2)),
    rr_t1: pat.rrRatio,
    rr_t2: Number((pat.rrRatio * 1.35).toFixed(2)),
    invalidation: `Pattern invalidated on close ${dir === "LONG" ? "below" : "above"} ₹${formatPrice(pat.stopLoss)}`,
    rationale: `${pat.name} (${pat.status}): ${pat.rationale}`,
  };
}

export function StockEdgePatternsCard({
  symbol,
  bars,
  overlays,
  indicators,
  onPaperTrade,
}: StockEdgePatternsCardProps) {
  const fundScore = useMemo(() => {
    const match = getSnapshotFundamentals([]).find((f) => f.symbol === symbol);
    return match ? match.valueScore : null;
  }, [symbol]);

  const edge = useMemo(
    () => computeEdgeMeter(bars, overlays, indicators, 0, fundScore),
    [bars, overlays, indicators, fundScore],
  );

  const patterns = useMemo(() => detectChartPatterns(bars), [bars]);

  if (bars.length < 20) return null;

  return (
    <section
      className="terminal-panel p-3.5 space-y-3"
      aria-label="StockEdge Edge Meter and Chart Patterns"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
          <Radar className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
          Edge Meter &amp; AI Chart Patterns
        </h2>
        <span className="px-2 py-0.5 rounded-full bg-emerald-500/12 border border-emerald-400/35 text-emerald-200 text-[10px] font-semibold">
          {edge.edgeLabel}
        </span>
      </div>

      {/* 3 Score Tiles (Edge Meter | Momentum Score | Relative Strength) */}
      <div className="grid grid-cols-3 gap-2 num">
        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2 space-y-1">
          <div className="text-[9px] font-sans uppercase text-[#94a3b8]">Edge Meter</div>
          <div className={`text-lg font-black leading-none ${scoreColor(edge.edgeMeter)}`}>
            {edge.edgeMeter}
            <span className="text-[10px] text-[#64748b]">/100</span>
          </div>
          <div className="h-1.5 rounded-full bg-[#1f2937] overflow-hidden">
            <div className={`h-full rounded-full ${barColor(edge.edgeMeter)}`} style={{ width: `${edge.edgeMeter}%` }} />
          </div>
        </div>

        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2 space-y-1">
          <div className="text-[9px] font-sans uppercase text-[#94a3b8]">Momentum</div>
          <div className={`text-lg font-black leading-none ${scoreColor(edge.momentumScore)}`}>
            {edge.momentumScore}
            <span className="text-[10px] text-[#64748b]">/100</span>
          </div>
          <div className="h-1.5 rounded-full bg-[#1f2937] overflow-hidden">
            <div className={`h-full rounded-full ${barColor(edge.momentumScore)}`} style={{ width: `${edge.momentumScore}%` }} />
          </div>
        </div>

        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2 space-y-1">
          <div className="text-[9px] font-sans uppercase text-[#94a3b8]">Rel Strength</div>
          <div className={`text-lg font-black leading-none ${scoreColor(edge.rsScore)}`}>
            {edge.rsScore}
            <span className="text-[10px] text-[#64748b]">/100</span>
          </div>
          <div className="text-[9px] text-[#94a3b8] truncate">
            {edge.rsDeltaPct >= 0 ? "+" : ""}
            {edge.rsDeltaPct.toFixed(2)}% net
          </div>
        </div>
      </div>

      {/* Multi-Bar Classical Chart Patterns */}
      <div className="space-y-1.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
          <Compass className="w-3 h-3 text-sky-400" aria-hidden="true" />
          Detected Chart Patterns (Flags, Triangles, M/W, H&amp;S, VCP)
        </div>

        {patterns.length === 0 ? (
          <p className="text-[11px] text-[#94a3b8] rounded-md bg-[#0b0e14] border border-[#1f2937] px-2.5 py-2">
            No high-confidence multi-bar geometric chart pattern detected on this window yet.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-2">
            {patterns.map((pat) => {
              const bull = pat.direction === "BULLISH";
              return (
                <div
                  key={pat.id}
                  className={`rounded-lg border p-2.5 space-y-1.5 ${
                    bull
                      ? "bg-emerald-500/8 border-emerald-500/35"
                      : "bg-rose-500/8 border-rose-500/35"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      {bull ? (
                        <TrendingUp className="w-3.5 h-3.5 text-emerald-300" aria-hidden="true" />
                      ) : (
                        <TrendingDown className="w-3.5 h-3.5 text-rose-300" aria-hidden="true" />
                      )}
                      <span className="text-xs font-bold text-[#e5e7eb]">{pat.name}</span>
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                          pat.status === "FORMING"
                            ? "bg-amber-500/18 border-amber-400/40 text-amber-200"
                            : bull
                              ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
                              : "bg-rose-500/20 border-rose-400/45 text-rose-200"
                        }`}
                      >
                        {pat.status}
                      </span>
                    </div>
                    <span className="num text-[10px] font-bold text-[#cbd5e1]">
                      Conf {pat.confidence}% · 1:{pat.rrRatio.toFixed(2)}
                    </span>
                  </div>

                  <p className="text-[10px] text-[#cbd5e1] leading-snug">{pat.rationale}</p>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] num pt-0.5">
                    <div className="flex items-center gap-2.5">
                      <span className="text-sky-300">Entry ₹{formatPrice(pat.entry)}</span>
                      <span className="text-rose-300">SL ₹{formatPrice(pat.stopLoss)}</span>
                      <span className="text-emerald-300">Tgt ₹{formatPrice(pat.target)}</span>
                    </div>
                    {onPaperTrade && (
                      <button
                        type="button"
                        onClick={() => onPaperTrade(toTradeSetup(pat))}
                        className="px-2 py-0.5 rounded border border-sky-400/40 bg-sky-500/15 text-sky-200 font-semibold cursor-pointer"
                      >
                        Paper Trade
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
