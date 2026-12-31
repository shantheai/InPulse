"""REST endpoints for Backend ML Inference, Model Registry, Prediction Journal & Provider Matrix."""

from __future__ import annotations

import asyncio
import time
from typing import Any, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from backend import config
from backend.ingestion.registry import list_provider_statuses
from backend.ml.inference import get_model_registry, predict_from_bars
from backend.ml.train_models import DEFAULT_TRAIN_SYMBOLS, fetch_yahoo_bars_for_training, train_and_promote
from backend.schemas import Exchange
from backend.services.ws_manager import sanitize_for_json

router = APIRouter(prefix="/api", tags=["ai"])


def _get_ctx(request: Request) -> Any:
    return request.app.state.ctx


@router.get("/providers")
async def get_providers() -> JSONResponse:
    """Return pluggable data-provider registry, license tiers, and configuration readiness."""
    providers = list_provider_statuses()
    return JSONResponse(
        content=sanitize_for_json({
            "count": len(providers),
            "ready_count": sum(1 for p in providers if p["configured"]),
            "providers": providers,
        })
    )


@router.get("/ai/models")
async def get_ai_models() -> JSONResponse:
    """Return active trained ML bundle metadata, purged/embargoed CV scores, and history."""
    return JSONResponse(content=sanitize_for_json(get_model_registry()))


@router.get("/ai/predict/{symbol}")
async def predict_symbol(
    request: Request,
    symbol: str,
    exchange: str = Query(default="NSE"),
    tf: str = Query(default="5m"),
    log: int = Query(default=0),
) -> JSONResponse:
    """Run live calibrated 3-class ML inference using the trained backend model bundle."""
    ctx = _get_ctx(request)
    canon, _ = config.resolve_symbol_alias(symbol)
    try:
        ex = Exchange(exchange.strip().upper())
    except ValueError:
        ex = Exchange.NSE

    # Enforce security master eligibility awareness (do not auto-recommend BE/SME)
    sec = ctx.db.get_security_by_symbol(canon)
    bars_dict: list[dict[str, float]] = []
    data_source = "UNKNOWN"
    try:
        raw = await ctx.hub.get_candles(symbol=canon, exchange=ex, tf=tf, limit=250)
        bars_dict = [
            {
                "time": float(b.time),
                "open": float(b.open),
                "high": float(b.high),
                "low": float(b.low),
                "close": float(b.close),
                "volume": float(b.volume),
            }
            for b in raw.bars
        ]
        if raw.meta is not None:
            data_source = raw.meta.source.value
    except Exception:
        bars_dict = []

    if len(bars_dict) < 30:
        # Fallback for any of the 2,669 NSE equities outside the hot-polled 43-stock hub
        try:
            bars_dict = await asyncio.to_thread(fetch_yahoo_bars_for_training, canon, tf if tf in ("5m", "15m", "30m") else "5m", "5d")
            data_source = "YAHOO_ON_DEMAND"
        except Exception:
            bars_dict = []

    base_min = 1 if tf == "1m" else (15 if tf == "15m" else (30 if tf == "30m" else (60 if tf == "1h" else 5)))
    pred = predict_from_bars(canon, bars_dict, base_tf_minutes=base_min)
    if pred is None:
        raise HTTPException(
            status_code=503,
            detail=f"ML inference unavailable for {canon} (insufficient bars or missing model bundle).",
        )

    pred["exchange"] = ex.value
    pred["bar_source"] = data_source
    pred["bar_count"] = len(bars_dict)
    pred["intraday_eligible"] = sec["intraday_eligible"] if sec else True
    pred["series"] = sec["series"] if sec else "EQ"
    if sec and not sec["intraday_eligible"]:
        pred["action"] = "WAIT"
        pred["wait_reason"] = f"Security series {sec['series']} (T2T/Non-EQ) is excluded from intraday recommendations."

    if log:
        now_ms = int(time.time() * 1000)
        hz = next((h for h in pred["horizons"] if h["horizon"] == "15m"), pred["horizons"][0])
        ctx.db.insert_ai_prediction({
            "id": f"bml-{canon}-{now_ms}",
            "symbol": canon,
            "exchange": ex.value,
            "horizon": hz["horizon"],
            "horizon_bars": hz["bars_ahead"],
            "model_version": pred["model_version"],
            "action": pred["action"],
            "p_bull": pred["p_bull"],
            "p_bear": pred["p_bear"],
            "p_side": pred["p_side"],
            "entry_price": pred["entry_ref"],
            "target_price": pred["target_1"],
            "stop_loss": pred["stop_loss"],
            "outcome": "PENDING",
            "created_at_ms": now_ms,
            "expires_at_ms": now_ms + 15 * 60_000,
            "source": pred["source"],
        })
        pred["logged"] = True

    return JSONResponse(content=sanitize_for_json(pred))


@router.get("/ai/predictions")
async def list_ai_predictions(request: Request, limit: int = Query(default=100, ge=1, le=500)) -> JSONResponse:
    """Return persisted SQLite AI prediction journal and live calibration/accuracy summary."""
    ctx = _get_ctx(request)
    return JSONResponse(
        content=sanitize_for_json({
            "summary": ctx.db.summarize_ai_predictions(),
            "predictions": ctx.db.list_ai_predictions(limit=limit),
        })
    )


