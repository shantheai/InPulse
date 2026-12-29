"""Unit tests for MarketDataHub: mode switching, degradation, spreads, and WS provenance."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import pytest

from backend.ingestion.base import IngestionError
from backend.ingestion.hub import MarketDataHub
from backend.ingestion.market_clock import get_market_clock
from backend.schemas import (
    CandleBar,
    DataSource,
    Exchange,
    FeedMode,
    MarketState,
    Quote,
    ReplayScenario,
    WSEnvelope,
)


class _FailingNSE:
    def __init__(self, fail_times: int = 10) -> None:
        from backend.ingestion.guards import CircuitBreaker

        self.cb = CircuitBreaker("nse", failure_threshold=2, cooldown_steps_sec=[30])
        self.fail_times = fail_times

    async def fetch_market_status(self, bypass_cache: bool = False):
        self.cb.record_failure("HTTP 403 blocked")
        raise IngestionError("NSE blocked")

    async def fetch_all_indices(self, bypass_cache: bool = False):
        self.cb.record_failure("HTTP 403 blocked")
        raise IngestionError("NSE blocked")

    async def fetch_gainers_losers(self, bypass_cache: bool = False):
        raise IngestionError("NSE blocked")

    async def fetch_volume_gainers(self, bypass_cache: bool = False):
        raise IngestionError("NSE blocked")

    async def fetch_most_active(self, bypass_cache: bool = False):
        raise IngestionError("NSE blocked")

    async def fetch_fii_dii(self, bypass_cache: bool = False):
        raise IngestionError("NSE blocked")

    async def fetch_turnover(self, bypass_cache: bool = False):
        raise IngestionError("NSE blocked")

    async def fetch_quote_detail(self, symbol: str, **kwargs):
        raise IngestionError("NSE blocked")

    def health_snapshot(self):
        return self.cb.snapshot()

    def close(self) -> None:
        pass


class _FailingBSE:
    def __init__(self) -> None:
        from backend.ingestion.guards import CircuitBreaker

        self.cb = CircuitBreaker("bse", failure_threshold=1, cooldown_steps_sec=[30])

    async def fetch_sensex(self, bypass_cache: bool = False):
        self.cb.record_failure("HTTP 403 Akamai")
        raise IngestionError("BSE blocked")

    async def fetch_quote(self, symbol: str, bse_code: str, bypass_cache: bool = False):
        self.cb.record_failure("HTTP 403 Akamai")
        raise IngestionError("BSE blocked")

    def health_snapshot(self):
        return self.cb.snapshot()

    def close(self) -> None:
        pass


class _MockYahoo:
    def __init__(self, fail: bool = False, bse_delay_min: int = 15) -> None:
        from backend.ingestion.guards import CircuitBreaker

        self.cb = CircuitBreaker("yahoo", failure_threshold=2, cooldown_steps_sec=[30])
        self.fail = fail
        self.bse_delay_min = bse_delay_min

    async def fetch_index_quote(self, idx_cfg, market_open=True, bypass_cache=False):
        if self.fail:
            self.cb.record_failure("yahoo down")
            return None
        return None

    async def fetch_quote(self, ysym, display_symbol=None, exchange=None, market_open=True, bypass_cache=False):
        if self.fail:
            self.cb.record_failure("yahoo down")
            raise IngestionError("yahoo down")
        now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
        is_bse = exchange == Exchange.BSE or ysym.endswith(".BO")
        delay_ms = self.bse_delay_min * 60 * 1000 if is_bse else 1000
        return Quote(
            symbol=(display_symbol or ysym.split(".")[0]).upper(),
            exchange=Exchange.BSE if is_bse else Exchange.NSE,
            ltp=1217.3 if is_bse else 1218.4,
            change=5.0,
            pct_change=0.41,
            open=1212.0,
            high=1220.0,
            low=1211.0,
            previous_close=1213.4,
            volume=100000,
            timestamp_ms=now_ms - delay_ms,
            source=DataSource.YAHOO_FALLBACK,
            delay_minutes=self.bse_delay_min if is_bse else 0,
        )

    async def fetch_quotes_batch(self, items, max_concurrency=5, market_open=True, bypass_cache=False):
        if self.fail:
            self.cb.record_failure("yahoo down")
            return []
        return [await self.fetch_quote(y, display_symbol=d, exchange=e) for d, y, e in items]

    async def fetch_candles(self, symbol, exchange, tf="5m", limit=300, market_open=True, bypass_cache=False):
        if self.fail:
            self.cb.record_failure("yahoo down")
            raise IngestionError("yahoo down")
        ts = 1798535700
        return {
            "bars": [
                CandleBar(time=ts, open=1215.0, high=1219.0, low=1214.0, close=1218.4, volume=5000.0)
            ],
            "delay_minutes": self.bse_delay_min if exchange == Exchange.BSE else 0,
            "prev_day_ohlc": {"open": 1205.0, "high": 1215.0, "low": 1200.0, "close": 1210.0},
        }

    def health_snapshot(self):
        return self.cb.snapshot()

    async def aclose(self) -> None:
        pass


def _open_clock(_now=None):
    return get_market_clock(datetime(2026, 12, 29, 6, 30, 0, tzinfo=timezone.utc))


async def test_hub_replay_mode_snapshot_and_ws_envelope_meta() -> None:
    hub = MarketDataHub(mode=FeedMode.REPLAY, replay_seed=12345, clock_fn=_open_clock)
    q: asyncio.Queue[WSEnvelope] = asyncio.Queue(maxsize=16)
    hub.subscribe_events(q)

    snap = await hub.get_snapshot()
    assert snap.meta.source == DataSource.HISTORICAL_REPLAY
    assert snap.meta.is_live is False
    assert len(snap.quotes) >= 43
    assert len(snap.indices) >= 9
    assert snap.breadth is not None
    assert len(snap.sectors) > 0

    await hub.control_replay("step", speed=5, scenario=ReplayScenario.VOLATILE_REVERSAL)
    assert not q.empty()
    env = q.get_nowait()
    assert env.is_live is False
    assert env.meta is not None
    assert env.meta.source == DataSource.HISTORICAL_REPLAY
    assert env.seq >= 1

    candles = await hub.get_candles("RELIANCE", Exchange.NSE, tf="5m", limit=100)
    assert len(candles.bars) > 0
    assert candles.prev_day_ohlc is not None
    assert candles.meta is not None
    assert candles.meta.is_live is False

    hub.unsubscribe_events(q)


async def test_hub_auto_degrades_to_yahoo_with_honest_delayed_spreads() -> None:
    hub = MarketDataHub(
        mode=FeedMode.AUTO,
        nse_client=_FailingNSE(),  # type: ignore[arg-type]
        bse_client=_FailingBSE(),  # type: ignore[arg-type]
        yahoo_client=_MockYahoo(fail=False, bse_delay_min=15),
        clock_fn=_open_clock,
    )
    status = await hub.force_refresh()
    assert status.active_source == DataSource.YAHOO_FALLBACK
    assert status.meta.is_live is False

    spreads = await hub.get_spreads()
    assert len(spreads) > 0
    for s in spreads:
        assert s.async_quotes is True
        assert s.delayed_comparison is True
        assert s.async_reason is not None
        assert s.cost_viable is False  # never flag arbitrage on 15m delayed BSE quotes!


async def test_hub_auto_degrades_to_replay_when_all_upstreams_fail() -> None:
    hub = MarketDataHub(
        mode=FeedMode.AUTO,
        nse_client=_FailingNSE(),  # type: ignore[arg-type]
        bse_client=_FailingBSE(),  # type: ignore[arg-type]
        yahoo_client=_MockYahoo(fail=True),
        clock_fn=_open_clock,
    )
    status = await hub.force_refresh()
    assert status.active_source == DataSource.HISTORICAL_REPLAY
    assert status.meta.is_live is False
    assert status.meta.fallback_reason is not None


async def test_hub_live_only_never_serves_simulated_data() -> None:
    hub = MarketDataHub(
        mode=FeedMode.LIVE_ONLY,
        nse_client=_FailingNSE(),  # type: ignore[arg-type]
        bse_client=_FailingBSE(),  # type: ignore[arg-type]
        yahoo_client=_MockYahoo(fail=True),
        clock_fn=_open_clock,
    )
    status = await hub.force_refresh()
    assert status.active_source != DataSource.HISTORICAL_REPLAY
    assert status.active_source != DataSource.SIMULATION
    assert status.meta.is_live is False
    candles = await hub.get_candles("RELIANCE", Exchange.NSE, tf="5m")
    assert candles.bars == []
    assert candles.meta is not None
    assert candles.meta.stale is True


async def test_hub_mode_switch_and_universe_crud() -> None:
    hub = MarketDataHub(mode=FeedMode.SIMULATION, clock_fn=_open_clock)
    st = await hub.get_status()
    assert st.active_source == DataSource.SIMULATION
    assert st.meta.is_live is False

    added = await hub.add_universe_symbol("ZOMATO", company_name="Test Corp", sector="Custom")
    assert added.symbol == "ZOMATO"
    uni = await hub.get_universe()
    assert any(u.symbol == "ZOMATO" for u in uni)
    assert await hub.remove_universe_symbol("ZOMATO") is True
    assert await hub.remove_universe_symbol("ZOMATO") is False

    # Alias resolves transparently
    detail = await hub.get_quote_detail("TATAMOTORS", Exchange.NSE)
    assert detail.quote.symbol == "TMPV"
    assert detail.alias_notice is not None

    # Switching to REPLAY updates source cleanly
    st2 = await hub.set_mode(FeedMode.REPLAY)
    assert st2.active_source == DataSource.HISTORICAL_REPLAY
    assert st2.meta.is_live is False
