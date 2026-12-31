"""Real Hugging Face AI integration powered by official `huggingface_hub.InferenceClient`.

Supports:
1. Financial Sentiment NLP via `ProsusAI/finbert` (`provider="hf-inference"`).
2. Grounded Equity & Intraday Research Analysis via Hugging Face Inference Providers
   (`Qwen/Qwen3.5-9B`, `meta-llama/Llama-3.1-8B-Instruct`, `meta-llama/Llama-3.3-70B-Instruct`,
   `deepseek-ai/DeepSeek-V4.1-Flash`, `google/gemma-3-12b-it`).

Security & Honesty:
- Reads `HF_TOKEN` from environment (or optional per-request header `X-HF-Token`).
- Never logs, echoes, or persists user tokens.
- Never fabricates fake LLM/FinBERT output when no token is configured.
"""

from __future__ import annotations

import json
import os
import re
from typing import Any, Optional

DEFAULT_SENTIMENT_MODEL = "ProsusAI/finbert"
DEFAULT_LLM_MODEL = "Qwen/Qwen3.5-9B"

CURATED_LLM_MODELS: tuple[dict[str, str], ...] = (
    {"id": "Qwen/Qwen3.5-9B", "label": "Qwen 3.5 9B (Fast, Balanced)"},
    {"id": "meta-llama/Llama-3.1-8B-Instruct", "label": "Llama 3.1 8B Instruct"},
    {"id": "meta-llama/Llama-3.3-70B-Instruct", "label": "Llama 3.3 70B Instruct (Deep)"},
    {"id": "deepseek-ai/DeepSeek-V4.1-Flash", "label": "DeepSeek V4.1 Flash (Reasoning)"},
    {"id": "google/gemma-3-12b-it", "label": "Gemma 3 12B Instruct"},
)

VALID_LLM_IDS = {m["id"] for m in CURATED_LLM_MODELS}


def _resolve_token(override_token: Optional[str] = None) -> str:
    if override_token and override_token.strip():
        return override_token.strip()
    return os.environ.get("HF_TOKEN", "").strip()


def _sdk_version() -> str:
    try:
        import huggingface_hub  # type: ignore[import-not-found]

        return str(getattr(huggingface_hub, "__version__", "installed"))
    except Exception:
        return "not-installed"


def get_hf_status(override_token: Optional[str] = None) -> dict[str, Any]:
    token = _resolve_token(override_token)
    sdk = _sdk_version()
    return {
        "sdk": f"huggingface-hub ({sdk})",
        "sdk_installed": sdk != "not-installed",
        "configured": bool(token) and sdk != "not-installed",
        "token_source": (
            "REQUEST_HEADER"
            if (override_token and override_token.strip())
            else ("ENV_HF_TOKEN" if os.environ.get("HF_TOKEN", "").strip() else "NOT_SET")
        ),
        "default_sentiment_model": DEFAULT_SENTIMENT_MODEL,
        "default_llm_model": DEFAULT_LLM_MODEL,
        "available_llm_models": list(CURATED_LLM_MODELS),
        "router_endpoint": "https://router.huggingface.co/v1/chat/completions",
        "token_setup_url": "https://huggingface.co/settings/tokens",
        "note": (
            "Ready — live Hugging Face Inference Providers active."
            if token
            else "Set HF_TOKEN env var (or paste a free token in Settings → Hugging Face AI) to activate live FinBERT & LLM stock analysis."
        ),
    }


def _normalize_label(raw_label: str) -> str:
    lbl = raw_label.strip().lower()
    if "pos" in lbl or "bull" in lbl:
        return "POSITIVE"
    if "neg" in lbl or "bear" in lbl:
        return "NEGATIVE"
    return "NEUTRAL"


def analyze_headlines_finbert(
    headlines: list[str],
    model: str = DEFAULT_SENTIMENT_MODEL,
    override_token: Optional[str] = None,
) -> dict[str, Any]:
    """Run real `ProsusAI/finbert` classification via `huggingface_hub.InferenceClient`."""
    token = _resolve_token(override_token)
    if not token:
        return {
            "ok": False,
            "error": "HF_TOKEN_REQUIRED",
            "message": "Free Hugging Face token required for live ProsusAI/finbert sentiment analysis.",
            "token_setup_url": "https://huggingface.co/settings/tokens",
            "model": model,
            "items": [],
        }

    cleaned = [h.strip()[:380] for h in headlines if isinstance(h, str) and h.strip()][:12]
    if not cleaned:
        return {
            "ok": True,
            "model": model,
            "source": "HF_FINBERT",
            "overall_label": "NEUTRAL",
            "sentiment_score": 0.0,
            "positive_count": 0,
            "negative_count": 0,
            "neutral_count": 0,
            "items": [],
        }

    from huggingface_hub import InferenceClient  # type: ignore[import-not-found]

    client = InferenceClient(provider="hf-inference", api_key=token, timeout=25)
    results: list[dict[str, Any]] = []
    pos_c = neg_c = neu_c = 0
    score_sum = 0.0

    for text in cleaned:
        raw_out = client.text_classification(text, model=model, top_k=3)
        scores_map = {"POSITIVE": 0.0, "NEGATIVE": 0.0, "NEUTRAL": 0.0}
        for elem in raw_out:
            lbl = _normalize_label(str(getattr(elem, "label", "") if not isinstance(elem, dict) else elem.get("label", "")))
            sc = float(getattr(elem, "score", 0.0) if not isinstance(elem, dict) else elem.get("score", 0.0))
            scores_map[lbl] = max(scores_map[lbl], sc)
        top_lbl = max(scores_map, key=lambda k: scores_map[k])
        conf = round(scores_map[top_lbl] * 100.0, 1)
        signed = scores_map["POSITIVE"] - scores_map["NEGATIVE"]
        score_sum += signed
        if top_lbl == "POSITIVE":
            pos_c += 1
        elif top_lbl == "NEGATIVE":
            neg_c += 1
        else:
            neu_c += 1
        results.append({
            "text": text,
            "label": top_lbl,
            "confidence_pct": conf,
            "positive_pct": round(scores_map["POSITIVE"] * 100.0, 1),
            "neutral_pct": round(scores_map["NEUTRAL"] * 100.0, 1),
            "negative_pct": round(scores_map["NEGATIVE"] * 100.0, 1),
            "signed_score": round(signed, 3),
        })

    avg_score = round(score_sum / len(results), 3)
    overall = "BULLISH" if avg_score >= 0.15 else ("BEARISH" if avg_score <= -0.15 else "NEUTRAL")
    return {
        "ok": True,
        "model": model,
        "source": "HF_FINBERT",
        "overall_label": overall,
        "sentiment_score": avg_score,
        "positive_count": pos_c,
        "negative_count": neg_c,
        "neutral_count": neu_c,
        "items": results,
    }


