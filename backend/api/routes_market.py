"""Market data, analytics, scanner, signals, spreads, and health REST endpoints."""

from __future__ import annotations

import logging
from typing import Any, Literal, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from backend import config
from backend.analytics.charges import evaluate_spread_cost_viability
from backend.ingestion.base import IngestionError
from backend.schemas import (
    CandleResponse,
    Exchange,
    MarketSnapshot,
    QuoteDetail,
    SignalStats,
)
from backend.services.ws_manager import VALID_TIMEFRAMES, sanitize_for_json

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api", tags=["market"])


def _get_ctx(request: Request) -> Any:
    return request.app.state.ctx


def _parse_exchange(raw: str) -> Exchange:
    try:
        ex = Exchange(raw.strip().upper())
    except ValueError as exc:
        raise HTTPException(
            status_code=422, detail=f"Invalid exchange '{raw}'. Expected NSE or BSE."
        ) from exc
    if ex == Exchange.MIXED:
        raise HTTPException(
            status_code=422, detail="Exchange MIXED is not supported for this endpoint."
        )
    return ex


async def _symbol_in_universe(ctx: Any, canon_symbol: str) -> bool:
    return any(item.symbol == canon_symbol for item in await ctx.hub.get_universe())


@router.get("/health")
async def get_health(request: Request) -> dict[str, Any]:
    ctx = _get_ctx(request)
    status = ctx.hub.get_status_sync()
    db_health = ctx.db.health_check()
    return sanitize_for_json(
        {
            "status": "ok" if db_health.get("ok") else "degraded",
            "uptime_sec": status.uptime_sec,
            "db_ok": bool(db_health.get("ok")),
            "db_journal_mode": db_health.get("journal_mode"),
            "ws_clients": ctx.ws_manager.client_count,
            "market_session": status.market_clock.market_state.value,
            "data_source": status.active_source.value,
            "mode": status.mode.value,
            "is_live": status.meta.is_live,
        }
    )


@router.get("/snapshot", response_model=MarketSnapshot)
async def get_snapshot(request: Request) -> MarketSnapshot:
    ctx = _get_ctx(request)
    snap = await ctx.hub.get_snapshot()
    persisted_signals = ctx.db.list_signals(status="ALL", limit=30)
    active_alerts = ctx.db.list_triggered_alerts(limit=20, unacked_only=True)
    snap = snap.model_copy(
        update={
            "signals": persisted_signals,
            "active_alerts": active_alerts,
            "status": ctx.hub.get_status_sync(),
        }
    )
    return snap


@router.get("/quotes")
async def get_quotes(
    request: Request,
    exchange: str = Query(default="NSE"),
    symbols: Optional[str] = Query(default=None),
) -> JSONResponse:
    ctx = _get_ctx(request)
    ex = _parse_exchange(exchange)
    sym_list: Optional[list[str]] = None
    alias_notices: dict[str, str] = {}
    if symbols:
        sym_list = []
        for raw in symbols.split(","):
            s = raw.strip()
            if not s:
                continue
            canon, notice = config.resolve_symbol_alias(s)
            sym_list.append(canon)
            if notice:
                alias_notices[s.upper()] = notice
    quotes = await ctx.hub.get_quotes(exchange=ex, symbols=sym_list)
    spreads = await ctx.hub.get_spreads()
    meta = ctx.hub.get_status_sync().meta.model_copy(update={"exchange": ex})
    payload: dict[str, Any] = {
        "quotes": [q.model_dump(mode="json") for q in quotes],
        "spreads": [s.model_dump(mode="json") for s in spreads],
        "meta": meta.model_dump(mode="json"),
    }
    if alias_notices:
        payload["alias_notices"] = alias_notices
    return JSONResponse(content=sanitize_for_json(payload))


