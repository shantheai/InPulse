"""IN-PULSE FastAPI Application — REST API, WebSocket /ws/stream, and SPA serving."""

from __future__ import annotations

import asyncio
import logging
import time
import os
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Optional
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from backend import config
from backend.analytics.indicators import compute_all_indicators
from backend.analytics.signals import (
    compute_insight,
    generate_signals_for_series,
    resolve_signal_status,
    should_deduplicate_signal,
)
from backend.api import routes_ai, routes_market, routes_system, routes_workspace
from backend.db import Database, utc_ms_now
from backend.ingestion.hub import MarketDataHub
from backend.schemas import (
    BiasLabel,
    CandleResponse,
    DataSource,
    Exchange,
    FeedMode,
    IndicatorSeries,
    InsightSummary,
    OverlaySeries,
    ProvenanceMeta,
    Quote,
    ScannerRow,
    SignalRecord,
    SignalStatus,
    WSEnvelope,
)
from backend.services.alert_engine import AlertEngine
from backend.services.paper_engine import PaperEngine
from backend.services.ws_manager import ClientSession, WSManager, sanitize_for_json

logger = logging.getLogger(__name__)
IST = ZoneInfo(config.IST_TZ_NAME)


def _safe_mode(raw: str) -> FeedMode:
    try:
        return FeedMode(raw.strip().upper())
    except ValueError:
        return FeedMode.AUTO


