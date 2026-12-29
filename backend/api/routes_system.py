"""System control, feed mode, replay, universe, and settings REST endpoints."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Request

from backend import config
from backend.schemas import (
    AppSettings,
    InstrumentInfo,
    ModeRequest,
    ReplayControlRequest,
    SystemStatus,
    UniverseAddRequest,
)

router = APIRouter(prefix="/api/system", tags=["system"])


def _get_ctx(request: Request) -> Any:
    return request.app.state.ctx


@router.get("/status", response_model=SystemStatus)
async def get_system_status(request: Request) -> SystemStatus:
    ctx = _get_ctx(request)
    return await ctx.hub.get_status()


@router.post("/mode", response_model=SystemStatus)
async def set_system_mode(request: Request, body: ModeRequest) -> SystemStatus:
    ctx = _get_ctx(request)
    status = await ctx.hub.set_mode(body.mode)
    settings = ctx.db.get_settings()
    settings = settings.model_copy(update={"mode": body.mode})
    ctx.db.save_settings(settings)
    ctx.invalidate_caches()
    await ctx.ws_manager.broadcast_event("status", status.model_dump(mode="json"), meta=status.meta)
    return status


@router.post("/replay", response_model=SystemStatus)
async def control_replay(request: Request, body: ReplayControlRequest) -> SystemStatus:
    ctx = _get_ctx(request)
    status = await ctx.hub.control_replay(
        action=body.action, speed=body.speed, scenario=body.scenario
    )
    settings = ctx.db.get_settings()
    updates: dict[str, Any] = {}
    if body.speed is not None:
        updates["replay_speed"] = body.speed
    if body.scenario is not None:
        updates["replay_scenario"] = body.scenario
    if updates:
        ctx.db.save_settings(settings.model_copy(update=updates))
    ctx.invalidate_caches()
    await ctx.ws_manager.broadcast_event("status", status.model_dump(mode="json"), meta=status.meta)
    return status


@router.post("/refresh", response_model=SystemStatus)
async def force_refresh(request: Request) -> SystemStatus:
    ctx = _get_ctx(request)
    status = await ctx.hub.force_refresh()
    ctx.invalidate_caches()
    await ctx.ws_manager.broadcast_event("status", status.model_dump(mode="json"), meta=status.meta)
    return status


@router.get("/universe")
async def get_universe(request: Request) -> dict[str, Any]:
    ctx = _get_ctx(request)
    symbols = await ctx.hub.get_universe()
    return {
        "symbols": [item.model_dump(mode="json") for item in symbols],
        "count": len(symbols),
    }


@router.post("/universe", response_model=InstrumentInfo, status_code=201)
async def add_universe_symbol(request: Request, body: UniverseAddRequest) -> InstrumentInfo:
    ctx = _get_ctx(request)
    try:
        validated_sym = config.validate_universe_symbol(body.symbol)
        canon, _ = config.resolve_symbol_alias(validated_sym)
        canon = config.validate_universe_symbol(canon)
        clean_bse = config.validate_bse_code(body.bse_code)
        clean_name = config.sanitize_universe_text(
            body.company_name,
            field_name="company_name",
            max_len=config.UNIVERSE_COMPANY_NAME_MAX_LEN,
        )
        clean_sector = (
            config.sanitize_universe_text(
                body.sector,
                field_name="sector",
                max_len=config.UNIVERSE_SECTOR_MAX_LEN,
            )
            or "Custom"
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    existing = {item.symbol for item in await ctx.hub.get_universe()}
    if canon in existing:
        raise HTTPException(
            status_code=409,
            detail=f"Symbol '{canon}' is already in the tracked universe.",
        )

    try:
        info = await ctx.hub.add_universe_symbol(
            canon,
            bse_code=clean_bse,
            company_name=clean_name,
            sector=clean_sector,
            is_fno=body.is_fno,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    # Persist custom addition & un-remove if previously removed
    custom: list[dict[str, Any]] = ctx.db.get_kv("custom_universe", [])
    custom = [c for c in custom if c.get("symbol") != canon]
    custom.append(
        {
            "symbol": canon,
            "bse_code": clean_bse,
            "company_name": clean_name or canon,
            "sector": clean_sector,
            "is_fno": body.is_fno,
        }
    )
    ctx.db.set_kv("custom_universe", custom)

    removed: list[str] = ctx.db.get_kv("removed_universe", [])
    if canon in removed:
        removed = [s for s in removed if s != canon]
        ctx.db.set_kv("removed_universe", removed)

    ctx.invalidate_caches()
    return info


@router.delete("/universe/{symbol}")
async def remove_universe_symbol(request: Request, symbol: str) -> dict[str, Any]:
    ctx = _get_ctx(request)
    canon, _ = config.resolve_symbol_alias(symbol)
    ok = await ctx.hub.remove_universe_symbol(canon)
    if not ok:
        raise HTTPException(status_code=404, detail=f"Symbol '{canon}' not found in universe.")

    custom: list[dict[str, Any]] = ctx.db.get_kv("custom_universe", [])
    custom = [c for c in custom if c.get("symbol") != canon]
    ctx.db.set_kv("custom_universe", custom)

    removed: list[str] = ctx.db.get_kv("removed_universe", [])
    if canon not in removed and canon in config.UNIVERSE_BY_SYMBOL:
        removed.append(canon)
        ctx.db.set_kv("removed_universe", removed)

    ctx.invalidate_caches()
    return {"deleted": True, "symbol": canon}


@router.get("/settings", response_model=AppSettings)
async def get_settings(request: Request) -> AppSettings:
    ctx = _get_ctx(request)
    return ctx.db.get_settings()


@router.patch("/settings", response_model=AppSettings)
async def update_settings(request: Request, body: dict[str, Any]) -> AppSettings:
    ctx = _get_ctx(request)
    current = ctx.db.get_settings()
    merged_data = current.model_dump()
    allowed_fields = set(AppSettings.model_fields.keys())
    unknown = set(body.keys()) - allowed_fields
    if unknown:
        raise HTTPException(
            status_code=422, detail=f"Unknown setting field(s): {sorted(unknown)}"
        )
    merged_data.update(body)
    try:
        updated = AppSettings(**merged_data)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    ctx.db.save_settings(updated)

    # Apply live hub controls if changed
    if updated.mode != current.mode:
        await ctx.hub.set_mode(updated.mode)
    if (
        updated.replay_speed != current.replay_speed
        or updated.replay_scenario != current.replay_scenario
    ):
        await ctx.hub.control_replay(
            action="play" if ctx.hub.get_status_sync().replay_playing else "pause",
            speed=updated.replay_speed,
            scenario=updated.replay_scenario,
        )
    ctx.invalidate_caches()
    status = ctx.hub.get_status_sync()
    await ctx.ws_manager.broadcast_event("status", status.model_dump(mode="json"), meta=status.meta)
    return updated