@router.get("/quote-detail", response_model=QuoteDetail)
async def get_quote_detail(
    request: Request,
    symbol: str = Query(..., min_length=1),
    exchange: str = Query(default="NSE"),
) -> QuoteDetail:
    ctx = _get_ctx(request)
    ex = _parse_exchange(exchange)
    canon, alias_notice = config.resolve_symbol_alias(symbol)
    if not await _symbol_in_universe(ctx, canon):
        raise HTTPException(
            status_code=404,
            detail=f"Unknown symbol '{symbol.strip().upper()}' (canonical: '{canon}').",
        )
    try:
        detail = await ctx.hub.get_quote_detail(symbol, ex)
    except IngestionError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    if alias_notice and not detail.alias_notice:
        detail = detail.model_copy(update={"alias_notice": alias_notice})
    return detail


@router.get("/candles", response_model=CandleResponse)
async def get_candles(
    request: Request,
    symbol: str = Query(..., min_length=1),
    exchange: str = Query(default="NSE"),
    tf: str = Query(default="5m"),
    limit: int = Query(default=300, ge=1, le=1000),
) -> JSONResponse:
    ctx = _get_ctx(request)
    ex = _parse_exchange(exchange)
    if tf not in VALID_TIMEFRAMES:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid timeframe '{tf}'. Expected one of {sorted(VALID_TIMEFRAMES)}.",
        )
    canon, _ = config.resolve_symbol_alias(symbol)
    if not await _symbol_in_universe(ctx, canon):
        raise HTTPException(
            status_code=404,
            detail=f"Unknown symbol '{symbol.strip().upper()}' (canonical: '{canon}').",
        )
    resp = await ctx.build_candle_response(symbol=symbol, exchange=ex, tf=tf, limit=limit)
    return JSONResponse(content=sanitize_for_json(resp.model_dump(mode="json")))


@router.get("/scanner")
async def get_scanner(
    request: Request,
    exchange: str = Query(default="NSE"),
    filter: str = Query(default="ALL"),
    sort: str = Query(default="bias_score"),
    dir: Literal["asc", "desc"] = Query(default="desc"),
) -> JSONResponse:
    ctx = _get_ctx(request)
    ex = _parse_exchange(exchange)
    rows = await ctx.compute_scanner_rows(
        exchange=ex, filter_by=filter, sort_by=sort, direction=dir
    )
    meta = ctx.hub.get_status_sync().meta.model_copy(update={"exchange": ex})
    return JSONResponse(
        content=sanitize_for_json(
            {
                "rows": [r.model_dump(mode="json") for r in rows],
                "exchange": ex.value,
                "total": len(rows),
                "filter": filter.upper(),
                "sort": sort,
                "dir": dir,
                "meta": meta.model_dump(mode="json"),
            }
        )
    )


@router.get("/signals")
async def get_signals(
    request: Request,
    status: str = Query(default="ALL"),
    limit: int = Query(default=50, ge=1, le=500),
    symbol: Optional[str] = Query(default=None),
) -> JSONResponse:
    ctx = _get_ctx(request)
    st = status.strip().upper()
    valid_statuses = {"ALL", "ACTIVE", "TARGET_HIT", "STOPPED_OUT", "EXPIRED"}
    if st not in valid_statuses:
        raise HTTPException(
            status_code=422,
            detail=f"Invalid signal status '{status}'. Expected one of {sorted(valid_statuses)}.",
        )
    sigs = ctx.db.list_signals(status=st, limit=limit, symbol=symbol)
    counts = ctx.db.get_signal_counts()
    resolved = counts["TARGET_HIT"] + counts["STOPPED_OUT"]
    total = sum(counts.values())
    win_rate = round((counts["TARGET_HIT"] / resolved) * 100.0, 2) if resolved > 0 else None
    stats = SignalStats(
        total=total,
        active=counts["ACTIVE"],
        target_hit=counts["TARGET_HIT"],
        stopped_out=counts["STOPPED_OUT"],
        expired=counts["EXPIRED"],
        win_rate_pct=win_rate,
    )
    meta = ctx.hub.get_status_sync().meta
    return JSONResponse(
        content=sanitize_for_json(
            {
                "signals": [s.model_dump(mode="json") for s in sigs],
                "stats": stats.model_dump(mode="json"),
                "meta": meta.model_dump(mode="json"),
            }
        )
    )


