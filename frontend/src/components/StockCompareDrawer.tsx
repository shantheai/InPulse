import { Scale, X } from "lucide-react";
import type { AnalyzedFundamentalStock } from "../lib/fundamentalsEngine";
import { computeDvmAndSwot } from "../lib/competitorTools";
import { formatCrores, formatPrice } from "../lib/format";

interface StockCompareDrawerProps {
  items: AnalyzedFundamentalStock[];
  onRemove: (symbol: string) => void;
  onClose: () => void;
}

interface CompareRow {
  label: string;
  values: Array<number | null>;
  fmt: (v: number | null) => string;
  better: "high" | "low" | "none";
}

export function StockCompareDrawer({ items, onRemove, onClose }: StockCompareDrawerProps) {
  if (items.length === 0) return null;

  const dvms = items.map((s) => computeDvmAndSwot(s));

  const rows: CompareRow[] = [
    {
      label: "Value AI Score",
      values: items.map((s) => s.valueScore),
      fmt: (v) => (v !== null ? `${v}/100` : "—"),
      better: "high",
    },
    {
      label: "DVM · Durability",
      values: dvms.map((d) => d.durability),
      fmt: (v) => (v !== null ? `${v}` : "—"),
      better: "high",
    },
    {
      label: "DVM · Valuation",
      values: dvms.map((d) => d.valuation),
      fmt: (v) => (v !== null ? `${v}` : "—"),
      better: "high",
    },
    {
      label: "DVM · Momentum",
      values: dvms.map((d) => d.momentum),
      fmt: (v) => (v !== null ? `${v}` : "—"),
      better: "high",
    },
    {
      label: "Price (₹)",
      values: items.map((s) => s.price),
      fmt: (v) => (v !== null ? `₹${formatPrice(v)}` : "—"),
      better: "none",
    },
    {
      label: "Market Cap",
      values: items.map((s) => s.marketCapCr),
      fmt: (v) => formatCrores(v),
      better: "none",
    },
    {
      label: "Book Value",
      values: items.map((s) => s.bookValue),
      fmt: (v) => (v !== null ? `₹${v.toFixed(0)}` : "—"),
      better: "high",
    },
    {
      label: "P/B Ratio",
      values: items.map((s) => (s.pb !== null && s.pb > 0 ? s.pb : null)),
      fmt: (v) => (v !== null ? `${v.toFixed(2)}x` : "—"),
      better: "low",
    },
    {
      label: "Trailing P/E",
      values: items.map((s) => (s.trailingPe !== null && s.trailingPe > 0 ? s.trailingPe : null)),
      fmt: (v) => (v !== null ? v.toFixed(1) : "—"),
      better: "low",
    },
    {
      label: "Forward P/E",
      values: items.map((s) => (s.forwardPe !== null && s.forwardPe > 0 ? s.forwardPe : null)),
      fmt: (v) => (v !== null ? v.toFixed(1) : "—"),
      better: "low",
    },
    {
      label: "ROE %",
      values: items.map((s) => s.roePct),
      fmt: (v) => (v !== null ? `${v.toFixed(1)}%` : "—"),
      better: "high",
    },
    {
      label: "Margin of Safety",
      values: items.map((s) => s.marginOfSafetyPct),
      fmt: (v) => (v !== null ? `${v > 0 ? "+" : ""}${v.toFixed(1)}%` : "—"),
      better: "high",
    },
    {
      label: "Analyst Upside",
      values: items.map((s) => s.analystUpsidePct),
      fmt: (v) => (v !== null ? `${v > 0 ? "+" : ""}${v.toFixed(1)}%` : "—"),
      better: "high",
    },
    {
      label: "Debt / Equity %",
      values: items.map((s) => s.debtToEquity),
      fmt: (v) => (v !== null ? `${v.toFixed(0)}%` : "—"),
      better: "low",
    },
    {
      label: "Net Margin %",
      values: items.map((s) => s.profitMarginPct),
      fmt: (v) => (v !== null ? `${v.toFixed(1)}%` : "—"),
      better: "high",
    },
    {
      label: "Dividend Yield",
      values: items.map((s) => s.dividendYieldPct),
      fmt: (v) => (v !== null ? `${v.toFixed(2)}%` : "—"),
      better: "high",
    },
  ];

  const winnerIndex = (row: CompareRow): number | null => {
    if (row.better === "none") return null;
    const valid = row.values
      .map((v, i) => ({ v, i }))
      .filter((x): x is { v: number; i: number } => x.v !== null && Number.isFinite(x.v));
    if (valid.length < 2) return null;
    valid.sort((a, b) => (row.better === "high" ? b.v - a.v : a.v - b.v));
    return valid[0]!.i;
  };

  return (
    <section
      className="terminal-panel p-3.5 border-sky-400/45 space-y-2.5"
      aria-label="Side-by-side peer comparison"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-bold text-[#e5e7eb] flex items-center gap-1.5">
          <Scale className="w-4 h-4 text-sky-400" aria-hidden="true" />
          Peer Comparison ({items.length}/3)
        </h3>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close peer comparison"
          className="p-1 rounded border border-[#2c384b] bg-[#0b0e14] text-[#94a3b8] hover:text-[#e5e7eb] cursor-pointer"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-[11px] border-collapse">
          <thead>
            <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
              <th scope="col" className="text-left py-1.5 pr-2 font-medium">Metric</th>
              {items.map((s) => (
                <th key={s.symbol} scope="col" className="text-right py-1.5 px-2 font-bold text-[#e5e7eb] whitespace-nowrap">
                  <span className="inline-flex items-center gap-1">
                    {s.symbol}
                    <button
                      type="button"
                      onClick={() => onRemove(s.symbol)}
                      aria-label={`Remove ${s.symbol} from compare`}
                      className="text-[#94a3b8] hover:text-rose-300 cursor-pointer"
                    >
                      ×
                    </button>
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1f2937]/60 num">
            {rows.map((row) => {
              const winIdx = winnerIndex(row);
              return (
                <tr key={row.label} className="hover:bg-[#161d2a]/60">
                  <td className="py-1.5 pr-2 font-sans text-[#94a3b8] whitespace-nowrap">{row.label}</td>
                  {row.values.map((val, idx) => (
                    <td
                      key={`${row.label}-${items[idx]!.symbol}`}
                      className={`py-1.5 px-2 text-right whitespace-nowrap ${
                        winIdx === idx
                          ? "text-emerald-300 font-bold bg-emerald-500/8"
                          : "text-[#e5e7eb]"
                      }`}
                    >
                      {row.fmt(val)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <p className="text-[10px] text-[#8494ab]">
        Green cells highlight the strongest ratio across selected peers (lower P/B, P/E, D/E; higher ROE, DVM, Margin of Safety).
      </p>
    </section>
  );
}
