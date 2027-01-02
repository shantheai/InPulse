import { useEffect, useState } from "react";
import { Activity, Clock, RefreshCw, Search, Wifi } from "lucide-react";
import type { IndexQuote, MarketClockInfo, ProvenanceMeta } from "../types/contracts";
import type { ConnectionState } from "../lib/wsClient";
import { deltaColorClass, formatCountdown, formatPct, formatPrice } from "../lib/format";
import { ProvenanceBadge } from "./ProvenanceBadge";

export interface IndexRibbonProps {
  indices: IndexQuote[];
  meta: ProvenanceMeta | null;
  marketClock: MarketClockInfo | null;
  connectionState: ConnectionState;
  flashMap: Record<string, "up" | "down">;
  isRefreshing: boolean;
  onOpenSearch: () => void;
  onForceRefresh: () => void;
  onGoHome: () => void;
}

const PINNED_ORDER = [
  "NIFTY 50",
  "NIFTY BANK",
  "BANKNIFTY",
  "SENSEX",
  "BSE SENSEX",
  "INDIA VIX",
  "NIFTY IT",
  "NIFTY FIN SERVICE",
  "NIFTY FINANCIAL SERVICES",
];

function shortIndexName(name: string): string {
  const upper = name.toUpperCase();
  if (upper === "NIFTY BANK") return "BANKNIFTY";
  if (upper === "NIFTY FINANCIAL SERVICES" || upper === "NIFTY FIN SERVICE") return "FINNIFTY";
  if (upper === "BSE SENSEX") return "SENSEX";
  return name;
}

function pickPinnedIndices(indices: IndexQuote[]): IndexQuote[] {
  const pinned = indices.filter((idx) => idx.pinned);
  const sourceList = pinned.length > 0 ? pinned : indices;
  const rank = (name: string): number => {
    const idx = PINNED_ORDER.indexOf(name.toUpperCase());
    return idx === -1 ? 999 : idx;
  };
  const dedup = new Map<string, IndexQuote>();
  for (const item of [...sourceList].sort((a, b) => rank(a.name) - rank(b.name))) {
    const key = shortIndexName(item.name);
    if (!dedup.has(key)) dedup.set(key, item);
  }
  return Array.from(dedup.values()).slice(0, 6);
}

