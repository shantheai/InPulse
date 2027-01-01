import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowUpRight,
  Briefcase,
  Building2,
  ExternalLink,
  Newspaper,
  RefreshCw,
  Search,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type { Exchange, InstrumentInfo, Watchlist } from "../types/contracts";
import {
  fetchHighValueNews,
  fetchStockNews,
  relativeTimeLabel,
  type CorporateNewsItem,
  type NewsCategory,
} from "../lib/newsService";

export interface NewsViewProps {
  universe: InstrumentInfo[];
  watchlists: Watchlist[];
  onOpenSymbol: (symbol: string, exchange?: Exchange) => void;
}

type FilterId =
  | "ALL"
  | "HIGH_IMPACT"
  | "ORDER_WIN"
  | "M_AND_A"
  | "RESULTS"
  | "BLOCK_DEAL"
  | "IPO"
  | "REGULATORY"
  | "WATCHLIST";

const FILTERS: ReadonlyArray<{ id: FilterId; label: string }> = [
  { id: "ALL", label: "All Catalysts" },
  { id: "HIGH_IMPACT", label: "High Impact" },
  { id: "ORDER_WIN", label: "Order Wins" },
  { id: "M_AND_A", label: "M&A / Acquire" },
  { id: "RESULTS", label: "Results" },
  { id: "BLOCK_DEAL", label: "Deals / Insider" },
  { id: "IPO", label: "IPOs" },
  { id: "REGULATORY", label: "USFDA / Reg" },
  { id: "WATCHLIST", label: "My Watchlist" },
];

function categoryMeta(cat: NewsCategory): { label: string; cls: string } {
  switch (cat) {
    case "ORDER_WIN":
      return { label: "ORDER WIN", cls: "bg-emerald-500/18 text-emerald-200 border-emerald-400/45" };
    case "M_AND_A":
      return { label: "M&A / ACQUIRE", cls: "bg-sky-500/18 text-sky-200 border-sky-400/45" };
    case "BLOCK_DEAL":
      return { label: "DEAL / SAST", cls: "bg-purple-500/18 text-purple-200 border-purple-400/45" };
    case "IPO":
      return { label: "IPO", cls: "bg-pink-500/18 text-pink-200 border-pink-400/45" };
    case "REGULATORY":
      return { label: "USFDA / REG", cls: "bg-amber-500/18 text-amber-200 border-amber-400/45" };
    case "RESULTS":
      return { label: "RESULTS", cls: "bg-cyan-500/15 text-cyan-200 border-cyan-400/40" };
    case "DIVIDEND_BONUS":
      return { label: "CORP ACTION", cls: "bg-teal-500/15 text-teal-200 border-teal-400/40" };
    case "EXPANSION":
      return { label: "EXPANSION", cls: "bg-indigo-500/15 text-indigo-200 border-indigo-400/40" };
    case "ANALYST":
      return { label: "ANALYST", cls: "bg-slate-600/35 text-slate-200 border-slate-500/50" };
    default:
      return { label: "MARKET", cls: "bg-slate-700/40 text-slate-300 border-slate-600/50" };
  }
}