def _extract_json_block(text: str) -> Optional[dict[str, Any]]:
    raw = text.strip()
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", raw)
    if fence:
        raw = fence.group(1).strip()
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        start = raw.find("{")
        end = raw.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(raw[start : end + 1])
                return parsed if isinstance(parsed, dict) else None
            except Exception:
                return None
    return None


def analyze_stock_with_llm(
    symbol: str,
    context: dict[str, Any],
    model: str = DEFAULT_LLM_MODEL,
    override_token: Optional[str] = None,
) -> dict[str, Any]:
    """Run grounded Indian stock research analysis using Hugging Face Inference Providers LLM."""
    token = _resolve_token(override_token)
    if not token:
        return {
            "ok": False,
            "error": "HF_TOKEN_REQUIRED",
            "message": "Free Hugging Face token required for live LLM stock analysis.",
            "token_setup_url": "https://huggingface.co/settings/tokens",
            "model": model,
        }

    chosen_model = model.strip() if model and model.strip() else DEFAULT_LLM_MODEL
    if chosen_model not in VALID_LLM_IDS:
        # Allow explicit valid HF repo ids like owner/name only
        if not re.fullmatch(r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+", chosen_model):
            chosen_model = DEFAULT_LLM_MODEL

    from huggingface_hub import InferenceClient  # type: ignore[import-not-found]

    client = InferenceClient(api_key=token, timeout=45)
    system_prompt = (
        "You are an institutional Indian equity & intraday research analyst (NSE/BSE). "
        "Analyze ONLY the real data provided below — never invent prices, ratios, or news. "
        "Be honest when data is mixed, sideways, or lacks edge. "
        "Respond strictly with valid JSON containing these keys: "
        '{"verdict": "BULLISH|BEARISH|NEUTRAL|WAIT", "conviction_pct": 0-100, '
        '"summary": "2 concise sentences", "technical_view": "1-2 sentences", '
        '"fundamental_view": "1-2 sentences referencing book value/PB/PE/ROE when provided", '
        '"news_impact": "1 sentence on recent news catalyst", '
        '"bull_case": ["short point 1", "short point 2"], '
        '"bear_case": ["short point 1", "short point 2"], '
        '"key_levels": "Entry / SL / Target guidance", '
        '"risk_note": "short SEBI educational disclaimer"}.'
    )
    user_payload = json.dumps({"symbol": symbol.upper(), **context}, ensure_ascii=False)[:4200]

    completion = client.chat_completion(
        model=chosen_model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": f"Analyze this NSE/BSE stock data:\n{user_payload}"},
        ],
        max_tokens=560,
        temperature=0.2,
    )
    content = ""
    if completion and getattr(completion, "choices", None):
        msg = completion.choices[0].message
        content = str(getattr(msg, "content", "") or "")

    parsed = _extract_json_block(content)
    if parsed is None:
        return {
            "ok": True,
            "symbol": symbol.upper(),
            "model": chosen_model,
            "source": "HF_LLM",
            "structured": False,
            "analysis": {
                "verdict": "NEUTRAL",
                "conviction_pct": 50,
                "summary": content.strip()[:900] or "Model returned an empty response.",
                "technical_view": "",
                "fundamental_view": "",
                "news_impact": "",
                "bull_case": [],
                "bear_case": [],
                "key_levels": "",
                "risk_note": "Educational AI research output only — not SEBI-registered advice.",
            },
        }

    return {
        "ok": True,
        "symbol": symbol.upper(),
        "model": chosen_model,
        "source": "HF_LLM",
        "structured": True,
        "analysis": {
            "verdict": str(parsed.get("verdict") or "NEUTRAL").upper(),
            "conviction_pct": max(0, min(100, int(parsed.get("conviction_pct") or 50))),
            "summary": str(parsed.get("summary") or ""),
            "technical_view": str(parsed.get("technical_view") or ""),
            "fundamental_view": str(parsed.get("fundamental_view") or ""),
            "news_impact": str(parsed.get("news_impact") or ""),
            "bull_case": [str(x) for x in (parsed.get("bull_case") or [])][:4],
            "bear_case": [str(x) for x in (parsed.get("bear_case") or [])][:4],
            "key_levels": str(parsed.get("key_levels") or ""),
            "risk_note": str(parsed.get("risk_note") or "Educational AI research output only — not SEBI-registered advice."),
        },
    }
