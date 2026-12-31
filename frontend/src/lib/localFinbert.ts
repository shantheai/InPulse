import type { AIPredictionReport } from "./aiEngine";
import type { AnalyzedFundamentalStock } from "./fundamentalsEngine";
import type { FinBertItem, FinBertResult, HfStructuredAnalysis } from "./huggingFaceAI";

export const LOCAL_HF_MODEL_ID = "mrm8488/distilroberta-finetuned-financial-news-sentiment-analysis";
export const LOCAL_HF_MODEL_LABEL = "FinRoBERTa INT8 ONNX (82.7 MB, bundled offline)";

type LabelScore = { label: string; score: number };
type ClassifierFn = (
  text: string,
  opts?: { top_k?: number },
) => Promise<LabelScore[] | LabelScore[][]>;

let classifierPromise: Promise<ClassifierFn> | null = null;

function normalizeLabel(raw: string): "POSITIVE" | "NEGATIVE" | "NEUTRAL" {
  const s = raw.toLowerCase();
  if (s.includes("pos") || s.includes("bull")) return "POSITIVE";
  if (s.includes("neg") || s.includes("bear")) return "NEGATIVE";
  return "NEUTRAL";
}

async function getLocalClassifier(
  onStatus?: (msg: string) => void,
): Promise<ClassifierFn> {
  if (!classifierPromise) {
    classifierPromise = (async () => {
      onStatus?.("Loading embedded Hugging Face FinRoBERTa ONNX model...");
      const tf = await import("@huggingface/transformers");
      tf.env.allowRemoteModels = false;
      tf.env.allowLocalModels = true;
      tf.env.localModelPath = "/models/";
      tf.env.useBrowserCache = false;
      if (tf.env.backends?.onnx?.wasm) {
        tf.env.backends.onnx.wasm.wasmPaths = "/models/wasm/";
        tf.env.backends.onnx.wasm.numThreads = 1;
        tf.env.backends.onnx.wasm.proxy = false;
      }
      const pipe = await tf.pipeline("text-classification", "finroberta", {
        dtype: "q8",
        device: "wasm",
      });
      return pipe as unknown as ClassifierFn;
    })().catch((err: unknown) => {
      classifierPromise = null;
      throw err;
    });
  }
  return classifierPromise;
}

/**
 * Runs 100% offline/on-device Hugging Face Transformer inference (`distilroberta-financial-sentiment-ONNX`).
 * Requires ZERO API key, ZERO internet connection, and ZERO backend server.
 */
