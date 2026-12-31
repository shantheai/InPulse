import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { InferenceClient } from "@huggingface/inference";
import { resolveApiUrl, shouldUseLocalEngine } from "./serverConfig";

const TOKEN_STORAGE_KEY = "inpulse_hf_token_v1";
const MODEL_STORAGE_KEY = "inpulse_hf_llm_model_v1";

export const HF_DEFAULT_SENTIMENT_MODEL = "ProsusAI/finbert";
export const HF_DEFAULT_LLM_MODEL = "Qwen/Qwen3.5-9B";
export const HF_TOKEN_SETUP_URL = "https://huggingface.co/settings/tokens";

export interface HfModelOption {
  id: string;
  label: string;
}

export const HF_CURATED_LLM_MODELS: ReadonlyArray<HfModelOption> = [
  { id: "Qwen/Qwen3.5-9B", label: "Qwen 3.5 9B (Fast, Balanced)" },
  { id: "meta-llama/Llama-3.1-8B-Instruct", label: "Llama 3.1 8B Instruct" },
  { id: "meta-llama/Llama-3.3-70B-Instruct", label: "Llama 3.3 70B Instruct (Deep)" },
  { id: "deepseek-ai/DeepSeek-V4.1-Flash", label: "DeepSeek V4.1 Flash (Reasoning)" },
  { id: "google/gemma-3-12b-it", label: "Gemma 3 12B Instruct" },
];

export interface FinBertItem {
  text: string;
  label: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  confidence_pct: number;
  positive_pct: number;
  neutral_pct: number;
  negative_pct: number;
  signed_score: number;
}

export interface FinBertResult {
  ok: boolean;
  error?: string;
  message?: string;
  model: string;
  source?: string;
  overall_label?: "BULLISH" | "BEARISH" | "NEUTRAL";
  sentiment_score?: number;
  positive_count?: number;
  negative_count?: number;
  neutral_count?: number;
  items: FinBertItem[];
}

export interface HfStructuredAnalysis {
  verdict: string;
  conviction_pct: number;
  summary: string;
  technical_view: string;
  fundamental_view: string;
  news_impact: string;
  bull_case: string[];
  bear_case: string[];
  key_levels: string;
  risk_note: string;
}

export interface HfStockAnalysisResult {
  ok: boolean;
  error?: string;
  message?: string;
  symbol?: string;
  model: string;
  source?: string;
  structured?: boolean;
  analysis?: HfStructuredAnalysis;
}

export function getStoredHfToken(): string {
  try {
    return (window.localStorage.getItem(TOKEN_STORAGE_KEY) ?? "").trim();
  } catch {
    return "";
  }
}

export function setStoredHfToken(token: string): void {
  try {
    const clean = token.trim();
    if (!clean) window.localStorage.removeItem(TOKEN_STORAGE_KEY);
    else window.localStorage.setItem(TOKEN_STORAGE_KEY, clean);
  } catch {
    // ignore storage quota errors
  }
}

export function getStoredHfLlmModel(): string {
  try {
    const saved = (window.localStorage.getItem(MODEL_STORAGE_KEY) ?? "").trim();
    if (HF_CURATED_LLM_MODELS.some((m) => m.id === saved)) return saved;
  } catch {
    // ignore
  }
  return HF_DEFAULT_LLM_MODEL;
}

export function setStoredHfLlmModel(modelId: string): void {
  try {
    window.localStorage.setItem(MODEL_STORAGE_KEY, modelId.trim() || HF_DEFAULT_LLM_MODEL);
  } catch {
    // ignore
  }
}

/** Custom fetch adapter routing Android WebView calls through native CapacitorHttp to avoid CORS. */
function makeHfFetch(): typeof fetch {
  if (!Capacitor.isNativePlatform()) return globalThis.fetch.bind(globalThis);
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        headers[k] = v;
      });
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    const res = await CapacitorHttp.request({
      url,
      method,
      headers,
      data: bodyText,
      connectTimeout: 25000,
      readTimeout: 45000,
    });
    const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? {});
    return new Response(text, {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  };
}

