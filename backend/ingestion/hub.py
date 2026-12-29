"""Shared MarketDataHub: single asyncio polling/tick task, hybrid NSE+Yahoo merge, and coalescer."""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from typing import Any, Callable, Optional

from backend.config import (
    ASYNC_QUOTE_THRESHOLD_SEC,
    CHARGE_RATES,
    DEFAULT_MODE,
    REPLAY_SEED,
    TRACKED_INDICES,
    UNIVERSE_COMPANY_NAME_MAX_LEN,
    UNIVERSE_SECTOR_MAX_LEN,
    UNIVERSE_STOCKS,
    WS_COALESCE_MS,
    get_equity_tick_size,
    get_exchange_txn_rate,
    resolve_symbol_alias,
    sanitize_universe_text,
    validate_bse_code,
    validate_universe_symbol,
)
from backend.ingestion.base import (
    CircuitOpenError,
    IngestionError,
    RawCandlesResult,
    UpstreamBlockedError,
    compute_market_breadth,
    compute_sector_performance,
    round_price,
    utc_ms_now,
)
from backend.ingestion.bse_client import BSEClient
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter, TTLCache
from backend.ingestion.market_clock import get_market_clock
from backend.ingestion.nse_client import NSEClient
from backend.ingestion.replay_engine import ReplayEngine
from backend.schemas import (
    DataSource,
    Exchange,
    FeedMode,
    FiiDiiEntry,
    GiftNiftyInfo,
    IndexQuote,
    InstrumentInfo,
    MarketBreadth,
    MarketSnapshot,
    MarketState,
    MoverItem,
    ProvenanceMeta,
    Quote,
    QuoteDetail,
    ReplayScenario,
    SectorPerformance,
    SpreadRow,
    SystemStatus,
    WSEnvelope,
    build_provenance_meta,
)

logger = logging.getLogger(__name__)


def _estimate_round_trip_cost_pct(trade_date: Optional[str] = None, notional: float = 100_000.0) -> float:
    """Fast standalone estimate of round-trip NSE+BSE intraday statutory cost %."""
    buy_val = notional
    sell_val = notional
    turnover = buy_val + sell_val
    brok = 2.0 * min(float(CHARGE_RATES["broker_flat_cap"]), float(CHARGE_RATES["broker_pct"]) * notional)
    stt = float(CHARGE_RATES["stt_sell_rate"]) * sell_val
    stamp = float(CHARGE_RATES["stamp_duty_buy_rate"]) * buy_val
    nse_txn = get_exchange_txn_rate("NSE", trade_date) * buy_val
    bse_txn = get_exchange_txn_rate("BSE", trade_date) * sell_val
    sebi = float(CHARGE_RATES["sebi_turnover_rate"]) * turnover
    gst = float(CHARGE_RATES["gst_rate"]) * (brok + nse_txn + bse_txn + sebi)
    total = brok + stt + stamp + nse_txn + bse_txn + sebi + gst
    return round((total / notional) * 100.0, 4)


def _parse_mode(mode: FeedMode | str) -> FeedMode:
    if isinstance(mode, FeedMode):
        return mode
    clean = str(mode).strip().upper()
    try:
        return FeedMode(clean)
    except ValueError:
        return FeedMode.AUTO


def _parse_exchange(exchange: Exchange | str) -> Exchange:
    if isinstance(exchange, Exchange):
        return exchange
    clean = str(exchange).strip().upper()
    if clean == "BSE":
        return Exchange.BSE
    if clean == "MIXED":
        return Exchange.MIXED
    return Exchange.NSE


def _parse_scenario(scenario: ReplayScenario | str) -> ReplayScenario:
    if isinstance(scenario, ReplayScenario):
        return scenario
    return ReplayScenario(str(scenario).strip().upper())