export async function runLocalFinRobertaSentiment(
  headlines: string[],
  onStatus?: (msg: string) => void,
): Promise<FinBertResult> {
  const cleaned = headlines.map((h) => h.trim().slice(0, 380)).filter(Boolean).slice(0, 8);
  if (cleaned.length === 0) {
    return {
      ok: true,
      model: LOCAL_HF_MODEL_ID,
      source: "EMBEDDED_ONNX_OFFLINE",
      overall_label: "NEUTRAL",
      sentiment_score: 0,
      positive_count: 0,
      negative_count: 0,
      neutral_count: 0,
      items: [],
    };
  }

  const clf = await getLocalClassifier(onStatus);
  const items: FinBertItem[] = [];
  let posC = 0;
  let negC = 0;
  let neuC = 0;
  let scoreSum = 0;

  for (let i = 0; i < cleaned.length; i += 1) {
    const text = cleaned[i]!;
    onStatus?.(`Scoring headline ${i + 1}/${cleaned.length} on-device...`);
    const raw = await clf(text, { top_k: 3 });
    const list: LabelScore[] = Array.isArray(raw[0]) ? (raw[0] as LabelScore[]) : (raw as LabelScore[]);
    const scores: Record<"POSITIVE" | "NEGATIVE" | "NEUTRAL", number> = {
      POSITIVE: 0,
      NEGATIVE: 0,
      NEUTRAL: 0,
    };
    for (const el of list) {
      const lbl = normalizeLabel(el.label);
      scores[lbl] = Math.max(scores[lbl], el.score);
    }
    const topLbl: "POSITIVE" | "NEGATIVE" | "NEUTRAL" =
      scores.POSITIVE >= scores.NEGATIVE && scores.POSITIVE >= scores.NEUTRAL
        ? "POSITIVE"
        : scores.NEGATIVE >= scores.POSITIVE && scores.NEGATIVE >= scores.NEUTRAL
          ? "NEGATIVE"
          : "NEUTRAL";
    const signed = scores.POSITIVE - scores.NEGATIVE;
    scoreSum += signed;
    if (topLbl === "POSITIVE") posC += 1;
    else if (topLbl === "NEGATIVE") negC += 1;
    else neuC += 1;

    items.push({
      text,
      label: topLbl,
      confidence_pct: Math.round(scores[topLbl] * 1000) / 10,
      positive_pct: Math.round(scores.POSITIVE * 1000) / 10,
      neutral_pct: Math.round(scores.NEUTRAL * 1000) / 10,
      negative_pct: Math.round(scores.NEGATIVE * 1000) / 10,
      signed_score: Math.round(signed * 1000) / 1000,
    });
  }

  const avg = Math.round((scoreSum / items.length) * 1000) / 1000;
  return {
    ok: true,
    model: LOCAL_HF_MODEL_ID,
    source: "EMBEDDED_ONNX_OFFLINE",
    overall_label: avg >= 0.15 ? "BULLISH" : avg <= -0.15 ? "BEARISH" : "NEUTRAL",
    sentiment_score: avg,
    positive_count: posC,
    negative_count: negC,
    neutral_count: neuC,
    items,
  };
}

/**
 * Generates a grounded, zero-key Equity & Intraday Research Brief fusing:
 * 1) Real embedded FinRoBERTa ONNX transformer news sentiment
 * 2) Real 5-model purged-CV technical ML forecast
 * 3) Real Value AI fundamentals (Book Value, P/B, P/E, ROE, Fair Value)
 */