export function IndexRibbon({
  indices,
  meta,
  marketClock,
  connectionState,
  flashMap,
  isRefreshing,
  onOpenSearch,
  onForceRefresh,
  onGoHome,
}: IndexRibbonProps) {
  const [tickOffset, setTickOffset] = useState(0);

  useEffect(() => {
    setTickOffset(0);
    if (!marketClock) return;
    const timer = window.setInterval(() => {
      setTickOffset((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [marketClock]);

  const pinned = pickPinnedIndices(indices);
  const remainingSec = marketClock
    ? Math.max(0, marketClock.countdown_sec - tickOffset)
    : null;

  const connLabel =
    connectionState === "connected"
      ? "WS"
      : connectionState === "polling"
        ? "POLL"
        : connectionState === "reconnecting"
          ? "RETRY"
          : connectionState === "connecting"
            ? "SYNC"
            : "OFF";

  const connClass =
    connectionState === "connected"
      ? "bg-emerald-500/12 text-emerald-300 border-emerald-500/35"
      : connectionState === "polling"
        ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
        : "bg-slate-800/70 text-slate-300 border-slate-600/50";

  return (
    <header className="sticky top-0 z-40 border-b border-[#1e2736] bg-[#0b0f16]/95 backdrop-blur-md">
      <div className="flex flex-col md:flex-row md:flex-wrap xl:flex-nowrap md:items-center justify-between gap-x-2 gap-y-1.5 px-3 py-2 md:py-1.5 min-h-[48px]">
        {/* Row 1 (mobile): Brand + quick actions | Desktop: Brand left */}
        <div className="flex items-center justify-between md:justify-start gap-2 md:order-1 shrink-0 xl:pr-2.5 xl:border-r xl:border-[#1e2736]">
          <button
            type="button"
            onClick={onGoHome}
            className="flex items-center gap-2 shrink-0 hover:opacity-90 transition-opacity cursor-pointer"
            aria-label="IN-PULSE Home (Market Pulse)"
          >
            <span className="w-7 h-7 rounded-md bg-sky-500/12 border border-sky-400/30 flex items-center justify-center text-sky-400">
              <Activity className="w-4 h-4" aria-hidden="true" />
            </span>
            <div className="text-left leading-none">
              <div className="text-xs font-bold tracking-[0.14em] text-[#e6ebf2]">IN-PULSE</div>
              <div className="text-[10px] font-medium text-[#7c8ca3] tracking-wide mt-0.5">
                NSE · BSE
              </div>
            </div>
          </button>

          {/* Mobile-only right action buttons */}
          <div className="flex md:hidden items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={onOpenSearch}
              aria-label="Open symbol search"
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-[#1e2736] bg-[#0f141c] text-xs text-[#e6ebf2] cursor-pointer"
            >
              <Search className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
              <span className="text-[11px] text-[#94a3b8]">Search</span>
            </button>
            <button
              type="button"
              onClick={onForceRefresh}
              disabled={isRefreshing}
              aria-label="Force refresh market data"
              className="p-1.5 rounded-md border border-[#1e2736] bg-[#0f141c] text-[#e6ebf2] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-[#94a3b8] ${isRefreshing ? "animate-spin text-sky-400" : ""}`}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        {/* Mobile-only Row 2: Clean status & provenance strip */}
        <div className="flex md:hidden items-center justify-between gap-2 min-w-0 pt-1 border-t border-[#1e2736]/60">
          {marketClock ? (
            <div className="inline-flex items-center gap-1 text-[10px] text-[#94a3b8] min-w-0 truncate">
              <Clock className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span className="font-semibold text-[#e6ebf2] whitespace-nowrap">
                {marketClock.market_state.replace(/_/g, " ")}
              </span>
              <span className="num whitespace-nowrap">{formatCountdown(remainingSec)}</span>
            </div>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1.5 shrink-0 min-w-0">
            <span
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[9px] font-semibold tracking-wider whitespace-nowrap ${connClass}`}
            >
              <Wifi className="w-2.5 h-2.5" aria-hidden="true" />
              {connLabel}
            </span>
            <ProvenanceBadge meta={meta} compact />
          </div>
        </div>

        {/* Pinned Indices Strip: swipeable on mobile, 6-col grid on tablet, balanced unclipped strip on desktop */}
        <nav
          aria-label="Live market indices"
          className="md:order-3 xl:order-2 w-full xl:w-auto xl:flex-1 min-w-0 flex overflow-x-auto no-scrollbar snap-x md:grid md:grid-cols-6 xl:flex xl:items-center xl:overflow-x-auto gap-1.5 xl:gap-1 pt-1.5 border-t border-[#1e2736] xl:pt-0 xl:border-t-0 py-0.5"
        >
          {pinned.length === 0 ? (
            <span className="text-xs text-[#94a3b8] px-2">Awaiting market indices…</span>
          ) : (
            pinned.map((idx) => {
              const flash = flashMap[`IDX:${idx.name}`];
              const flashClass =
                flash === "up" ? "flash-up" : flash === "down" ? "flash-down" : "";
              const isDelayed = idx.delay_minutes > 0 || idx.source === "YAHOO_FALLBACK";
              const label = shortIndexName(idx.name);
              return (
                <div
                  key={idx.name}
                  className={`shrink-0 snap-start md:shrink min-w-[122px] md:min-w-0 xl:flex-1 xl:max-w-[155px] flex items-center gap-1 px-2 xl:px-1.5 2xl:px-2.5 py-1.5 md:py-1 rounded-md border border-[#1e2736] bg-[#0f141c] ${flashClass}`}
                >
                  <div className="leading-tight min-w-0 w-full">
                    <div className="flex items-center gap-1">
                      <span className="text-[10px] font-medium tracking-wide text-[#8494ab] whitespace-nowrap truncate">
                        {label}
                      </span>
                      {isDelayed && (
                        <span
                          title={`${idx.source} (${idx.delay_minutes > 0 ? `${idx.delay_minutes}m delayed` : "fallback"})`}
                          className="shrink-0 px-1 rounded bg-[#1a2232] text-[#cbd5e1] text-[9px] font-medium whitespace-nowrap"
                        >
                          {idx.delay_minutes > 0 ? `${idx.delay_minutes}m` : "FB"}
                        </span>
                      )}
                    </div>
                    <div className="flex items-baseline justify-between gap-1 whitespace-nowrap mt-0.5 md:mt-0">
                      <span className="num text-[11px] 2xl:text-[12px] font-semibold text-[#e6ebf2]">
                        {formatPrice(idx.last, 2)}
                      </span>
                      <span className={`num text-[10px] font-medium ${deltaColorClass(idx.pct_change)}`}>
                        {formatPct(idx.pct_change)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </nav>

        {/* Desktop/Tablet Right Status & Quick Actions */}
        <div className="hidden md:flex md:order-2 xl:order-3 items-center gap-1.5 shrink-0 xl:pl-2 xl:border-l xl:border-[#1e2736]">
          {marketClock && (
            <div
              className="flex items-center gap-1.5 px-2 py-1 rounded-md border border-[#1e2736] bg-[#0f141c] text-[11px]"
              title={marketClock.countdown_label}
            >
              <Clock className="w-3 h-3 text-[#7c8ca3]" aria-hidden="true" />
              <span className="font-semibold text-[#e6ebf2] whitespace-nowrap">
                {marketClock.market_state.replace(/_/g, " ")}
              </span>
              <span className="num text-[#94a3b8] whitespace-nowrap">
                {formatCountdown(remainingSec)}
              </span>
            </div>
          )}

          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-semibold tracking-wider whitespace-nowrap ${connClass}`}
            title={`Stream transport: ${connectionState}`}
          >
            <Wifi className="w-3 h-3" aria-hidden="true" />
            {connLabel}
          </span>

          <ProvenanceBadge meta={meta} />

          <button
            type="button"
            onClick={onOpenSearch}
            aria-label="Open symbol search (shortcut /)"
            className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-[#1e2736] bg-[#0f141c] hover:border-[#2c384a] text-xs text-[#e6ebf2] transition-colors cursor-pointer"
          >
            <Search className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
            <span className="hidden 2xl:inline text-[#94a3b8]">Search</span>
            <kbd className="hidden lg:inline num text-[10px] px-1 rounded bg-[#090c12] border border-[#2c384a] text-[#94a3b8]">
              /
            </kbd>
          </button>

          <button
            type="button"
            onClick={onForceRefresh}
            disabled={isRefreshing}
            aria-label="Force refresh market data (shortcut R)"
            title="Force refresh (R)"
            className="p-1.5 rounded-md border border-[#1e2736] bg-[#0f141c] hover:border-[#2c384a] text-[#e6ebf2] disabled:opacity-50 transition-colors cursor-pointer"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 text-[#94a3b8] ${isRefreshing ? "animate-spin text-sky-400" : ""}`}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
    </header>
  );
}
