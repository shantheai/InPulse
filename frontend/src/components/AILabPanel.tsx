import { useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BrainCircuit,
  Building2,
  CheckCircle2,
  Download,
  FlaskConical,
  History,
  Newspaper,
  Play,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { CandleBar, Exchange, IndicatorSeries, OverlaySeries } from "../types/contracts";
import { runAIPredictionEngine } from "../lib/aiEngine";
import { runBacktest, type BacktestStrategyId } from "../lib/backtestEngine";
import { getFundamentalForSymbol } from "../lib/fundamentalsEngine";
import {
  buildPredictionJournalCsvUrl,
  clearPredictionJournal,
  getSavedPredictions,
  logAIPrediction,
  summarizeTracker,
  type SavedPredictionRecord,
} from "../lib/predictionTracker";
import { resolveApiUrl, shouldUseLocalEngine } from "../lib/serverConfig";
import { formatCrores, formatPrice, formatSignedINR } from "../lib/format";
import { HuggingFaceAIPanel } from "./HuggingFaceAIPanel";

export interface AILabPanelProps {
  symbol: string;
  exchange: Exchange;
  timeframe: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  ltp: number;
  capital?: number;
  riskPct?: number;
}

type LabTab = "predict" | "hf" | "fundamentals" | "backtest" | "journal";

function EquityCurveSvg({ curve }: { curve: number[] }) {
  if (curve.length < 2) return null;
  const min = Math.min(...curve);
  const max = Math.max(...curve);
  const span = Math.max(1, max - min);
  const w = 320;
  const h = 76;
  const pts = curve
    .map((v, i) => {
      const x = (i / (curve.length - 1)) * w;
      const y = h - 6 - ((v - min) / span) * (h - 12);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const isUp = curve[curve.length - 1]! >= curve[0]!;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-20 rounded-md bg-[#0b0e14] border border-[#1f2937]">
      <polyline
        fill="none"
        stroke={isUp ? "#10b981" : "#f43f5e"}
        strokeWidth="2"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
}

export function AILabPanel({
  symbol,
  exchange,
  timeframe,
  bars,
  overlays,
  indicators,
  ltp,
  capital,
  riskPct,
}: AILabPanelProps) {
  const [tab, setTab] = useState<LabTab>("predict");
  const [strategy, setStrategy] = useState<BacktestStrategyId>("AI_ENSEMBLE");
  const [rrTarget, setRrTarget] = useState<number>(1.6);
  const [savedLog, setSavedLog] = useState<SavedPredictionRecord[]>(() => getSavedPredictions());
  const [loggedNote, setLoggedNote] = useState<string | null>(null);
  const [backendMl, setBackendMl] = useState<{
    model_version: string;
    action: "BUY" | "SELL" | "WAIT";
    p_bull: number;
    p_bear: number;
    p_side: number;
    purged_cv: {
      total_purged_samples?: number;
      embargo_bars?: number;
      ensemble_accuracy_pct?: number;
      ensemble_brier?: number;
      n_splits?: number;
    };
  } | null>(null);

  useEffect(() => {
    if (shouldUseLocalEngine()) {
      setBackendMl(null);
      return;
    }
    const ctrl = new AbortController();
    fetch(resolveApiUrl(`/api/ai/predict/${encodeURIComponent(symbol)}?exchange=${exchange}&tf=${timeframe}`), {
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (json && typeof json.model_version === "string") {
          setBackendMl(json);
        }
      })
      .catch(() => {
        setBackendMl(null);
      });
    return () => ctrl.abort();
  }, [symbol, exchange, timeframe]);

  const baseTfMinutes = timeframe === "1m" ? 1 : timeframe === "15m" ? 15 : timeframe === "30m" ? 30 : 5;

  const fundamentals = useMemo(
    () => getFundamentalForSymbol(symbol, [], ltp),
    [symbol, ltp],
  );

  const aiReport = useMemo(
    () =>
      runAIPredictionEngine({
        symbol,
        bars,
        overlays,
        indicators,
        baseTfMinutes,
        ltp,
        newsSentimentScore: fundamentals?.newsSentimentScore ?? null,
        newsHeadlineCount: fundamentals?.newsItems.length ?? 0,
      }),
    [symbol, bars, overlays, indicators, baseTfMinutes, ltp, fundamentals],
  );

  const backtest = useMemo(
    () =>
      runBacktest({
        symbol,
        exchange,
        bars,
        overlays,
        indicators,
        strategy,
        capital,
        riskPct,
        rrTarget,
      }),
    [symbol, exchange, bars, overlays, indicators, strategy, capital, riskPct, rrTarget],
  );

  const trackerStats = useMemo(() => summarizeTracker(savedLog), [savedLog]);

  if (!aiReport && !backtest && !fundamentals) return null;

  const handleSavePrediction = (hz: "5m" | "15m" | "30m" | "1h"): void => {
    if (!aiReport) return;
    logAIPrediction(aiReport, exchange, hz);
    const next = getSavedPredictions();
    setSavedLog(next);
    setLoggedNote(`Saved ${symbol} ${hz} forecast to Self-Learning Journal.`);
    window.setTimeout(() => setLoggedNote(null), 3500);
  };

  return (
    <section className="terminal-panel p-3.5 space-y-3" aria-label={`AI Prediction & Backtest Lab for ${symbol}`}>
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[#e5e7eb] flex items-center gap-1.5">
            <BrainCircuit className="w-3.5 h-3.5 text-purple-400" aria-hidden="true" />
            AI Engine v2 &amp; Backtest Lab · {symbol}
          </h2>
          <p className="text-[11px] text-[#94a3b8]">
            5-Model Brier-Stacked Ensemble (18 features) · Temp-calibrated · Value AI fundamentals
          </p>
        </div>
        <span className="px-2 py-0.5 rounded-full bg-purple-500/15 border border-purple-400/35 text-purple-200 text-[10px] font-semibold">
          ₹0 Free · 5-Model ML
        </span>
      </div>

      {/* Tabs */}
      <div className="flex overflow-x-auto no-scrollbar gap-1 border-b border-[#1f2937] pb-2" role="tablist">
        {(
          [
            { id: "predict", label: "AI Forecast", icon: BrainCircuit },
            { id: "hf", label: "HF AI", icon: Sparkles },
            { id: "fundamentals", label: "Fundamentals", icon: Sparkles },
            { id: "backtest", label: "Backtest Lab", icon: FlaskConical },
            { id: "journal", label: `Accuracy (${trackerStats.total})`, icon: History },
          ] as const
        ).map((t) => {
          const Icon = t.icon;
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(t.id)}
              className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11px] font-medium border cursor-pointer ${
                active
                  ? "bg-purple-500/20 border-purple-400/45 text-purple-200"
                  : "bg-[#0b0e14] border-[#1f2937] text-[#94a3b8] hover:text-[#e5e7eb]"
              }`}
            >
              <Icon className="w-3 h-3" aria-hidden="true" />
              {t.label}
            </button>
          );
        })}
      </div>

      {loggedNote && (
        <div className="rounded-md bg-emerald-500/12 border border-emerald-400/35 px-2.5 py-1.5 text-[11px] text-emerald-200 flex items-center gap-1.5">
          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
          {loggedNote}
        </div>
      )}

      {/* TAB: HUGGING FACE AI (ProsusAI/finbert + Inference Providers LLM) */}
      {tab === "hf" && (
        <HuggingFaceAIPanel
          symbol={symbol}
          ltp={ltp}
          aiReport={aiReport}
          fundamentals={fundamentals}
        />
      )}

      {/* TAB 1: 5-MODEL STACKED AI FORECAST */}
      {tab === "predict" && aiReport && (
        <div className="space-y-3">
          {backendMl && (
            <div className="rounded-lg bg-sky-500/10 border border-sky-400/35 px-2.5 py-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] num">
              <div className="flex items-center gap-1.5 font-sans">
                <span className="font-bold text-sky-300">Backend ML ({backendMl.model_version})</span>
                <span
                  className={`px-1.5 py-0.5 rounded font-bold text-[9px] ${
                    backendMl.action === "BUY"
                      ? "bg-emerald-500/20 text-emerald-300"
                      : backendMl.action === "SELL"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-slate-700/50 text-slate-200"
                  }`}
                >
                  {backendMl.action}
                </span>
                <span className="num text-[#cbd5e1]">
                  {backendMl.p_bull}/{backendMl.p_side}/{backendMl.p_bear}%
                </span>
              </div>
              <span className="text-[#94a3b8]">
                Purged CV Acc {backendMl.purged_cv.ensemble_accuracy_pct ?? "—"}% · Brier{" "}
                {backendMl.purged_cv.ensemble_brier ?? "—"} · Purged{" "}
                {backendMl.purged_cv.total_purged_samples ?? 0}
              </span>
            </div>
          )}
          {/* 3-Class Probability Hero (sums to 100%) */}
          <div className="rounded-xl bg-[#0b0e14] border border-[#1f2937] p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span
                  className={`px-2.5 py-1 rounded-full border text-xs font-extrabold tracking-wide ${
                    aiReport.action === "BUY"
                      ? "bg-emerald-500/20 border-emerald-400/50 text-emerald-200"
                      : aiReport.action === "SELL"
                        ? "bg-rose-500/20 border-rose-400/50 text-rose-200"
                        : "bg-amber-500/18 border-amber-400/45 text-amber-200"
                  }`}
                >
                  {aiReport.action}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-[#161d2a] border border-[#2c384b] text-[10px] font-semibold text-sky-300">
                  {aiReport.consensusLabel}
                </span>
                <span className="px-2 py-0.5 rounded-full bg-[#161d2a] border border-[#2c384b] text-[10px] font-semibold text-slate-300">
                  {aiReport.regime.replace(/_/g, " ")}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleSavePrediction("15m")}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-purple-400/40 bg-purple-500/15 hover:bg-purple-500/25 text-[11px] font-semibold text-purple-200 cursor-pointer"
              >
                <Play className="w-3 h-3" aria-hidden="true" />
                Log 15m Call
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <span className="num text-[#94a3b8]">
                Exp. Move:{" "}
                <strong className={aiReport.expectedMovePct >= 0 ? "text-emerald-300" : "text-rose-300"}>
                  {aiReport.expectedMovePct > 0 ? "+" : ""}
                  {aiReport.expectedMovePct.toFixed(2)}%
                </strong>
              </span>
              <span className="num text-[10px] text-[#94a3b8]">
                Temp T={aiReport.validation.calibrationTemp.toFixed(2)} · Skill:{" "}
                <strong className={aiReport.validation.brierSkillPct >= 0 ? "text-emerald-300" : "text-amber-300"}>
                  {aiReport.validation.brierSkillPct >= 0 ? "+" : ""}
                  {aiReport.validation.brierSkillPct}%
                </strong>{" "}
                vs random
              </span>
            </div>

            {/* Stacked 3-class bar */}
            <div className="h-3 rounded-full overflow-hidden flex bg-[#1f2937]">
              <div className="bg-emerald-500 h-full" style={{ width: `${aiReport.pBull}%` }} />
              <div className="bg-slate-500 h-full" style={{ width: `${aiReport.pSide}%` }} />
              <div className="bg-rose-500 h-full" style={{ width: `${aiReport.pBear}%` }} />
            </div>
            <div className="grid grid-cols-3 gap-2 text-center num">
              <div>
                <div className="text-base font-bold text-emerald-400">{aiReport.pBull}%</div>
                <div className="text-[10px] font-sans text-[#94a3b8]">Bullish</div>
              </div>
              <div>
                <div className="text-base font-bold text-slate-300">{aiReport.pSide}%</div>
                <div className="text-[10px] font-sans text-[#94a3b8]">Sideways</div>
              </div>
              <div>
                <div className="text-base font-bold text-rose-400">{aiReport.pBear}%</div>
                <div className="text-[10px] font-sans text-[#94a3b8]">Bearish</div>
              </div>
            </div>

            <div className="text-[10px] text-[#94a3b8] bg-[#11161f] border border-[#1f2937] rounded-md px-2 py-1">
              <strong className="text-[#cbd5e1]">Regime:</strong> {aiReport.regimeNote}
            </div>

            {aiReport.newsAdjustmentNote && (
              <div className="text-[10px] text-sky-200 bg-sky-500/10 border border-sky-400/30 rounded-md px-2 py-1 flex items-center gap-1.5">
                <Newspaper className="w-3 h-3 shrink-0" aria-hidden="true" />
                {aiReport.newsAdjustmentNote}
              </div>
            )}

            {aiReport.waitReason && (
              <div className="text-[10px] text-amber-200/90 bg-amber-500/10 border border-amber-400/30 rounded-md px-2 py-1.5">
                <strong>WAIT Gate:</strong> {aiReport.waitReason}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 num text-[11px]">
              <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
                <div className="text-[9px] font-sans text-[#94a3b8]">ENTRY ZONE</div>
                <div className="font-bold text-sky-300">
                  {formatPrice(aiReport.entryLow)}–{formatPrice(aiReport.entryHigh)}
                </div>
              </div>
              <div className="rounded bg-[#11161f] border border-emerald-500/25 p-2">
                <div className="text-[9px] font-sans text-emerald-300">TP1 / TP2 / TP3</div>
                <div className="font-bold text-emerald-300 text-[10px]">
                  ₹{formatPrice(aiReport.target1)} / ₹{formatPrice(aiReport.target2)} / ₹{formatPrice(aiReport.target3)}
                </div>
              </div>
              <div className="rounded bg-[#11161f] border border-rose-500/25 p-2">
                <div className="text-[9px] font-sans text-rose-300">STOP-LOSS</div>
                <div className="font-bold text-rose-300">₹{formatPrice(aiReport.stopLoss)}</div>
              </div>
              <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
                <div className="text-[9px] font-sans text-[#94a3b8]">RISK : REWARD</div>
                <div className="font-bold text-[#e5e7eb]">1 : {aiReport.rrRatio.toFixed(1)}</div>
              </div>
            </div>
          </div>

          {/* 5-Model Brier-Stacked Comparison Table */}
          <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2 space-y-1.5 overflow-x-auto">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-semibold text-[#e5e7eb]">5-Model Brier-Optimal Stack</span>
              <span className="num text-[9.5px] text-[#94a3b8] shrink-0">
                OOS N={aiReport.validation.testCount} · Purged {aiReport.validation.purgedCount} · Emb {aiReport.validation.embargoBars}
              </span>
            </div>
            <table className="w-full text-[9.5px] border-collapse num">
              <thead>
                <tr className="border-b border-[#1f2937] text-[#94a3b8] font-sans uppercase">
                  <th className="text-left py-1 pr-1">Model</th>
                  <th className="text-center py-1 px-0.5">Vote</th>
                  <th className="text-right py-1 px-0.5">B/S/Br</th>
                  <th className="text-right py-1 px-0.5">Acc</th>
                  <th className="text-right py-1 px-0.5">Brier</th>
                  <th className="text-right py-1 pl-0.5">Wt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/50">
                {aiReport.models.map((m) => {
                  const isEns = m.model === "Stacked Ensemble";
                  const shortName =
                    m.model === "Logistic Reg (L2)"
                      ? "LogReg L2"
                      : m.model === "Boosted Stumps (GB)"
                        ? "Boosted GB"
                        : m.model === "Gaussian Naive Bayes"
                          ? "Gauss NB"
                          : m.model === "k-NN Pattern Match"
                            ? "k-NN Match"
                            : m.model === "Stacked Ensemble"
                              ? "Ensemble"
                              : m.model;
                  return (
                    <tr key={m.model} className={isEns ? "bg-purple-500/10 font-bold" : ""}>
                      <td className="py-1 pr-1 font-sans text-[#e5e7eb] whitespace-nowrap">{shortName}</td>
                      <td className="py-1 px-0.5 text-center font-sans">
                        <span
                          className={`px-1 rounded text-[8.5px] font-bold ${
                            m.vote === "BUY"
                              ? "bg-emerald-500/18 text-emerald-300"
                              : m.vote === "SELL"
                                ? "bg-rose-500/18 text-rose-300"
                                : "bg-slate-700/50 text-slate-300"
                          }`}
                        >
                          {m.vote ?? "—"}
                        </span>
                      </td>
                      <td className="text-right py-1 px-0.5 text-[#cbd5e1] whitespace-nowrap">
                        <span className="text-emerald-300">{m.pBull}</span>/
                        <span className="text-slate-400">{m.pSide}</span>/
                        <span className="text-rose-300">{m.pBear}</span>
                      </td>
                      <td className="text-right py-1 px-0.5 text-sky-300 whitespace-nowrap">
                        {m.accuracyPct !== undefined ? `${m.accuracyPct.toFixed(0)}%` : "—"}
                      </td>
                      <td className="text-right py-1 px-0.5 text-[#cbd5e1] whitespace-nowrap">
                        {m.brierScore !== undefined ? m.brierScore.toFixed(3) : "—"}
                      </td>
                      <td className="text-right py-1 pl-0.5 text-purple-300 whitespace-nowrap">
                        {m.weightPct !== undefined ? `${m.weightPct}%` : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Multi-Horizon Table (5m, 15m, 30m, 1h) */}
          <div className="overflow-x-auto">
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr className="border-b border-[#1f2937] text-[10px] uppercase tracking-wider text-[#94a3b8]">
                  <th className="text-left py-1.5 pr-2 font-medium">Horizon</th>
                  <th className="text-left py-1.5 px-1 font-medium">Call</th>
                  <th className="text-right py-1.5 px-1 font-medium">Bull/Side/Bear</th>
                  <th className="text-right py-1.5 px-1 font-medium">Target</th>
                  <th className="text-right py-1.5 pl-1 font-medium">SL</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1f2937]/60 num">
                {aiReport.horizons.map((hz) => (
                  <tr key={hz.horizonLabel}>
                    <td className="py-1.5 pr-2 font-bold text-[#e5e7eb]">{hz.horizonLabel}</td>
                    <td className="py-1.5 px-1 font-sans">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9px] font-bold ${
                          hz.action === "BUY"
                            ? "bg-emerald-500/18 text-emerald-300"
                            : hz.action === "SELL"
                              ? "bg-rose-500/18 text-rose-300"
                              : "bg-slate-700/50 text-slate-200"
                        }`}
                      >
                        {hz.action}
                      </span>
                    </td>
                    <td className="text-right py-1.5 px-1 text-[#cbd5e1]">
                      <span className="text-emerald-300">{hz.pBull}</span>/
                      <span className="text-slate-400">{hz.pSide}</span>/
                      <span className="text-rose-300">{hz.pBear}</span>
                    </td>
                    <td className="text-right py-1.5 px-1 text-emerald-300">₹{formatPrice(hz.targetPrice)}</td>
                    <td className="text-right py-1.5 pl-1 text-rose-300">₹{formatPrice(hz.stopPrice)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Top 6 Driving Features */}
          <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5 space-y-1.5">
            <div className="text-[11px] font-semibold text-[#e5e7eb]">Top Model Driving Features</div>
            <div className="space-y-1">
              {aiReport.topFeatures.map((f) => {
                const maxW = Math.max(1, ...aiReport.topFeatures.map((x) => Math.abs(x.weight)));
                const widthPct = Math.min(100, (Math.abs(f.weight) / maxW) * 100);
                const bull = f.weight >= 0;
                return (
                  <div key={f.feature} className="grid grid-cols-12 items-center gap-2 text-[10px] num">
                    <span className="col-span-4 font-sans text-[#cbd5e1] truncate">{f.feature}</span>
                    <div className="col-span-5 h-1.5 rounded-full bg-[#1f2937] overflow-hidden">
                      <div
                        className={`h-full rounded-full ${bull ? "bg-emerald-400" : "bg-rose-400"}`}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                    <span className={`col-span-3 text-right ${bull ? "text-emerald-300" : "text-rose-300"}`}>
                      {bull ? "+" : ""}
                      {f.weight.toFixed(1)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <p className="text-[10px] text-[#8494ab] leading-snug">
            5 models trained live on loaded bars (standardized 18 causal features, triple-barrier SL-first check, 70/30 chronological split, Brier-optimal auto-weights + temperature scaling). Experimental research output — not guaranteed returns.
          </p>
        </div>
      )}

      {/* TAB 2: FUNDAMENTALS & VALUE AI */}
      {tab === "fundamentals" && (
        <div className="space-y-3">
          {!fundamentals ? (
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-4 text-center text-[11px] text-[#94a3b8]">
              Open <strong>Scan → Value AI</strong> to fetch live fundamentals on demand for {symbol}.
            </div>
          ) : (
            <div className="space-y-2.5">
              <div className="rounded-xl bg-[#0b0e14] border border-[#1f2937] p-3 flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500/18 border border-emerald-400/45 text-emerald-200 text-[10px] font-bold">
                      {fundamentals.verdictLabel}
                    </span>
                    {fundamentals.marketCapCr !== null && (
                      <span className="num text-[10px] text-[#94a3b8]">
                        MCap {formatCrores(fundamentals.marketCapCr)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-[#cbd5e1] mt-1 flex items-center gap-1 truncate">
                    <Building2 className="w-3 h-3 text-sky-400 shrink-0" aria-hidden="true" />
                    <span className="truncate">{fundamentals.workingCategory}</span>
                  </div>
                </div>
                <div className="text-right shrink-0 num">
                  <div className="text-[9px] font-sans text-[#94a3b8] uppercase">Value AI</div>
                  <div className="text-xl font-black text-emerald-300 leading-none">
                    {fundamentals.valueScore}
                    <span className="text-[10px] text-[#64748b]">/100</span>
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 num text-[11px]">
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-2">
                  <div className="text-[9px] font-sans text-[#94a3b8]">BOOK VALUE / P/B</div>
                  <div className="font-bold text-sky-300">
                    {fundamentals.bookValue !== null ? `₹${fundamentals.bookValue.toFixed(0)}` : "—"} ·{" "}
                    {fundamentals.pb !== null ? `${fundamentals.pb.toFixed(2)}x` : "—"}
                  </div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-2">
                  <div className="text-[9px] font-sans text-[#94a3b8]">FAIR VALUE (MOS)</div>
                  <div className="font-bold text-emerald-300">
                    {fundamentals.fairValue !== null ? `₹${formatPrice(fundamentals.fairValue)}` : "—"}
                    {fundamentals.marginOfSafetyPct !== null && (
                      <span className="text-[10px] ml-1">
                        ({fundamentals.marginOfSafetyPct > 0 ? "+" : ""}
                        {fundamentals.marginOfSafetyPct}%)
                      </span>
                    )}
                  </div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-2">
                  <div className="text-[9px] font-sans text-[#94a3b8]">P/E → FWD P/E</div>
                  <div className="font-bold text-[#e5e7eb]">
                    {fundamentals.trailingPe !== null ? fundamentals.trailingPe.toFixed(1) : "—"} →{" "}
                    {fundamentals.forwardPe !== null ? fundamentals.forwardPe.toFixed(1) : "—"}
                  </div>
                </div>
                <div className="rounded bg-[#0b0e14] border border-[#1f2937] p-2">
                  <div className="text-[9px] font-sans text-[#94a3b8]">ROE / TARGET</div>
                  <div className="font-bold text-[#e5e7eb]">
                    {fundamentals.roePct !== null ? `${fundamentals.roePct.toFixed(1)}%` : "—"} /{" "}
                    <span className="text-sky-300">
                      {fundamentals.targetMeanPrice !== null ? `₹${fundamentals.targetMeanPrice.toFixed(0)}` : "—"}
                    </span>
                  </div>
                </div>
              </div>

              {fundamentals.summary && (
                <p className="text-[11px] text-[#94a3b8] leading-relaxed bg-[#0b0e14] border border-[#1f2937] rounded-md p-2.5">
                  {fundamentals.summary}
                </p>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px]">
                {fundamentals.strengths.length > 0 && (
                  <div className="rounded-md bg-emerald-500/8 border border-emerald-500/25 p-2 space-y-1">
                    <div className="font-bold text-emerald-300 flex items-center gap-1">
                      <ShieldCheck className="w-3 h-3" aria-hidden="true" /> Strengths
                    </div>
                    {fundamentals.strengths.map((s) => (
                      <div key={s} className="text-[#cbd5e1]">• {s}</div>
                    ))}
                  </div>
                )}
                {fundamentals.risks.length > 0 && (
                  <div className="rounded-md bg-amber-500/8 border border-amber-500/25 p-2 space-y-1">
                    <div className="font-bold text-amber-300 flex items-center gap-1">
                      <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Risks
                    </div>
                    {fundamentals.risks.map((r) => (
                      <div key={r} className="text-[#cbd5e1]">• {r}</div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: BACKTESTING LABORATORY */}
      {tab === "backtest" && backtest && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as BacktestStrategyId)}
              aria-label="Backtest strategy"
              className="flex-1 min-w-[180px] px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
            >
              <option value="AI_ENSEMBLE">Confluence Score + VWAP</option>
              <option value="VWAP_EMA">VWAP + EMA 9/21 Trend</option>
              <option value="ORB_BREAKOUT">Opening Range (ORB) Momentum</option>
              <option value="SUPERTREND_RSI">Supertrend (10,3) + RSI</option>
            </select>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-[#94a3b8]">
              R:R
              <select
                value={rrTarget}
                onChange={(e) => setRrTarget(Number(e.target.value))}
                className="num px-2 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb]"
              >
                <option value={1.3}>1.3R</option>
                <option value={1.6}>1.6R</option>
                <option value={2.0}>2.0R</option>
                <option value={2.5}>2.5R</option>
              </select>
            </label>
          </div>

          <EquityCurveSvg curve={backtest.equityCurve} />

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 num text-[11px]">
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">NET P&amp;L (AFTER FEES)</div>
              <div className={`text-sm font-bold ${backtest.totalNetPnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                {formatSignedINR(backtest.totalNetPnl)}
              </div>
              <div className="text-[10px] text-[#8494ab]">{backtest.returnPct > 0 ? "+" : ""}{backtest.returnPct}%</div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">WIN RATE</div>
              <div className="text-sm font-bold text-sky-300">{backtest.winRatePct}%</div>
              <div className="text-[10px] text-[#8494ab]">{backtest.wins}W / {backtest.losses}L ({backtest.totalTrades})</div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">PROFIT FACTOR</div>
              <div className="text-sm font-bold text-[#e5e7eb]">{backtest.profitFactor !== null ? backtest.profitFactor.toFixed(2) : "—"}</div>
              <div className="text-[10px] text-[#8494ab]">Exp: {formatSignedINR(backtest.expectancyInr)}</div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">MAX DRAWDOWN</div>
              <div className="text-sm font-bold text-rose-300">-{backtest.maxDrawdownPct.toFixed(2)}%</div>
              <div className="text-[10px] text-[#8494ab]">Fees: ₹{backtest.totalCharges.toFixed(0)}</div>
            </div>
          </div>

          {backtest.trades.length > 0 && (
            <div className="overflow-x-auto max-h-48">
              <table className="w-full text-[10px] border-collapse num">
                <thead>
                  <tr className="border-b border-[#1f2937] text-[#94a3b8] uppercase">
                    <th className="text-left py-1 pr-2">#</th>
                    <th className="text-left py-1 px-1">Side</th>
                    <th className="text-right py-1 px-1">Entry→Exit</th>
                    <th className="text-right py-1 px-1">Out</th>
                    <th className="text-right py-1 pl-1">Net ₹</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1f2937]/50">
                  {backtest.trades.slice(0, 10).map((t) => (
                    <tr key={t.id}>
                      <td className="py-1 pr-2 text-[#94a3b8]">{t.id}</td>
                      <td className={`py-1 px-1 font-sans font-bold ${t.side === "LONG" ? "text-emerald-300" : "text-rose-300"}`}>
                        {t.side}
                      </td>
                      <td className="text-right py-1 px-1 text-[#cbd5e1]">
                        {formatPrice(t.entryPrice)}→{formatPrice(t.exitPrice)}
                      </td>
                      <td className="text-right py-1 px-1 text-[#94a3b8]">{t.outcome}</td>
                      <td className={`text-right py-1 pl-1 font-bold ${t.netPnl >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                        {formatSignedINR(t.netPnl)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: SELF-LEARNING ACCURACY JOURNAL */}
      {tab === "journal" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 num text-[11px]">
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">LOGGED / PENDING</div>
              <div className="text-sm font-bold text-[#e5e7eb]">{trackerStats.total} / {trackerStats.pending}</div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">LIVE ACCURACY</div>
              <div className="text-sm font-bold text-sky-300">
                {trackerStats.directionalAccuracyPct !== null ? `${trackerStats.directionalAccuracyPct}%` : "—"}
              </div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">BUY / SELL PREC.</div>
              <div className="text-sm font-bold text-emerald-300">
                {trackerStats.buyPrecisionPct !== null ? `${trackerStats.buyPrecisionPct}%` : "—"} /{" "}
                <span className="text-rose-300">{trackerStats.sellPrecisionPct !== null ? `${trackerStats.sellPrecisionPct}%` : "—"}</span>
              </div>
            </div>
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2">
              <div className="text-[9px] font-sans text-[#94a3b8]">BRIER SCORE</div>
              <div className="text-sm font-bold text-[#e5e7eb]">
                {trackerStats.avgBrierScore !== null ? trackerStats.avgBrierScore : "—"}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <a
              href={buildPredictionJournalCsvUrl(savedLog)}
              download="inpulse-ai-predictions.csv"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#2c384b] bg-[#0b0e14] text-[11px] text-sky-300 hover:border-sky-400/45"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              Export CSV
            </a>
            {savedLog.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  clearPredictionJournal();
                  setSavedLog([]);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-rose-500/35 bg-rose-500/10 text-[11px] text-rose-200 cursor-pointer"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                Clear Log
              </button>
            )}
          </div>

          {savedLog.length === 0 ? (
            <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-4 text-center text-[11px] text-[#94a3b8]">
              <Activity className="w-4 h-4 mx-auto mb-1 text-purple-400" aria-hidden="true" />
              No predictions logged yet. Tap <strong>Log 15m Call</strong> in the AI Forecast tab to track real live accuracy over time.
            </div>
          ) : (
            <div className="space-y-1.5 max-h-56 overflow-y-auto">
              {savedLog.slice(0, 20).map((r) => (
                <div
                  key={r.id}
                  className="rounded-md bg-[#0b0e14] border border-[#1f2937] px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px] num"
                >
                  <div>
                    <span className="font-bold text-[#e5e7eb]">{r.symbol}</span>
                    <span className="text-[#94a3b8] ml-1.5">{r.horizonLabel}</span>
                    <span
                      className={`ml-1.5 px-1 rounded text-[9px] font-sans font-bold ${
                        r.action === "BUY"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : r.action === "SELL"
                            ? "bg-rose-500/15 text-rose-300"
                            : "bg-slate-700/50 text-slate-300"
                      }`}
                    >
                      {r.action}
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="text-[#cbd5e1]">{r.outcome.replace(/_/g, " ")}</span>
                    {r.pnlPct !== null && (
                      <span className={`ml-1.5 font-bold ${r.pnlPct >= 0 ? "text-emerald-300" : "text-rose-300"}`}>
                        {r.pnlPct > 0 ? "+" : ""}{r.pnlPct}%
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
