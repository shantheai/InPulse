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
    <section className="terminal-panel" aria-label="Relative Rotation Graph (RRG)">
      <div className="panel-header flex-wrap">
        <div className="min-w-0">
          <h2 className="section-title flex items-center gap-1.5">
            <Compass className="w-3.5 h-3.5 text-[#94a3b8] shrink-0" aria-hidden="true" />
            Relative Rotation Graph (RRG)
          </h2>
          <p className="text-[10px] text-[#7c8ca3] mt-0.5">
            Rotation vs Nifty 50 benchmark · click any dot or row to drill down
          </p>
        </div>
        <div className="inline-flex rounded-md border border-[#1e2736] bg-[#0b0f16] p-0.5 text-[10px] font-semibold">
          {(["SECTORS", "STOCKS"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              aria-pressed={mode === m}
              className={`px-2.5 py-0.5 rounded cursor-pointer transition-colors ${
                mode === m ? "bg-sky-500/18 text-sky-200" : "text-[#94a3b8] hover:text-[#e6ebf2]"
              }`}
            >
              {m === "SECTORS" ? "Sectors" : "Stocks"}
            </button>
          ))}
        </div>
      </div>

      <div className="p-3.5 space-y-3">
        {/* Quadrant Filter Pills */}
        <div className="flex flex-wrap gap-1.5 text-[10px]">
          {(["ALL", "LEADING", "IMPROVING", "WEAKENING", "LAGGING"] as const).map((q) => {
            const count = q === "ALL" ? points.length : points.filter((p) => p.quadrant === q).length;
            const active = quadFilter === q;
            return (
              <button
                key={q}
                type="button"
                onClick={() => setQuadFilter(q)}
                aria-pressed={active}
                className={`px-2.5 py-0.5 rounded border font-medium cursor-pointer transition-colors ${
                  active
                    ? q === "ALL"
                      ? "chip-active font-semibold"
                      : quadMeta(q).pill
                    : "chip-neutral"
                }`}
              >
                {q === "ALL" ? `All (${count})` : `${quadMeta(q).label} (${count})`}
              </button>
            );
          })}
        </div>

        {/* Side-by-side: 4-Quadrant SVG Scatter (5-col) | Quadrant Table (7-col) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center">
          <div className="lg:col-span-5">
            <svg
              viewBox={`0 0 ${w} ${h}`}
              className="w-full h-auto rounded-lg border border-[#1e2736] bg-[#0b0f16]"
              role="img"
              aria-label="Relative Rotation Graph 4-quadrant chart"
            >
              {/* Quadrant background tints */}
              <rect x={pad} y={pad} width={midX - pad} height={midY - pad} fill="rgba(56,189,248,0.05)" />
              <rect x={midX} y={pad} width={w - pad - midX} height={midY - pad} fill="rgba(16,185,129,0.06)" />
              <rect x={pad} y={midY} width={midX - pad} height={h - pad - midY} fill="rgba(244,63,94,0.05)" />
              <rect x={midX} y={midY} width={w - pad - midX} height={h - pad - midY} fill="rgba(245,158,11,0.05)" />

              {/* Crosshair axes at (100,100) */}
              <line x1={midX} y1={pad} x2={midX} y2={h - pad} stroke="#2c384a" strokeDasharray="3 3" />
              <line x1={pad} y1={midY} x2={w - pad} y2={midY} stroke="#2c384a" strokeDasharray="3 3" />

              {/* Quadrant Labels */}
              <text x={pad + 4} y={pad + 10} fontSize="7.5" fill="#38bdf8" fontWeight="600">
                IMPROVING
              </text>
              <text x={w - pad - 4} y={pad + 10} fontSize="7.5" fill="#10b981" fontWeight="600" textAnchor="end">
                LEADING
              </text>
              <text x={pad + 4} y={h - pad - 4} fontSize="7.5" fill="#f43f5e" fontWeight="600">
                LAGGING
              </text>
              <text x={w - pad - 4} y={h - pad - 4} fontSize="7.5" fill="#f59e0b" fontWeight="600" textAnchor="end">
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
                      <circle cx={cx} cy={cy} r="4.5" fill={meta.color} stroke="#0b0f16" strokeWidth="1.2" />
                      {!collides && (
                        <text
                          x={cx + (cx > w - 68 ? -6 : 6)}
                          y={cy + 3}
                          fontSize="7.5"
                          fill="#e6ebf2"
                          textAnchor={cx > w - 68 ? "end" : "start"}
                        >
                          {shortLbl}
                        </text>
                      )}
                    </g>
                  );
                });
              })()}

              <text x={w / 2} y={h - 4} fontSize="7.5" fill="#7c8ca3" textAnchor="middle">
                RS-Ratio (Relative Strength vs Nifty) →
              </text>
            </svg>
          </div>

          {/* Explicit Quadrant Table */}
          <div className="lg:col-span-7 overflow-x-auto">
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="border-b border-[#1e2736] kpi-label">
                  <th scope="col" className="text-left py-1.5 pr-2 font-medium">
                    {mode === "SECTORS" ? "Sector" : "Symbol"}
                  </th>
                  <th scope="col" className="text-center py-1.5 px-1.5 font-medium">Quadrant</th>
                  <th scope="col" className="text-right py-1.5 px-1.5 font-medium">RS-Ratio</th>
                  <th scope="col" className="text-right py-1.5 px-1.5 font-medium">RS-Mom</th>
                  <th scope="col" className="text-right py-1.5 pl-1.5 font-medium">% Chg</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1e2736]/70 num">
                {visiblePoints.slice(0, 10).map((pt) => {
                  const meta = quadMeta(pt.quadrant);
                  return (
                    <tr
                      key={pt.id}
                      onClick={() => {
                        if (mode === "SECTORS") onSelectSector?.(pt.id);
                        else onOpenSymbol?.(pt.id, "NSE");
                      }}
                      className="hover:bg-[#151b26] cursor-pointer transition-colors"
                    >
                      <td className="py-1.5 pr-2 font-sans font-semibold text-[#e6ebf2] truncate max-w-[140px]">
                        {pt.label}
                      </td>
                      <td className="py-1.5 px-1.5 text-center whitespace-nowrap">
                        <span className="inline-flex items-center gap-1.5 text-[10px] font-medium text-[#cbd5e1]">
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: meta.color }}
                            aria-hidden="true"
                          />
                          {meta.label}
                        </span>
                      </td>
                      <td className="py-1.5 px-1.5 text-right text-[#cbd5e1]">{pt.rsRatio.toFixed(1)}</td>
                      <td className="py-1.5 px-1.5 text-right text-[#cbd5e1]">{pt.rsMomentum.toFixed(1)}</td>
                      <td
                        className={`py-1.5 pl-1.5 text-right font-semibold whitespace-nowrap ${
                          pt.pctChange >= 0 ? "text-emerald-400" : "text-rose-400"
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
        </div>
      </div>
    </section>
  );
}
