import { useMemo, useState } from "react";
import { CheckSquare, ShieldAlert, Square } from "lucide-react";
import { formatINR } from "../lib/format";

interface PreTradeChecklistCardProps {
  capital: number;
  riskPct: number;
  rrRatio: number | null;
}

const CHECK_ITEMS: Array<{ id: string; label: string }> = [
  { id: "mood", label: "Checked Market Mood Index & Nifty direction" },
  { id: "vwap", label: "Price aligned with VWAP & higher-timeframe trend" },
  { id: "rr", label: "Risk/Reward ≥ 1:1.5 after statutory charges" },
  { id: "news", label: "No surprise earnings / corporate event risk" },
  { id: "series", label: "Verified liquid EQ series (not BE/T2T or SME)" },
  { id: "sl", label: "Hard Stop-Loss defined before entering trade" },
];

export function PreTradeChecklistCard({ capital, riskPct, rrRatio }: PreTradeChecklistCardProps) {
  const [checked, setChecked] = useState<Record<string, boolean>>({});
  const [winRate, setWinRate] = useState("48");
  const [dailyLossCapPct, setDailyLossCapPct] = useState("2");

  const toggle = (id: string): void => {
    setChecked((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const doneCount = CHECK_ITEMS.filter((it) => Boolean(checked[it.id])).length;
  const readyPct = Math.round((doneCount / CHECK_ITEMS.length) * 100);

  const metrics = useMemo(() => {
    const cap = Math.max(1000, capital || 100000);
    const rPct = Math.max(0.1, riskPct || 1);
    const maxLossTrade = (cap * rPct) / 100;
    const capLossPct = Math.max(0.5, Number(dailyLossCapPct) || 2);
    const dailyMaxLoss = (cap * capLossPct) / 100;
    const tradesLeft = Math.max(1, Math.floor(dailyMaxLoss / Math.max(1, maxLossTrade)));

    const p = Math.max(0.05, Math.min(0.95, (Number(winRate) || 48) / 100));
    const q = 1 - p;
    const b = rrRatio && rrRatio > 0.2 ? rrRatio : 1.5;
    const kellyFull = ((b * p - q) / b) * 100;
    const halfKelly = Math.max(0, kellyFull / 2);
    return { maxLossTrade, dailyMaxLoss, tradesLeft, kellyFull, halfKelly, b };
  }, [capital, riskPct, rrRatio, winRate, dailyLossCapPct]);

  return (
    <section className="terminal-panel p-4 space-y-3" aria-label="Pre-Trade Checklist and Kelly Guard">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
          <ShieldAlert className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
          Pre-Trade Discipline &amp; Daily Loss Guard
        </h2>
        <span
          className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border num ${
            readyPct === 100
              ? "bg-emerald-500/18 text-emerald-200 border-emerald-400/45"
              : readyPct >= 50
                ? "bg-sky-500/15 text-sky-200 border-sky-400/35"
                : "bg-slate-700/40 text-slate-300 border-slate-500/40"
          }`}
        >
          {doneCount}/{CHECK_ITEMS.length} Ready ({readyPct}%)
        </span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {/* Checklist */}
        <ul className="space-y-1.5">
          {CHECK_ITEMS.map((item) => {
            const on = Boolean(checked[item.id]);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => toggle(item.id)}
                  aria-pressed={on}
                  className={`w-full text-left flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-[11px] transition-colors cursor-pointer ${
                    on
                      ? "bg-emerald-500/10 border-emerald-500/35 text-emerald-100"
                      : "bg-[#0b0e14] border-[#1f2937] text-[#cbd5e1] hover:border-[#2c384b]"
                  }`}
                >
                  {on ? (
                    <CheckSquare className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                  ) : (
                    <Square className="w-3.5 h-3.5 text-[#8494ab] shrink-0" aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                </button>
              </li>
            );
          })}
        </ul>

        {/* Half-Kelly & Daily Max Loss Guard */}
        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-3 space-y-2.5">
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <label className="block">
              <span className="text-[10px] text-[#94a3b8]">Est. Win Rate (%)</span>
              <input
                type="number"
                min="5"
                max="95"
                step="1"
                value={winRate}
                onChange={(e) => setWinRate(e.target.value)}
                className="num mt-1 w-full px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[#e5e7eb]"
              />
            </label>
            <label className="block">
              <span className="text-[10px] text-[#94a3b8]">Daily Loss Cap (%)</span>
              <input
                type="number"
                min="0.5"
                max="15"
                step="0.5"
                value={dailyLossCapPct}
                onChange={(e) => setDailyLossCapPct(e.target.value)}
                className="num mt-1 w-full px-2 py-1 rounded border border-[#2c384b] bg-[#11161f] text-[#e5e7eb]"
              />
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2 num text-[11px]">
            <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">Half-Kelly Sizing</div>
              <div className={`font-bold ${metrics.halfKelly > 0 ? "text-emerald-300" : "text-rose-300"}`}>
                {metrics.halfKelly > 0 ? `${metrics.halfKelly.toFixed(1)}% cap` : "No Edge (Skip)"}
              </div>
              <div className="text-[9px] text-[#94a3b8]">at 1:{metrics.b.toFixed(2)} R:R</div>
            </div>
            <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">Daily Stop-Trading</div>
              <div className="font-bold text-amber-300">{formatINR(metrics.dailyMaxLoss)}</div>
              <div className="text-[9px] text-[#94a3b8]">~{metrics.tradesLeft} full-risk trades</div>
            </div>
          </div>

          <p className="text-[10px] text-[#8494ab] leading-snug">
            Stop trading for the day if realized + open loss reaches {formatINR(metrics.dailyMaxLoss)}. Half-Kelly reduces drawdown variance vs full Kelly.
          </p>
        </div>
      </div>
    </section>
  );
}
