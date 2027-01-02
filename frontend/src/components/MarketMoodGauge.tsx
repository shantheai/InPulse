import { Gauge } from "lucide-react";
import type { MarketMoodResult, MoodZone } from "../lib/competitorTools";

interface MarketMoodGaugeProps {
  mood: MarketMoodResult;
  className?: string;
}

function zoneMeta(zone: MoodZone): { color: string; bg: string; border: string; text: string } {
  switch (zone) {
    case "EXTREME_FEAR":
      return {
        color: "#f43f5e",
        bg: "bg-rose-500/12",
        border: "border-rose-500/35",
        text: "text-rose-300",
      };
    case "FEAR":
      return {
        color: "#fb923c",
        bg: "bg-orange-500/12",
        border: "border-orange-500/35",
        text: "text-orange-300",
      };
    case "GREED":
      return {
        color: "#38bdf8",
        bg: "bg-sky-500/12",
        border: "border-sky-400/35",
        text: "text-sky-300",
      };
    case "EXTREME_GREED":
      return {
        color: "#10b981",
        bg: "bg-emerald-500/12",
        border: "border-emerald-500/35",
        text: "text-emerald-300",
      };
  }
}

export function MarketMoodGauge({ mood, className = "" }: MarketMoodGaugeProps) {
  const meta = zoneMeta(mood.zone);
  // Map 0..100 -> -90deg..+90deg
  const angle = (mood.score / 100) * 180 - 90;

  return (
    <section
      className={`terminal-panel flex flex-col justify-between ${className}`}
      aria-label={`Market Mood Index ${mood.score} out of 100, ${mood.label}`}
    >
      <div className="panel-header flex-wrap">
        <div className="flex items-center gap-1.5 min-w-0">
          <Gauge className="w-3.5 h-3.5 text-[#94a3b8] shrink-0" aria-hidden="true" />
          <h2 className="section-title truncate">
            Market Mood Index
          </h2>
        </div>
        <span
          className={`px-2 py-0.5 rounded text-[10px] font-semibold border whitespace-nowrap ${meta.bg} ${meta.border} ${meta.text}`}
        >
          {mood.label} · {mood.score}/100
        </span>
      </div>

      <div className="p-3.5 grid grid-cols-1 sm:grid-cols-12 gap-3.5 items-center flex-1">
        {/* Semi-circular SVG gauge */}
        <div className="sm:col-span-5 flex flex-col items-center">
          <svg
            viewBox="0 0 220 124"
            className="w-full max-w-[195px] h-auto"
            role="img"
            aria-label={`MMI Gauge at ${mood.score}`}
          >
            {/* Track segments: Extreme Fear | Fear | Greed | Extreme Greed */}
            <path
              d="M 22 106 A 88 88 0 0 1 50 41"
              fill="none"
              stroke="rgba(244,63,94,0.65)"
              strokeWidth="12"
              strokeLinecap="round"
            />
            <path
              d="M 55 37 A 88 88 0 0 1 107 18"
              fill="none"
              stroke="rgba(251,146,60,0.6)"
              strokeWidth="12"
            />
            <path
              d="M 113 18 A 88 88 0 0 1 165 37"
              fill="none"
              stroke="rgba(56,189,248,0.6)"
              strokeWidth="12"
            />
            <path
              d="M 170 41 A 88 88 0 0 1 198 106"
              fill="none"
              stroke="rgba(16,185,129,0.65)"
              strokeWidth="12"
              strokeLinecap="round"
            />
            {/* Needle */}
            <g transform={`translate(110 106) rotate(${angle})`}>
              <line
                x1="0"
                y1="0"
                x2="0"
                y2="-72"
                stroke={meta.color}
                strokeWidth="3"
                strokeLinecap="round"
              />
              <circle cx="0" cy="0" r="5.5" fill="#090c12" stroke={meta.color} strokeWidth="2" />
            </g>
            <text x="18" y="121" fontSize="9" fill="#94a3b8" textAnchor="start">
              Fear
            </text>
            <text x="110" y="121" fontSize="9" fill="#7c8ca3" textAnchor="middle">
              50
            </text>
            <text x="202" y="121" fontSize="9" fill="#94a3b8" textAnchor="end">
              Greed
            </text>
          </svg>
          <div className={`num text-2xl font-bold leading-none mt-1 ${meta.text}`}>
            {mood.score}
          </div>
          <p className="text-[10px] text-[#94a3b8] text-center mt-1 leading-snug max-w-[220px]">
            {mood.actionHint}
          </p>
        </div>

        {/* Factor breakdown */}
        <div className="sm:col-span-7 grid grid-cols-1 gap-1.5">
          {mood.factors.map((f) => {
            const barColor =
              f.score >= 70
                ? "bg-emerald-400"
                : f.score >= 50
                  ? "bg-sky-400"
                  : f.score >= 30
                    ? "bg-orange-400"
                    : "bg-rose-400";
            return (
              <div
                key={f.name}
                className="rounded-md bg-[#0b0f16] border border-[#1e2736] px-2.5 py-1.5 space-y-1 min-w-0"
              >
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-[#cbd5e1] font-medium truncate">{f.name}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="num text-[10px] text-[#7c8ca3] truncate max-w-[110px] hidden sm:inline">
                      {f.reading}
                    </span>
                    <span className="num font-semibold text-[#e6ebf2] w-6 text-right">{f.score}</span>
                  </div>
                </div>
                <div className="h-1 rounded-full bg-[#1e2736] overflow-hidden">
                  <div
                    className={`h-full rounded-full ${barColor} transition-[width] duration-300`}
                    style={{ width: `${Math.max(3, f.score)}%` }}
                  />
                </div>
                <div className="num text-[10px] text-[#7c8ca3] truncate sm:hidden">{f.reading}</div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="px-3.5 py-2 border-t border-[#1e2736] text-[10px] text-[#7c8ca3]">
        Composite of A/D breadth, index momentum, volatility, 52W strength &amp; flows · computed on-device.
      </div>
    </section>
  );
}