class MarketDataHub:
    """Single shared ingestion & streaming hub managing live NSE, BSE, Yahoo, and Replay."""

    def __init__(
        self,
        *,
        mode: Optional[FeedMode | str] = None,
        replay_seed: int = REPLAY_SEED,
        nse_client: Optional[NSEClient] = None,
        bse_client: Optional[BSEClient] = None,
        yahoo_client: Optional[Any] = None,
        replay_engine: Optional[ReplayEngine] = None,
        clock_fn: Callable[[Optional[datetime]], Any] = get_market_clock,
        coalesce_ms: int = WS_COALESCE_MS,
    ) -> None:
        self.mode: FeedMode = _parse_mode(mode if mode is not None else DEFAULT_MODE)
        self._clock_fn = clock_fn
        self._coalesce_sec = max(0.25, min(0.50, coalesce_ms / 1000.0))

        self.rate_limiter = TokenBucketRateLimiter()
        self.cache = TTLCache()
        self.nse_client = nse_client or NSEClient(
            rate_limiter=self.rate_limiter,
            cache=self.cache,
            circuit_breaker=CircuitBreaker(provider="nse"),
        )
        self.bse_client = bse_client or BSEClient(
            rate_limiter=self.rate_limiter,
            cache=self.cache,
            circuit_breaker=CircuitBreaker(provider="bse"),
        )
        if yahoo_client is None:
            from backend.ingestion.yahoo_client import YahooFinanceClient

            self.yahoo_client = YahooFinanceClient(
                rate_limiter=self.rate_limiter,
                cache=self.cache,
                circuit_breaker=CircuitBreaker(provider="yahoo"),
            )
        else:
            self.yahoo_client = yahoo_client

        init_source = (
            DataSource.SIMULATION if self.mode == FeedMode.SIMULATION else DataSource.HISTORICAL_REPLAY
        )
        self._universe: dict[str, dict[str, Any]] = {
            item["symbol"]: dict(item) for item in UNIVERSE_STOCKS
        }
        self.replay_engine = replay_engine or ReplayEngine(
            seed=replay_seed,
            source=init_source,
            universe=list(self._universe.values()),
        )
        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            self.replay_engine.set_source(
                DataSource.SIMULATION if self.mode == FeedMode.SIMULATION else DataSource.HISTORICAL_REPLAY
            )
            self.replay_engine.play()

        # In-memory normalized live/merged state
        self._indices: dict[str, IndexQuote] = {}
        self._nse_quotes: dict[str, Quote] = {}
        self._bse_quotes: dict[str, Quote] = {}
        self._gift_nifty: Optional[GiftNiftyInfo] = None
        self._fii_dii: list[FiiDiiEntry] = []
        self._breadth: Optional[MarketBreadth] = None
        self._turnover: list[dict[str, Any]] = []
        self._gainers: list[MoverItem] = []
        self._losers: list[MoverItem] = []
        self._volume_gainers: list[MoverItem] = []
        self._most_active: list[MoverItem] = []

        self._active_source: DataSource = (
            DataSource.SIMULATION
            if self.mode == FeedMode.SIMULATION
            else (DataSource.HISTORICAL_REPLAY if self.mode == FeedMode.REPLAY else DataSource.NSE_LIVE)
        )
        self._fallback_reason: Optional[str] = None
        self._last_live_success_ms: Optional[int] = None
        self._last_latency_ms: int = 0
        self._stale: bool = self.mode in (FeedMode.AUTO, FeedMode.LIVE_ONLY)
        self._started_at: float = time.monotonic()
        self._ws_client_count: int = 0
        self._db_ok: bool = True

        # Streaming pub/sub + coalescer
        self._subscribers: set[asyncio.Queue] = set()
        self._pending_ticks: dict[str, Quote] = {}
        self._pending_events: list[tuple[str, dict[str, Any]]] = []
        self._seq: int = 0
        self._running: bool = False
        self._task: Optional[asyncio.Task[None]] = None
        self._last_flush_ts: float = 0.0
        self._last_nse_poll: float = 0.0
        self._last_movers_poll: float = 0.0
        self._last_fiidii_poll: float = 0.0
        self._last_yahoo_poll: float = 0.0
        self._last_replay_tick: float = 0.0
        self._yahoo_batch_cursor: int = 0
        self._poll_lock = asyncio.Lock()

        # Pre-seed replay state so snapshot/candles are immediately meaningful even before first poll
        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            self._sync_from_replay()

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------
    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._started_at = time.monotonic()
        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            self._sync_from_replay()
        self._task = asyncio.create_task(self._run_loop(), name="market-data-hub")

    async def stop(self) -> None:
        self._running = False
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
        self.nse_client.close()
        self.bse_client.close()
        if hasattr(self.yahoo_client, "aclose"):
            await self.yahoo_client.aclose()

    def set_ws_client_count(self, count: int) -> None:
        self._ws_client_count = max(0, int(count))

    def set_db_ok(self, ok: bool) -> None:
        self._db_ok = bool(ok)

    # ------------------------------------------------------------------
    # Subscriber Broadcast (Coalesced, Non-Blocking)
    # ------------------------------------------------------------------
    def subscribe_events(self, queue: asyncio.Queue) -> None:
        self._subscribers.add(queue)

    def unsubscribe_events(self, queue: asyncio.Queue) -> None:
        self._subscribers.discard(queue)

    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _build_meta(
        self,
        *,
        source: Optional[DataSource] = None,
        exchange: Exchange = Exchange.NSE,
        delay_minutes: int = 0,
        latency_ms: Optional[int] = None,
        stale: Optional[bool] = None,
        fallback_reason: Optional[str] = None,
        as_of: Optional[datetime] = None,
    ) -> ProvenanceMeta:
        clock = self._clock_fn(None)
        src = source if source is not None else self._active_source
        is_stale = self._stale if stale is None else stale
        lat = self._last_latency_ms if latency_ms is None else latency_ms
        reason = self._fallback_reason if fallback_reason is None else fallback_reason
        return build_provenance_meta(
            source=src,
            market_state=clock.market_state,
            exchange=exchange,
            delay_minutes=delay_minutes,
            market_sub_phase=clock.market_sub_phase,
            as_of=as_of,
            latency_ms=max(0, int(lat)),
            stale=is_stale,
            fallback_reason=reason,
        )

    def _publish_envelope(
        self,
        event_type: str,
        payload: dict[str, Any],
        *,
        source: Optional[DataSource] = None,
        exchange: Exchange = Exchange.NSE,
        delay_minutes: int = 0,
    ) -> None:
        if not self._subscribers:
            return
        meta = self._build_meta(source=source, exchange=exchange, delay_minutes=delay_minutes)
        env = WSEnvelope(
            type=event_type,  # type: ignore[arg-type]
            ts=utc_ms_now(),
            source=meta.source,
            seq=self._next_seq(),
            is_live=meta.is_live,
            meta=meta,
            payload=payload,
        )
        for q in list(self._subscribers):
            try:
                q.put_nowait(env)
            except asyncio.QueueFull:
                # Drop oldest item to keep real-time consumers fresh without blocking hub
                try:
                    _ = q.get_nowait()
                    q.put_nowait(env)
                except (asyncio.QueueEmpty, asyncio.QueueFull):
                    pass

    def _queue_ticks(self, quotes: list[Quote]) -> None:
        for q in quotes:
            key = f"{q.exchange.value}:{q.symbol}"
            self._pending_ticks[key] = q

    def _flush_pending(self) -> None:
        if self._pending_ticks:
            batch = [q.model_dump(mode="json") for q in self._pending_ticks.values()]
            src = next(iter(self._pending_ticks.values())).source
            self._pending_ticks.clear()
            self._publish_envelope("tick_batch", {"quotes": batch}, source=src, exchange=Exchange.MIXED)
        if self._pending_events:
            events = self._pending_events
            self._pending_events = []
            for ev_type, payload in events:
                self._publish_envelope(ev_type, payload)
        self._last_flush_ts = time.monotonic()

    # ------------------------------------------------------------------
    # Background Loop
    # ------------------------------------------------------------------
    async def _run_loop(self) -> None:
        # Kick off an immediate initial refresh
        try:
            await self.force_refresh()
        except Exception as exc:
            logger.warning("Initial hub refresh failed: %s", exc)

        while self._running:
            now = time.monotonic()
            try:
                if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
                    if self.replay_engine.playing:
                        tick_interval = max(0.25, 1.0 / float(self.replay_engine.speed))
                        if (now - self._last_replay_tick) >= tick_interval:
                            ticks = 1 if self.replay_engine.speed <= 2 else (2 if self.replay_engine.speed == 5 else 3)
                            quotes = self.replay_engine.step(ticks=ticks)
                            self._sync_from_replay()
                            self._queue_ticks(quotes)
                            self._last_replay_tick = now
                else:
                    # AUTO or LIVE_ONLY
                    if (now - self._last_nse_poll) >= 12.0:
                        await self._poll_nse_core()
                        self._last_nse_poll = now
                    if (now - self._last_movers_poll) >= 25.0:
                        await self._poll_nse_movers()
                        self._last_movers_poll = now
                    if (now - self._last_fiidii_poll) >= 300.0:
                        await self._poll_nse_fiidii()
                        self._last_fiidii_poll = now
                    if (now - self._last_yahoo_poll) >= 10.0:
                        await self._poll_yahoo_slice()
                        self._last_yahoo_poll = now
                    if self.mode == FeedMode.AUTO and self._should_fallback_to_replay():
                        self._activate_replay_fallback()
                        if (now - self._last_replay_tick) >= 1.0:
                            quotes = self.replay_engine.step(ticks=1)
                            self._sync_from_replay()
                            self._queue_ticks(quotes)
                            self._last_replay_tick = now

                if (now - self._last_flush_ts) >= self._coalesce_sec:
                    self._flush_pending()

            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.debug("Hub loop error: %s", exc)

            await asyncio.sleep(0.20)

    def _should_fallback_to_replay(self) -> bool:
        nse_open = self.nse_client.health_snapshot().circuit_state == "OPEN"
        yahoo_open = self.yahoo_client.health_snapshot().circuit_state == "OPEN"
        no_data = not self._nse_quotes and not self._indices
        return (nse_open and yahoo_open) or (no_data and (nse_open or yahoo_open))

    def _activate_replay_fallback(self) -> None:
        self._active_source = DataSource.HISTORICAL_REPLAY
        self._fallback_reason = "Live NSE and Yahoo feeds unavailable; serving anchored historical replay."
        self._stale = False
        self.replay_engine.set_source(DataSource.HISTORICAL_REPLAY)
        self.replay_engine.play()

    def _sync_from_replay(self) -> None:
        src = DataSource.SIMULATION if self.mode == FeedMode.SIMULATION else DataSource.HISTORICAL_REPLAY
        self.replay_engine.set_source(src)
        self._active_source = src
        self._stale = False
        if self.mode == FeedMode.REPLAY:
            self._fallback_reason = f"Replay mode ({self.replay_engine.scenario.value})"
        elif self.mode == FeedMode.SIMULATION:
            self._fallback_reason = f"Simulation mode ({self.replay_engine.scenario.value})"

        for ix in self.replay_engine.get_indices():
            self._indices[ix.name] = ix
        for q in self.replay_engine.get_quotes(Exchange.NSE):
            self._nse_quotes[q.symbol] = q
        for q in self.replay_engine.get_quotes(Exchange.BSE):
            self._bse_quotes[q.symbol] = q
        self._breadth = self.replay_engine.get_breadth()
        self._gift_nifty = self.replay_engine.get_gift_nifty()
        self._fii_dii = self.replay_engine.get_fii_dii()
        movers = self.replay_engine.get_movers()
        self._gainers = movers["gainers"]
        self._losers = movers["losers"]
        self._volume_gainers = movers["volume_shockers"]
        self._most_active = movers["most_active"]

    async def _poll_nse_core(self, bypass_cache: bool = False) -> bool:
        t0 = time.monotonic()
        any_ok = False
        try:
            _cap_status, gift, _raw = await self.nse_client.fetch_market_status(bypass_cache=bypass_cache)
            if gift is not None:
                self._gift_nifty = gift
            any_ok = True
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE marketStatus failed: %s", exc)

        try:
            indices, breadth = await self.nse_client.fetch_all_indices(bypass_cache=bypass_cache)
            if indices:
                for ix in indices:
                    self._indices[ix.name] = ix
                if breadth is not None:
                    self._breadth = breadth
                    self._pending_events.append(("breadth", breadth.model_dump(mode="json")))
                # Anchor replay engine to real NIFTY/BANKNIFTY/etc. prices
                anchor_map = {ix.name: ix.last for ix in indices if ix.name in ("NIFTY 50", "NIFTY BANK", "INDIA VIX", "NIFTY IT", "NIFTY FIN SERVICE", "NIFTY MIDCAP 100")}
                if anchor_map and self.mode == FeedMode.AUTO:
                    self.replay_engine.anchor_prices(anchor_map)
                any_ok = True
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE allIndices failed: %s", exc)

        if any_ok:
            self._last_latency_ms = int(round((time.monotonic() - t0) * 1000.0))
            self._last_live_success_ms = utc_ms_now()
            self._active_source = DataSource.NSE_LIVE
            self._stale = False
            self._fallback_reason = None
        else:
            if self.mode == FeedMode.LIVE_ONLY:
                self._stale = True
                self._fallback_reason = (
                    "NSE live polling failed; showing last cached data."
                    if self._last_live_success_ms is not None
                    else "NSE live feed unavailable; awaiting recovery."
                )
        return any_ok

    async def _poll_nse_movers(self, bypass_cache: bool = False) -> None:
        try:
            gl = await self.nse_client.fetch_gainers_losers(bypass_cache=bypass_cache)
            self._gainers = gl["gainers"]
            self._losers = gl["losers"]
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE gainers/losers failed: %s", exc)

        try:
            vg = await self.nse_client.fetch_volume_gainers(bypass_cache=bypass_cache)
            self._volume_gainers = vg
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE volume gainers failed: %s", exc)

        try:
            ma = await self.nse_client.fetch_most_active(bypass_cache=bypass_cache)
            self._most_active = ma
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE most active failed: %s", exc)

        try:
            self._turnover = await self.nse_client.fetch_turnover(bypass_cache=bypass_cache)
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE turnover failed: %s", exc)

    async def _poll_nse_fiidii(self, bypass_cache: bool = False) -> None:
        try:
            entries = await self.nse_client.fetch_fii_dii(bypass_cache=bypass_cache)
            if entries:
                self._fii_dii = entries
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("NSE fiidii failed: %s", exc)

    async def _poll_yahoo_slice(self, bypass_cache: bool = False, slice_size: int = 8) -> None:
        clock = self._clock_fn(None)
        market_open = bool(clock.is_continuous_open)

        # Always keep BSE SENSEX & missing indices populated from Yahoo (SENSEX explicitly 15m delayed!)
        for idx_cfg in TRACKED_INDICES:
            name = idx_cfg["name"]
            if name == "BSE SENSEX" or name not in self._indices or self._active_source == DataSource.YAHOO_FALLBACK:
                if name == "BSE SENSEX":
                    # Try circuit-broken direct BSE first; degrade fast on 403/OPEN
                    try:
                        bse_sx = await self.bse_client.fetch_sensex(bypass_cache=bypass_cache)
                        if bse_sx is not None:
                            self._indices[name] = bse_sx
                            continue
                    except (IngestionError, CircuitOpenError):
                        pass
                ix = await self.yahoo_client.fetch_index_quote(
                    idx_cfg, market_open=market_open, bypass_cache=bypass_cache
                )
                if ix is not None:
                    self._indices[name] = ix

        # Rotate bounded slice of universe stocks so we stay well within Yahoo rate limits
        syms = list(self._universe.keys())
        if not syms:
            return
        start = self._yahoo_batch_cursor % len(syms)
        batch_syms = [syms[(start + i) % len(syms)] for i in range(min(slice_size, len(syms)))]
        self._yahoo_batch_cursor = (start + slice_size) % len(syms)

        nse_items = [
            (s, self._universe[s].get("yahoo_nse") or f"{s}.NS", Exchange.NSE)
            for s in batch_syms
        ]
        nse_quotes = await self.yahoo_client.fetch_quotes_batch(
            nse_items, max_concurrency=4, market_open=market_open, bypass_cache=bypass_cache
        )
        if nse_quotes:
            for q in nse_quotes:
                self._nse_quotes[q.symbol] = q
            self._queue_ticks(nse_quotes)
            if self.nse_client.health_snapshot().circuit_state == "OPEN" or self._active_source != DataSource.NSE_LIVE:
                self._active_source = DataSource.YAHOO_FALLBACK
                self._fallback_reason = "NSE live unavailable; serving near-RT Yahoo .NS fallback (is_live=false)."
                self._stale = False
            if self._breadth is None:
                adv = sum(1 for q in self._nse_quotes.values() if q.pct_change > 0)
                dec = sum(1 for q in self._nse_quotes.values() if q.pct_change < 0)
                unc = len(self._nse_quotes) - adv - dec
                self._breadth = compute_market_breadth(adv, dec, unc, scope="Yahoo Universe")

        # Try direct BSE for first 3 symbols in slice; degrade to Yahoo .BO (15m delayed!)
        bse_quotes: list[Quote] = []
        for s in batch_syms[:3]:
            bse_code = self._universe[s].get("bse_code")
            if bse_code and self.bse_client.health_snapshot().circuit_state != "OPEN":
                try:
                    bq = await self.bse_client.fetch_quote(s, str(bse_code), bypass_cache=bypass_cache)
                    if bq is not None:
                        bse_quotes.append(bq)
                        continue
                except (IngestionError, CircuitOpenError):
                    pass
            if self.yahoo_client.health_snapshot().circuit_state == "OPEN":
                break
            ysym = self._universe[s].get("yahoo_bse") or f"{s}.BO"
            try:
                bq = await self.yahoo_client.fetch_quote(
                    ysym,
                    display_symbol=s,
                    exchange=Exchange.BSE,
                    market_open=market_open,
                    bypass_cache=bypass_cache,
                )
                bse_quotes.append(bq)
            except (IngestionError, CircuitOpenError):
                pass
        for bq in bse_quotes:
            self._bse_quotes[bq.symbol] = bq

    # ------------------------------------------------------------------
    # Public Async API (PROJECT.md § Backend ↔ Module Protocols)
    # ------------------------------------------------------------------
    async def force_refresh(self) -> SystemStatus:
        """Immediately refresh upstream feeds (or step replay if in REPLAY/SIMULATION)."""
        async with self._poll_lock:
            if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
                self._sync_from_replay()
                self._publish_envelope("status", self.get_status_sync().model_dump(mode="json"))
                return self.get_status_sync()

            nse_ok = await self._poll_nse_core(bypass_cache=True)
            await self._poll_nse_movers(bypass_cache=True)
            await self._poll_nse_fiidii(bypass_cache=True)
            await self._poll_yahoo_slice(bypass_cache=True, slice_size=10)
            now = time.monotonic()
            self._last_nse_poll = now
            self._last_movers_poll = now
            self._last_fiidii_poll = now
            self._last_yahoo_poll = now
            if not nse_ok and self.mode == FeedMode.AUTO and self._should_fallback_to_replay():
                self._activate_replay_fallback()
                self._sync_from_replay()
            status = self.get_status_sync()
            self._publish_envelope("status", status.model_dump(mode="json"))
            return status

    def get_status_sync(self) -> SystemStatus:
        clock = self._clock_fn(None)
        meta = self._build_meta()
        providers = [
            self.nse_client.health_snapshot(),
            self.bse_client.health_snapshot(),
            self.yahoo_client.health_snapshot(),
        ]
        in_replay = self._active_source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION)
        return SystemStatus(
            mode=self.mode,
            active_source=self._active_source,
            replay_playing=self.replay_engine.playing if in_replay else False,
            replay_speed=self.replay_engine.speed,
            replay_scenario=self.replay_engine.scenario,
            replay_progress_pct=self.replay_engine.progress_pct if in_replay else None,
            market_clock=clock,
            providers=providers,
            ws_clients=self._ws_client_count,
            uptime_sec=round(max(0.0, time.monotonic() - self._started_at), 2),
            db_ok=self._db_ok,
            universe_count=len(self._universe),
            meta=meta,
        )

    async def get_status(self) -> SystemStatus:
        return self.get_status_sync()

    async def set_mode(self, mode: FeedMode | str) -> SystemStatus:
        new_mode = _parse_mode(mode)
        self.mode = new_mode
        if new_mode == FeedMode.REPLAY:
            self.replay_engine.set_source(DataSource.HISTORICAL_REPLAY)
            self.replay_engine.play()
            self._sync_from_replay()
        elif new_mode == FeedMode.SIMULATION:
            self.replay_engine.set_source(DataSource.SIMULATION)
            self.replay_engine.play()
            self._sync_from_replay()
        elif new_mode == FeedMode.LIVE_ONLY:
            self.replay_engine.pause()
            self._active_source = DataSource.NSE_LIVE if self.nse_client.health_snapshot().circuit_state != "OPEN" else DataSource.YAHOO_FALLBACK
            self._fallback_reason = None if self._last_live_success_ms is not None else "Awaiting live upstream poll."
            self._stale = self._last_live_success_ms is None
            # Clear synthetic quotes so LIVE_ONLY never mixes simulated prices
            self._nse_quotes = {k: v for k, v in self._nse_quotes.items() if v.source in (DataSource.NSE_LIVE, DataSource.YAHOO_FALLBACK)}
            self._bse_quotes = {k: v for k, v in self._bse_quotes.items() if v.source in (DataSource.BSE_LIVE, DataSource.YAHOO_FALLBACK)}
            self._indices = {k: v for k, v in self._indices.items() if v.source in (DataSource.NSE_LIVE, DataSource.BSE_LIVE, DataSource.YAHOO_FALLBACK)}
        else:  # AUTO
            self.replay_engine.pause()
            self._fallback_reason = None
            self._stale = self._last_live_success_ms is None and not self._nse_quotes
            self._last_nse_poll = 0.0
            self._last_yahoo_poll = 0.0
        status = self.get_status_sync()
        self._publish_envelope("status", status.model_dump(mode="json"))
        return status

    async def control_replay(
        self,
        action: str,
        speed: Optional[int] = None,
        scenario: Optional[ReplayScenario | str] = None,
    ) -> SystemStatus:
        act = str(action).strip().lower()
        if speed is not None:
            self.replay_engine.set_speed(int(speed))
        if scenario is not None:
            self.replay_engine.set_scenario(_parse_scenario(scenario))

        if act == "play":
            self.replay_engine.play()
        elif act == "pause":
            self.replay_engine.pause()
        elif act == "reset":
            self.replay_engine.reset()
        elif act == "step":
            quotes = self.replay_engine.step(ticks=1)
            if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION) or self._active_source in (
                DataSource.HISTORICAL_REPLAY,
                DataSource.SIMULATION,
            ):
                self._sync_from_replay()
                self._queue_ticks(quotes)
                self._flush_pending()
        else:
            raise ValueError(f"Unsupported replay action: {action}")

        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION) or self._active_source in (
            DataSource.HISTORICAL_REPLAY,
            DataSource.SIMULATION,
        ):
            self._sync_from_replay()

        status = self.get_status_sync()
        self._publish_envelope("status", status.model_dump(mode="json"))
        return status

    async def get_quotes(
        self,
        exchange: Exchange | str = Exchange.NSE,
        symbols: Optional[list[str]] = None,
    ) -> list[Quote]:
        ex = _parse_exchange(exchange)
        store = self._bse_quotes if ex == Exchange.BSE else self._nse_quotes
        if symbols:
            out: list[Quote] = []
            for raw in symbols:
                canon, _ = resolve_symbol_alias(raw)
                q = store.get(canon)
                if q is not None:
                    out.append(q)
            return out
        return list(store.values())

    async def get_quote_detail(
        self, symbol: str, exchange: Exchange | str = Exchange.NSE
    ) -> QuoteDetail:
        ex = _parse_exchange(exchange)
        canon, alias_notice = resolve_symbol_alias(symbol)
        clock = self._clock_fn(None)

        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION) or self._active_source in (
            DataSource.HISTORICAL_REPLAY,
            DataSource.SIMULATION,
        ):
            detail = self.replay_engine.get_quote_detail(symbol, ex)
            if detail is not None:
                if alias_notice and not detail.alias_notice:
                    detail = detail.model_copy(update={"alias_notice": alias_notice})
                return detail

        # Prefer live NSE NextApi (gives 5-level live order book, VWAP, delivery %, impact cost!)
        if ex == Exchange.NSE and self.mode != FeedMode.REPLAY:
            try:
                detail = await self.nse_client.fetch_quote_detail(
                    symbol,
                    market_state=clock.market_state,
                    market_sub_phase=clock.market_sub_phase,
                )
                if alias_notice and not detail.alias_notice:
                    detail = detail.model_copy(update={"alias_notice": alias_notice})
                self._nse_quotes[canon] = detail.quote
                return detail
            except (IngestionError, CircuitOpenError) as exc:
                logger.debug("NSE quote_detail failed for %s: %s", canon, exc)

        # BSE direct attempt if requested
        if ex == Exchange.BSE:
            uni = self._universe.get(canon)
            bse_code = uni.get("bse_code") if uni else None
            if bse_code:
                try:
                    bq = await self.bse_client.fetch_quote(canon, str(bse_code))
                    if bq is not None:
                        self._bse_quotes[canon] = bq
                        meta = self._build_meta(source=DataSource.BSE_LIVE, exchange=Exchange.BSE, delay_minutes=0)
                        return QuoteDetail(quote=bq, alias_notice=alias_notice, meta=meta)
                except (IngestionError, CircuitOpenError):
                    pass

        # Yahoo fallback
        uni = self._universe.get(canon)
        ysym = (
            (uni.get("yahoo_bse") if ex == Exchange.BSE else uni.get("yahoo_nse"))
            if uni
            else f"{canon}{'.BO' if ex == Exchange.BSE else '.NS'}"
        )
        try:
            q = await self.yahoo_client.fetch_quote(
                ysym,
                display_symbol=canon,
                exchange=ex,
                market_open=bool(clock.is_continuous_open),
            )
            if ex == Exchange.BSE:
                self._bse_quotes[canon] = q
            else:
                self._nse_quotes[canon] = q
            reason = (
                "BSE direct blocked; Yahoo .BO feed (~15m delayed)"
                if ex == Exchange.BSE
                else "NSE NextApi unavailable; Yahoo .NS near-RT fallback"
            )
            meta = self._build_meta(
                source=DataSource.YAHOO_FALLBACK,
                exchange=ex,
                delay_minutes=q.delay_minutes,
                stale=False,
                fallback_reason=reason,
            )
            return QuoteDetail(
                quote=q,
                isin=uni.get("isin") if uni else None,
                alias_notice=alias_notice,
                meta=meta,
            )
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("Yahoo quote_detail fallback failed for %s: %s", canon, exc)

        # Last-resort cached quote (stale=True) or replay in AUTO
        cached = (self._bse_quotes if ex == Exchange.BSE else self._nse_quotes).get(canon)
        if cached is not None:
            meta = self._build_meta(
                source=cached.source,
                exchange=ex,
                delay_minutes=cached.delay_minutes,
                stale=True,
                fallback_reason="Upstream unavailable; serving last cached quote.",
            )
            return QuoteDetail(quote=cached.model_copy(update={"stale": True}), alias_notice=alias_notice, meta=meta)

        if self.mode == FeedMode.AUTO:
            detail = self.replay_engine.get_quote_detail(symbol, ex)
            if detail is not None:
                if alias_notice and not detail.alias_notice:
                    detail = detail.model_copy(update={"alias_notice": alias_notice})
                return detail

        raise IngestionError(f"No quote data available for {canon} ({ex.value})")

    async def get_candles(
        self,
        symbol: str,
        exchange: Exchange | str = Exchange.NSE,
        tf: str = "5m",
        limit: int = 300,
    ) -> RawCandlesResult:
        """Return raw OHLCV bars + prev_day_ohlc + honest provenance (decoupled from M2 analytics)."""
        ex = _parse_exchange(exchange)
        canon, alias_notice = resolve_symbol_alias(symbol)
        clock = self._clock_fn(None)

        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            bars = self.replay_engine.get_candles(canon, ex, tf=tf, limit=limit)
            prev_ohlc = self.replay_engine.get_prev_day_ohlc(canon)
            meta = self._build_meta(
                source=self.replay_engine.source,
                exchange=ex,
                delay_minutes=0,
                stale=False,
                fallback_reason=f"{self.replay_engine.source.value} ({self.replay_engine.scenario.value})",
            )
            return RawCandlesResult(
                symbol=canon,
                exchange=ex,
                tf=tf,
                bars=bars,
                prev_day_ohlc=prev_ohlc,
                alias_notice=alias_notice,
                meta=meta,
            )

        # Primary intraday OHLCV source: Yahoo Finance (~1s near-RT for .NS, ~15m delayed for .BO)
        try:
            parsed = await self.yahoo_client.fetch_candles(
                canon, ex, tf=tf, limit=limit, market_open=bool(clock.is_continuous_open)
            )
            bars = parsed["bars"]
            delay_min = int(parsed.get("delay_minutes", 15 if ex == Exchange.BSE else 0))
            meta = self._build_meta(
                source=DataSource.YAHOO_FALLBACK,
                exchange=ex,
                delay_minutes=delay_min,
                stale=False,
                fallback_reason=(
                    "Yahoo .BO intraday bars (~15m delayed)"
                    if ex == Exchange.BSE
                    else "Yahoo .NS near-RT intraday bars"
                ),
            )
            return RawCandlesResult(
                symbol=canon,
                exchange=ex,
                tf=tf,
                bars=bars,
                prev_day_ohlc=parsed.get("prev_day_ohlc"),
                alias_notice=alias_notice,
                meta=meta,
            )
        except (IngestionError, CircuitOpenError) as exc:
            logger.debug("Yahoo candles failed for %s (%s): %s", canon, ex.value, exc)

        if self.mode == FeedMode.AUTO:
            bars = self.replay_engine.get_candles(canon, ex, tf=tf, limit=limit)
            prev_ohlc = self.replay_engine.get_prev_day_ohlc(canon)
            meta = self._build_meta(
                source=DataSource.HISTORICAL_REPLAY,
                exchange=ex,
                delay_minutes=0,
                stale=False,
                fallback_reason="Yahoo candles unavailable; serving anchored historical replay.",
            )
            return RawCandlesResult(
                symbol=canon,
                exchange=ex,
                tf=tf,
                bars=bars,
                prev_day_ohlc=prev_ohlc,
                alias_notice=alias_notice,
                meta=meta,
            )

        meta = self._build_meta(
            source=DataSource.YAHOO_FALLBACK,
            exchange=ex,
            delay_minutes=15 if ex == Exchange.BSE else 0,
            stale=True,
            fallback_reason="LIVE_ONLY: candle upstream unavailable.",
        )
        return RawCandlesResult(
            symbol=canon, exchange=ex, tf=tf, bars=[], prev_day_ohlc=None, alias_notice=alias_notice, meta=meta
        )

    async def get_prev_day_ohlc(
        self, symbol: str, exchange: Exchange | str = Exchange.NSE
    ) -> Optional[dict[str, float]]:
        canon, _ = resolve_symbol_alias(symbol)
        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            return self.replay_engine.get_prev_day_ohlc(canon)
        try:
            res = await self.get_candles(canon, exchange=exchange, tf="5m", limit=300)
            if res.prev_day_ohlc:
                return res.prev_day_ohlc
        except IngestionError:
            pass
        return self.replay_engine.get_prev_day_ohlc(canon)

    async def get_spreads(self) -> list[SpreadRow]:
        """Compute NSE vs BSE dual-listed spreads with honest async/delayed quote flags."""
        rows: list[SpreadRow] = []
        rt_cost_pct = _estimate_round_trip_cost_pct()
        for sym, nse_q in self._nse_quotes.items():
            bse_q = self._bse_quotes.get(sym)
            if bse_q is None or nse_q.ltp <= 0 or bse_q.ltp <= 0:
                continue
            mid = (nse_q.ltp + bse_q.ltp) / 2.0
            spread_abs = round_price(bse_q.ltp - nse_q.ltp, 2)
            spread_pct = round_price(((bse_q.ltp - nse_q.ltp) / mid) * 100.0, 4) if mid > 0 else 0.0
            skew_sec = round_price(abs(nse_q.timestamp_ms - bse_q.timestamp_ms) / 1000.0, 2)

            delayed_cmp = (
                skew_sec > ASYNC_QUOTE_THRESHOLD_SEC
                or bse_q.delay_minutes > 0
                or nse_q.delay_minutes > 0
            )
            async_quotes = delayed_cmp
            async_reason: Optional[str] = None
            delay_warning: Optional[str] = None
            if bse_q.delay_minutes > 0:
                async_reason = f"BSE quote delayed {bse_q.delay_minutes}m ({bse_q.source.value})"
                delay_warning = f"DELAYED_COMPARISON: BSE ~{bse_q.delay_minutes}m behind live NSE"
            elif nse_q.delay_minutes > 0:
                async_reason = f"NSE quote delayed {nse_q.delay_minutes}m ({nse_q.source.value})"
                delay_warning = f"DELAYED_COMPARISON: NSE ~{nse_q.delay_minutes}m delayed"
            elif skew_sec > ASYNC_QUOTE_THRESHOLD_SEC:
                async_reason = f"Quote skew {skew_sec:.1f}s > {ASYNC_QUOTE_THRESHOLD_SEC:.0f}s threshold"
                delay_warning = f"ASYNC_QUOTES: {skew_sec:.1f}s timestamp skew"

            cheaper = Exchange.NSE if nse_q.ltp <= bse_q.ltp else Exchange.BSE
            richer = Exchange.BSE if cheaper == Exchange.NSE else Exchange.NSE
            cost_viable = (not delayed_cmp) and (abs(spread_pct) > (rt_cost_pct + 0.05))

            rows.append(
                SpreadRow(
                    symbol=sym,
                    nse_ltp=nse_q.ltp,
                    bse_ltp=bse_q.ltp,
                    spread_abs=spread_abs,
                    spread_pct=spread_pct,
                    cheaper_exchange=cheaper,
                    richer_exchange=richer,
                    nse_ts_ms=nse_q.timestamp_ms,
                    bse_ts_ms=bse_q.timestamp_ms,
                    quote_skew_sec=skew_sec,
                    async_quotes=async_quotes,
                    delayed_comparison=delayed_cmp,
                    async_reason=async_reason,
                    delay_warning=delay_warning,
                    round_trip_cost_pct=rt_cost_pct,
                    cost_viable=cost_viable,
                )
            )
        rows.sort(key=lambda r: abs(r.spread_pct), reverse=True)
        return rows

    async def get_snapshot(self) -> MarketSnapshot:
        quotes = list(self._nse_quotes.values())
        sectors = compute_sector_performance(quotes)
        spreads = await self.get_spreads()
        status = self.get_status_sync()
        meta = self._build_meta(exchange=Exchange.MIXED)
        return MarketSnapshot(
            indices=list(self._indices.values()),
            gift_nifty=self._gift_nifty,
            fii_dii=list(self._fii_dii),
            breadth=self._breadth,
            sectors=sectors,
            top_gainers=list(self._gainers),
            top_losers=list(self._losers),
            volume_shockers=list(self._volume_gainers),
            most_active=list(self._most_active),
            quotes=quotes,
            spreads=spreads,
            signals=[],
            active_alerts=[],
            status=status,
            meta=meta,
        )

    # ------------------------------------------------------------------
    # Additional convenience getters for M3 API routes
    # ------------------------------------------------------------------
    def get_indices(self) -> list[IndexQuote]:
        return list(self._indices.values())

    def get_breadth(self) -> Optional[MarketBreadth]:
        return self._breadth

    def get_sectors(self) -> list[SectorPerformance]:
        return compute_sector_performance(list(self._nse_quotes.values()))

    def get_fii_dii(self) -> list[FiiDiiEntry]:
        return list(self._fii_dii)

    def get_gift_nifty(self) -> Optional[GiftNiftyInfo]:
        return self._gift_nifty

    def get_turnover(self) -> list[dict[str, Any]]:
        return list(self._turnover)

    def get_movers(self) -> dict[str, list[MoverItem]]:
        return {
            "gainers": list(self._gainers),
            "losers": list(self._losers),
            "volume_shockers": list(self._volume_gainers),
            "most_active": list(self._most_active),
        }

    # ------------------------------------------------------------------
    # Dynamic Universe Management
    # ------------------------------------------------------------------
    async def get_universe(self) -> list[InstrumentInfo]:
        out: list[InstrumentInfo] = []
        for item in self._universe.values():
            q = self._nse_quotes.get(item["symbol"])
            tick = q.tick_size if (q and q.tick_size) else (get_equity_tick_size(q.ltp) if q else None)
            out.append(
                InstrumentInfo(
                    symbol=item["symbol"],
                    bse_code=item.get("bse_code"),
                    company_name=item.get("company_name") or item["symbol"],
                    sector=item.get("sector") or "Custom",
                    isin=item.get("isin"),
                    is_fno=bool(item.get("is_fno", False)),
                    lot_size=item.get("lot_size"),
                    indices=list(item.get("indices") or []),
                    yahoo_nse=item.get("yahoo_nse") or f"{item['symbol']}.NS",
                    yahoo_bse=item.get("yahoo_bse") or f"{item['symbol']}.BO",
                    tick_size=tick,
                    alias_from=item.get("alias_from"),
                )
            )
        return out

    async def add_universe_symbol(
        self,
        symbol: str,
        *,
        bse_code: Optional[str] = None,
        company_name: Optional[str] = None,
        sector: str = "Custom",
        is_fno: bool = False,
    ) -> InstrumentInfo:
        validated_sym = validate_universe_symbol(symbol)
        canon, _ = resolve_symbol_alias(validated_sym)
        canon = validate_universe_symbol(canon)
        clean_bse = validate_bse_code(bse_code)
        clean_name = sanitize_universe_text(
            company_name,
            field_name="company_name",
            max_len=UNIVERSE_COMPANY_NAME_MAX_LEN,
        )
        clean_sector = (
            sanitize_universe_text(
                sector,
                field_name="sector",
                max_len=UNIVERSE_SECTOR_MAX_LEN,
            )
            or "Custom"
        )
        entry = {
            "symbol": canon,
            "bse_code": clean_bse,
            "company_name": clean_name or canon,
            "sector": clean_sector,
            "isin": None,
            "is_fno": bool(is_fno),
            "indices": [],
            "yahoo_nse": f"{canon}.NS",
            "yahoo_bse": f"{canon}.BO",
        }
        self._universe[canon] = entry
        self.replay_engine.add_symbol(
            canon,
            company_name=entry["company_name"],
            sector=entry["sector"],
            is_fno=entry["is_fno"],
            bse_code=bse_code,
        )
        if self.mode in (FeedMode.REPLAY, FeedMode.SIMULATION):
            self._sync_from_replay()
        return InstrumentInfo(**entry)

    async def remove_universe_symbol(self, symbol: str) -> bool:
        canon, _ = resolve_symbol_alias(symbol)
        removed = self._universe.pop(canon, None) is not None
        self._nse_quotes.pop(canon, None)
        self._bse_quotes.pop(canon, None)
        self.replay_engine.remove_symbol(canon)
        return removed
