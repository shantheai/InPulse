import { useMemo, useState } from "react";
import { Compass } from "lucide-react";
import type { Exchange, MarketSnapshot } from "../types/contracts";
import {
  computeSectorRRG,
  computeStockRRG,
  type RrgPoint,
  type RrgQuadrant,
} from "../lib/stockEdgeEngine";
import { formatPct } from "../lib/format";

interface SectorRRGCardProps {
  snapshot: MarketSnapshot;
  onSelectSector?: (sector: string) => void;
  onOpenSymbol?: (symbol: string, exchange?: Exchange) => void;
}

function quadMeta(q: RrgQuadrant): { label: string; color: string; pill: string } {
  switch (q) {
    case "LEADING":
      return {
        label: "Leading",
        color: "#10b981",
        pill: "bg-emerald-500/18 text-emerald-300 border-emerald-400/40",
      };
    case "IMPROVING":
      return {
        label: "Improving",
        color: "#38bdf8",
        pill: "bg-sky-500/18 text-sky-300 border-sky-400/40",
      };
    case "WEAKENING":
      return {
        label: "Weakening",
        color: "#f59e0b",
        pill: "bg-amber-500/18 text-amber-200 border-amber-400/40",
      };
    case "LAGGING":
      return {
        label: "Lagging",
        color: "#f43f5e",
        pill: "bg-rose-500/18 text-rose-300 border-rose-400/40",
      };
  }
}