@router.get("/spreads")
async def get_spreads(request: Request) -> JSONResponse:
    ctx = _get_ctx(request)
    raw_spreads = await ctx.hub.get_spreads()
    settings = ctx.db.get_settings()
    trade_date = ctx.paper_engine._effective_trade_date()
    enriched = []
    for sp in raw_spreads:
        try:
            viability = evaluate_spread_cost_viability(
                nse_ltp=sp.nse_ltp,
                bse_ltp=sp.bse_ltp,
                qty=100,
                trade_date=trade_date,
                brokerage_mode=settings.brokerage_mode,
            )
            rt_cost_pct = float(viability.get("round_trip_cost_pct", sp.round_trip_cost_pct))
            cost_viable = (not sp.delayed_comparison) and (not sp.async_quotes) and bool(
                viability.get("cost_viable", False)
            )
            enriched.append(
                sp.model_copy(
                    update={
                        "round_trip_cost_pct": round(rt_cost_pct, 4),
                        "cost_viable": cost_viable,
                    }
                )
            )
        except Exception:
            enriched.append(sp)
    meta = ctx.hub.get_status_sync().meta.model_copy(update={"exchange": Exchange.MIXED})
    return JSONResponse(
        content=sanitize_for_json(
            {
                "spreads": [s.model_dump(mode="json") for s in enriched],
                "meta": meta.model_dump(mode="json"),
            }
        )
    )


@router.get("/news")
async def get_corporate_news(refresh: int = Query(default=0)) -> JSONResponse:
    from backend.services.news_fetcher import fetch_corporate_news

    payload = await fetch_corporate_news(force=bool(refresh))
    return JSONResponse(content=sanitize_for_json(payload))


@router.get("/security-master")
async def get_security_master(
    request: Request,
    q: str = Query(default=""),
    series: str = Query(default="ALL"),
    limit: int = Query(default=100, ge=1, le=3000),
    refresh: int = Query(default=0),
) -> JSONResponse:
    from backend.services.security_master import fetch_security_master

    ctx = _get_ctx(request)
    counts = ctx.db.get_security_master_counts()
    if refresh or counts["total"] == 0:
        all_rows = await fetch_security_master(force=bool(refresh))
        if all_rows:
            ctx.db.upsert_security_master(all_rows)
            counts = ctx.db.get_security_master_counts()
    filtered = ctx.db.search_security_master(q=q, series=series, limit=limit)
    return JSONResponse(
        content=sanitize_for_json({
            "total": counts["total"],
            "counts": counts,
            "count": len(filtered),
            "items": filtered,
            "storage": "SQLITE_SECURITY_MASTER",
        })
    )


@router.post("/security-master/sync")
async def sync_security_master(request: Request) -> JSONResponse:
    from backend.services.security_master import fetch_security_master

    ctx = _get_ctx(request)
    rows = await fetch_security_master(force=True)
    upserted = ctx.db.upsert_security_master(rows) if rows else 0
    return JSONResponse(
        content=sanitize_for_json({
            "synced": upserted,
            "counts": ctx.db.get_security_master_counts(),
        })
    )


@router.get("/fundamentals")
async def get_all_fundamentals(refresh: int = Query(default=0)) -> JSONResponse:
    import asyncio
    from backend.services.fundamentals import fetch_all_fundamentals

    payload = await asyncio.to_thread(fetch_all_fundamentals, bool(refresh))
    return JSONResponse(content=sanitize_for_json(payload))


@router.get("/fundamentals/{symbol}")
async def get_stock_fundamental(symbol: str) -> JSONResponse:
    import asyncio
    from backend.services.fundamentals import fetch_single_fundamental

    canon, _ = config.resolve_symbol_alias(symbol)
    rec = await asyncio.to_thread(fetch_single_fundamental, canon)
    if rec is None:
        raise HTTPException(status_code=404, detail=f"Fundamentals unavailable for {canon}.")
    return JSONResponse(content=sanitize_for_json(rec))