class AppContext:
    """Single shared runtime container wiring DB, Hub, AlertEngine, PaperEngine, and WSManager."""

    def __init__(self) -> None:
        self.db = Database()
        settings = self.db.get_settings()
        # Honor INPULSE_DEFAULT_MODE env override when no persisted setting overrides default?
        # Persisted app_settings wins once saved; otherwise fallback to config.DEFAULT_MODE.
        saved_settings_raw = self.db.get_kv("app_settings")
        env_mode = os.environ.get("INPULSE_DEFAULT_MODE", config.DEFAULT_MODE)
        initial_mode = (
            settings.mode
            if isinstance(saved_settings_raw, dict) and "mode" in saved_settings_raw
            else _safe_mode(env_mode)
        )
        self.hub = MarketDataHub(mode=initial_mode, replay_seed=config.REPLAY_SEED)
        self.alert_engine = AlertEngine(self.db)
        self.paper_engine = PaperEngine(self.db)
        self.ws_manager = WSManager(on_count_change=self.hub.set_ws_client_count)
        self.ws_manager.set_meta_provider(lambda: self.hub.get_status_sync().meta)

        self._event_queue: asyncio.Queue[WSEnvelope] = asyncio.Queue(maxsize=256)
        self._consumer_task: Optional[asyncio.Task[None]] = None

        # Lightweight in-memory analytics caches
        self.cached_insights: dict[str, dict[str, Any]] = {}
        self._scanner_cache: dict[str, tuple[float, list[ScannerRow]]] = {}
        self._last_analytics_ts: float = 0.0
        self._last_candle_push_ts: float = 0.0
        self._settings_applied = False

    def invalidate_caches(self) -> None:
        self._scanner_cache.clear()
        self.cached_insights.clear()

    async def restore_persisted_state(self) -> None:
        """Restore saved settings and custom universe edits from SQLite."""
        if self._settings_applied:
            return
        self._settings_applied = True
        settings = self.db.get_settings()
        saved_raw = self.db.get_kv("app_settings")
        if isinstance(saved_raw, dict):
            await self.hub.control_replay(
                action="play" if settings.mode in (FeedMode.REPLAY, FeedMode.SIMULATION) else "pause",
                speed=settings.replay_speed,
                scenario=settings.replay_scenario,
            )

        removed_list: list[str] = self.db.get_kv("removed_universe", [])
        for sym in removed_list:
            await self.hub.remove_universe_symbol(sym)

        custom_list: list[dict[str, Any]] = self.db.get_kv("custom_universe", [])
        for entry in custom_list:
            sym = entry.get("symbol")
            if sym:
                await self.hub.add_universe_symbol(
                    str(sym),
                    bse_code=entry.get("bse_code"),
                    company_name=entry.get("company_name"),
                    sector=str(entry.get("sector", "Custom")),
                    is_fno=bool(entry.get("is_fno", False)),
                )

    async def start(self) -> None:
        db_ok = bool(self.db.health_check().get("ok"))
        self.hub.set_db_ok(db_ok)
        await self.restore_persisted_state()
        self.hub.subscribe_events(self._event_queue)
        await self.hub.start()
        await self.ws_manager.start()
        self._consumer_task = asyncio.create_task(self._consume_hub_events(), name="hub-consumer")
        # Warm initial scanner/insights cache non-blockingly in replay/sim
        if self.hub.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            await self._refresh_analytics_and_signals()

    async def stop(self) -> None:
        if self._consumer_task is not None:
            self._consumer_task.cancel()
            try:
                await self._consumer_task
            except asyncio.CancelledError:
                pass
            self._consumer_task = None
        self.hub.unsubscribe_events(self._event_queue)
        await self.ws_manager.stop()
        await self.hub.stop()
        self.db.close()

    async def get_quotes_map(self) -> dict[tuple[str, str], Quote]:
        out: dict[tuple[str, str], Quote] = {}
        for ex in (Exchange.NSE, Exchange.BSE):
            quotes = await self.hub.get_quotes(exchange=ex)
            for q in quotes:
                out[(q.symbol, q.exchange.value)] = q
        return out

    async def build_candle_response(
        self, symbol: str, exchange: Exchange, tf: str = "5m", limit: int = 300
    ) -> CandleResponse:
        raw = await self.hub.get_candles(symbol=symbol, exchange=exchange, tf=tf, limit=limit)
        bars = raw.bars
        ind_res = compute_all_indicators(bars, prev_day_ohlc=raw.prev_day_ohlc)
        meta = raw.meta or self.hub.get_status_sync().meta.model_copy(update={"exchange": exchange})
        status = self.hub.get_status_sync()
        m_state = (
            "REPLAY"
            if meta.source == DataSource.HISTORICAL_REPLAY
            else (
                "SIMULATION"
                if meta.source == DataSource.SIMULATION
                else status.market_clock.market_state.value
            )
        )
        insight_dict = compute_insight(
            bars,
            ind_res,
            prev_day_ohlc=raw.prev_day_ohlc,
            market_state=m_state,
            ignore_time_window=(meta.source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION)),
        )
        series_sigs_raw = generate_signals_for_series(
            bars,
            symbol=raw.symbol,
            exchange=exchange.value,
            prev_day_ohlc=raw.prev_day_ohlc,
            source=meta.source.value,
            timeframe=tf,
            market_state=m_state,
            ignore_time_window=(meta.source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION)),
        )
        series_sigs = [SignalRecord(**s) for s in series_sigs_raw[-30:]]
        # Persist newly generated signals (deduplicated)
        min_conf = self.db.get_settings().signal_min_confidence
        for sig in series_sigs:
            if sig.confidence >= min_conf:
                self.db.upsert_signal(sig)

        # Update cached insight for scanner/alerts
        latest = ind_res.get("latest", {})
        self.cached_insights[raw.symbol] = {
            "rsi14": latest.get("rsi14"),
            "rvol": latest.get("rvol"),
            "vwap": latest.get("vwap"),
            "supertrend_dir": latest.get("supertrend_dir"),
            "adx14": latest.get("adx14"),
            "orb_status": (ind_res.get("overlays", {}).get("orb_15m") or {}).get("status"),
            "bias_score": insight_dict.get("bias_score", 0.0),
            "bias_label": insight_dict.get("bias_label", "NEUTRAL"),
            "squeeze_active": bool(latest.get("bb_squeeze_active", False)),
            "setup": insight_dict.get("setup"),
        }

        return CandleResponse(
            symbol=raw.symbol,
            exchange=exchange,
            tf=tf,
            bars=bars,
            overlays=OverlaySeries(**ind_res["overlays"]),
            indicators=IndicatorSeries(**ind_res["indicators"]),
            insight=InsightSummary(**insight_dict),
            signals=series_sigs,
            alias_notice=raw.alias_notice,
            meta=meta,
        )

    async def build_candle_ws_update(
        self, symbol: str, exchange: str, tf: str
    ) -> Optional[tuple[dict[str, Any], ProvenanceMeta]]:
        ex = Exchange(exchange)
        raw = await self.hub.get_candles(symbol=symbol, exchange=ex, tf=tf, limit=120)
        if not raw.bars:
            return None
        ind_res = compute_all_indicators(raw.bars, prev_day_ohlc=raw.prev_day_ohlc)
        meta = raw.meta or self.hub.get_status_sync().meta.model_copy(update={"exchange": ex})
        m_state = (
            "REPLAY"
            if meta.source == DataSource.HISTORICAL_REPLAY
            else (
                "SIMULATION"
                if meta.source == DataSource.SIMULATION
                else self.hub.get_status_sync().market_clock.market_state.value
            )
        )
        insight_dict = compute_insight(
            raw.bars,
            ind_res,
            prev_day_ohlc=raw.prev_day_ohlc,
            market_state=m_state,
            ignore_time_window=(meta.source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION)),
        )
        last_bar = raw.bars[-1]
        latest = ind_res.get("latest", {})
        payload = {
            "symbol": raw.symbol,
            "exchange": exchange,
            "tf": tf,
            "bar": last_bar.model_dump(mode="json"),
            "latest": latest,
            "insight": insight_dict,
        }
        return payload, meta

    async def compute_scanner_rows(
        self,
        exchange: Exchange = Exchange.NSE,
        filter_by: str = "ALL",
        sort_by: str = "bias_score",
        direction: str = "desc",
    ) -> list[ScannerRow]:
        ex_key = exchange.value
        now_mono = time.monotonic()
        cached = self._scanner_cache.get(ex_key)
        if cached and (now_mono - cached[0]) < 3.5:
            base_rows = list(cached[1])
        else:
            quotes = await self.hub.get_quotes(exchange=exchange)
            spreads = await self.hub.get_spreads()
            spread_by_sym = {s.symbol: s for s in spreads}
            universe_by_sym = {u.symbol: u for u in await self.hub.get_universe()}
            status = self.hub.get_status_sync()
            m_state = (
                "REPLAY"
                if self.hub.mode == FeedMode.REPLAY
                else (
                    "SIMULATION"
                    if self.hub.mode == FeedMode.SIMULATION
                    else status.market_clock.market_state.value
                )
            )
            use_replay_bars = self.hub.mode in (FeedMode.REPLAY, FeedMode.SIMULATION)

            base_rows = []
            for q in quotes:
                info = universe_by_sym.get(q.symbol)
                cached_ins = self.cached_insights.get(q.symbol)
                if use_replay_bars or (cached_ins is None and self.hub.mode == FeedMode.AUTO):
                    # Compute local indicators from replay engine bars (non-blocking, fast)
                    try:
                        bars = self.hub.replay_engine.get_candles(q.symbol, exchange, tf="5m", limit=90)
                        prev_ohlc = self.hub.replay_engine.get_prev_day_ohlc(q.symbol)
                    except Exception:
                        bars, prev_ohlc = [], None
                    if bars:
                        ind_res = compute_all_indicators(bars, prev_day_ohlc=prev_ohlc)
                        ins = compute_insight(
                            bars,
                            ind_res,
                            prev_day_ohlc=prev_ohlc,
                            market_state=m_state,
                            ignore_time_window=True,
                        )
                        latest = ind_res.get("latest", {})
                        cached_ins = {
                            "rsi14": latest.get("rsi14"),
                            "rvol": latest.get("rvol"),
                            "vwap": latest.get("vwap"),
                            "supertrend_dir": latest.get("supertrend_dir"),
                            "adx14": latest.get("adx14"),
                            "orb_status": (ind_res.get("overlays", {}).get("orb_15m") or {}).get("status"),
                            "bias_score": ins.get("bias_score", 0.0),
                            "bias_label": ins.get("bias_label", "NEUTRAL"),
                            "squeeze_active": bool(latest.get("bb_squeeze_active", False)),
                            "setup": ins.get("setup"),
                        }
                        self.cached_insights[q.symbol] = cached_ins

                ins_data = cached_ins or {}
                vwap_val = q.vwap if q.vwap is not None else ins_data.get("vwap")
                vwap_diff_pct = (
                    round(((q.ltp - vwap_val) / vwap_val) * 100.0, 3)
                    if vwap_val and vwap_val > 0
                    else None
                )
                setup_data = ins_data.get("setup") or {}
                sp = spread_by_sym.get(q.symbol)
                turnover_cr = (
                    round(q.turnover / 1e7, 2)
                    if q.turnover is not None
                    else round((q.ltp * q.volume) / 1e7, 2)
                    if q.volume
                    else None
                )
                base_rows.append(
                    ScannerRow(
                        symbol=q.symbol,
                        exchange=exchange,
                        company_name=q.company_name or (info.company_name if info else q.symbol),
                        sector=q.sector or (info.sector if info else None),
                        is_fno=bool(q.is_fno or (info.is_fno if info else False)),
                        ltp=q.ltp,
                        pct_change=q.pct_change,
                        volume=q.volume,
                        turnover_cr=turnover_cr,
                        rvol=ins_data.get("rvol"),
                        rsi14=ins_data.get("rsi14"),
                        vwap=vwap_val,
                        vwap_diff_pct=vwap_diff_pct,
                        supertrend_dir=ins_data.get("supertrend_dir"),
                        adx14=ins_data.get("adx14"),
                        orb_status=ins_data.get("orb_status"),
                        bias_score=float(ins_data.get("bias_score", 0.0)),
                        bias_label=BiasLabel(str(ins_data.get("bias_label", "NEUTRAL"))),
                        active_setup=setup_data.get("setup_type") if isinstance(setup_data, dict) else None,
                        setup_direction=setup_data.get("direction") if isinstance(setup_data, dict) else None,
                        setup_rr=setup_data.get("rr_t1") if isinstance(setup_data, dict) else None,
                        nse_bse_spread_pct=sp.spread_pct if sp else None,
                        spread_async=bool(sp.async_quotes) if sp else False,
                        source=q.source,
                    )
                )
            self._scanner_cache[ex_key] = (now_mono, base_rows)

        flt = filter_by.strip().upper()
        if flt == "BULLISH":
            rows = [r for r in base_rows if r.bias_label in (BiasLabel.BULLISH, BiasLabel.STRONG_BULLISH)]
        elif flt == "STRONG_BULLISH":
            rows = [r for r in base_rows if r.bias_label == BiasLabel.STRONG_BULLISH]
        elif flt == "BEARISH":
            rows = [r for r in base_rows if r.bias_label in (BiasLabel.BEARISH, BiasLabel.STRONG_BEARISH)]
        elif flt == "STRONG_BEARISH":
            rows = [r for r in base_rows if r.bias_label == BiasLabel.STRONG_BEARISH]
        elif flt == "VWAP_ABOVE":
            rows = [r for r in base_rows if r.vwap_diff_pct is not None and r.vwap_diff_pct > 0]
        elif flt == "VWAP_BELOW":
            rows = [r for r in base_rows if r.vwap_diff_pct is not None and r.vwap_diff_pct < 0]
        elif flt == "HIGH_RVOL":
            rows = [r for r in base_rows if r.rvol is not None and r.rvol >= 1.5]
        elif flt == "ORB_BREAKOUT":
            rows = [
                r for r in base_rows if r.orb_status in ("BREAKOUT_LONG", "BREAKOUT_SHORT")
            ]
        elif flt == "SUPERTREND_BULL":
            rows = [r for r in base_rows if r.supertrend_dir == 1]
        elif flt == "SUPERTREND_BEAR":
            rows = [r for r in base_rows if r.supertrend_dir == -1]
        elif flt == "ACTIVE_SETUP":
            rows = [r for r in base_rows if r.active_setup is not None]
        elif flt == "FNO":
            rows = [r for r in base_rows if r.is_fno]
        else:
            rows = list(base_rows)

        allowed_sorts = {
            "symbol",
            "ltp",
            "pct_change",
            "volume",
            "turnover_cr",
            "rvol",
            "rsi14",
            "vwap_diff_pct",
            "adx14",
            "bias_score",
            "nse_bse_spread_pct",
            "setup_rr",
        }
        sort_key = sort_by if sort_by in allowed_sorts else "bias_score"
        reverse = direction.lower() != "asc"

        def _sort_val(row: ScannerRow) -> tuple[int, Any]:
            val = getattr(row, sort_key, None)
            if val is None:
                return (1, 0)
            if isinstance(val, str):
                return (0, val)
            return (0, float(val))

        rows.sort(key=_sort_val, reverse=reverse)
        return rows

    async def _refresh_analytics_and_signals(self) -> list[SignalRecord]:
        """Refresh lightweight cached insights, persist new signals, and resolve active ones."""
        newly_persisted: list[SignalRecord] = []
        status = self.hub.get_status_sync()
        meta = status.meta
        settings = self.db.get_settings()
        use_replay = self.hub.mode in (FeedMode.REPLAY, FeedMode.SIMULATION)
        now_ist = datetime.now(timezone.utc).astimezone(IST)
        m_state = (
            "REPLAY"
            if self.hub.mode == FeedMode.REPLAY
            else (
                "SIMULATION"
                if self.hub.mode == FeedMode.SIMULATION
                else status.market_clock.market_state.value
            )
        )

        # Resolve existing ACTIVE signals against latest quotes
        quotes = await self.hub.get_quotes(exchange=Exchange.NSE)
        q_by_sym = {q.symbol: q for q in quotes}
        active_sigs = self.db.list_signals(status="ACTIVE", limit=200)
        for sig in active_sigs:
            q = q_by_sym.get(sig.symbol)
            if q is None:
                continue
            new_status, res_price, hit_lvl = resolve_signal_status(
                sig.model_dump(mode="json"),
                bar_high=q.ltp,
                bar_low=q.ltp,
                bar_close=q.ltp,
                now_ist=now_ist,
            )
            if new_status != SignalStatus.ACTIVE.value:
                pnl_pct: Optional[float] = None
                if res_price is not None and sig.entry_zone.ref > 0:
                    raw_pct = ((res_price - sig.entry_zone.ref) / sig.entry_zone.ref) * 100.0
                    pnl_pct = round(raw_pct if sig.direction.value == "LONG" else -raw_pct, 3)
                self.db.update_signal_resolution(
                    sig.id,
                    status=new_status,
                    hit_level=hit_lvl,
                    resolved_price=res_price,
                    resolved_at_ist=now_ist.isoformat(),
                    outcome_pnl_pct=pnl_pct,
                )

        # Refresh insights & detect new setups across universe
        existing_dicts = [s.model_dump(mode="json") for s in self.db.list_signals(status="ACTIVE", limit=200)]
        for item in await self.hub.get_universe():
            if not use_replay:
                continue
            try:
                bars = self.hub.replay_engine.get_candles(item.symbol, Exchange.NSE, tf="5m", limit=90)
                prev_ohlc = self.hub.replay_engine.get_prev_day_ohlc(item.symbol)
            except Exception:
                continue
            if len(bars) < 20:
                continue
            ind_res = compute_all_indicators(bars, prev_day_ohlc=prev_ohlc)
            ins = compute_insight(
                bars,
                ind_res,
                prev_day_ohlc=prev_ohlc,
                market_state=m_state,
                ignore_time_window=True,
            )
            latest = ind_res.get("latest", {})
            self.cached_insights[item.symbol] = {
                "rsi14": latest.get("rsi14"),
                "rvol": latest.get("rvol"),
                "vwap": latest.get("vwap"),
                "supertrend_dir": latest.get("supertrend_dir"),
                "adx14": latest.get("adx14"),
                "orb_status": (ind_res.get("overlays", {}).get("orb_15m") or {}).get("status"),
                "bias_score": ins.get("bias_score", 0.0),
                "bias_label": ins.get("bias_label", "NEUTRAL"),
                "squeeze_active": bool(latest.get("bb_squeeze_active", False)),
                "setup": ins.get("setup"),
            }
            setup = ins.get("setup")
            if isinstance(setup, dict) and int(setup.get("confidence", 0)) >= settings.signal_min_confidence:
                sig_id = f"{item.symbol}_{setup['setup_type']}_{setup['direction']}_{int(bars[-1].time)}"
                cand = {
                    "id": sig_id,
                    "symbol": item.symbol,
                    "exchange": "NSE",
                    "direction": setup["direction"],
                    "setup_type": setup["setup_type"],
                    "timeframe": "5m",
                    "confidence": int(setup["confidence"]),
                    "bias_score": float(ins.get("bias_score", 0.0)),
                    "entry_zone": setup["entry_zone"],
                    "stop_loss": float(setup["stop_loss"]),
                    "target_1": float(setup["target_1"]),
                    "target_2": float(setup["target_2"]),
                    "rr_t1": float(setup["rr_t1"]),
                    "rr_t2": float(setup["rr_t2"]),
                    "invalidation": str(setup["invalidation"]),
                    "rationale": str(setup["rationale"]),
                    "factors": ins["factors"],
                    "status": "ACTIVE",
                    "created_at_ist": now_ist.isoformat(),
                    "created_at_ms": utc_ms_now(),
                    "source": meta.source.value,
                }
                if not should_deduplicate_signal(existing_dicts, cand, cooldown_minutes=20):
                    rec = SignalRecord(**cand)
                    if self.db.upsert_signal(rec):
                        newly_persisted.append(rec)
                        existing_dicts.append(rec.model_dump(mode="json"))

        self._scanner_cache.pop("NSE", None)
        return newly_persisted

    async def _consume_hub_events(self) -> None:
        while True:
            env = await self._event_queue.get()
            try:
                # 1. Forward hub envelope directly to WS clients
                await self.ws_manager.broadcast_envelope(env)

                if env.type != "tick_batch":
                    continue

                quotes_map = await self.get_quotes_map()
                meta = env.meta or self.hub.get_status_sync().meta

                # 2. Periodic analytics + signals refresh (~4s throttle)
                new_sigs: list[SignalRecord] = []
                now_mono = time.monotonic()
                if (now_mono - self._last_analytics_ts) >= 4.0:
                    self._last_analytics_ts = now_mono
                    new_sigs = await self._refresh_analytics_and_signals()
                    if new_sigs:
                        await self.ws_manager.broadcast_event(
                            "signals",
                            {"signals": [s.model_dump(mode="json") for s in new_sigs]},
                            meta=meta,
                        )

                # 3. Alert rules evaluation
                spreads = await self.hub.get_spreads()
                spreads_map = {s.symbol: s for s in spreads}
                fired = self.alert_engine.evaluate_tick(
                    quotes=quotes_map,
                    insights=self.cached_insights,
                    spreads=spreads_map,
                    signals=new_sigs,
                )
                for alert in fired:
                    await self.ws_manager.broadcast_event(
                        "alert_triggered",
                        alert.model_dump(mode="json"),
                        meta=meta,
                    )

                # 4. Paper trading MTM + auto SL/Target check
                closed_positions, mtm_changed = self.paper_engine.on_quotes_update(quotes_map)
                if closed_positions or mtm_changed:
                    summary = self.paper_engine.get_summary(meta=meta, quotes=quotes_map)
                    await self.ws_manager.broadcast_event(
                        "paper_update",
                        {
                            "closed": [p.model_dump(mode="json") for p in closed_positions],
                            "summary": summary.model_dump(mode="json"),
                        },
                        meta=meta,
                    )

                # 5. Subscribed candle_update pushes (~2s throttle)
                if self.ws_manager.client_count > 0 and (now_mono - self._last_candle_push_ts) >= 2.0:
                    self._last_candle_push_ts = now_mono
                    await self.ws_manager.broadcast_candle_updates(self.build_candle_ws_update)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("Hub event consumer error: %s", exc)