export function SectorRRGCard({ snapshot, onSelectSector, onOpenSymbol }: SectorRRGCardProps) {
  const [mode, setMode] = useState<"SECTORS" | "STOCKS">("SECTORS");
  const [quadFilter, setQuadFilter] = useState<"ALL" | RrgQuadrant>("ALL");

  const points: RrgPoint[] = useMemo(
    () => (mode === "SECTORS" ? computeSectorRRG(snapshot) : computeStockRRG(snapshot)),
    [mode, snapshot],
  );

  const visiblePoints = useMemo(() => {
    const base = quadFilter === "ALL" ? points : points.filter((p) => p.quadrant === quadFilter);
    return [...base].sort((a, b) => b.rsRatio + b.rsMomentum - (a.rsRatio + a.rsMomentum));
  }, [points, quadFilter]);

  if (points.length === 0) return null;

  // Map 92..108 -> SVG plot coordinates
  const w = 320;
  const h = 210;
  const pad = 18;
  const plotW = w - pad * 2;
  const plotH = h - pad * 2;
  const xOf = (val: number): number => pad + ((val - 92) / 16) * plotW;
  const yOf = (val: number): number => pad + (1 - (val - 92) / 16) * plotH;
  const midX = xOf(100);
  const midY = yOf(100);

  return (
    <section className="terminal-panel p-3.5 space-y-2.5" aria-label="Relative Rotation Graph (RRG)">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <Compass className="w-3.5 h-3.5 text-sky-400 shrink-0" aria-hidden="true" />
            Relative Rotation Graph (RRG)
          </h2>
          <p className="text-[10px] text-[#94a3b8]">
            StockEdge-style rotation vs Nifty 50 — with clear quadrant table
          </p>
        </div>
        <div className="inline-flex rounded-md border border-[#2c384b] bg-[#0b0e14] p-0.5 text-[10px] font-semibold">
          {(["SECTORS", "STOCKS"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              aria-pressed={mode === m}
              className={`px-2 py-0.5 rounded cursor-pointer ${
                mode === m ? "bg-sky-500/22 text-sky-200" : "text-[#94a3b8]"
              }`}
            >
              {m === "SECTORS" ? "Sectors" : "Stocks"}
            </button>
          ))}
        </div>
      </div>

      {/* Quadrant Filter Pills */}
      <div className="flex flex-wrap gap-1 text-[10px]">
        {(["ALL", "LEADING", "IMPROVING", "WEAKENING", "LAGGING"] as const).map((q) => {
          const count = q === "ALL" ? points.length : points.filter((p) => p.quadrant === q).length;
          const active = quadFilter === q;
          return (
            <button
              key={q}
              type="button"
              onClick={() => setQuadFilter(q)}
              aria-pressed={active}
              className={`px-2 py-0.5 rounded-full border font-semibold cursor-pointer ${
                active
                  ? q === "ALL"
                    ? "bg-sky-500/20 border-sky-400/45 text-sky-200"
                    : quadMeta(q).pill
                  : "bg-[#0b0e14] border-[#2c384b] text-[#94a3b8]"
              }`}
            >
              {q === "ALL" ? `All (${count})` : `${quadMeta(q).label} (${count})`}
            </button>
          );
        })}
      </div>

      {/* 4-Quadrant Interactive SVG Scatter */}
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full max-w-[440px] mx-auto h-auto rounded-lg border border-[#1f2937] bg-[#0b0e14]"
        role="img"
        aria-label="Relative Rotation Graph 4-quadrant chart"
      >
        {/* Quadrant background tints */}
        <rect x={pad} y={pad} width={midX - pad} height={midY - pad} fill="rgba(56,189,248,0.07)" />
        <rect x={midX} y={pad} width={w - pad - midX} height={midY - pad} fill="rgba(16,185,129,0.09)" />
        <rect x={pad} y={midY} width={midX - pad} height={h - pad - midY} fill="rgba(244,63,94,0.07)" />
        <rect x={midX} y={midY} width={w - pad - midX} height={h - pad - midY} fill="rgba(245,158,11,0.07)" />

        {/* Crosshair axes at (100,100) */}
        <line x1={midX} y1={pad} x2={midX} y2={h - pad} stroke="#334155" strokeDasharray="3 3" />
        <line x1={pad} y1={midY} x2={w - pad} y2={midY} stroke="#334155" strokeDasharray="3 3" />

        {/* Quadrant Labels */}
        <text x={pad + 4} y={pad + 10} fontSize="8" fill="#38bdf8" fontWeight="700">
          IMPROVING
        </text>
        <text x={w - pad - 4} y={pad + 10} fontSize="8" fill="#10b981" fontWeight="700" textAnchor="end">
          LEADING
        </text>
        <text x={pad + 4} y={h - pad - 4} fontSize="8" fill="#f43f5e" fontWeight="700">
          LAGGING
        </text>
        <text x={w - pad - 4} y={h - pad - 4} fontSize="8" fill="#f59e0b" fontWeight="700" textAnchor="end">
          WEAKENING
        </text>

        {/* Plotted Points */}
        {(() => {
          const placed: Array<{ x: number; y: number }> = [];
          return visiblePoints.slice(0, 14).map((pt) => {
            const cx = xOf(pt.rsRatio);
            const cy = yOf(pt.rsMomentum);
            const meta = quadMeta(pt.quadrant);
            const shortLbl = pt.label.length > 9 ? `${pt.label.slice(0, 8)}…` : pt.label;
            const collides = placed.some((o) => Math.abs(o.x - cx) < 42 && Math.abs(o.y - cy) < 11);
            if (!collides) placed.push({ x: cx, y: cy });
            return (
              <g
                key={pt.id}
                onClick={() => {
                  if (mode === "SECTORS") onSelectSector?.(pt.id);
                  else onOpenSymbol?.(pt.id, "NSE");
                }}
                className="cursor-pointer"
              >
                <circle cx={cx} cy={cy} r="4.5" fill={meta.color} stroke="#0b0e14" strokeWidth="1.2" />
                {!collides && (
                  <text
                    x={cx + (cx > w - 68 ? -6 : 6)}
                    y={cy + 3}
                    fontSize="7.5"
                    fill="#e5e7eb"
                    textAnchor={cx > w - 68 ? "end" : "start"}
                  >
                    {shortLbl}
                  </text>
                )}
              </g>
            );
          });
        })()}

        <text x={w / 2} y={h - 4} fontSize="7.5" fill="#94a3b8" textAnchor="middle">
          RS-Ratio (Relative Strength vs Nifty) →
        </text>
      </svg>

      {/* Clear Quadrant Table (fixes StockEdge Oct 2026 review complaint!) */}
      <div className="overflow-x-auto">
        <table className="w-full text-[11px] border-collapse">
          <thead>
            <tr className="border-b border-[#1f2937] text-[9px] uppercase tracking-wider text-[#94a3b8]">
              <th scope="col" className="text-left py-1 pr-2 font-medium">
                {mode === "SECTORS" ? "Sector" : "Symbol"}
              </th>
              <th scope="col" className="text-center py-1 px-1.5 font-medium">Quadrant</th>
              <th scope="col" className="text-right py-1 px-1.5 font-medium">RS-Ratio</th>
              <th scope="col" className="text-right py-1 px-1.5 font-medium">RS-Mom</th>
              <th scope="col" className="text-right py-1 pl-1.5 font-medium">% Chg</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1f2937]/60 num">
            {visiblePoints.slice(0, 10).map((pt) => {
              const meta = quadMeta(pt.quadrant);
              return (
                <tr
                  key={pt.id}
                  onClick={() => {
                    if (mode === "SECTORS") onSelectSector?.(pt.id);
                    else onOpenSymbol?.(pt.id, "NSE");
                  }}
                  className="hover:bg-[#161d2a] cursor-pointer"
                >
                  <td className="py-1.5 pr-2 font-sans font-semibold text-[#e5e7eb] truncate max-w-[110px]">
                    {pt.label}
                  </td>
                  <td className="py-1.5 px-1.5 text-center whitespace-nowrap">
                    <span className={`px-1.5 py-0.5 rounded border text-[9px] font-bold ${meta.pill}`}>
                      {meta.label}
                    </span>
                  </td>
                  <td className="py-1.5 px-1.5 text-right text-[#cbd5e1]">{pt.rsRatio.toFixed(1)}</td>
                  <td className="py-1.5 px-1.5 text-right text-[#cbd5e1]">{pt.rsMomentum.toFixed(1)}</td>
                  <td
                    className={`py-1.5 pl-1.5 text-right font-semibold whitespace-nowrap ${
                      pt.pctChange >= 0 ? "text-emerald-300" : "text-rose-300"
                    }`}
                  >
                    {formatPct(pt.pctChange)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