export function NewsView({ universe, watchlists, onOpenSymbol }: NewsViewProps) {
  const [items, setItems] = useState<CorporateNewsItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sourceLabel, setSourceLabel] = useState("Live RSS");
  const [filter, setFilter] = useState<FilterId>("ALL");
  const [query, setQuery] = useState("");
  const [stockSearchBusy, setStockSearchBusy] = useState(false);

  const watchedSymbols = useMemo(() => {
    const set = new Set<string>();
    for (const wl of watchlists) {
      for (const it of wl.items) set.add(it.symbol.toUpperCase());
    }
    return set;
  }, [watchlists]);

  const loadFeed = useCallback(
    (force = false): void => {
      if (force) setRefreshing(true);
      else setLoading(true);
      setErrorMsg(null);
      fetchHighValueNews(universe, force)
        .then((res) => {
          setItems(res.items);
          setSourceLabel(res.sourceLabel);
          if (res.items.length === 0) {
            setErrorMsg("No live headlines returned right now. Check your connection and tap Refresh.");
          }
        })
        .catch((err: unknown) => {
          setErrorMsg(err instanceof Error ? err.message : "Failed to load corporate news feeds");
        })
        .finally(() => {
          setLoading(false);
          setRefreshing(false);
        });
    },
    [universe],
  );

  useEffect(() => {
    loadFeed(false);
  }, [loadFeed]);

  const handleStockLookup = (): void => {
    const clean = query.trim();
    if (!clean) return;
    setStockSearchBusy(true);
    setErrorMsg(null);
    const match = universe.find(
      (u) =>
        u.symbol.toLowerCase() === clean.toLowerCase() ||
        u.company_name.toLowerCase().includes(clean.toLowerCase()),
    );
    fetchStockNews(match?.symbol ?? clean.toUpperCase(), match?.company_name ?? clean, universe)
      .then((found) => {
        if (found.length === 0) {
          setErrorMsg(`No recent headlines found for "${clean}".`);
          return;
        }
        setItems((prev) => {
          const seen = new Set(found.map((f) => f.title.toLowerCase()));
          return [...found, ...prev.filter((p) => !seen.has(p.title.toLowerCase()))];
        });
      })
      .catch((err: unknown) => {
        setErrorMsg(err instanceof Error ? err.message : "Company news lookup failed");
      })
      .finally(() => setStockSearchBusy(false));
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (filter === "HIGH_IMPACT" && it.impactScore < 75 && it.dealValueCr <= 0) return false;
      if (
        (filter === "ORDER_WIN" ||
          filter === "M_AND_A" ||
          filter === "RESULTS" ||
          filter === "BLOCK_DEAL" ||
          filter === "IPO" ||
          filter === "REGULATORY") &&
        it.category !== filter
      ) {
        return false;
      }
      if (filter === "WATCHLIST" && !it.matchedSymbols.some((s) => watchedSymbols.has(s))) {
        return false;
      }
      if (q) {
        const hay = `${it.title} ${it.source} ${it.matchedSymbols.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, filter, query, watchedSymbols]);

  const counts = useMemo(
    () => ({
      highImpact: items.filter((i) => i.impactScore >= 75).length,
      orders: items.filter((i) => i.category === "ORDER_WIN").length,
      ma: items.filter((i) => i.category === "M_AND_A").length,
      withValue: items.filter((i) => i.dealValueCr > 0).length,
    }),
    [items],
  );

  return (
    <div className="space-y-3.5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h1 className="text-lg font-bold tracking-tight text-[#e5e7eb] flex items-center gap-2">
            <Newspaper className="w-5 h-5 text-sky-400" aria-hidden="true" />
            High-Value Corporate News
          </h1>
          <p className="text-xs text-[#94a3b8]">
            Major order wins, acquisitions, mergers, block deals, results &amp; regulatory catalysts across NSE/BSE.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="px-2 py-0.5 rounded-full bg-emerald-500/12 border border-emerald-400/35 text-emerald-300 text-[10px] font-semibold">
            {sourceLabel}
          </span>
          <button
            type="button"
            onClick={() => loadFeed(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] hover:bg-[#161d2a] text-xs font-medium text-[#e5e7eb] disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin text-sky-400" : ""}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <div className="terminal-panel p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
            <Sparkles className="w-3 h-3 text-amber-400" aria-hidden="true" />
            High Impact
          </div>
          <div className="num text-lg font-bold text-amber-300 mt-0.5">{counts.highImpact}</div>
        </div>
        <div className="terminal-panel p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
            <Briefcase className="w-3 h-3 text-emerald-400" aria-hidden="true" />
            Order Wins
          </div>
          <div className="num text-lg font-bold text-emerald-300 mt-0.5">{counts.orders}</div>
        </div>
        <div className="terminal-panel p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-[#94a3b8] flex items-center gap-1">
            <Building2 className="w-3 h-3 text-sky-400" aria-hidden="true" />
            M&amp;A / Deals
          </div>
          <div className="num text-lg font-bold text-sky-300 mt-0.5">{counts.ma}</div>
        </div>
        <div className="terminal-panel p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-[#94a3b8]">₹ / $ Disclosed</div>
          <div className="num text-lg font-bold text-[#e5e7eb] mt-0.5">{counts.withValue}</div>
        </div>
      </div>

      {/* Search + Live Company Lookup + Filter Chips */}
      <div className="terminal-panel p-3 space-y-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="w-3.5 h-3.5 text-[#94a3b8] absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleStockLookup();
              }}
              placeholder="Filter or type a company (e.g. HAL, BEL, LT, RELIANCE)…"
              className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#64748b]"
            />
          </div>
          <button
            type="button"
            onClick={handleStockLookup}
            disabled={!query.trim() || stockSearchBusy}
            className="px-3 py-1.5 rounded-md bg-sky-500/20 border border-sky-400/40 text-xs font-semibold text-sky-200 hover:bg-sky-500/30 disabled:opacity-50 cursor-pointer"
          >
            {stockSearchBusy ? "Searching…" : "Fetch Company"}
          </button>
        </div>

        <div className="flex overflow-x-auto no-scrollbar gap-1.5 pb-0.5">
          {FILTERS.map((f) => {
            const active = filter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => setFilter(f.id)}
                className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors cursor-pointer ${
                  active
                    ? "bg-sky-500/20 border-sky-400/45 text-sky-200"
                    : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
                }`}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      </div>

      {errorMsg && (
        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
          {errorMsg}
        </div>
      )}

      {/* Feed Cards */}
      {loading ? (
        <div className="terminal-panel p-8 text-center text-xs text-[#94a3b8]">
          <RefreshCw className="w-5 h-5 text-sky-400 animate-spin mx-auto mb-2" aria-hidden="true" />
          Scanning NSE/BSE corporate announcements, order wins &amp; M&amp;A headlines…
        </div>
      ) : filtered.length === 0 ? (
        <div className="terminal-panel p-8 text-center text-xs text-[#94a3b8]">
          No headlines match your current filter. Try switching to <strong>All Catalysts</strong> or searching a company name.
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((item) => {
            const cm = categoryMeta(item.category);
            return (
              <article
                key={item.id}
                className="terminal-panel p-3 space-y-2 hover:border-[#2c384b] transition-colors"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold tracking-wide ${cm.cls}`}>
                      {cm.label}
                    </span>
                    {item.dealValueLabel && (
                      <span className="num px-1.5 py-0.5 rounded bg-emerald-500/18 border border-emerald-400/40 text-emerald-200 text-[10px] font-bold">
                        {item.dealValueLabel}
                      </span>
                    )}
                    <span
                      className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[9px] font-bold ${
                        item.sentiment === "BULLISH"
                          ? "bg-emerald-500/12 text-emerald-300"
                          : item.sentiment === "BEARISH"
                            ? "bg-rose-500/12 text-rose-300"
                            : "bg-slate-700/40 text-slate-300"
                      }`}
                    >
                      {item.sentiment === "BULLISH" ? (
                        <TrendingUp className="w-2.5 h-2.5" aria-hidden="true" />
                      ) : item.sentiment === "BEARISH" ? (
                        <TrendingDown className="w-2.5 h-2.5" aria-hidden="true" />
                      ) : null}
                      {item.sentiment}
                    </span>
                  </div>
                  <span
                    className={`num text-[10px] font-bold ${
                      item.impactScore >= 80
                        ? "text-amber-300"
                        : item.impactScore >= 65
                          ? "text-sky-300"
                          : "text-[#94a3b8]"
                    }`}
                  >
                    Impact {item.impactScore}
                  </span>
                </div>

                <a
                  href={item.url}
                  target="_blank"
                  rel="noreferrer"
                  className="block text-[13px] font-semibold text-[#e5e7eb] leading-snug hover:text-sky-300 transition-colors"
                >
                  {item.title}
                </a>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[10px] text-[#94a3b8]">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-[#cbd5e1]">{item.source}</span>
                    <span>·</span>
                    <span className="num">{relativeTimeLabel(item.publishedMs)}</span>
                    {item.matchedSymbols.map((sym) => (
                      <button
                        key={sym}
                        type="button"
                        onClick={() => onOpenSymbol(sym, "NSE")}
                        className="num inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-sky-500/15 border border-sky-400/35 text-sky-200 hover:bg-sky-500/25 font-bold cursor-pointer"
                      >
                        {sym}
                        <ArrowUpRight className="w-2.5 h-2.5" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                  <a
                    href={item.url}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-sky-300 hover:underline"
                  >
                    Read
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
