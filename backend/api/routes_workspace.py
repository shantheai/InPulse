"""Workspace REST endpoints: watchlists, alerts, charges calculator, and paper trading."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field

from backend import config
from backend.analytics.charges import calculate_position_size, calculate_trade_charges
from backend.schemas import (
    AlertMetric,
    AlertOperator,
    AlertRule,
    ChargeCalcRequest,
    ChargeCalcResponse,
    Exchange,
    ExitReason,
    PaperOrderRequest,
    PaperPosition,
    PaperSummary,
    TriggeredAlert,
    Watchlist,
)

IST = ZoneInfo(config.IST_TZ_NAME)
router = APIRouter(prefix="/api", tags=["workspace"])


def _get_ctx(request: Request) -> Any:
    return request.app.state.ctx


class WatchlistCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)


class WatchlistItemCreateRequest(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=32)
    exchange: Exchange = Exchange.NSE


class AlertRuleCreateRequest(BaseModel):
    symbol: str = Field(..., min_length=1, max_length=32)
    exchange: Exchange = Exchange.NSE
    metric: AlertMetric
    operator: AlertOperator
    threshold: float
    cooldown_sec: int = Field(default=300, ge=10)
    enabled: bool = True
    notes: Optional[str] = None


class AlertRulePatchRequest(BaseModel):
    symbol: Optional[str] = None
    exchange: Optional[Exchange] = None
    metric: Optional[AlertMetric] = None
    operator: Optional[AlertOperator] = None
    threshold: Optional[float] = None
    cooldown_sec: Optional[int] = Field(default=None, ge=10)
    enabled: Optional[bool] = None
    notes: Optional[str] = None


# ---------------------------------------------------------------------------
# Watchlists
# ---------------------------------------------------------------------------
@router.get("/watchlists")
async def list_watchlists(request: Request) -> dict[str, Any]:
    ctx = _get_ctx(request)
    wls = ctx.db.list_watchlists()
    return {"watchlists": [w.model_dump(mode="json") for w in wls]}


@router.post("/watchlists", response_model=Watchlist, status_code=201)
async def create_watchlist(request: Request, body: WatchlistCreateRequest) -> Watchlist:
    ctx = _get_ctx(request)
    try:
        return ctx.db.create_watchlist(body.name)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.delete("/watchlists/{watchlist_id}")
async def delete_watchlist(request: Request, watchlist_id: int) -> dict[str, Any]:
    ctx = _get_ctx(request)
    deleted = ctx.db.delete_watchlist(watchlist_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Watchlist {watchlist_id} not found.")
    return {"deleted": True, "id": watchlist_id}


@router.post("/watchlists/{watchlist_id}/items", response_model=Watchlist)
async def add_watchlist_item(
    request: Request, watchlist_id: int, body: WatchlistItemCreateRequest
) -> Watchlist:
    ctx = _get_ctx(request)
    if body.exchange == Exchange.MIXED:
        raise HTTPException(status_code=422, detail="Watchlist item exchange must be NSE or BSE.")
    try:
        ctx.db.add_watchlist_item(watchlist_id, body.symbol, body.exchange.value)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    wl = ctx.db.get_watchlist(watchlist_id)
    if wl is None:
        raise HTTPException(status_code=404, detail=f"Watchlist {watchlist_id} not found.")
    return wl


@router.delete("/watchlists/{watchlist_id}/items/{symbol}")
async def remove_watchlist_item(
    request: Request,
    watchlist_id: int,
    symbol: str,
    exchange: Optional[str] = Query(default=None),
) -> dict[str, Any]:
    ctx = _get_ctx(request)
    if exchange is not None:
        try:
            ex = Exchange(exchange.strip().upper()).value
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=f"Invalid exchange '{exchange}'.") from exc
    else:
        ex = None
    removed = ctx.db.remove_watchlist_item(watchlist_id, symbol, exchange=ex)
    if not removed:
        raise HTTPException(
            status_code=404,
            detail=f"Item '{symbol}' not found in watchlist {watchlist_id}.",
        )
    canon, _ = config.resolve_symbol_alias(symbol)
    return {"deleted": True, "watchlist_id": watchlist_id, "symbol": canon}


# ---------------------------------------------------------------------------
# Alerts
# ---------------------------------------------------------------------------
@router.get("/alerts/rules")
async def list_alert_rules(request: Request) -> dict[str, Any]:
    ctx = _get_ctx(request)
    rules = ctx.db.list_alert_rules()
    return {"rules": [r.model_dump(mode="json") for r in rules]}


@router.post("/alerts/rules", response_model=AlertRule, status_code=201)
async def create_alert_rule(request: Request, body: AlertRuleCreateRequest) -> AlertRule:
    ctx = _get_ctx(request)
    if body.exchange == Exchange.MIXED:
        raise HTTPException(status_code=422, detail="Alert rule exchange must be NSE or BSE.")
    rule = AlertRule(
        symbol=body.symbol,
        exchange=body.exchange,
        metric=body.metric,
        operator=body.operator,
        threshold=body.threshold,
        cooldown_sec=body.cooldown_sec,
        enabled=body.enabled,
        notes=body.notes,
    )
    try:
        return ctx.db.create_alert_rule(rule)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.patch("/alerts/rules/{rule_id}", response_model=AlertRule)
async def update_alert_rule(
    request: Request, rule_id: int, body: AlertRulePatchRequest
) -> AlertRule:
    ctx = _get_ctx(request)
    updates = body.model_dump(exclude_unset=True)
    try:
        updated = ctx.db.update_alert_rule(rule_id, updates)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Alert rule {rule_id} not found.")
    ctx.alert_engine.reset_rule_state(rule_id)
    return updated


@router.delete("/alerts/rules/{rule_id}")
async def delete_alert_rule(request: Request, rule_id: int) -> dict[str, Any]:
    ctx = _get_ctx(request)
    deleted = ctx.db.delete_alert_rule(rule_id)
    if not deleted:
        raise HTTPException(status_code=404, detail=f"Alert rule {rule_id} not found.")
    ctx.alert_engine.reset_rule_state(rule_id)
    return {"deleted": True, "id": rule_id}


@router.get("/alerts/log")
async def list_alert_log(
    request: Request,
    limit: int = Query(default=50, ge=1, le=500),
) -> dict[str, Any]:
    ctx = _get_ctx(request)
    alerts = ctx.db.list_triggered_alerts(limit=limit)
    return {"alerts": [a.model_dump(mode="json") for a in alerts]}


@router.post("/alerts/log/{alert_id}/ack", response_model=TriggeredAlert)
async def ack_alert(request: Request, alert_id: int) -> TriggeredAlert:
    ctx = _get_ctx(request)
    acked = ctx.alert_engine.acknowledge(alert_id)
    if acked is None:
        raise HTTPException(status_code=404, detail=f"Triggered alert {alert_id} not found.")
    return acked


# ---------------------------------------------------------------------------
# Risk & Indian Statutory Charges Calculator
# ---------------------------------------------------------------------------
@router.post("/calculator/charges", response_model=ChargeCalcResponse)
async def calculate_charges(request: Request, body: ChargeCalcRequest) -> ChargeCalcResponse:
    ctx = _get_ctx(request)
    if body.exchange == Exchange.MIXED:
        raise HTTPException(status_code=422, detail="Exchange must be NSE or BSE.")

    settings = ctx.db.get_settings()
    trade_date = (
        body.trade_date
        or settings.bse_date_override
        or datetime.now(timezone.utc).astimezone(IST).date().isoformat()
    )

    try:
        if body.capital is not None and body.stop_loss is not None:
            sizing = calculate_position_size(
                capital=body.capital,
                risk_pct=body.risk_pct,
                entry=body.entry,
                stop_loss=body.stop_loss,
                target=body.target,
                exit_price=body.exit,
                side=body.side.value,
                exchange=body.exchange.value,
                leverage=body.leverage,
                brokerage_mode=body.brokerage_mode,
                broker_flat_cap=body.broker_flat_cap,
                broker_pct=body.broker_pct,
                trade_date=trade_date,
            )
            if body.qty is not None and body.qty != sizing["qty"]:
                recomputed = calculate_trade_charges(
                    entry=body.entry,
                    qty=body.qty,
                    exit_price=body.exit,
                    side=body.side.value,
                    exchange=body.exchange.value,
                    brokerage_mode=body.brokerage_mode,
                    broker_flat_cap=body.broker_flat_cap,
                    broker_pct=body.broker_pct,
                    trade_date=trade_date,
                    stop_loss=body.stop_loss,
                )
                for key in (
                    "recommended_qty",
                    "qty_by_risk",
                    "qty_by_margin",
                    "risk_amount",
                    "risk_per_share",
                    "expected_reward",
                ):
                    recomputed[key] = sizing.get(key)
                return ChargeCalcResponse(**recomputed)
            return ChargeCalcResponse(**sizing)

        if body.qty is None:
            raise HTTPException(
                status_code=422,
                detail="Provide either 'qty' or both 'capital' and 'stop_loss'.",
            )

        res = calculate_trade_charges(
            entry=body.entry,
            qty=body.qty,
            exit_price=body.exit,
            side=body.side.value,
            exchange=body.exchange.value,
            brokerage_mode=body.brokerage_mode,
            broker_flat_cap=body.broker_flat_cap,
            broker_pct=body.broker_pct,
            trade_date=trade_date,
            stop_loss=body.stop_loss,
        )
        return ChargeCalcResponse(**res)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


# ---------------------------------------------------------------------------
# Paper Trading & Journal
# ---------------------------------------------------------------------------
@router.get("/paper/summary", response_model=PaperSummary)
async def get_paper_summary(request: Request) -> PaperSummary:
    ctx = _get_ctx(request)
    quotes_map = await ctx.get_quotes_map()
    meta = ctx.hub.get_status_sync().meta
    return ctx.paper_engine.get_summary(meta=meta, quotes=quotes_map)


@router.post("/paper/orders", response_model=PaperPosition, status_code=201)
async def place_paper_order(request: Request, body: PaperOrderRequest) -> PaperPosition:
    ctx = _get_ctx(request)
    if body.exchange == Exchange.MIXED:
        raise HTTPException(status_code=422, detail="Paper order exchange must be NSE or BSE.")
    canon, _ = config.resolve_symbol_alias(body.symbol)
    quotes = await ctx.hub.get_quotes(exchange=body.exchange, symbols=[canon])
    live_quote = next((q for q in quotes if q.symbol == canon), None)
    if live_quote is None:
        raise HTTPException(
            status_code=404,
            detail=f"No live/replay quote available for '{body.symbol}' ({body.exchange.value}).",
        )
    try:
        pos = ctx.paper_engine.place_order(body, live_quote)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    meta = ctx.hub.get_status_sync().meta.model_copy(update={"exchange": body.exchange})
    summary = ctx.paper_engine.get_summary(meta=meta, quotes=await ctx.get_quotes_map())
    await ctx.ws_manager.broadcast_event(
        "paper_update",
        {"action": "OPEN", "position": pos.model_dump(mode="json"), "summary": summary.model_dump(mode="json")},
        meta=meta,
    )
    return pos


@router.post("/paper/positions/{position_id}/close", response_model=PaperPosition)
async def close_paper_position(request: Request, position_id: int) -> PaperPosition:
    ctx = _get_ctx(request)
    pos = ctx.db.get_paper_position(position_id)
    if pos is None:
        raise HTTPException(status_code=404, detail=f"Paper position {position_id} not found.")
    if pos.status != "OPEN":
        raise HTTPException(status_code=409, detail=f"Paper position {position_id} is already CLOSED.")
    quotes = await ctx.hub.get_quotes(exchange=pos.exchange, symbols=[pos.symbol])
    live_quote = next((q for q in quotes if q.symbol == pos.symbol), None)
    exit_ltp = (
        float(live_quote.ltp)
        if live_quote is not None and live_quote.ltp > 0
        else float(pos.current_ltp or pos.entry_price)
    )
    src = live_quote.source if live_quote is not None else pos.source
    try:
        closed = ctx.paper_engine.close_position(
            position_id, exit_ltp, reason=ExitReason.MANUAL, source=src
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    meta = ctx.hub.get_status_sync().meta.model_copy(update={"exchange": pos.exchange})
    summary = ctx.paper_engine.get_summary(meta=meta, quotes=await ctx.get_quotes_map())
    await ctx.ws_manager.broadcast_event(
        "paper_update",
        {"action": "CLOSE", "position": closed.model_dump(mode="json"), "summary": summary.model_dump(mode="json")},
        meta=meta,
    )
    return closed


@router.get("/paper/export.csv")
async def export_paper_csv(request: Request) -> Response:
    ctx = _get_ctx(request)
    csv_text = ctx.paper_engine.export_csv()
    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": 'attachment; filename="inpulse_paper_journal.csv"',
            "Cache-Control": "no-store",
        },
    )
