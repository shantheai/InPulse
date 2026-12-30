import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Search, X } from "lucide-react";
import type { Exchange, InstrumentInfo, Quote } from "../types/contracts";
import { deltaColorClass, formatPct, formatPrice } from "../lib/format";
import { NSE_MASTER_COUNTS, NSE_SECURITY_MASTER, type SecuritySeriesClass } from "../lib/localEngine/nseMaster";

export interface SearchModalProps {
  open: boolean;
  onClose: () => void;
  universe: InstrumentInfo[];
  quotes: Quote[];
  onSelect: (symbol: string, exchange: Exchange) => void;
}

interface SearchResultItem {
  symbol: string;
  companyName: string;
  sector: string;
  isFno: boolean;
  bseCode: string | null;
  aliasFrom: string | null;
  isin: string | null;
  series: string | null;
  seriesClass: SecuritySeriesClass | null;
  intradayEligible: boolean;
  ltp: number | null;
  pctChange: number | null;
}

export function SearchModal({ open, onClose, universe, quotes, onSelect }: SearchModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedExchange, setSelectedExchange] = useState<Exchange>("NSE");

  const quoteBySymbol = useMemo(() => {
    const map = new Map<string, Quote>();
    for (const q of quotes) {
      if (q.exchange === selectedExchange || !map.has(q.symbol)) {
        map.set(q.symbol, q);
      }
    }
    return map;
  }, [quotes, selectedExchange]);

  const masterBySymbol = useMemo(() => {
    const map = new Map<string, (typeof NSE_SECURITY_MASTER)[number]>();
    for (const entry of NSE_SECURITY_MASTER) {
      map.set(entry.symbol, entry);
    }
    return map;
  }, []);

  const allItems = useMemo<SearchResultItem[]>(() => {
    const seen = new Set<string>();
    const list: SearchResultItem[] = [];
    for (const inst of universe) {
      seen.add(inst.symbol);
      const q = quoteBySymbol.get(inst.symbol);
      const master = masterBySymbol.get(inst.symbol);
      list.push({
        symbol: inst.symbol,
        companyName: inst.company_name,
        sector: inst.sector,
        isFno: inst.is_fno,
        bseCode: inst.bse_code,
        aliasFrom: inst.alias_from,
        isin: master?.isin ?? null,
        series: master?.series ?? "EQ",
        seriesClass: master?.seriesClass ?? "EQ",
        intradayEligible: master?.intradayEligible ?? true,
        ltp: q ? q.ltp : null,
        pctChange: q ? q.pct_change : null,
      });
    }
    for (const q of quotes) {
      if (!seen.has(q.symbol)) {
        seen.add(q.symbol);
        const master = masterBySymbol.get(q.symbol);
        list.push({
          symbol: q.symbol,
          companyName: q.company_name ?? master?.companyName ?? q.symbol,
          sector: q.sector ?? "Equity",
          isFno: q.is_fno,
          bseCode: null,
          aliasFrom: null,
          isin: master?.isin ?? null,
          series: master?.series ?? null,
          seriesClass: master?.seriesClass ?? null,
          intradayEligible: master?.intradayEligible ?? true,
          ltp: q.ltp,
          pctChange: q.pct_change,
        });
      }
    }
    for (const entry of NSE_SECURITY_MASTER) {
      if (!seen.has(entry.symbol)) {
        seen.add(entry.symbol);
        list.push({
          symbol: entry.symbol,
          companyName: entry.companyName,
          sector: entry.seriesClass === "BE" ? "T2T / Trade-to-Trade" : entry.seriesClass === "SME" ? "SME Board" : "NSE Listed Equity",
          isFno: false,
          bseCode: null,
          aliasFrom: null,
          isin: entry.isin,
          series: entry.series,
          seriesClass: entry.seriesClass,
          intradayEligible: entry.intradayEligible,
          ltp: null,
          pctChange: null,
        });
      }
    }
    return list;
  }, [universe, quotes, quoteBySymbol, masterBySymbol]);

  const filtered = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return allItems.slice(0, 20);
    const out: SearchResultItem[] = [];
    for (const item of allItems) {
      if (
        item.symbol.toLowerCase().includes(trimmed) ||
        item.companyName.toLowerCase().includes(trimmed) ||
        item.sector.toLowerCase().includes(trimmed) ||
        (item.bseCode?.includes(trimmed) ?? false) ||
        (item.aliasFrom?.toLowerCase().includes(trimmed) ?? false) ||
        (item.isin?.toLowerCase().includes(trimmed) ?? false)
      ) {
        out.push(item);
        if (out.length >= 30) break;
      }
    }
    return out;
  }, [allItems, query]);

  // Open/close native <dialog> via showModal() so browser provides focus containment & Esc
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open) {
      setQuery("");
      setActiveIndex(0);
      if (!dialog.open) {
        dialog.showModal();
      }
      window.setTimeout(() => inputRef.current?.focus(), 0);
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Fallback outside-click light dismiss where `closedby` is unsupported
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const onCloseEvent = (): void => {
      dialog.returnValue = "";
      onClose();
    };
    dialog.addEventListener("close", onCloseEvent);

    let pressedOutside = false;
    const isOutside = (e: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onPointerDown = (e: PointerEvent): void => {
      if (dialog.open) pressedOutside = isOutside(e);
    };
    const onPointerUp = (e: PointerEvent): void => {
      if (dialog.open && pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };
    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointerup", onPointerUp);
    return () => {
      dialog.removeEventListener("close", onCloseEvent);
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointerup", onPointerUp);
    };
  }, [onClose]);

  const handleChoose = (symbol: string): void => {
    onSelect(symbol, selectedExchange);
    dialogRef.current?.close();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((idx) => (filtered.length > 0 ? Math.min(idx + 1, filtered.length - 1) : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((idx) => Math.max(idx - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[activeIndex] ?? filtered[0];
      if (target) {
        handleChoose(target.symbol);
      } else if (query.trim().length > 0) {
        const raw = query.trim().toUpperCase();
        handleChoose(raw === "TATAMOTORS" ? "TMPV" : raw);
      }
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="search-modal-title"
      {...({ closedby: "any" } as Record<string, string>)}
    >
      <div className="flex flex-col max-h-[80vh]">
        <div className="flex items-center gap-3 px-4 py-3 border-b border-[#1f2937]">
          <Search className="w-4 h-4 text-sky-400 shrink-0" aria-hidden="true" />
          <h1 id="search-modal-title" className="sr-only-status">
            Search NSE and BSE symbols
          </h1>
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder={`Search ${NSE_MASTER_COUNTS.total.toLocaleString("en-IN")} NSE/BSE stocks by symbol, name, ISIN, or BSE code...`}
            aria-label="Search symbol, company, sector, ISIN, or BSE code"
            className="flex-1 bg-transparent text-sm text-[#e5e7eb] placeholder:text-[#8494ab] focus:outline-none"
          />
          <div className="inline-flex rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-[11px] font-semibold">
            {(["NSE", "BSE"] as const).map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => setSelectedExchange(ex)}
                className={`px-2 py-0.5 rounded transition-colors cursor-pointer ${
                  selectedExchange === ex
                    ? "bg-sky-500/20 text-sky-300"
                    : "text-[#94a3b8] hover:text-[#e5e7eb]"
                }`}
              >
                {ex}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close symbol search"
            className="p-1 rounded text-[#94a3b8] hover:text-[#e5e7eb] hover:bg-[#161d2a] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="overflow-y-auto flex-1 divide-y divide-[#1f2937]/70" role="listbox" aria-label="Search results">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-sm text-[#94a3b8]">
              No matching symbols in universe. Press Enter to open{" "}
              <span className="num text-[#e5e7eb]">{query.trim().toUpperCase()}</span>.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const isSelected = idx === activeIndex;
              return (
                <button
                  key={item.symbol}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => handleChoose(item.symbol)}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors cursor-pointer ${
                    isSelected ? "bg-[#1a2333]" : "hover:bg-[#161d2a]"
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="num text-sm font-semibold text-[#e5e7eb]">{item.symbol}</span>
                      {item.isFno && (
                        <span className="px-1.5 py-0.5 rounded bg-sky-500/15 text-sky-300 text-[10px] font-semibold">
                          F&amp;O
                        </span>
                      )}
                      {item.seriesClass === "BE" ? (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 text-[10px] font-semibold">
                          BE (T2T)
                        </span>
                      ) : item.seriesClass === "SME" ? (
                        <span className="px-1.5 py-0.5 rounded bg-purple-500/15 text-purple-300 border border-purple-500/30 text-[10px] font-semibold">
                          SME
                        </span>
                      ) : item.series ? (
                        <span className="px-1 py-0.5 rounded bg-slate-700/50 text-slate-300 text-[9px] font-semibold">
                          {item.series}
                        </span>
                      ) : null}
                      {item.bseCode && (
                        <span className="num text-[10px] text-[#94a3b8]">BSE:{item.bseCode}</span>
                      )}
                      {item.aliasFrom && (
                        <span className="text-[10px] text-amber-300">alias: {item.aliasFrom}</span>
                      )}
                    </div>
                    <div className="text-xs text-[#94a3b8] truncate">
                      {item.companyName} · <span className="text-[#8494ab]">{item.sector}</span>
                      {item.isin && (
                        <span className="num text-[10px] text-[#64748b] ml-1.5">{item.isin}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-3 shrink-0">
                    {item.ltp !== null && (
                      <div className="text-right">
                        <div className="num text-xs font-semibold text-[#e5e7eb]">
                          ₹{formatPrice(item.ltp)}
                        </div>
                        <div className={`num text-[11px] font-medium ${deltaColorClass(item.pctChange)}`}>
                          {formatPct(item.pctChange)}
                        </div>
                      </div>
                    )}
                    <ArrowRight className="w-3.5 h-3.5 text-[#8494ab]" aria-hidden="true" />
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between px-4 py-2 border-t border-[#1f2937] bg-[#0e131b] text-[11px] text-[#94a3b8]">
          <span>↑↓ Navigate · Enter Open · Esc Close</span>
          <span className="num">
            {filtered.length} shown · {allItems.length.toLocaleString("en-IN")} indexed
          </span>
        </div>
      </div>
    </dialog>
  );
}
