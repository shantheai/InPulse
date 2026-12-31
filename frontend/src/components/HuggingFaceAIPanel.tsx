import { useState } from "react";
import {
  AlertTriangle,
  Cpu,
  ExternalLink,
  KeyRound,
  Loader2,
  Newspaper,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { AIPredictionReport } from "../lib/aiEngine";
import type { AnalyzedFundamentalStock } from "../lib/fundamentalsEngine";
import {
  getStoredHfLlmModel,
  getStoredHfToken,
  HF_CURATED_LLM_MODELS,
  HF_TOKEN_SETUP_URL,
  runHfStockAnalysis,
  setStoredHfLlmModel,
  setStoredHfToken,
  type FinBertResult,
  type HfStockAnalysisResult,
} from "../lib/huggingFaceAI";
import {
  buildOfflineResearchThesis,
  LOCAL_HF_MODEL_ID,
  LOCAL_HF_MODEL_LABEL,
  runLocalFinRobertaSentiment,
} from "../lib/localFinbert";
import { fetchHighValueNews } from "../lib/newsService";

export interface HuggingFaceAIPanelProps {
  symbol: string;
  ltp: number;
  aiReport: AIPredictionReport | null;
  fundamentals: AnalyzedFundamentalStock | null;
}

export function HuggingFaceAIPanel({
  symbol,
  ltp,
  aiReport,
  fundamentals,
}: HuggingFaceAIPanelProps) {
  const [tokenInput, setTokenInput] = useState("");
  const [hasToken, setHasToken] = useState<boolean>(() => getStoredHfToken().length > 0);
  const [selectedModel, setSelectedModel] = useState<string>(() => getStoredHfLlmModel());
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [finbertRes, setFinbertRes] = useState<FinBertResult | null>(null);
  const [llmRes, setLlmRes] = useState<HfStockAnalysisResult | null>(null);

  const handleSaveToken = (): void => {
    const clean = tokenInput.trim();
    if (!clean) return;
    setStoredHfToken(clean);
    setHasToken(true);
    setTokenInput("");
    setErrorMsg(null);
  };

  const handleClearToken = (): void => {
    setStoredHfToken("");
    setHasToken(false);
  };

  const handleRunEmbeddedAI = async (): Promise<void> => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg("Fetching latest corporate headlines...");
    try {
      let headlines: string[] = [];
      try {
        const newsRes = await fetchHighValueNews([], false);
        const matched = newsRes.items
          .filter((it) => it.matchedSymbols.includes(symbol.toUpperCase()))
          .map((it) => it.title);
        headlines =
          matched.length > 0
            ? matched.slice(0, 6)
            : newsRes.items.slice(0, 4).map((it) => it.title);
      } catch {
        // Honest fallback when offline — still runs real ONNX model on stock status prompt
        headlines = [];
      }

      if (headlines.length === 0 && fundamentals) {
        const summaryHint =
          `${fundamentals.companyName} trades at P/B ${fundamentals.pb?.toFixed(2) ?? "N/A"}x, ` +
          `P/E ${fundamentals.trailingPe?.toFixed(1) ?? "N/A"}, ROE ${fundamentals.roePct?.toFixed(1) ?? "N/A"}%.`;
        headlines = [summaryHint];
      }

      // 1. REAL embedded Hugging Face FinRoBERTa INT8 ONNX transformer inference (NO API key!)
      const sentOut = await runLocalFinRobertaSentiment(headlines, (msg) => {
        setStatusMsg(msg);
      });
      setFinbertRes(sentOut);

      // 2. Grounded Research Brief (uses optional Cloud LLM only if user configured token, else offline synthesis)
      if (hasToken) {
        setStatusMsg(`Generating narrative via optional Cloud LLM (${selectedModel})...`);
        const contextPayload: Record<string, unknown> = {
          ltp,
          finroberta_onnx_sentiment: {
            model: LOCAL_HF_MODEL_ID,
            overall: sentOut.overall_label,
            score: sentOut.sentiment_score,
            positive: sentOut.positive_count,
            neutral: sentOut.neutral_count,
            negative: sentOut.negative_count,
          },
          technical_ml_forecast: aiReport
            ? {
                action: aiReport.action,
                p_bull: aiReport.pBull,
                p_side: aiReport.pSide,
                p_bear: aiReport.pBear,
                regime: aiReport.regime,
                entry_zone: [aiReport.entryLow, aiReport.entryHigh],
                stop_loss: aiReport.stopLoss,
                target_1: aiReport.target1,
                target_2: aiReport.target2,
              }
            : null,
          fundamentals: fundamentals
            ? {
                working_category: fundamentals.workingCategory,
                book_value: fundamentals.bookValue,
                pb: fundamentals.pb,
                trailing_pe: fundamentals.trailingPe,
                roe_pct: fundamentals.roePct,
                fair_value: fundamentals.fairValue,
                margin_of_safety_pct: fundamentals.marginOfSafetyPct,
                value_ai_score: fundamentals.valueScore,
              }
            : null,
          headlines,
        };
        try {
          const cloudOut = await runHfStockAnalysis({
            symbol,
            context: contextPayload,
            model: selectedModel,
          });
          if (cloudOut.ok && cloudOut.analysis) {
            setLlmRes(cloudOut);
            setStatusMsg(null);
            setBusy(false);
            return;
          }
        } catch {
          // Graceful fallback to offline synthesis below
        }
      }

      const offlineThesis = buildOfflineResearchThesis({
        symbol,
        ltp,
        aiReport,
        fundamentals,
        sentiment: sentOut,
      });
      setLlmRes({
        ok: true,
        symbol,
        model: `${LOCAL_HF_MODEL_ID} + Local ML Fusion`,
        source: "EMBEDDED_ONNX_OFFLINE",
        structured: true,
        analysis: offlineThesis,
      });
      setStatusMsg(null);
    } catch (err: unknown) {
      setErrorMsg(
        err instanceof Error
          ? `On-device ONNX error: ${err.message}`
          : "Failed to run embedded Hugging Face model.",
      );
      setStatusMsg(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* Primary Zero-Key Embedded Hugging Face ONNX Card */}
      <div className="rounded-lg bg-[#0b0e14] border border-emerald-500/35 p-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] font-bold text-[#e5e7eb] flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
            Embedded Hugging Face AI (Offline)
          </div>
          <span className="px-2 py-0.5 rounded-full bg-emerald-500/18 border border-emerald-400/45 text-emerald-200 text-[9px] font-bold">
            No API Key Needed
          </span>
        </div>

        <p className="text-[10.5px] text-[#94a3b8] leading-snug">
          Runs real <strong className="text-[#cbd5e1]">{LOCAL_HF_MODEL_LABEL}</strong> locally inside the app via{" "}
          <code className="text-sky-300">@huggingface/transformers</code> + WebAssembly — zero token, zero server, zero cost.
        </p>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              void handleRunEmbeddedAI();
            }}
            disabled={busy}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-md bg-emerald-500/22 border border-emerald-400/50 hover:bg-emerald-500/30 text-emerald-100 text-xs font-bold cursor-pointer whitespace-nowrap disabled:opacity-60"
          >
            {busy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            {busy ? "Running On-Device AI..." : `Analyze ${symbol} (Offline ONNX)`}
          </button>
        </div>

        {statusMsg && (
          <div className="text-[10px] text-sky-300 flex items-center gap-1.5">
            <Loader2 className="w-3 h-3 animate-spin shrink-0" aria-hidden="true" />
            {statusMsg}
          </div>
        )}
      </div>

      {errorMsg && (
        <div className="rounded-md bg-rose-500/12 border border-rose-500/35 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          {errorMsg}
        </div>
      )}

      {/* Grounded Research Thesis Output */}
      {llmRes?.ok && llmRes.analysis && (
        <div className="rounded-xl bg-[#0b0e14] border border-emerald-400/30 p-3 space-y-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className={`px-2.5 py-0.5 rounded-full border text-[10px] font-extrabold ${
                  llmRes.analysis.verdict.includes("BULL") || llmRes.analysis.verdict === "BUY"
                    ? "bg-emerald-500/20 border-emerald-400/45 text-emerald-200"
                    : llmRes.analysis.verdict.includes("BEAR") || llmRes.analysis.verdict === "SELL"
                      ? "bg-rose-500/20 border-rose-400/45 text-rose-200"
                      : "bg-slate-700/50 border-slate-500/40 text-slate-200"
                }`}
              >
                {llmRes.analysis.verdict}
              </span>
              <span className="num text-[10px] text-[#94a3b8]">
                Conviction <strong className="text-[#e5e7eb]">{llmRes.analysis.conviction_pct}%</strong>
              </span>
            </div>
            <span className="text-[9px] text-emerald-300 font-mono">
              {llmRes.source === "EMBEDDED_ONNX_OFFLINE" ? "LOCAL ONNX + ML" : llmRes.model}
            </span>
          </div>

          <p className="text-[#e5e7eb] leading-relaxed">{llmRes.analysis.summary}</p>

          {(llmRes.analysis.technical_view || llmRes.analysis.fundamental_view) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10.5px]">
              {llmRes.analysis.technical_view && (
                <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
                  <div className="font-bold text-sky-300 mb-0.5">Technical ML View</div>
                  <p className="text-[#cbd5e1] leading-snug">{llmRes.analysis.technical_view}</p>
                </div>
              )}
              {llmRes.analysis.fundamental_view && (
                <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
                  <div className="font-bold text-emerald-300 mb-0.5">Fundamental View</div>
                  <p className="text-[#cbd5e1] leading-snug">{llmRes.analysis.fundamental_view}</p>
                </div>
              )}
            </div>
          )}

          {llmRes.analysis.news_impact && (
            <div className="rounded bg-[#11161f] border border-[#1f2937] p-2 text-[10.5px]">
              <div className="font-bold text-amber-300 mb-0.5">Transformer News Impact</div>
              <p className="text-[#cbd5e1] leading-snug">{llmRes.analysis.news_impact}</p>
            </div>
          )}

          {(llmRes.analysis.bull_case.length > 0 || llmRes.analysis.bear_case.length > 0) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px]">
              {llmRes.analysis.bull_case.length > 0 && (
                <div className="rounded bg-emerald-500/8 border border-emerald-500/25 p-2 space-y-0.5">
                  <div className="font-bold text-emerald-300 flex items-center gap-1">
                    <ShieldCheck className="w-3 h-3" aria-hidden="true" /> Bull Case
                  </div>
                  {llmRes.analysis.bull_case.map((b) => (
                    <div key={b} className="text-[#cbd5e1]">• {b}</div>
                  ))}
                </div>
              )}
              {llmRes.analysis.bear_case.length > 0 && (
                <div className="rounded bg-rose-500/8 border border-rose-500/25 p-2 space-y-0.5">
                  <div className="font-bold text-rose-300 flex items-center gap-1">
                    <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Bear Case
                  </div>
                  {llmRes.analysis.bear_case.map((b) => (
                    <div key={b} className="text-[#cbd5e1]">• {b}</div>
                  ))}
                </div>
              )}
            </div>
          )}

          {llmRes.analysis.key_levels && (
            <div className="text-[10px] text-sky-200 bg-sky-500/10 border border-sky-400/25 rounded px-2 py-1 num">
              <strong className="font-sans">Key Levels:</strong> {llmRes.analysis.key_levels}
            </div>
          )}
          <div className="text-[9.5px] text-[#8494ab]">{llmRes.analysis.risk_note}</div>
        </div>
      )}

      {/* Real On-Device FinRoBERTa ONNX Sentiment Breakdown */}
      {finbertRes?.ok && (
        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-[#e5e7eb] flex items-center gap-1.5">
              <Newspaper className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
              On-Device FinRoBERTa Scores
            </span>
            <span
              className={`px-2 py-0.5 rounded-full text-[9px] font-bold ${
                finbertRes.overall_label === "BULLISH"
                  ? "bg-emerald-500/18 text-emerald-300"
                  : finbertRes.overall_label === "BEARISH"
                    ? "bg-rose-500/18 text-rose-300"
                    : "bg-slate-700/50 text-slate-200"
              }`}
            >
              {finbertRes.overall_label ?? "NEUTRAL"} ({finbertRes.sentiment_score?.toFixed(2) ?? "0.00"})
            </span>
          </div>
          <div className="space-y-1.5">
            {finbertRes.items.map((it) => (
              <div key={it.text} className="rounded bg-[#11161f] border border-[#1f2937] p-2 space-y-1 text-[10px]">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-[#cbd5e1] leading-snug">{it.text}</span>
                  <span
                    className={`shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold ${
                      it.label === "POSITIVE"
                        ? "bg-emerald-500/18 text-emerald-300"
                        : it.label === "NEGATIVE"
                          ? "bg-rose-500/18 text-rose-300"
                          : "bg-slate-700/50 text-slate-300"
                    }`}
                  >
                    {it.label} {it.confidence_pct.toFixed(0)}%
                  </span>
                </div>
                <div className="h-1.5 rounded-full overflow-hidden flex bg-[#1f2937]">
                  <div className="bg-emerald-500" style={{ width: `${it.positive_pct}%` }} />
                  <div className="bg-slate-500" style={{ width: `${it.neutral_pct}%` }} />
                  <div className="bg-rose-500" style={{ width: `${it.negative_pct}%` }} />
                </div>
                <div className="flex justify-between num text-[9px] text-[#8494ab]">
                  <span className="text-emerald-300">Pos {it.positive_pct.toFixed(1)}%</span>
                  <span>Neu {it.neutral_pct.toFixed(1)}%</span>
                  <span className="text-rose-300">Neg {it.negative_pct.toFixed(1)}%</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Optional Cloud LLM Accordion (never blocks offline usage) */}
      <details className="rounded-lg bg-[#0b0e14] border border-[#1f2937] px-2.5 py-2 text-[10.5px]">
        <summary className="cursor-pointer text-[#94a3b8] hover:text-[#e5e7eb] font-semibold flex items-center justify-between list-none">
          <span className="inline-flex items-center gap-1.5">
            <KeyRound className="w-3 h-3 text-amber-300" aria-hidden="true" />
            Optional: Connect HF Token for Cloud LLM ({hasToken ? "Connected" : "Not Needed"})
          </span>
        </summary>
        <div className="pt-2.5 space-y-2">
          <select
            value={selectedModel}
            onChange={(e) => {
              setSelectedModel(e.target.value);
              setStoredHfLlmModel(e.target.value);
            }}
            aria-label="Optional Hugging Face Cloud LLM"
            className="w-full px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] text-xs text-[#e5e7eb]"
          >
            {HF_CURATED_LLM_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          {!hasToken ? (
            <div className="flex items-center gap-2">
              <input
                type="password"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="hf_xxxxxxxx (optional)"
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] text-xs text-[#e5e7eb]"
              />
              <button
                type="button"
                onClick={handleSaveToken}
                className="px-2.5 py-1.5 rounded-md bg-sky-500/20 border border-sky-400/40 text-sky-200 text-xs font-semibold cursor-pointer"
              >
                Save
              </button>
              <a
                href={HF_TOKEN_SETUP_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="text-sky-300 shrink-0"
                aria-label="Get free Hugging Face token"
              >
                <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
              </a>
            </div>
          ) : (
            <button
              type="button"
              onClick={handleClearToken}
              className="inline-flex items-center gap-1 text-[10px] text-rose-300 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" aria-hidden="true" />
              Remove saved token
            </button>
          )}
        </div>
      </details>
    </div>
  );
}
