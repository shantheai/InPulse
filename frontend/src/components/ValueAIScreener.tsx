import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Building2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Newspaper,
  RefreshCw,
  Scale,
  Search,
  ShieldCheck,
  Sparkles,
  TrendingUp,
} from "lucide-react";
import type { Exchange, InstrumentInfo, Quote } from "../types/contracts";
import { StockCompareDrawer } from "./StockCompareDrawer";
import { computeDvmAndSwot, type DvmGrade } from "../lib/competitorTools";
import { computePiotroskiProxy } from "../lib/stockEdgeEngine";
import {
  fetchSingleStockFundamental,
  FUNDAMENTALS_SNAPSHOT_META,
  loadFundamentalsLiveOrSnapshot,
  type AnalyzedFundamentalStock,
  type ValueVerdict,
} from "../lib/fundamentalsEngine";
import { fetchHighValueNews, type CorporateNewsItem } from "../lib/newsService";
import { formatCrores, formatPrice } from "../lib/format";

export interface ValueAIScreenerProps {
  quotes: Quote[];
  universe: InstrumentInfo[];
  onOpenSymbol: (symbol: string, exchange?: Exchange) => void;
}

type SortMode =
  | "valueScore"
  | "pb"
  | "marginOfSafetyPct"
  | "trailingPe"
  | "roePct"
  | "analystUpsidePct";

type VerdictFilter = "ALL" | ValueVerdict;

function verdictClass(v: ValueVerdict): string {
  switch (v) {
    case "DEEP_VALUE":
      return "bg-emerald-500/20 text-emerald-200 border-emerald-400/50";
    case "UNDERVALUED":
      return "bg-sky-500/18 text-sky-200 border-sky-400/45";
    case "FAIR_VALUE":
      return "bg-slate-700/45 text-slate-200 border-slate-500/40";
    case "VALUE_TRAP":
      return "bg-amber-500/20 text-amber-200 border-amber-400/50";
    case "EXPENSIVE":
      return "bg-rose-500/18 text-rose-200 border-rose-400/45";
  }
}

function scoreColor(score: number): string {
  if (score >= 75) return "text-emerald-300";
  if (score >= 64) return "text-sky-300";
  if (score >= 50) return "text-slate-200";
  return "text-rose-300";
}

