import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  BarChart3,
  Flame,
  Globe2,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Zap,
} from "lucide-react";
import type {
  Exchange,
  MarketSnapshot,
  MoverItem,
  SectorPerformance,
  SpreadRow,
} from "../types/contracts";
import { MarketMoodGauge } from "../components/MarketMoodGauge";
import { SectorRRGCard } from "../components/SectorRRGCard";
import { computeMarketMoodIndex } from "../lib/competitorTools";
import { getSnapshotFundamentals } from "../lib/fundamentalsEngine";
import {
  deltaColorClass,
  formatCrores,
  formatIndianCompact,
  formatIsoIstTime,
  formatPct,
  formatPrice,
  formatRatio,
  sourceShortLabel,
} from "../lib/format";

export interface PulseViewProps {
  snapshot: MarketSnapshot;
  flashMap: Record<string, "up" | "down">;
  onOpenSymbol: (symbol: string, exchange?: Exchange) => void;
  onOpenValueAI?: () => void;
}

function heatTileColors(pct: number): string {
  if (pct >= 2.0) return "bg-emerald-500/32 border-emerald-400/50 text-emerald-100";
  if (pct >= 0.75) return "bg-emerald-500/20 border-emerald-500/35 text-emerald-100";
  if (pct > 0.05) return "bg-emerald-500/12 border-emerald-500/25 text-emerald-200";
  if (pct <= -2.0) return "bg-rose-500/32 border-rose-400/50 text-rose-100";
  if (pct <= -0.75) return "bg-rose-500/20 border-rose-500/35 text-rose-100";
  if (pct < -0.05) return "bg-rose-500/12 border-rose-500/25 text-rose-200";
  return "bg-[#161d2a] border-[#2c384b] text-[#e5e7eb]";
}