@router.post("/ai/predictions/resolve")
async def resolve_ai_predictions(request: Request) -> JSONResponse:
    """Resolve pending AI predictions conservatively (SL-first) against current hub quotes."""
    ctx = _get_ctx(request)
    prices: dict[str, float] = {}
    for ex in (Exchange.NSE, Exchange.BSE):
        for q in await ctx.hub.get_quotes(exchange=ex):
            prices[f"{q.exchange.value}:{q.symbol}"] = float(q.ltp)
            if ex == Exchange.NSE:
                prices[q.symbol] = float(q.ltp)
    resolved_count = ctx.db.resolve_pending_ai_predictions(prices)
    return JSONResponse(
        content=sanitize_for_json({
            "resolved_count": resolved_count,
            "summary": ctx.db.summarize_ai_predictions(),
        })
    )


@router.post("/ai/train")
async def trigger_ai_training(
    horizon: int = Query(default=3, ge=1, le=24),
    splits: int = Query(default=4, ge=2, le=8),
    range_str: str = Query(default="5d"),
    force: int = Query(default=0),
) -> JSONResponse:
    """Trigger safe retraining with purged & embargoed CV; promotes only if Brier score improves."""

    def _run() -> dict[str, Any]:
        groups: list[tuple[str, list[dict[str, float]]]] = []
        for sym in DEFAULT_TRAIN_SYMBOLS:
            try:
                b = fetch_yahoo_bars_for_training(sym, interval="5m", range_str=range_str)
                if b:
                    groups.append((sym, b))
            except Exception:
                continue
        return train_and_promote(
            groups,
            horizon=horizon,
            n_splits=splits,
            force_promote=bool(force),
        )

    try:
        result = await asyncio.to_thread(_run)
        return JSONResponse(content=sanitize_for_json(result))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Training failed: {exc}") from exc


# ------------------------------------------------------------------
# Hugging Face AI Integration (ProsusAI/finbert + Inference Providers LLM)
# ------------------------------------------------------------------
@router.get("/ai/hf/status")
async def get_hf_ai_status(request: Request) -> JSONResponse:
    from backend.services.hf_ai import get_hf_status

    override = request.headers.get("X-HF-Token")
    return JSONResponse(content=sanitize_for_json(get_hf_status(override_token=override)))


@router.post("/ai/hf/sentiment")
async def post_hf_sentiment(request: Request) -> JSONResponse:
    from backend.services.hf_ai import DEFAULT_SENTIMENT_MODEL, analyze_headlines_finbert
    from backend.services.news_fetcher import fetch_corporate_news

    body = await request.json() if (await request.body()) else {}
    headlines = body.get("headlines") if isinstance(body, dict) else None
    symbol = str(body.get("symbol", "")).strip().upper() if isinstance(body, dict) else ""
    model = str(body.get("model") or DEFAULT_SENTIMENT_MODEL) if isinstance(body, dict) else DEFAULT_SENTIMENT_MODEL
    override = request.headers.get("X-HF-Token")

    if not isinstance(headlines, list) or len(headlines) == 0:
        if symbol:
            news_payload = await fetch_corporate_news(force=False)
            items = news_payload.get("items", [])
            matched = [it["title"] for it in items if symbol in (it.get("matchedSymbols") or [])]
            headlines = matched[:8] if matched else [it["title"] for it in items[:5]]
        else:
            headlines = []

    try:
        res = await asyncio.to_thread(analyze_headlines_finbert, headlines, model, override)
        status_code = 200 if res.get("ok") else 401
        return JSONResponse(status_code=status_code, content=sanitize_for_json(res))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Hugging Face FinBERT call failed: {exc}") from exc


@router.post("/ai/hf/analyze")
async def post_hf_analyze(request: Request) -> JSONResponse:
    from backend.services.fundamentals import fetch_single_fundamental
    from backend.services.hf_ai import DEFAULT_LLM_MODEL, analyze_stock_with_llm
    from backend.services.news_fetcher import fetch_corporate_news

    body = await request.json() if (await request.body()) else {}
    if not isinstance(body, dict) or not str(body.get("symbol", "")).strip():
        raise HTTPException(status_code=422, detail="Field 'symbol' is required.")

    symbol, _ = config.resolve_symbol_alias(str(body["symbol"]))
    model = str(body.get("model") or DEFAULT_LLM_MODEL)
    override = request.headers.get("X-HF-Token")
    supplied_ctx = body.get("context") if isinstance(body.get("context"), dict) else {}

    # Enrich automatically with real fundamentals & matched recent news if caller didn't pass them
    ctx_payload = dict(supplied_ctx)
    if "fundamentals" not in ctx_payload:
        fund = await asyncio.to_thread(fetch_single_fundamental, symbol)
        if fund:
            ctx_payload["fundamentals"] = {
                k: fund.get(k)
                for k in (
                    "companyName", "sector", "industry", "price", "marketCapCr",
                    "bookValue", "pb", "trailingPe", "forwardPe", "eps",
                    "roePct", "rocePct", "debtToEquity", "operatingMarginPct",
                    "revenueGrowthPct", "earningsGrowthPct", "dividendYieldPct",
                    "targetMeanPrice", "recommendationKey",
                )
                if fund.get(k) is not None
            }
    if "headlines" not in ctx_payload:
        try:
            news_payload = await fetch_corporate_news(force=False)
            items = news_payload.get("items", [])
            matched = [it["title"] for it in items if symbol in (it.get("matchedSymbols") or [])]
            ctx_payload["headlines"] = matched[:6]
        except Exception:
            ctx_payload["headlines"] = []

    try:
        res = await asyncio.to_thread(analyze_stock_with_llm, symbol, ctx_payload, model, override)
        status_code = 200 if res.get("ok") else 401
        return JSONResponse(status_code=status_code, content=sanitize_for_json(res))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Hugging Face LLM call failed: {exc}") from exc