def create_app() -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        ctx = AppContext()
        app.state.ctx = ctx
        await ctx.start()
        try:
            yield
        finally:
            await ctx.stop()

    app = FastAPI(
        title=config.APP_NAME,
        version=config.APP_VERSION,
        description=config.APP_TAGLINE,
        lifespan=lifespan,
    )

    # CORS for localhost/127.0.0.1 origins
    app.add_middleware(
        CORSMiddleware,
        allow_origin_regex=r"^(https?://(localhost|127\.0\.0\.1)(:\d+)?|capacitor://localhost)$",
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # Security headers middleware
    @app.middleware("http")
    async def add_security_headers(request: Request, call_next: Any) -> Any:
        response = await call_next(request)
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        return response

    # Exception safety (never leak raw stack traces)
    @app.exception_handler(Exception)
    async def unhandled_exception_handler(request: Request, exc: Exception) -> JSONResponse:
        if isinstance(exc, HTTPException):
            return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})
        logger.exception("Unhandled error on %s %s", request.method, request.url.path)
        return JSONResponse(
            status_code=500,
            content={"detail": "Internal server error."},
        )

    # API routers
    app.include_router(routes_market.router)
    app.include_router(routes_workspace.router)
    app.include_router(routes_system.router)
    app.include_router(routes_ai.router)

    # WebSocket endpoint
    @app.websocket("/ws/stream")
    async def ws_stream(ws: WebSocket) -> None:
        ctx: AppContext = ws.app.state.ctx
        session = await ctx.ws_manager.connect(ws)
        try:
            # Send immediate status greeting
            status = ctx.hub.get_status_sync()
            await ctx.ws_manager.send_envelope(
                ws,
                WSEnvelope(
                    type="status",
                    ts=utc_ms_now(),
                    source=status.active_source,
                    seq=ctx.ws_manager._next_seq(),
                    is_live=status.meta.is_live,
                    meta=status.meta,
                    payload=sanitize_for_json(status.model_dump(mode="json")),
                ),
            )
            # Send initial tick_batch snapshot immediately so clients see live data right away
            quotes = await ctx.hub.get_quotes(exchange=Exchange.NSE)
            if quotes:
                await ctx.ws_manager.send_envelope(
                    ws,
                    WSEnvelope(
                        type="tick_batch",
                        ts=utc_ms_now(),
                        source=quotes[0].source,
                        seq=ctx.ws_manager._next_seq(),
                        is_live=status.meta.is_live,
                        meta=status.meta,
                        payload=sanitize_for_json(
                            {"quotes": [q.model_dump(mode="json") for q in quotes]}
                        ),
                    ),
                )

            async def _on_sub(sub_session: ClientSession) -> None:
                res = await ctx.build_candle_ws_update(
                    sub_session.symbol, sub_session.exchange, sub_session.timeframe
                )
                if res is not None:
                    payload, meta = res
                    await ctx.ws_manager.send_envelope(
                        ws,
                        WSEnvelope(
                            type="candle_update",
                            ts=utc_ms_now(),
                            source=meta.source,
                            seq=ctx.ws_manager._next_seq(),
                            is_live=meta.is_live,
                            meta=meta,
                            payload=sanitize_for_json(payload),
                        ),
                    )

            while True:
                raw_text = await ws.receive_text()
                await ctx.ws_manager.handle_client_message(ws, raw_text, on_subscribe=_on_sub)
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            logger.debug("WebSocket error: %s", exc)
        finally:
            await ctx.ws_manager.disconnect(ws)

    # Explicit JSON 404 catch-all for unknown /api/* paths (must precede SPA fallback)
    @app.api_route("/api/{full_path:path}", methods=["GET", "POST", "PUT", "PATCH", "DELETE"])
    async def api_not_found(full_path: str) -> JSONResponse:
        return JSONResponse(status_code=404, content={"detail": f"API route '/api/{full_path}' not found."})

    # Compiled SPA static files & history fallback
    dist_dir: Path = config.FRONTEND_DIST_DIR.resolve()
    assets_dir = dist_dir / "assets"
    if assets_dir.is_dir():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    async def serve_spa(full_path: str) -> Any:
        if full_path.startswith("ws/"):
            raise HTTPException(status_code=404, detail="Not found.")
        index_file = dist_dir / "index.html"
        if not dist_dir.is_dir() or not index_file.is_file():
            return JSONResponse(
                status_code=200,
                content={
                    "app": config.APP_NAME,
                    "version": config.APP_VERSION,
                    "message": "Frontend build not found at frontend/dist/. API is online at /api/health.",
                },
            )
        if full_path:
            candidate = (dist_dir / full_path).resolve()
            if str(candidate).startswith(str(dist_dir)) and candidate.is_file():
                return FileResponse(str(candidate))
        return FileResponse(str(index_file))

    return app


app = create_app()