function PillarBar({ label, value, max, color }: { label: string; value: number; max: number; color: string }) {
  const pct = Math.max(0, Math.min(100, (value / max) * 100));
  return (
    <div className="space-y-0.5">
      <div className="flex justify-between text-[10px] num">
        <span className="font-sans text-[#94a3b8]">{label}</span>
        <span className="text-[#cbd5e1]">
          {value}/{max}
        </span>
      </div>
      <div className="h-1.5 rounded-full bg-[#1f2937] overflow-hidden">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function dvmPillClass(g: DvmGrade): string {
  if (g === "GOOD") return "bg-emerald-500/20 text-emerald-300 border-emerald-400/40";
  if (g === "MID") return "bg-amber-500/18 text-amber-200 border-amber-400/35";
  return "bg-rose-500/18 text-rose-300 border-rose-400/35";
}

export function ValueAIScreener({ quotes, universe, onOpenSymbol }: ValueAIScreenerProps) {
  const [rawItems, setRawItems] = useState<AnalyzedFundamentalStock[]>([]);
  const [news, setNews] = useState<CorporateNewsItem[]>([]);
  const [sourceLabel, setSourceLabel] = useState("Loading...");
  const [fetchedAt, setFetchedAt] = useState(FUNDAMENTALS_SNAPSHOT_META.fetchedAt);
  const [loading, setLoading] = useState(false);
  const [sectorFilter, setSectorFilter] = useState("ALL");
  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>("ALL");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortMode>("valueScore");
  const [expandedSym, setExpandedSym] = useState<string | null>(null);
  const [compareSyms, setCompareSyms] = useState<string[]>([]);
  const [showCompare, setShowCompare] = useState(false);
  const [lookupMsg, setLookupMsg] = useState<string | null>(null);
  const [lookupBusy, setLookupBusy] = useState(false);

  const toggleCompare = (symbol: string): void => {
    setCompareSyms((prev) => {
      if (prev.includes(symbol)) return prev.filter((s) => s !== symbol);
      if (prev.length >= 3) return [...prev.slice(1), symbol];
      return [...prev, symbol];
    });
  };

  const priceMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const q of quotes) {
      if (q.exchange === "NSE" || !m.has(q.symbol)) {
        m.set(q.symbol, q.ltp);
      }
    }
    return m;
  }, [quotes]);

  const loadData = (force = false): void => {
    setLoading(true);
    Promise.all([
      fetchHighValueNews(universe, force).catch(() => ({ items: [] as CorporateNewsItem[] })),
      loadFundamentalsLiveOrSnapshot([], priceMap, force),
    ])
      .then(([newsRes, fundRes]) => {
        setNews(newsRes.items);
        setSourceLabel(fundRes.sourceLabel);
        setFetchedAt(fundRes.fetchedAt);
        // Re-load with news attached so News Catalyst pillar updates immediately
        return loadFundamentalsLiveOrSnapshot(newsRes.items, priceMap, false);
      })
      .then((scored) => {
        setRawItems(scored.items);
        setLoading(false);
      })
      .catch(() => {
        setLoading(false);
      });
  };

  useEffect(() => {
    loadData(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sectors = useMemo(() => {
    const s = new Set<string>();
    for (const item of rawItems) {
      s.add(item.sector.split(" / ")[0]!.trim());
    }
    return ["ALL", ...Array.from(s).sort()];
  }, [rawItems]);

  const stats = useMemo(() => {
    const deep = rawItems.filter((x) => x.verdict === "DEEP_VALUE").length;
    const under = rawItems.filter((x) => x.verdict === "UNDERVALUED").length;
    const traps = rawItems.filter((x) => x.verdict === "VALUE_TRAP").length;
    const pbs = rawItems.map((x) => x.pb).filter((v): v is number => v !== null && v > 0);
    const avgPb = pbs.length > 0 ? pbs.reduce((a, b) => a + b, 0) / pbs.length : null;
    return { deep, under, traps, avgPb };
  }, [rawItems]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rawItems.filter((item) => {
      const topSec = item.sector.split(" / ")[0]!.trim();
      if (sectorFilter !== "ALL" && topSec !== sectorFilter) return false;
      if (verdictFilter !== "ALL" && item.verdict !== verdictFilter) return false;
      if (q) {
        const hit =
          item.symbol.toLowerCase().includes(q) ||
          item.companyName.toLowerCase().includes(q) ||
          item.workingCategory.toLowerCase().includes(q) ||
          (item.summary?.toLowerCase().includes(q) ?? false);
        if (!hit) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      switch (sortBy) {
        case "pb": {
          const av = a.pb !== null && a.pb > 0 ? a.pb : 9999;
          const bv = b.pb !== null && b.pb > 0 ? b.pb : 9999;
          return av - bv;
        }
        case "trailingPe": {
          const av = a.trailingPe !== null && a.trailingPe > 0 ? a.trailingPe : 9999;
          const bv = b.trailingPe !== null && b.trailingPe > 0 ? b.trailingPe : 9999;
          return av - bv;
        }
        case "marginOfSafetyPct":
          return (b.marginOfSafetyPct ?? -999) - (a.marginOfSafetyPct ?? -999);
        case "roePct":
          return (b.roePct ?? -999) - (a.roePct ?? -999);
        case "analystUpsidePct":
          return (b.analystUpsidePct ?? -999) - (a.analystUpsidePct ?? -999);
        case "valueScore":
        default:
          return b.valueScore - a.valueScore;
      }
    });
  }, [rawItems, search, sectorFilter, verdictFilter, sortBy]);

  const handleLookupAnyStock = (): void => {
    const sym = search.trim().toUpperCase();
    if (!sym || sym.length < 2) return;
    setLookupBusy(true);
    setLookupMsg(null);
    fetchSingleStockFundamental(sym, news, priceMap.get(sym) ?? null)
      .then((res) => {
        setLookupBusy(false);
        if (!res) {
          setLookupMsg(`No live fundamental ratios returned for ${sym} yet.`);
          return;
        }
        setRawItems((prev) => {
          const without = prev.filter((x) => x.symbol !== res.symbol);
          return [res, ...without];
        });
        setExpandedSym(res.symbol);
        setSectorFilter("ALL");
        setVerdictFilter("ALL");
        setLookupMsg(`Fetched fundamentals for ${res.symbol} (${res.source}).`);
      })
      .catch(() => {
        setLookupBusy(false);
        setLookupMsg(`Lookup failed for ${sym}.`);
      });
  };

  return (
    <section className="space-y-3" aria-label="AI Undervalued Stocks Fundamental Screener">
      {/* Header Banner */}
      <div className="terminal-panel p-3.5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-bold text-[#e5e7eb] flex items-center gap-1.5">
              <Sparkles className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              Value AI · Undervalued Fundamentals Screener
            </h2>
            <p className="text-[11px] text-[#94a3b8]">
              Sector-aware Book Value, P/B, Graham Intrinsic Value, P/E, ROE/ROCE, Debt, Growth &amp; 7d News Catalysts.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="px-2 py-0.5 rounded-full bg-emerald-500/12 border border-emerald-400/35 text-emerald-200 text-[10px] font-semibold">
              {sourceLabel}
            </span>
            <button
              type="button"
              onClick={() => loadData(true)}
              disabled={loading}
              aria-label="Refresh fundamental ratios"
              className="p-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[#94a3b8] hover:text-[#e5e7eb] cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 num">
          <div className="rounded-lg bg-[#0b0e14] border border-emerald-500/25 p-2">
            <div className="text-[10px] font-sans text-emerald-300">Deep Value</div>
            <div className="text-base font-bold text-emerald-300">{stats.deep}</div>
          </div>
          <div className="rounded-lg bg-[#0b0e14] border border-sky-500/25 p-2">
            <div className="text-[10px] font-sans text-sky-300">Undervalued</div>
            <div className="text-base font-bold text-sky-300">{stats.under}</div>
          </div>
          <div className="rounded-lg bg-[#0b0e14] border border-amber-500/25 p-2">
            <div className="text-[10px] font-sans text-amber-300">Value Trap Guard</div>
            <div className="text-base font-bold text-amber-300">{stats.traps}</div>
          </div>
          <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
            <div className="text-[10px] font-sans text-[#94a3b8]">Avg Universe P/B</div>
            <div className="text-base font-bold text-[#e5e7eb]">
              {stats.avgPb !== null ? `${stats.avgPb.toFixed(2)}x` : "—"}
            </div>
          </div>
        </div>

        {/* Search + Sort */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search
              className="w-3.5 h-3.5 text-[#94a3b8] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter symbol, industry, category or lookup any NSE stock…"
              aria-label="Filter Value AI screener"
              className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#8494ab]"
            />
          </div>
          {search.trim().length >= 2 && (
            <button
              type="button"
              onClick={handleLookupAnyStock}
              disabled={lookupBusy}
              className="px-2.5 py-1.5 rounded-md bg-emerald-500/18 border border-emerald-400/40 text-emerald-200 text-[11px] font-semibold cursor-pointer whitespace-nowrap"
            >
              {lookupBusy ? "Fetching..." : `Fetch ${search.trim().toUpperCase()}`}
            </button>
          )}
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortMode)}
            aria-label="Sort undervalued stocks"
            className="px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
          >
            <option value="valueScore">Sort: AI Value Score</option>
            <option value="marginOfSafetyPct">Sort: Margin of Safety</option>
            <option value="pb">Sort: Lowest P/B</option>
            <option value="trailingPe">Sort: Lowest P/E</option>
            <option value="roePct">Sort: Highest ROE</option>
            <option value="analystUpsidePct">Sort: Analyst Upside</option>
          </select>
        </div>

        {lookupMsg && (
          <div className="text-[11px] text-sky-200 bg-sky-500/10 border border-sky-400/30 rounded-md px-2.5 py-1.5">
            {lookupMsg}
          </div>
        )}

        {/* Verdict Filter Pills */}
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Verdict filter">
          {(
            [
              ["ALL", "All Verdicts"],
              ["DEEP_VALUE", "Deep Value"],
              ["UNDERVALUED", "Undervalued"],
              ["FAIR_VALUE", "Fair Value"],
              ["VALUE_TRAP", "Trap Risk"],
              ["EXPENSIVE", "Expensive"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setVerdictFilter(id)}
              aria-pressed={verdictFilter === id}
              className={`px-2.5 py-1 rounded-full border text-[11px] font-medium cursor-pointer ${
                verdictFilter === id
                  ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
                  : "bg-[#0b0e14] border-[#2c384b] text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Sector / Working Category Pills */}
        <div className="flex overflow-x-auto no-scrollbar gap-1.5 pb-0.5" role="group" aria-label="Sector filter">
          {sectors.map((sec) => (
            <button
              key={sec}
              type="button"
              onClick={() => setSectorFilter(sec)}
              aria-pressed={sectorFilter === sec}
              className={`shrink-0 px-2 py-0.5 rounded border text-[10px] font-semibold cursor-pointer ${
                sectorFilter === sec
                  ? "bg-sky-500/20 border-sky-400/45 text-sky-200"
                  : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              {sec === "ALL" ? "All Sectors" : sec}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#8494ab]">
          <span>Snapshot: {new Date(fetchedAt).toLocaleString("en-IN")}</span>
          <span>Banks/NBFCs scored on P/B, ROE &amp; ROA (D/E &amp; FCF skipped as non-applicable).</span>
        </div>
      </div>

      {/* Floating Peer Compare Bar + Drawer */}
      {compareSyms.length > 0 && (
        <div className="terminal-panel px-3 py-2 flex flex-wrap items-center justify-between gap-2 border-sky-400/40 bg-sky-500/8">
          <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
            <Scale className="w-3.5 h-3.5 text-sky-300" aria-hidden="true" />
            <span className="font-semibold text-[#e5e7eb]">Compare ({compareSyms.length}/3):</span>
            {compareSyms.map((sym) => (
              <span
                key={sym}
                className="num px-2 py-0.5 rounded bg-[#0b0e14] border border-sky-400/35 text-sky-200 text-[10px] font-bold"
              >
                {sym}
              </span>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCompareSyms([])}
              className="text-[10px] text-[#94a3b8] hover:text-[#e5e7eb] cursor-pointer"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => setShowCompare((v) => !v)}
              className="px-2.5 py-1 rounded-md bg-sky-500/20 border border-sky-400/45 text-sky-200 text-[11px] font-semibold cursor-pointer"
            >
              {showCompare ? "Hide Compare" : "Compare Now"}
            </button>
          </div>
        </div>
      )}

      {showCompare && compareSyms.length > 0 && (
        <StockCompareDrawer
          items={compareSyms
            .map((sym) => rawItems.find((r) => r.symbol === sym))
            .filter((x): x is AnalyzedFundamentalStock => Boolean(x))}
          onRemove={(sym) => {
            setCompareSyms((prev) => {
              const next = prev.filter((s) => s !== sym);
              if (next.length === 0) setShowCompare(false);
              return next;
            });
          }}
          onClose={() => setShowCompare(false)}
        />
      )}

      {/* Cards Grid */}
      {filtered.length === 0 ? (
        <div className="terminal-panel p-8 text-center text-xs text-[#94a3b8]">
          No stocks match this fundamental filter. Try broadening the verdict or sector filter.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {filtered.map((item) => {
            const expanded = expandedSym === item.symbol;
            const dvm = computeDvmAndSwot(item);
            const inCompare = compareSyms.includes(item.symbol);
            return (
              <article
                key={item.symbol}
                className={`terminal-panel p-3.5 space-y-2.5 border transition-colors ${
                  inCompare ? "border-sky-400/55" : "border-[#1f2937] hover:border-[#2c384b]"
                }`}
              >
                {/* Card Top */}
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <h3 className="num text-sm font-extrabold text-[#e5e7eb]">{item.symbol}</h3>
                      <span className={`px-2 py-0.5 rounded-full border text-[9px] font-bold tracking-wide ${verdictClass(item.verdict)}`}>
                        {item.verdictLabel}
                      </span>
                      {item.isFinancial && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-700/50 text-slate-300 text-[9px] font-semibold">
                          Bank/NBFC Mode
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => toggleCompare(item.symbol)}
                        aria-pressed={inCompare}
                        className={`px-1.5 py-0.5 rounded border text-[9px] font-semibold inline-flex items-center gap-0.5 cursor-pointer ${
                          inCompare
                            ? "bg-sky-500/22 border-sky-400/50 text-sky-200"
                            : "bg-[#0b0e14] border-[#2c384b] text-[#94a3b8] hover:text-[#e5e7eb]"
                        }`}
                      >
                        <Scale className="w-2.5 h-2.5" aria-hidden="true" />
                        {inCompare ? "Added" : "Compare"}
                      </button>
                    </div>
                    <div className="text-[11px] text-[#cbd5e1] truncate">{item.companyName}</div>
                    <div className="text-[10px] text-[#94a3b8] flex items-center gap-1 mt-0.5 truncate">
                      <Building2 className="w-3 h-3 shrink-0 text-sky-400" aria-hidden="true" />
                      <span className="truncate">{item.workingCategory}</span>
                    </div>
                    {/* Trendlyne-style DVM Scorecard Pills */}
                    <div className="flex items-center gap-1 mt-1 num text-[9px] font-bold flex-wrap">
                      <span className={`px-1.5 py-0.5 rounded border ${dvmPillClass(dvm.dGrade)}`}>
                        D:{dvm.durability}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded border ${dvmPillClass(dvm.vGrade)}`}>
                        V:{dvm.valuation}
                      </span>
                      <span className={`px-1.5 py-0.5 rounded border ${dvmPillClass(dvm.mGrade)}`}>
                        M:{dvm.momentum}
                      </span>
                      <span className="font-sans font-normal text-[#94a3b8] ml-0.5">
                        {dvm.compositeLabel}
                      </span>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[9px] uppercase tracking-wider text-[#94a3b8]">AI Value</div>
                    <div className={`num text-xl font-black leading-none ${scoreColor(item.valueScore)}`}>
                      {item.valueScore}
                      <span className="text-[10px] text-[#64748b] font-semibold">/100</span>
                    </div>
                  </div>
                </div>

                {/* Valuation Metrics Grid */}
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-1.5 num text-[11px]">
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">LTP</div>
                    <div className="font-bold text-[#e5e7eb]">
                      {item.price !== null ? `₹${formatPrice(item.price)}` : "—"}
                    </div>
                  </div>
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">Book Val</div>
                    <div className="font-bold text-sky-300">
                      {item.bookValue !== null ? `₹${item.bookValue.toFixed(0)}` : "—"}
                    </div>
                  </div>
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">P/B</div>
                    <div
                      className={`font-bold ${
                        item.pb !== null && item.pb < 1.5
                          ? "text-emerald-300"
                          : item.pb !== null && item.pb > 6
                            ? "text-rose-300"
                            : "text-[#e5e7eb]"
                      }`}
                    >
                      {item.pb !== null ? `${item.pb.toFixed(2)}x` : "—"}
                    </div>
                  </div>
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">P/E</div>
                    <div className="font-bold text-[#e5e7eb]">
                      {item.trailingPe !== null ? item.trailingPe.toFixed(1) : "—"}
                    </div>
                  </div>
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">ROE</div>
                    <div
                      className={`font-bold ${
                        item.roePct !== null && item.roePct >= 15
                          ? "text-emerald-300"
                          : item.roePct !== null && item.roePct < 6
                            ? "text-rose-300"
                            : "text-[#e5e7eb]"
                      }`}
                    >
                      {item.roePct !== null ? `${item.roePct.toFixed(1)}%` : "—"}
                    </div>
                  </div>
                  <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-1.5">
                    <div className="text-[9px] font-sans text-[#94a3b8]">Margin Safety</div>
                    <div
                      className={`font-bold ${
                        (item.marginOfSafetyPct ?? 0) >= 12
                          ? "text-emerald-300"
                          : (item.marginOfSafetyPct ?? 0) < 0
                            ? "text-rose-300"
                            : "text-slate-200"
                      }`}
                    >
                      {item.marginOfSafetyPct !== null
                        ? `${item.marginOfSafetyPct > 0 ? "+" : ""}${item.marginOfSafetyPct.toFixed(1)}%`
                        : "—"}
                    </div>
                  </div>
                </div>

                {/* Fair Value + Catalyst Bar */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] rounded-md bg-[#0b0e14] border border-[#1f2937] px-2.5 py-1.5">
                  <div className="num text-[#cbd5e1]">
                    Fair Val:{" "}
                    <strong className="text-emerald-300">
                      {item.fairValue !== null ? `₹${formatPrice(item.fairValue)}` : "—"}
                    </strong>
                    {item.targetMeanPrice !== null && (
                      <span className="ml-2 text-[#94a3b8]">
                        Street Target:{" "}
                        <strong className="text-sky-300">₹{formatPrice(item.targetMeanPrice)}</strong>
                        {item.analystUpsidePct !== null && (
                          <span className={item.analystUpsidePct >= 0 ? " text-emerald-300" : " text-rose-300"}>
                            {" "}
                            ({item.analystUpsidePct >= 0 ? "+" : ""}
                            {item.analystUpsidePct.toFixed(1)}%)
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                  {item.marketCapCr !== null && (
                    <span className="num text-[#94a3b8]">MCap {formatCrores(item.marketCapCr)}</span>
                  )}
                </div>

                {/* 5-Pillar Mini Score Bars */}
                <div className="grid grid-cols-5 gap-1.5">
                  <PillarBar label="Val" value={item.pillars.valuation} max={30} color="bg-emerald-400" />
                  <PillarBar label="Qual" value={item.pillars.quality} max={25} color="bg-sky-400" />
                  <PillarBar label="Hlth" value={item.pillars.health} max={20} color="bg-indigo-400" />
                  <PillarBar label="Grw" value={item.pillars.growth} max={15} color="bg-purple-400" />
                  <PillarBar label="News" value={item.pillars.newsCatalyst} max={10} color="bg-amber-400" />
                </div>

                {/* Latest News Snippet */}
                {item.newsItems.length > 0 && (
                  <div className="text-[10px] text-[#cbd5e1] flex items-center gap-1.5 truncate bg-amber-500/8 border border-amber-400/20 rounded px-2 py-1">
                    <Newspaper className="w-3 h-3 text-amber-300 shrink-0" aria-hidden="true" />
                    <span className="truncate">{item.newsSummary}</span>
                  </div>
                )}

                {/* Expanded Deep Analysis */}
                {expanded && (
                  <div className="pt-2 border-t border-[#1f2937] space-y-2.5 text-[11px]">
                    {item.summary && (
                      <p className="text-[#94a3b8] leading-relaxed text-[11px]">{item.summary}</p>
                    )}

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 num text-[10px]">
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">Graham No.</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.grahamNumber !== null ? `₹${formatPrice(item.grahamNumber)}` : "N/A"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">Fwd P/E</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.forwardPe !== null ? item.forwardPe.toFixed(1) : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">
                          {item.isFinancial ? "ROA" : "Debt / Eq"}
                        </span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.isFinancial
                            ? item.roaPct !== null
                              ? `${item.roaPct.toFixed(2)}%`
                              : "—"
                            : item.debtToEquity !== null
                              ? `${item.debtToEquity.toFixed(1)}%`
                              : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">Rev / Earn Grw</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.revenueGrowthPct !== null ? `${item.revenueGrowthPct.toFixed(0)}%` : "—"} /{" "}
                          {item.earningsGrowthPct !== null ? `${item.earningsGrowthPct.toFixed(0)}%` : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">Op / Net Margin</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.operatingMarginPct !== null ? `${item.operatingMarginPct.toFixed(1)}%` : "—"} /{" "}
                          {item.profitMarginPct !== null ? `${item.profitMarginPct.toFixed(1)}%` : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">Div Yield</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.dividendYieldPct !== null ? `${item.dividendYieldPct.toFixed(2)}%` : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">52W Off High</span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.drawdownFrom52wHighPct !== null ? `${item.drawdownFrom52wHighPct.toFixed(1)}%` : "—"}
                        </span>
                      </div>
                      <div className="rounded bg-[#0b0e14] p-1.5 border border-[#1f2937]">
                        <span className="font-sans text-[#94a3b8] block">
                          {item.rocePct !== null ? "ROCE" : "Free Cash Flow"}
                        </span>
                        <span className="text-[#e5e7eb] font-semibold">
                          {item.rocePct !== null
                            ? `${item.rocePct.toFixed(1)}%`
                            : item.freeCashFlowCr !== null
                              ? formatCrores(item.freeCashFlowCr)
                              : "—"}
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div className="rounded-md bg-emerald-500/8 border border-emerald-500/25 p-2 space-y-1">
                        <div className="text-[10px] font-bold text-emerald-300 flex items-center gap-1">
                          <ShieldCheck className="w-3 h-3" aria-hidden="true" /> S · Strengths
                        </div>
                        <ul className="space-y-0.5 text-[10px] text-[#cbd5e1]">
                          {(dvm.swot.strengths.length > 0 ? dvm.swot.strengths : ["No standout ratio threshold hit."]).map((s) => (
                            <li key={s}>• {s}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-md bg-amber-500/8 border border-amber-500/25 p-2 space-y-1">
                        <div className="text-[10px] font-bold text-amber-300 flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" aria-hidden="true" /> W · Weaknesses
                        </div>
                        <ul className="space-y-0.5 text-[10px] text-[#cbd5e1]">
                          {(dvm.swot.weaknesses.length > 0 ? dvm.swot.weaknesses : ["No major balance-sheet flag."]).map((r) => (
                            <li key={r}>• {r}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-md bg-sky-500/8 border border-sky-400/25 p-2 space-y-1">
                        <div className="text-[10px] font-bold text-sky-300 flex items-center gap-1">
                          <TrendingUp className="w-3 h-3" aria-hidden="true" /> O · Opportunities
                        </div>
                        <ul className="space-y-0.5 text-[10px] text-[#cbd5e1]">
                          {dvm.swot.opportunities.map((o) => (
                            <li key={o}>• {o}</li>
                          ))}
                        </ul>
                      </div>
                      <div className="rounded-md bg-rose-500/8 border border-rose-500/25 p-2 space-y-1">
                        <div className="text-[10px] font-bold text-rose-300 flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" aria-hidden="true" /> T · Threats
                        </div>
                        <ul className="space-y-0.5 text-[10px] text-[#cbd5e1]">
                          {dvm.swot.threats.map((t) => (
                            <li key={t}>• {t}</li>
                          ))}
                        </ul>
                      </div>
                    </div>

                    {/* StockEdge-style Piotroski Health Check (Available Ratios) */}
                    {(() => {
                      const pio = computePiotroskiProxy(item);
                      const tone =
                        pio.grade === "STRONG"
                          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                          : pio.grade === "AVERAGE"
                            ? "border-sky-400/35 bg-sky-500/10 text-sky-200"
                            : "border-rose-500/35 bg-rose-500/10 text-rose-200";
                      return (
                        <div className={`rounded-md border p-2 space-y-1.5 ${tone}`}>
                          <div className="flex items-center justify-between gap-2 text-[10px] font-bold">
                            <span>Piotroski-Style Health Check</span>
                            <span className="num">
                              {pio.score}/{pio.maxAvailable} passed ({pio.grade})
                            </span>
                          </div>
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-1 text-[9px]">
                            {pio.checks.map((c) => (
                              <div
                                key={c.label}
                                className="flex items-center justify-between gap-1 rounded bg-[#0b0e14]/70 px-1.5 py-0.5 num"
                              >
                                <span className="font-sans text-[#cbd5e1] truncate">{c.label}</span>
                                <span
                                  className={
                                    c.passed === true
                                      ? "text-emerald-300 font-bold"
                                      : c.passed === false
                                        ? "text-rose-300 font-bold"
                                        : "text-[#64748b]"
                                  }
                                >
                                  {c.passed === true ? "✓" : c.passed === false ? "✗" : "—"}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })()}

                    {item.newsItems.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-bold text-[#e5e7eb]">Matched Corporate Headlines</div>
                        {item.newsItems.map((n) => (
                          <a
                            key={n.id}
                            href={n.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center justify-between gap-2 rounded bg-[#0b0e14] border border-[#1f2937] px-2 py-1 text-[10px] text-sky-300 hover:border-sky-400/45"
                          >
                            <span className="truncate">{n.title}</span>
                            <ExternalLink className="w-3 h-3 shrink-0" aria-hidden="true" />
                          </a>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Actions */}
                <div className="flex items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setExpandedSym(expanded ? null : item.symbol)}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-[#94a3b8] hover:text-[#e5e7eb] cursor-pointer"
                  >
                    {expanded ? <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" /> : <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />}
                    {expanded ? "Hide Deep Thesis" : "Book Value, Ratios & News"}
                  </button>
                  <button
                    type="button"
                    onClick={() => onOpenSymbol(item.symbol, "NSE")}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-sky-500/18 border border-sky-400/40 text-sky-200 text-[11px] font-semibold cursor-pointer"
                  >
                    <TrendingUp className="w-3 h-3" aria-hidden="true" />
                    Chart &amp; AI
                    <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <p className="text-[10px] text-[#8494ab] px-1">
        Educational fundamental screening only — not SEBI-registered investment advice. Intrinsic value blends sector-norm P/B, P/E, Graham Number (non-financials), and consensus analyst target mean where available.
      </p>
    </section>
  );
}
