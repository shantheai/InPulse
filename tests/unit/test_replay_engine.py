"""Unit tests for deterministic ReplayEngine (OU + jump-diffusion + U-curve volume)."""

from __future__ import annotations

import pytest

from backend.config import TRACKED_INDICES, UNIVERSE_STOCKS
from backend.ingestion.replay_engine import ReplayEngine, u_shaped_volume_multiplier
from backend.schemas import DataSource, Exchange, ReplayScenario


def test_replay_engine_determinism_across_instances() -> None:
    e1 = ReplayEngine(seed=20261229, scenario=ReplayScenario.TREND_UP, source=DataSource.HISTORICAL_REPLAY)
    e2 = ReplayEngine(seed=20261229, scenario=ReplayScenario.TREND_UP, source=DataSource.HISTORICAL_REPLAY)

    q1 = e1.get_quotes(Exchange.NSE)
    q2 = e2.get_quotes(Exchange.NSE)
    assert len(q1) == len(UNIVERSE_STOCKS)
    assert len(e1.get_indices()) == len(TRACKED_INDICES)
    assert [q.ltp for q in q1] == [q.ltp for q in q2]

    s1 = e1.step(ticks=5)
    s2 = e2.step(ticks=5)
    assert [q.ltp for q in s1] == [q.ltp for q in s2]


def test_replay_engine_u_shaped_volume_curve() -> None:
    open_v = u_shaped_volume_multiplier(2, 375)
    mid_v = u_shaped_volume_multiplier(185, 375)
    close_v = u_shaped_volume_multiplier(370, 375)
    assert open_v > mid_v
    assert close_v > mid_v


def test_replay_engine_scenarios_and_anchoring() -> None:
    eng = ReplayEngine(seed=42, scenario=ReplayScenario.TREND_UP, source=DataSource.SIMULATION)
    # Anchor RELIANCE to a custom real price
    updated = eng.anchor_prices({"RELIANCE": 1500.0, "NIFTY 50": 26000.0})
    assert updated == 2
    rel = eng.get_quotes(Exchange.NSE, ["RELIANCE"])[0]
    assert 1300.0 < rel.ltp < 1750.0
    assert rel.source == DataSource.SIMULATION

    # Previous day OHLC exists for CPR/Pivots
    prev = eng.get_prev_day_ohlc("RELIANCE")
    assert prev is not None
    assert prev["high"] >= prev["low"]
    assert prev["close"] > 0

    # All 4 scenarios reset cleanly and produce valid 1m/5m/15m bars
    for scen in (
        ReplayScenario.TREND_UP,
        ReplayScenario.TREND_DOWN,
        ReplayScenario.VOLATILE_REVERSAL,
        ReplayScenario.RANGEBOUND_CHOP,
    ):
        eng.set_scenario(scen)
        bars_5m = eng.get_candles("RELIANCE", Exchange.NSE, tf="5m", limit=300)
        assert len(bars_5m) >= 80
        for b in bars_5m:
            assert b.high >= b.low
            assert b.high >= b.open and b.high >= b.close
            assert b.low <= b.open and b.low <= b.close

    # Order book & provenance honesty
    detail = eng.get_quote_detail("TATAMOTORS", Exchange.NSE)
    assert detail is not None
    assert detail.quote.symbol == "TMPV"
    assert detail.alias_notice is not None
    assert detail.order_book is not None
    assert len(detail.order_book.bids) == 5
    assert detail.meta.is_live is False
    assert detail.meta.source == DataSource.SIMULATION


def test_replay_engine_controls_play_pause_speed_progress() -> None:
    eng = ReplayEngine(seed=100, scenario=ReplayScenario.RANGEBOUND_CHOP)
    assert eng.playing is False
    eng.play()
    assert eng.playing is True
    eng.set_speed(5)
    assert eng.speed == 5
    p0 = eng.progress_pct
    eng.step(ticks=8)
    assert eng.progress_pct > p0
    eng.pause()
    assert eng.playing is False
    eng.reset()
    assert eng.progress_pct == pytest.approx(p0, abs=0.2)