function MoverTable({
  title,
  icon,
  items,
  showRvol = false,
  flashMap,
  onSelect,
}: {
  title: string;
  icon: "up" | "down" | "shock" | "active";
  items: MoverItem[];
  showRvol?: boolean;
  flashMap: Record<string, "up" | "down">;
  onSelect: (symbol: string) => void;
}) {
  const Icon =
    icon === "up"
      ? TrendingUp
      : icon === "down"
        ? TrendingDown
        : icon === "shock"
          ? Zap
          : Flame;
  const iconClass =
    icon === "up"
      ? "text-emerald-400"
      : icon === "down"
        ? "text-rose-400"
        : icon === "shock"
          ? "text-amber-400"
          : "text-sky-400";

  return (
    <section className="terminal-panel flex flex-col min-w-0">
      <div className="panel-header">
        <h2 className="section-title flex items-center gap-1.5">
          <Icon className={`w-3.5 h-3.5 ${iconClass}`} aria-hidden="true" />
          {title}
        </h2>
        <span className="num text-[10px] text-[#7c8ca3]">{items.length}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse">
          <caption className="sr-only-status">{title}</caption>
          <thead>
            <tr className="border-b border-[#1e2736] kpi-label">
              <th scope="col" className="text-left font-medium px-2.5 py-1.5">Symbol</th>
              <th scope="col" className="text-right font-medium px-2 py-1.5 whitespace-nowrap">LTP</th>
              <th scope="col" className="text-right font-medium px-2 py-1.5 whitespace-nowrap">% Chg</th>
              <th scope="col" className="text-right font-medium px-2.5 py-1.5 whitespace-nowrap">
                {showRvol ? "RVOL" : "Vol"}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1e2736]/60">
            {items.length === 0 ? (
              <tr>
                <td colSpan={4} className="px-3 py-5 text-center text-[#94a3b8]">
                  No qualifying movers right now
                </td>
              </tr>
            ) : (
              items.slice(0, 8).map((item) => {
                const flash = flashMap[`NSE:${item.symbol}`];
                const flashClass =
                  flash === "up" ? "flash-up" : flash === "down" ? "flash-down" : "";
                return (
                  <tr
                    key={item.symbol}
                    className={`hover:bg-[#161d2a] transition-colors cursor-pointer ${flashClass}`}
                    onClick={() => onSelect(item.symbol)}
                  >
                    <td className="px-2.5 py-1.5 max-w-[120px] sm:max-w-[160px] 2xl:max-w-[120px]">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelect(item.symbol);
                        }}
                        className="text-left w-full cursor-pointer"
                      >
                        <div className="num font-semibold text-[#e5e7eb] leading-tight truncate">
                          {item.symbol}
                        </div>
                        {item.company_name && (
                          <div className="text-[10px] text-[#94a3b8] truncate">
                            {item.company_name}
                          </div>
                        )}
                      </button>
                    </td>
                    <td className="num text-right px-2 py-1.5 text-[#e5e7eb] whitespace-nowrap">
                      ₹{formatPrice(item.ltp)}
                    </td>
                    <td className={`num text-right px-2 py-1.5 font-semibold whitespace-nowrap ${deltaColorClass(item.pct_change)}`}>
                      {formatPct(item.pct_change)}
                    </td>
                    <td className="num text-right px-2.5 py-1.5 text-[#94a3b8] whitespace-nowrap">
                      {showRvol ? (
                        <span className={item.rvol !== null && item.rvol >= 1.5 ? "text-amber-300 font-semibold" : ""}>
                          {formatRatio(item.rvol)}
                        </span>
                      ) : (
                        formatIndianCompact(item.volume)
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function PulseView({ snapshot, flashMap, onOpenSymbol, onOpenValueAI }: PulseViewProps) {
  const [selectedSector, setSelectedSector] = useState<string | null>(null);

  const { breadth, gift_nifty: giftNifty, fii_dii: fiiDii, sectors, spreads } = snapshot;

  const { allFundamentals, topValuePicks } = useMemo(() => {
    const pMap = new Map<string, number>();
    for (const q of snapshot.quotes) {
      if (q.exchange === "NSE" || !pMap.has(q.symbol)) pMap.set(q.symbol, q.ltp);
    }
    const all = getSnapshotFundamentals([], pMap);
    return { allFundamentals: all, topValuePicks: all.slice(0, 3) };
  }, [snapshot.quotes]);

  const marketMood = useMemo(
    () => computeMarketMoodIndex(snapshot, allFundamentals),
    [snapshot, allFundamentals],
  );

  const advancePct = useMemo(() => {
    if (!breadth || breadth.total <= 0) return 50;
    return (breadth.advances / breadth.total) * 100;
  }, [breadth]);

  const declinePct = useMemo(() => {
    if (!breadth || breadth.total <= 0) return 50;
    return (breadth.declines / breadth.total) * 100;
  }, [breadth]);

  const highlightedSymbols = useMemo(() => {
    if (!selectedSector) return new Set<string>();
    const set = new Set<string>();
    for (const q of snapshot.quotes) {
      if (q.sector && q.sector.toLowerCase() === selectedSector.toLowerCase()) {
        set.add(q.symbol);
      }
    }
    return set;
  }, [selectedSector, snapshot.quotes]);

  const filteredGainers = useMemo(() => {
    if (!selectedSector || highlightedSymbols.size === 0) return snapshot.top_gainers;
    const hit = snapshot.top_gainers.filter((m) => highlightedSymbols.has(m.symbol));
    return hit.length > 0 ? hit : snapshot.top_gainers;
  }, [selectedSector, highlightedSymbols, snapshot.top_gainers]);

  const filteredLosers = useMemo(() => {
    if (!selectedSector || highlightedSymbols.size === 0) return snapshot.top_losers;
    const hit = snapshot.top_losers.filter((m) => highlightedSymbols.has(m.symbol));
    return hit.length > 0 ? hit : snapshot.top_losers;
  }, [selectedSector, highlightedSymbols, snapshot.top_losers]);

  const anyDelayedSpread = spreads.some((s) => s.delayed_comparison || s.async_quotes);
  const fiiMaxAbs = Math.max(1, ...fiiDii.map((e) => Math.abs(e.net_value_cr)));

  const sortedSectors = useMemo(
    () => [...sectors].sort((a: SectorPerformance, b: SectorPerformance) => b.pct_change - a.pct_change),
    [sectors],
  );

  const sectorQuotes = useMemo(() => {
    if (!selectedSector) return [];
    return snapshot.quotes
      .filter((q) => q.sector?.toLowerCase() === selectedSector.toLowerCase())
      .sort((a, b) => b.pct_change - a.pct_change);
  }, [selectedSector, snapshot.quotes]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-[#e6ebf2]">Market Pulse</h1>
          <p className="text-xs text-[#94a3b8]">
            Live breadth, institutional flows, sector rotation, movers &amp; dual-exchange spread monitor.
          </p>
        </div>
        {selectedSector && (
          <button
            type="button"
            onClick={() => setSelectedSector(null)}
            className="px-2.5 py-1 rounded-md border border-sky-400/35 bg-sky-500/12 text-xs font-medium text-sky-300 hover:bg-sky-500/20 transition-colors cursor-pointer"
          >
            Clear sector filter: {selectedSector}
          </button>
        )}
      </div>

      {/* Unified Hero Row: Market Mood Gauge (7-col) | Market Breadth (5-col) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-stretch">
        <MarketMoodGauge mood={marketMood} className="lg:col-span-7" />

        {/* Market Breadth */}
        <section className="terminal-panel lg:col-span-5 flex flex-col justify-between">
          <div className="panel-header">
            <h2 className="section-title flex items-center gap-1.5">
              <BarChart3 className="w-3.5 h-3.5 text-[#94a3b8]" aria-hidden="true" />
              Market Breadth
            </h2>
            {breadth && (
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                  breadth.breadth_score >= 15
                    ? "bg-emerald-500/12 text-emerald-300 border-emerald-500/30"
                    : breadth.breadth_score <= -15
                      ? "bg-rose-500/12 text-rose-300 border-rose-500/30"
                      : "bg-[#151b26] text-slate-300 border-[#2c384a]"
                }`}
              >
                {breadth.regime.replace(/_/g, " ")}
              </span>
            )}
          </div>

          <div className="p-3.5 flex-1 flex flex-col justify-center">
            {breadth ? (
              <>
                <div className="grid grid-cols-4 gap-2 mb-3">
                  <div>
                    <div className="kpi-label">Adv</div>
                    <div className="num text-xl font-semibold text-emerald-400 mt-0.5">{breadth.advances}</div>
                  </div>
                  <div className="text-center">
                    <div className="kpi-label">A/D</div>
                    <div className="num text-xl font-semibold text-[#e6ebf2] mt-0.5">
                      {breadth.ad_ratio.toFixed(2)}
                    </div>
                  </div>
                  <div className="text-center">
                    <div className="kpi-label">Flat</div>
                    <div className="num text-xl font-semibold text-[#94a3b8] mt-0.5">{breadth.unchanged}</div>
                  </div>
                  <div className="text-right">
                    <div className="kpi-label">Dec</div>
                    <div className="num text-xl font-semibold text-rose-400 mt-0.5">{breadth.declines}</div>
                  </div>
                </div>

                <div className="h-2 w-full rounded-full overflow-hidden bg-[#1e2736] flex">
                  <div
                    className="h-full bg-emerald-500 transition-[width] duration-300"
                    style={{ width: `${advancePct}%` }}
                  />
                  <div
                    className="h-full bg-slate-500/50"
                    style={{ width: `${Math.max(0, 100 - advancePct - declinePct)}%` }}
                  />
                  <div
                    className="h-full bg-rose-500 transition-[width] duration-300"
                    style={{ width: `${declinePct}%` }}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mt-2.5 text-[11px] text-[#94a3b8]">
                  <span className="num whitespace-nowrap">{advancePct.toFixed(1)}% advancing</span>
                  <span className="whitespace-nowrap text-[#7c8ca3]">{breadth.scope}</span>
                  <span className="num whitespace-nowrap font-semibold text-[#e6ebf2]">
                    Score {breadth.breadth_score > 0 ? "+" : ""}{breadth.breadth_score.toFixed(0)}
                  </span>
                </div>
              </>
            ) : (
              <div className="py-4 text-xs text-[#94a3b8]">Breadth data awaiting feed update.</div>
            )}
          </div>

          {!giftNifty && fiiDii.length === 0 && (
            <div className="px-3.5 py-2 border-t border-[#1e2736] flex items-center justify-between gap-2 text-[10px] text-[#7c8ca3]">
              <span className="flex items-center gap-1.5 min-w-0 truncate">
                <Globe2 className="w-3 h-3 shrink-0" aria-hidden="true" />
                GIFT Nifty &amp; FII/DII require NSE live backend feed
              </span>
              <span className="shrink-0 font-medium text-[#94a3b8]">Standalone</span>
            </div>
          )}
        </section>
      </div>

      {/* GIFT Nifty & FII/DII full cards only when live data exists */}
      {(giftNifty || fiiDii.length > 0) && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
          <section className="terminal-panel lg:col-span-5 flex flex-col justify-between">
            <div className="panel-header">
              <h2 className="section-title flex items-center gap-1.5">
                <Globe2 className="w-3.5 h-3.5 text-[#94a3b8]" aria-hidden="true" />
                GIFT Nifty
              </h2>
              {giftNifty && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-[#151b26] border border-[#2c384a] text-[#94a3b8]">
                  {sourceShortLabel(giftNifty.source)}
                </span>
              )}
            </div>
            <div className="p-3.5">
              {giftNifty ? (
                <>
                  <div className="num text-2xl font-semibold text-[#e6ebf2]">
                    {formatPrice(giftNifty.last_price)}
                  </div>
                  <div className={`num text-sm font-semibold mt-0.5 ${deltaColorClass(giftNifty.day_change)}`}>
                    {giftNifty.day_change > 0 ? "+" : ""}
                    {formatPrice(giftNifty.day_change)} ({formatPct(giftNifty.pct_change)})
                  </div>
                  <div className="mt-3 pt-2 border-t border-[#1e2736] grid grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <span className="text-[#7c8ca3] block">Expiry</span>
                      <span className="num text-[#e6ebf2]">{giftNifty.expiry_date ?? "—"}</span>
                    </div>
                    <div className="text-right">
                      <span className="text-[#7c8ca3] block">Updated</span>
                      <span className="num text-[#e6ebf2]">
                        {giftNifty.timestamp_ist ? formatIsoIstTime(giftNifty.timestamp_ist) : "—"}
                      </span>
                    </div>
                  </div>
                </>
              ) : (
                <div className="py-3 text-xs text-[#94a3b8]">
                  GIFT Nifty unavailable on current feed.
                </div>
              )}
            </div>
          </section>

          <section className="terminal-panel lg:col-span-7 flex flex-col justify-between">
            <div className="panel-header">
              <h2 className="section-title">FII / DII Net Flow (₹ Cr)</h2>
              {fiiDii[0]?.date && (
                <span className="num text-[10px] text-[#7c8ca3]">{fiiDii[0].date}</span>
              )}
            </div>
            <div className="p-3.5">
              {fiiDii.length === 0 ? (
                <div className="py-3 text-xs text-[#94a3b8]">
                  Institutional cash flow data unavailable right now.
                </div>
              ) : (
                <div className="space-y-2.5">
                  {fiiDii.slice(0, 3).map((entry) => {
                    const widthPct = Math.max(6, (Math.abs(entry.net_value_cr) / fiiMaxAbs) * 100);
                    const isPos = entry.net_value_cr >= 0;
                    return (
                      <div key={`${entry.category}-${entry.date}`}>
                        <div className="flex items-baseline justify-between gap-2 text-xs mb-1">
                          <span className="font-semibold text-[#e6ebf2]">{entry.category}</span>
                          <span className={`num font-semibold ${isPos ? "text-emerald-400" : "text-rose-400"}`}>
                            {entry.net_value_cr > 0 ? "+" : ""}
                            {formatCrores(entry.net_value_cr)}
                          </span>
                        </div>
                        <div className="h-1.5 rounded-full bg-[#1e2736] overflow-hidden">
                          <div
                            className={`h-full rounded-full ${isPos ? "bg-emerald-500" : "bg-rose-500"}`}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                        <div className="flex justify-between text-[10px] text-[#7c8ca3] mt-0.5 num">
                          <span>Buy {formatCrores(entry.buy_value_cr)}</span>
                          <span>Sell {formatCrores(entry.sell_value_cr)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Sector Performance Heatmap — 7 columns for 21 tiles = 3 complete balanced rows */}
      <section className="terminal-panel">
        <div className="panel-header flex-wrap">
          <h2 className="section-title">Sector Performance Heatmap</h2>
          <span className="text-[11px] text-[#7c8ca3]">Click any sector to filter constituents</span>
        </div>
        <div className="p-3.5">
          {sortedSectors.length === 0 ? (
            <div className="py-4 text-xs text-[#94a3b8]">Sector breakdown awaiting market quotes.</div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-7 gap-2">
              {sortedSectors.map((sec) => {
                const active = selectedSector === sec.sector;
                return (
                  <button
                    key={sec.sector}
                    type="button"
                    onClick={() => setSelectedSector((prev) => (prev === sec.sector ? null : sec.sector))}
                    aria-pressed={active}
                    className={`rounded-md border p-2 text-left transition-all cursor-pointer ${heatTileColors(sec.pct_change)} ${
                      active ? "ring-2 ring-sky-400 ring-offset-1 ring-offset-[#0f141c]" : "hover:brightness-110"
                    }`}
                  >
                    <div className="text-[11px] font-semibold leading-tight truncate">
                      {sec.sector}
                    </div>
                    <div className="num text-base font-bold mt-0.5">{formatPct(sec.pct_change)}</div>
                    <div className="flex items-center justify-between mt-1 text-[10px] opacity-85 num">
                      <span>{sec.advances}A/{sec.declines}D</span>
                      <span>{sec.stock_count}</span>
                    </div>
                    {sec.top_gainer && (
                      <div className="text-[10px] opacity-75 truncate mt-0.5">
                        {sec.top_gainer}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {/* Inline constituent strip when a sector tile is clicked */}
          {selectedSector && sectorQuotes.length > 0 && (
            <div className="mt-3 pt-3 border-t border-[#1e2736]">
              <div className="text-[11px] font-medium text-[#94a3b8] mb-2">
                {selectedSector} Constituents ({sectorQuotes.length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sectorQuotes.map((q) => (
                  <button
                    key={q.symbol}
                    type="button"
                    onClick={() => onOpenSymbol(q.symbol, q.exchange)}
                    className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md border border-[#1e2736] bg-[#0b0f16] hover:border-sky-400/40 text-xs transition-colors cursor-pointer"
                  >
                    <span className="num font-semibold text-[#e6ebf2]">{q.symbol}</span>
                    <span className={`num font-medium ${deltaColorClass(q.pct_change)}`}>
                      {formatPct(q.pct_change)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* AI Value Picks — elevated directly below Heatmap for faster scanability */}
      <section className="terminal-panel" aria-label="AI Undervalued Stock Picks">
        <div className="panel-header flex-wrap">
          <div>
            <h2 className="section-title flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
              Value AI · Top Undervalued Picks
            </h2>
            <p className="text-[10px] text-[#7c8ca3] mt-0.5">
              Ranked by Book Value (P/B), Graham Fair Value, ROE, Debt &amp; Sector Norms
            </p>
          </div>
          {onOpenValueAI && (
            <button
              type="button"
              onClick={onOpenValueAI}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#2c384a] bg-[#0b0f16] hover:border-emerald-400/45 text-[#e6ebf2] text-[11px] font-medium cursor-pointer whitespace-nowrap transition-colors"
            >
              Open Screener
              <ArrowRight className="w-3 h-3 text-emerald-400" aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="p-3.5 grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {topValuePicks.map((pick) => (
            <button
              key={pick.symbol}
              type="button"
              onClick={() => onOpenSymbol(pick.symbol, "NSE")}
              className="text-left rounded-md bg-[#0b0f16] border border-[#1e2736] hover:border-[#2c384a] hover:bg-[#151b26] p-3 space-y-2 transition-colors cursor-pointer"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="num text-xs font-semibold text-[#e6ebf2]">{pick.symbol}</span>
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/12 border border-emerald-500/25 text-emerald-300 text-[9px] font-semibold">
                      {pick.verdictLabel}
                    </span>
                  </div>
                  <div className="text-[10px] text-[#7c8ca3] truncate mt-0.5">{pick.workingCategory}</div>
                </div>
                <span className="num text-base font-bold text-emerald-400 shrink-0">{pick.valueScore}</span>
              </div>
              <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-[#1e2736] num text-[11px]">
                <div>
                  <span className="kpi-label block">P/B</span>
                  <span className="text-[#e6ebf2] font-medium">{pick.pb !== null ? `${pick.pb.toFixed(2)}x` : "—"}</span>
                </div>
                <div>
                  <span className="kpi-label block">ROE</span>
                  <span className="text-[#e6ebf2] font-medium">{pick.roePct !== null ? `${pick.roePct.toFixed(1)}%` : "—"}</span>
                </div>
                <div>
                  <span className="kpi-label block">Safety</span>
                  <span className="text-emerald-400 font-medium">
                    {pick.marginOfSafetyPct !== null
                      ? `${pick.marginOfSafetyPct > 0 ? "+" : ""}${pick.marginOfSafetyPct.toFixed(0)}%`
                      : "—"}
                  </span>
                </div>
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* Relative Rotation Graph (RRG) — Side-by-side SVG + Quadrant Table */}
      <SectorRRGCard
        snapshot={snapshot}
        onSelectSector={(sec) => setSelectedSector(sec)}
        onOpenSymbol={onOpenSymbol}
      />

      {/* 4 Mover Tables */}
      <div className="grid grid-cols-1 md:grid-cols-2 2xl:grid-cols-4 gap-3">
        <MoverTable
          title="Top Gainers"
          icon="up"
          items={filteredGainers}
          flashMap={flashMap}
          onSelect={(sym) => onOpenSymbol(sym, "NSE")}
        />
        <MoverTable
          title="Top Losers"
          icon="down"
          items={filteredLosers}
          flashMap={flashMap}
          onSelect={(sym) => onOpenSymbol(sym, "NSE")}
        />
        <MoverTable
          title="Volume Shockers"
          icon="shock"
          items={snapshot.volume_shockers}
          showRvol
          flashMap={flashMap}
          onSelect={(sym) => onOpenSymbol(sym, "NSE")}
        />
        <MoverTable
          title="Most Active"
          icon="active"
          items={snapshot.most_active}
          flashMap={flashMap}
          onSelect={(sym) => onOpenSymbol(sym, "NSE")}
        />
      </div>

      {/* NSE vs BSE Spread Comparison — single header notice instead of repeated row badges */}
      <section className="terminal-panel">
        <div className="panel-header flex-wrap">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="section-title flex items-center gap-1.5">
              <ArrowLeftRight className="w-3.5 h-3.5 text-[#94a3b8]" aria-hidden="true" />
              NSE vs BSE Spread Monitor
            </h2>
            {anyDelayedSpread && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/12 text-amber-300 border border-amber-500/30 text-[10px] font-medium">
                <AlertTriangle className="w-3 h-3" aria-hidden="true" />
                Delayed feed · 15m BSE lag
              </span>
            )}
          </div>
          <span className="text-[11px] text-[#7c8ca3]">
            Compares gross dual-exchange spread vs round-trip statutory charges
          </span>
        </div>
        <div className="overflow-x-auto" role="region" aria-label="NSE versus BSE spreads" tabIndex={0}>
          <table className="w-full text-xs border-collapse min-w-[640px]">
            <caption className="sr-only-status">NSE versus BSE dual-listed price spreads</caption>
            <thead>
              <tr className="border-b border-[#1e2736] kpi-label">
                <th scope="col" className="text-left font-medium px-3 py-2">Symbol</th>
                <th scope="col" className="text-right font-medium px-2.5 py-2">NSE LTP</th>
                <th scope="col" className="text-right font-medium px-2.5 py-2">BSE LTP</th>
                <th scope="col" className="text-right font-medium px-2.5 py-2">Spread ₹</th>
                <th scope="col" className="text-right font-medium px-2.5 py-2">Spread %</th>
                <th scope="col" className="text-left font-medium px-2.5 py-2">Sync / Skew</th>
                <th scope="col" className="text-right font-medium px-3 py-2">Cost Check</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e2736]/60">
              {spreads.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-[#94a3b8]">
                    Dual-exchange spread quotes unavailable right now.
                  </td>
                </tr>
              ) : (
                spreads.slice(0, 12).map((row: SpreadRow) => {
                  const isDelayed = row.delayed_comparison || row.async_quotes;
                  return (
                    <tr
                      key={row.symbol}
                      onClick={() => onOpenSymbol(row.symbol, "NSE")}
                      className="hover:bg-[#151b26] transition-colors cursor-pointer"
                    >
                      <td className="px-3 py-2 num font-semibold text-[#e6ebf2]">{row.symbol}</td>
                      <td className="px-2.5 py-2 num text-right text-[#e6ebf2]">₹{formatPrice(row.nse_ltp)}</td>
                      <td className="px-2.5 py-2 num text-right text-[#cbd5e1]">₹{formatPrice(row.bse_ltp)}</td>
                      <td className="px-2.5 py-2 num text-right text-[#cbd5e1]">₹{formatPrice(row.spread_abs)}</td>
                      <td className="px-2.5 py-2 num text-right font-semibold text-sky-300">
                        {formatPct(row.spread_pct, 3, false)}
                      </td>
                      <td
                        className="px-2.5 py-2 whitespace-nowrap text-[11px]"
                        title={row.delay_warning ?? row.async_reason ?? "Quote synchronization status"}
                      >
                        <span className="inline-flex items-center gap-1.5 text-[#94a3b8]">
                          <span
                            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                              isDelayed ? "bg-amber-400" : "bg-emerald-400"
                            }`}
                            aria-hidden="true"
                          />
                          <span className={isDelayed ? "text-amber-300/90" : "text-emerald-300"}>
                            {isDelayed ? "Delayed" : "Synced"}
                          </span>
                          <span className="num text-[#7c8ca3]">· {Math.round(row.quote_skew_sec)}s</span>
                        </span>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {row.cost_viable && !isDelayed ? (
                          <span className="text-[11px] font-medium text-emerald-400">
                            Viable ({row.round_trip_cost_pct.toFixed(2)}%)
                          </span>
                        ) : (
                          <span className="num text-[11px] text-[#7c8ca3]">
                            {row.round_trip_cost_pct.toFixed(2)}% cost
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