export function buildOfflineResearchThesis(params: {
  symbol: string;
  ltp: number;
  aiReport: AIPredictionReport | null;
  fundamentals: AnalyzedFundamentalStock | null;
  sentiment: FinBertResult;
}): HfStructuredAnalysis {
  const { symbol, ltp, aiReport, fundamentals, sentiment } = params;
  const techSignal = aiReport
    ? (aiReport.pBull - aiReport.pBear) / 100
    : 0;
  const fundSignal = fundamentals
    ? (fundamentals.valueScore - 55) / 45
    : 0;
  const newsSignal = sentiment.sentiment_score ?? 0;

  // Weighted fusion (technical 40%, fundamental 35%, transformer news sentiment 25%)
  const composite = 0.4 * techSignal + 0.35 * fundSignal + 0.25 * newsSignal;
  let verdict = "NEUTRAL";
  if (composite >= 0.22) verdict = "BULLISH";
  else if (composite <= -0.22) verdict = "BEARISH";
  else if (aiReport?.action === "WAIT") verdict = "WAIT";

  const conviction = Math.max(
    35,
    Math.min(88, Math.round(50 + Math.abs(composite) * 45)),
  );

  const bullCase: string[] = [];
  const bearCase: string[] = [];

  if (aiReport) {
    if (aiReport.pBull >= 46) {
      bullCase.push(`5-model ML ensemble shows ${aiReport.pBull}% bullish probability (${aiReport.consensusLabel}).`);
    } else if (aiReport.pBear >= 46) {
      bearCase.push(`5-model ML ensemble leans ${aiReport.pBear}% bearish (${aiReport.consensusLabel}).`);
    }
    if (aiReport.regime === "CHOPPY") {
      bearCase.push("Market regime is CHOPPY — elevated false-breakout risk.");
    }
  }

  if (fundamentals) {
    for (const s of fundamentals.strengths.slice(0, 2)) bullCase.push(s);
    for (const r of fundamentals.risks.slice(0, 2)) bearCase.push(r);
  }

  if (sentiment.items.length > 0) {
    if ((sentiment.positive_count ?? 0) > (sentiment.negative_count ?? 0)) {
      bullCase.push(
        `FinRoBERTa ONNX classified ${sentiment.positive_count}/${sentiment.items.length} headlines POSITIVE (avg score ${sentiment.sentiment_score?.toFixed(2)}).`,
      );
    } else if ((sentiment.negative_count ?? 0) > (sentiment.positive_count ?? 0)) {
      bearCase.push(
        `FinRoBERTa ONNX flagged ${sentiment.negative_count}/${sentiment.items.length} headlines NEGATIVE (avg score ${sentiment.sentiment_score?.toFixed(2)}).`,
      );
    }
  }

  const techView = aiReport
    ? `5-model purged-CV ML forecasts ${aiReport.action} (Bull ${aiReport.pBull}% / Side ${aiReport.pSide}% / Bear ${aiReport.pBear}%) in a ${aiReport.regime.replace(/_/g, " ")} regime with OOS accuracy ${aiReport.validation.directionalAccuracyPct}% (Brier ${aiReport.validation.brierScore}).`
    : "Technical chart bars insufficient for ML regime summary.";

  const fundView = fundamentals
    ? `${fundamentals.workingCategory}: Value AI Score ${fundamentals.valueScore}/100 (${fundamentals.verdictLabel}). Book Value ₹${fundamentals.bookValue?.toFixed(0) ?? "—"} (P/B ${fundamentals.pb?.toFixed(2) ?? "—"}x), P/E ${fundamentals.trailingPe?.toFixed(1) ?? "—"}, ROE ${fundamentals.roePct?.toFixed(1) ?? "—"}%, Fair Value ₹${fundamentals.fairValue?.toFixed(0) ?? "—"} (${fundamentals.marginOfSafetyPct !== null ? `${fundamentals.marginOfSafetyPct > 0 ? "+" : ""}${fundamentals.marginOfSafetyPct}% MoS` : "N/A"}).`
    : "Core fundamental ratios not yet loaded for this symbol — open Scan → Value AI to fetch live ratios.";

  const newsImpact =
    sentiment.items.length > 0
      ? `Embedded Hugging Face FinRoBERTa ONNX scored ${sentiment.items.length} headlines: ${sentiment.overall_label} (score ${sentiment.sentiment_score?.toFixed(2)}, +${sentiment.positive_count}/=${sentiment.neutral_count}/-${sentiment.negative_count}).`
      : "No recent stock-specific headlines were available to score.";

  const keyLevels = aiReport
    ? `Entry ₹${aiReport.entryLow.toFixed(2)}–₹${aiReport.entryHigh.toFixed(2)} · SL ₹${aiReport.stopLoss.toFixed(2)} · TP1 ₹${aiReport.target1.toFixed(2)} · TP2 ₹${aiReport.target2.toFixed(2)} · TP3 ₹${aiReport.target3.toFixed(2)}`
    : `Current LTP ₹${ltp.toFixed(2)}`;

  const summary =
    `${symbol} at ₹${ltp.toFixed(2)} screens ${verdict} (${conviction}% composite conviction) combining on-device Hugging Face FinRoBERTa news sentiment (${sentiment.overall_label}), 5-model purged-CV technical ML (${aiReport?.action ?? "WAIT"}), and Value AI fundamentals (${fundamentals?.verdictLabel ?? "N/A"}). ` +
    `${verdict === "WAIT" || verdict === "NEUTRAL" ? "Signals are mixed — prioritize capital preservation and wait for clearer edge." : "Confirm entry zone, volume expansion, and strict stop-loss before acting."}`;

  return {
    verdict,
    conviction_pct: conviction,
    summary,
    technical_view: techView,
    fundamental_view: fundView,
    news_impact: newsImpact,
    bull_case: bullCase.slice(0, 3),
    bear_case: bearCase.slice(0, 3),
    key_levels: keyLevels,
    risk_note:
      "100% offline embedded Hugging Face transformer (mrm8488/distilroberta-finetuned-financial-news-sentiment-analysis, INT8 ONNX) + local ML synthesis — educational research only, not SEBI-registered advice.",
  };
}
