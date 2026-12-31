import { useState } from "react";
import {
  AlertTriangle,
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
  HF_DEFAULT_SENTIMENT_MODEL,
  HF_TOKEN_SETUP_URL,
  runFinBertSentiment,
  runHfStockAnalysis,
  setStoredHfLlmModel,
  setStoredHfToken,
  type FinBertResult,
  type HfStockAnalysisResult,
} from "../lib/huggingFaceAI";
import { fetchHighValueNews } from "../lib/newsService";
import { shouldUseLocalEngine } from "../lib/serverConfig";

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
    setFinbertRes(null);
    setLlmRes(null);
  };

  const handleAnalyze = async (): Promise<void> => {
    setBusy(true);
    setErrorMsg(null);
    try {
      // Pull real recent news headlines matched to this symbol
      let headlines: string[] = [];
      try {
        const newsRes = await fetchHighValueNews([], false);
        const matched = newsRes.items
          .filter((it) => it.matchedSymbols.includes(symbol.toUpperCase()))
          .map((it) => it.title);
        headlines = matched.length > 0 ? matched.slice(0, 6) : newsRes.items.slice(0, 4).map((it) => it.title);
      } catch {
        headlines = [];
      }

      const contextPayload: Record<string, unknown> = {
        ltp,
        technical_ml_forecast: aiReport
          ? {
              action: aiReport.action,
              p_bull: aiReport.pBull,
              p_side: aiReport.pSide,
              p_bear: aiReport.pBear,
              regime: aiReport.regime,
              consensus: aiReport.consensusLabel,
              entry_zone: [aiReport.entryLow, aiReport.entryHigh],
              stop_loss: aiReport.stopLoss,
              target_1: aiReport.target1,
              target_2: aiReport.target2,
              oos_accuracy_pct: aiReport.validation.directionalAccuracyPct,
              oos_brier: aiReport.validation.brierScore,
            }
          : null,
        fundamentals: fundamentals
          ? {
              company_name: fundamentals.companyName,
              working_category: fundamentals.workingCategory,
              market_cap_cr: fundamentals.marketCapCr,
              book_value: fundamentals.bookValue,
              pb: fundamentals.pb,
              trailing_pe: fundamentals.trailingPe,
              forward_pe: fundamentals.forwardPe,
              roe_pct: fundamentals.roePct,
              roce_pct: fundamentals.rocePct,
              debt_to_equity: fundamentals.debtToEquity,
              fair_value: fundamentals.fairValue,
              margin_of_safety_pct: fundamentals.marginOfSafetyPct,
              analyst_target: fundamentals.targetMeanPrice,
              value_ai_score: fundamentals.valueScore,
              value_verdict: fundamentals.verdictLabel,
            }
          : null,
        headlines,
      };

      const [sentOut, llmOut] = await Promise.all([
        runFinBertSentiment({ symbol, headlines, model: HF_DEFAULT_SENTIMENT_MODEL }),
        runHfStockAnalysis({ symbol, context: contextPayload, model: selectedModel }),
      ]);

      if (sentOut.error === "HF_TOKEN_REQUIRED" || llmOut.error === "HF_TOKEN_REQUIRED") {
        setErrorMsg("Free Hugging Face token required — paste yours below or configure HF_TOKEN on backend.");
        setBusy(false);
        return;
      }
      setFinbertRes(sentOut);
      setLlmRes(llmOut);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Hugging Face inference failed.");
    } finally {
      setBusy(false);
    }
  };

  const showSetupCard = !hasToken && shouldUseLocalEngine();

  return (
    <div className="space-y-3">
      {/* Header & Model Picker */}
      <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] font-semibold text-[#e5e7eb] flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-amber-300" aria-hidden="true" />
            Hugging Face AI · FinBERT + LLM Analyst
          </div>
          <span
            className={`px-2 py-0.5 rounded-full border text-[9px] font-bold ${
              hasToken
                ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200"
                : "bg-amber-500/15 border-amber-400/40 text-amber-200"
            }`}
          >
            {hasToken ? "Token Saved (Device)" : "Backend / Token Setup"}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={selectedModel}
            onChange={(e) => {
              setSelectedModel(e.target.value);
              setStoredHfLlmModel(e.target.value);
            }}
            aria-label="Hugging Face LLM model"
            className="flex-1 min-w-[190px] px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#11161f] text-xs text-[#e5e7eb]"
          >
            {HF_CURATED_LLM_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              void handleAnalyze();
            }}
            disabled={busy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-amber-500/22 border border-amber-400/45 hover:bg-amber-500/30 text-amber-100 text-xs font-bold cursor-pointer whitespace-nowrap disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />}
            {busy ? "Analyzing..." : `Analyze ${symbol}`}
          </button>
        </div>

        <div className="text-[10px] text-[#8494ab] flex flex-wrap items-center justify-between gap-2">
          <span>Sentiment: <code className="text-[#cbd5e1]">{HF_DEFAULT_SENTIMENT_MODEL}</code></span>
          <span>SDK: <code className="text-[#cbd5e1]">@huggingface/inference</code> · <code className="text-[#cbd5e1]">huggingface_hub</code></span>
        </div>
      </div>

      {/* Inline Token Setup Card */}
      {(showSetupCard || !hasToken) && (
        <div className="rounded-lg bg-amber-500/8 border border-amber-400/30 p-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-amber-200 flex items-center gap-1.5">
              <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
              Connect Free Hugging Face Token
            </span>
            <a
              href={HF_TOKEN_SETUP_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-[10px] text-sky-300 underline"
            >
              Get free token <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
            </a>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="hf_xxxxxxxx (stored only on this device)"
              aria-label="Hugging Face Access Token"
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-md border border-[#2c384b] bg-[#0b0e14] text-xs text-[#e5e7eb] placeholder:text-[#64748b]"
            />
            <button
              type="button"
              onClick={handleSaveToken}
              className="px-3 py-1.5 rounded-md bg-sky-500/22 border border-sky-400/45 text-sky-200 text-xs font-semibold cursor-pointer"
            >
              Save
            </button>
          </div>
          <p className="text-[10px] text-[#94a3b8]">
            Create a free fine-grained token with <strong>Make calls to Inference Providers</strong> permission. Never committed or shared.
          </p>
        </div>
      )}

      {hasToken && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={handleClearToken}
            className="inline-flex items-center gap-1 text-[10px] text-rose-300 hover:text-rose-200 cursor-pointer"
          >
            <Trash2 className="w-3 h-3" aria-hidden="true" />
            Remove saved HF token
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="rounded-md bg-rose-500/12 border border-rose-500/35 px-2.5 py-1.5 text-[11px] text-rose-200 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          {errorMsg}
        </div>
      )}

      {/* LLM Research Analyst Result */}
      {llmRes?.ok && llmRes.analysis && (
        <div className="rounded-xl bg-[#0b0e14] border border-amber-400/30 p-3 space-y-2.5 text-[11px]">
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
            <span className="text-[9px] text-amber-200/90 font-mono truncate max-w-[180px]">{llmRes.model}</span>
          </div>

          <p className="text-[#e5e7eb] leading-relaxed">{llmRes.analysis.summary}</p>

          {(llmRes.analysis.technical_view || llmRes.analysis.fundamental_view) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10.5px]">
              {llmRes.analysis.technical_view && (
                <div className="rounded bg-[#11161f] border border-[#1f2937] p-2">
                  <div className="font-bold text-sky-300 mb-0.5">Technical View</div>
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
            <div className="text-[10px] text-sky-200 bg-sky-500/10 border border-sky-400/25 rounded px-2 py-1">
              <strong>Key Levels:</strong> {llmRes.analysis.key_levels}
            </div>
          )}
          <div className="text-[9.5px] text-[#8494ab]">{llmRes.analysis.risk_note}</div>
        </div>
      )}

      {/* ProsusAI/finbert News Sentiment Breakdown */}
      {finbertRes?.ok && (
        <div className="rounded-lg bg-[#0b0e14] border border-[#1f2937] p-2.5 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <span className="font-semibold text-[#e5e7eb] flex items-center gap-1.5">
              <Newspaper className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
              FinBERT News Sentiment ({finbertRes.model})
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
          {finbertRes.items.length === 0 ? (
            <div className="text-[10px] text-[#94a3b8]">No headlines matched to score.</div>
          ) : (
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
                  <div className="h-1 rounded-full overflow-hidden flex bg-[#1f2937]">
                    <div className="bg-emerald-500" style={{ width: `${it.positive_pct}%` }} />
                    <div className="bg-slate-500" style={{ width: `${it.neutral_pct}%` }} />
                    <div className="bg-rose-500" style={{ width: `${it.negative_pct}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