function normalizeLabel(raw: string): "POSITIVE" | "NEGATIVE" | "NEUTRAL" {
  const s = raw.toLowerCase();
  if (s.includes("pos") || s.includes("bull")) return "POSITIVE";
  if (s.includes("neg") || s.includes("bear")) return "NEGATIVE";
  return "NEUTRAL";
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  let raw = text.trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence?.[1]) raw = fence[1].trim();
  try {
    const p = JSON.parse(raw) as unknown;
    return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
  } catch {
    const s = raw.indexOf("{");
    const e = raw.lastIndexOf("}");
    if (s !== -1 && e > s) {
      try {
        const p = JSON.parse(raw.slice(s, e + 1)) as unknown;
        return p && typeof p === "object" && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function runFinBertSentiment(params: {
  symbol: string;
  headlines: string[];
  model?: string;
}): Promise<FinBertResult> {
  const token = getStoredHfToken();
  const model = params.model ?? HF_DEFAULT_SENTIMENT_MODEL;

  // Prefer backend huggingface_hub route when connected to FastAPI
  if (!shouldUseLocalEngine() && !Capacitor.isNativePlatform()) {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers["X-HF-Token"] = token;
      const res = await fetch(resolveApiUrl("/api/ai/hf/sentiment"), {
        method: "POST",
        headers,
        body: JSON.stringify({ symbol: params.symbol, headlines: params.headlines, model }),
      });
      const json = (await res.json()) as FinBertResult;
      if (res.ok || json.error === "HF_TOKEN_REQUIRED") return json;
    } catch {
      // fall through to direct @huggingface/inference if token is set locally
    }
  }

  if (!token) {
    return {
      ok: false,
      error: "HF_TOKEN_REQUIRED",
      message: "Paste a free Hugging Face token to run live ProsusAI/finbert sentiment NLP.",
      model,
      items: [],
    };
  }

  const cleaned = params.headlines.map((h) => h.trim().slice(0, 380)).filter(Boolean).slice(0, 8);
  if (cleaned.length === 0) {
    return {
      ok: true,
      model,
      source: "HF_FINBERT_JS",
      overall_label: "NEUTRAL",
      sentiment_score: 0,
      positive_count: 0,
      negative_count: 0,
      neutral_count: 0,
      items: [],
    };
  }

  const client = new InferenceClient(token);
  const hfFetch = makeHfFetch();
  const items: FinBertItem[] = [];
  let posC = 0;
  let negC = 0;
  let neuC = 0;
  let scoreSum = 0;

  for (const text of cleaned) {
    const rawOut = await client.textClassification(
      { model, provider: "hf-inference", inputs: text },
      { fetch: hfFetch },
    );
    const map: Record<"POSITIVE" | "NEGATIVE" | "NEUTRAL", number> = {
      POSITIVE: 0,
      NEGATIVE: 0,
      NEUTRAL: 0,
    };
    for (const el of rawOut) {
      const lbl = normalizeLabel(el.label);
      map[lbl] = Math.max(map[lbl], el.score);
    }
    const topLbl: "POSITIVE" | "NEGATIVE" | "NEUTRAL" =
      map.POSITIVE >= map.NEGATIVE && map.POSITIVE >= map.NEUTRAL
        ? "POSITIVE"
        : map.NEGATIVE >= map.POSITIVE && map.NEGATIVE >= map.NEUTRAL
          ? "NEGATIVE"
          : "NEUTRAL";
    const signed = map.POSITIVE - map.NEGATIVE;
    scoreSum += signed;
    if (topLbl === "POSITIVE") posC += 1;
    else if (topLbl === "NEGATIVE") negC += 1;
    else neuC += 1;
    items.push({
      text,
      label: topLbl,
      confidence_pct: Math.round(map[topLbl] * 1000) / 10,
      positive_pct: Math.round(map.POSITIVE * 1000) / 10,
      neutral_pct: Math.round(map.NEUTRAL * 1000) / 10,
      negative_pct: Math.round(map.NEGATIVE * 1000) / 10,
      signed_score: Math.round(signed * 1000) / 1000,
    });
  }

  const avg = Math.round((scoreSum / items.length) * 1000) / 1000;
  return {
    ok: true,
    model,
    source: "HF_FINBERT_JS",
    overall_label: avg >= 0.15 ? "BULLISH" : avg <= -0.15 ? "BEARISH" : "NEUTRAL",
    sentiment_score: avg,
    positive_count: posC,
    negative_count: negC,
    neutral_count: neuC,
    items,
  };
}

export async function runHfStockAnalysis(params: {
  symbol: string;
  context: Record<string, unknown>;
  model?: string;
}): Promise<HfStockAnalysisResult> {
  const token = getStoredHfToken();
  const model = params.model ?? getStoredHfLlmModel();

  if (!shouldUseLocalEngine() && !Capacitor.isNativePlatform()) {
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers["X-HF-Token"] = token;
      const res = await fetch(resolveApiUrl("/api/ai/hf/analyze"), {
        method: "POST",
        headers,
        body: JSON.stringify({ symbol: params.symbol, model, context: params.context }),
      });
      const json = (await res.json()) as HfStockAnalysisResult;
      if (res.ok || json.error === "HF_TOKEN_REQUIRED") return json;
    } catch {
      // fall through to direct @huggingface/inference if local token configured
    }
  }

  if (!token) {
    return {
      ok: false,
      error: "HF_TOKEN_REQUIRED",
      message: "Paste a free Hugging Face token to run live LLM stock research analysis.",
      model,
    };
  }

  const client = new InferenceClient(token);
  const hfFetch = makeHfFetch();
  const sys =
    'You are an institutional Indian equity & intraday research analyst (NSE/BSE). ' +
    'Analyze ONLY the real data provided — never invent prices, ratios, or news. ' +
    'Respond strictly with valid JSON: {"verdict":"BULLISH|BEARISH|NEUTRAL|WAIT","conviction_pct":0-100,' +
    '"summary":"2 concise sentences","technical_view":"1-2 sentences",' +
    '"fundamental_view":"1-2 sentences referencing book value/PB/PE/ROE when provided",' +
    '"news_impact":"1 sentence on news catalyst","bull_case":["pt1","pt2"],"bear_case":["pt1","pt2"],' +
    '"key_levels":"Entry / SL / Target guidance","risk_note":"short SEBI educational disclaimer"}.';

  const completion = await client.chatCompletion(
    {
      model,
      messages: [
        { role: "system", content: sys },
        {
          role: "user",
          content: `Analyze this NSE/BSE stock data:\n${JSON.stringify({ symbol: params.symbol, ...params.context }).slice(0, 4200)}`,
        },
      ],
      max_tokens: 560,
      temperature: 0.2,
    },
    { fetch: hfFetch },
  );

  const content = String(completion.choices[0]?.message?.content ?? "");
  const parsed = extractJsonObject(content);
  if (!parsed) {
    return {
      ok: true,
      symbol: params.symbol,
      model,
      source: "HF_LLM_JS",
      structured: false,
      analysis: {
        verdict: "NEUTRAL",
        conviction_pct: 50,
        summary: content.trim().slice(0, 900) || "Empty model response.",
        technical_view: "",
        fundamental_view: "",
        news_impact: "",
        bull_case: [],
        bear_case: [],
        key_levels: "",
        risk_note: "Educational AI research output only — not SEBI-registered advice.",
      },
    };
  }

  return {
    ok: true,
    symbol: params.symbol,
    model,
    source: "HF_LLM_JS",
    structured: true,
    analysis: {
      verdict: String(parsed.verdict ?? "NEUTRAL").toUpperCase(),
      conviction_pct: Math.max(0, Math.min(100, Number(parsed.conviction_pct ?? 50) || 50)),
      summary: String(parsed.summary ?? ""),
      technical_view: String(parsed.technical_view ?? ""),
      fundamental_view: String(parsed.fundamental_view ?? ""),
      news_impact: String(parsed.news_impact ?? ""),
      bull_case: Array.isArray(parsed.bull_case) ? parsed.bull_case.map(String).slice(0, 4) : [],
      bear_case: Array.isArray(parsed.bear_case) ? parsed.bear_case.map(String).slice(0, 4) : [],
      key_levels: String(parsed.key_levels ?? ""),
      risk_note: String(parsed.risk_note ?? "Educational AI research output only — not SEBI-registered advice."),
    },
  };
}
