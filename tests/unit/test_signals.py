"""Comprehensive unit tests for Composite Bias Score, 7 Intraday Setups & Signal Lifecycle."""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from backend.analytics.indicators import compute_all_indicators
from backend.analytics.signals import (
    compute_bias_score,
    compute_insight,
    generate_signals_for_series,
    resolve_signal_status,
    should_deduplicate_signal,
)
from backend.schemas import InsightSummary, SignalRecord

IST = ZoneInfo("Asia/Kolkata")


def _make_bars(
    closes: list[float],
    volumes: list[float] | None = None,
    start_ist: tuple[int, int, int, int, int] = (2026, 12, 29, 9, 15),
    spread: float = 0.8,
) -> list[dict[str, float | int]]:
    t0 = datetime(*start_ist, tzinfo=IST)
    bars: list[dict[str, float | int]] = []
    for i, c in enumerate(closes):
        dt = t0 + timedelta(minutes=i * 5)
        o = closes[i - 1] if i > 0 else c
        bars.append(
            {
                "time": int(dt.timestamp()),
                "open": o,
                "high": max(o, c) + spread,
                "low": min(o, c) - spread,
                "close": c,
                "volume": volumes[i] if volumes is not None else 1000.0,
            }
        )
    return bars


def _assert_setup_invariants(setup: dict) -> None:
    ref = setup["entry_zone"]["ref"]
    sl = setup["stop_loss"]
    t1 = setup["target_1"]
    t2 = setup["target_2"]
    if setup["direction"] == "LONG":
        assert sl < ref < t1 < t2, f"LONG invariant failed: {sl=}, {ref=}, {t1=}, {t2=}"
    else:
        assert sl > ref > t1 > t2, f"SHORT invariant failed: {sl=}, {ref=}, {t1=}, {t2=}"
    assert 10 <= setup["confidence"] <= 95
    assert setup["rr_t1"] > 0 and setup["rr_t2"] > setup["rr_t1"]


def _synthetic_bundle(n: int = 30) -> dict:
    """Create a neutral clean indicator bundle for isolated deterministic setup tests."""
    return {
        "overlays": {
            "vwap": [100.0] * n,
            "vwap_upper_1": [102.0] * n,
            "vwap_lower_1": [98.0] * n,
            "vwap_upper_2": [104.0] * n,
            "vwap_lower_2": [96.0] * n,
            "ema9": [100.0] * n,
            "ema21": [100.0] * n,
            "ema50": [100.0] * n,
            "ema200": [100.0] * n,
            "sma20": [100.0] * n,
            "supertrend": [96.0] * n,
            "supertrend_dir": [1] * n,
            "bb_upper": [102.0] * n,
            "bb_mid": [100.0] * n,
            "bb_lower": [98.0] * n,
            "cpr": None,
        },
        "indicators": {
            "rsi14": [50.0] * n,
            "macd_hist": [0.0] * n,
            "atr14": [2.0] * n,
            "adx14": [28.0] * n,
            "di_plus": [25.0] * n,
            "di_minus": [15.0] * n,
            "rvol": [1.0] * n,
            "bb_squeeze_active": [False] * n,
        },
        "swing_points": {"highs": [], "lows": []},
    }


def test_bias_score_regimes_and_warmup_renormalization():
    # Strong bull trend
    up_bars = _make_bars([100.0 + i * 1.5 for i in range(60)], volumes=[1000.0] * 59 + [3000.0])
    up_ind = compute_all_indicators(up_bars)
    up_insight = compute_insight(up_bars, up_ind)
    InsightSummary(**up_insight)
    assert up_insight["bias_score"] >= 60.0
    assert up_insight["bias_label"] == "STRONG_BULLISH"
    assert up_insight["data_completeness_pct"] == pytest.approx(100.0)
    assert -30.0 <= up_insight["factors"]["trend"] <= 30.0
    assert -20.0 <= up_insight["factors"]["vwap"] <= 20.0
    assert -20.0 <= up_insight["factors"]["momentum"] <= 20.0
    assert -15.0 <= up_insight["factors"]["volume"] <= 15.0
    assert -15.0 <= up_insight["factors"]["adx"] <= 15.0

    # Strong bear trend
    dn_bars = _make_bars([200.0 - i * 1.5 for i in range(60)], volumes=[1000.0] * 59 + [3000.0])
    dn_insight = compute_insight(dn_bars)
    assert dn_insight["bias_score"] <= -60.0
    assert dn_insight["bias_label"] == "STRONG_BEARISH"

    # Flat -> NEUTRAL
    flat_bars = _make_bars([100.0] * 60, volumes=[1000.0] * 60, spread=0.0)
    flat_insight = compute_insight(flat_bars)
    assert flat_insight["bias_label"] == "NEUTRAL"
    assert -19.0 <= flat_insight["bias_score"] <= 19.0

    # Warmup renormalization (only 10 bars: ema21/ema50/rsi/adx/macd unavailable)
    short_bars = _make_bars([100.0 + i * 1.0 for i in range(10)], volumes=[1000.0] * 9 + [2500.0])
    short_insight = compute_insight(short_bars)
    assert short_insight["data_completeness_pct"] < 100.0
    assert short_insight["bias_score"] > 0.0
    InsightSummary(**short_insight)


def test_vwap_reclaim_and_rejection_setups():
    # VWAP_RECLAIM (LONG)
    bars = _make_bars([99.5, 99.0, 99.5, 101.2], start_ist=(2026, 12, 29, 10, 0))
    bars[-1]["open"] = 99.8
    bars[-1]["close"] = 101.2
    b = _synthetic_bundle(len(bars))
    b["indicators"]["rvol"][-1] = 1.6
    b["indicators"]["rsi14"][-1] = 52.0
    res = compute_insight(bars, b, ignore_time_window=True)
    assert res["setup"] is not None
    assert res["setup"]["setup_type"] == "VWAP_RECLAIM"
    assert res["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res["setup"])

    # VWAP_REJECTION (SHORT)
    bars_s = _make_bars([100.5, 101.0, 100.5, 98.5], start_ist=(2026, 12, 29, 10, 0))
    bars_s[-1]["open"] = 100.2
    bars_s[-1]["close"] = 98.5
    bs = _synthetic_bundle(len(bars_s))
    bs["indicators"]["rvol"][-1] = 1.6
    bs["indicators"]["rsi14"][-1] = 45.0
    res_s = compute_insight(bars_s, bs, ignore_time_window=True)
    assert res_s["setup"]["setup_type"] == "VWAP_REJECTION"
    assert res_s["setup"]["direction"] == "SHORT"
    _assert_setup_invariants(res_s["setup"])


def test_orb_breakout_setup():
    # 09:15, 09:20, 09:25 define ORB 15m (high=101.0, low=99.0, range~2% -> tighten spread to <=1.8%)
    bars = _make_bars([100.0, 100.2, 100.1, 101.5], start_ist=(2026, 12, 29, 9, 15), spread=0.4)
    b = _synthetic_bundle(len(bars))
    b["overlays"]["vwap"] = [100.0] * len(bars)
    b["indicators"]["rvol"][-1] = 1.8
    b["indicators"]["atr14"] = [1.0] * len(bars)
    res = compute_insight(bars, b, ignore_time_window=False)
    assert res["setup"] is not None
    assert res["setup"]["setup_type"] == "ORB_BREAKOUT"
    assert res["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res["setup"])


def test_ema_cross_and_supertrend_flip_and_bb_squeeze_and_cpr_and_rsi_setups():
    # 1. EMA_9_21_CROSS
    bars = _make_bars([101.0, 102.0, 103.0], start_ist=(2026, 12, 29, 10, 30))
    b = _synthetic_bundle(3)
    b["overlays"]["ema9"] = [99.0, 99.5, 101.0]
    b["overlays"]["ema21"] = [100.0, 100.0, 100.2]
    b["indicators"]["rvol"][-1] = 1.5
    b["indicators"]["adx14"][-1] = 22.0
    res = compute_insight(bars, b)
    assert res["setup"]["setup_type"] == "EMA_9_21_CROSS"
    _assert_setup_invariants(res["setup"])

    # 2. SUPERTREND_FLIP (SHORT)
    bars_st = _make_bars([100.0, 99.0, 95.0], start_ist=(2026, 12, 29, 11, 0))
    bst = _synthetic_bundle(3)
    bst["overlays"]["supertrend_dir"] = [1, 1, -1]
    bst["overlays"]["supertrend"] = [98.0, 98.0, 99.0]
    bst["indicators"]["rvol"][-1] = 1.3
    bst["indicators"]["adx14"][-1] = 24.0
    res_st = compute_insight(bars_st, bst)
    assert res_st["setup"]["setup_type"] == "SUPERTREND_FLIP"
    assert res_st["setup"]["direction"] == "SHORT"
    _assert_setup_invariants(res_st["setup"])

    # 3. BB_SQUEEZE_BREAKOUT (LONG)
    bars_bb = _make_bars([100.0, 100.1, 103.5], start_ist=(2026, 12, 29, 11, 30))
    bbb = _synthetic_bundle(3)
    bbb["indicators"]["bb_squeeze_active"] = [False, True, False]
    bbb["indicators"]["rvol"][-1] = 1.8
    res_bb = compute_insight(bars_bb, bbb)
    assert res_bb["setup"]["setup_type"] == "BB_SQUEEZE_BREAKOUT"
    assert res_bb["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res_bb["setup"])

    # 4. RSI_BOUNCE_DIV (oversold recovery)
    bars_rsi = _make_bars([95.0, 94.0, 98.0], start_ist=(2026, 12, 29, 12, 0), spread=0.5)
    bars_rsi[-1]["open"] = 94.2
    bars_rsi[-1]["close"] = 98.0
    brsi = _synthetic_bundle(3)
    brsi["indicators"]["rsi14"] = [25.0, 27.0, 33.0]
    brsi["indicators"]["rvol"][-1] = 1.0
    res_rsi = compute_insight(bars_rsi, brsi)
    assert res_rsi["setup"]["setup_type"] == "RSI_BOUNCE_DIV"
    assert res_rsi["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res_rsi["setup"])

    # 5. CPR_BREAKOUT (LONG)
    bars_cpr = _make_bars([101.0, 101.5, 103.2], start_ist=(2026, 12, 29, 12, 30))
    bcpr = _synthetic_bundle(3)
    bcpr["overlays"]["cpr"] = {
        "pivot": 101.0, "bc": 100.5, "tc": 101.5, "cpr_top": 101.8, "cpr_bottom": 100.2,
        "r1": 106.0, "r2": 110.0, "r3": 115.0, "s1": 96.0, "s2": 92.0, "s3": 88.0,
        "cpr_width_pct": 0.20, "classification": "NARROW", "pdh": 105.0, "pdl": 97.0, "pdc": 101.0,
    }
    bcpr["indicators"]["rvol"][-1] = 1.4
    res_cpr = compute_insight(bars_cpr, bcpr)
    assert res_cpr["setup"]["setup_type"] == "CPR_BREAKOUT"
    assert res_cpr["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res_cpr["setup"])

    # 6. CPR_INSIDE (WIDE CPR bounce)
    bars_in = _make_bars([100.0, 99.0, 101.0], start_ist=(2026, 12, 29, 13, 0), spread=0.2)
    bars_in[-1]["open"] = 99.0
    bars_in[-1]["low"] = 98.0
    bars_in[-1]["close"] = 101.0
    bin_ = _synthetic_bundle(3)
    bin_["overlays"]["cpr"] = {
        "pivot": 101.0, "bc": 98.0, "tc": 104.0, "cpr_top": 104.0, "cpr_bottom": 98.0,
        "r1": 110.0, "r2": 115.0, "r3": 120.0, "s1": 92.0, "s2": 87.0, "s3": 80.0,
        "cpr_width_pct": 0.90, "classification": "WIDE", "pdh": 108.0, "pdl": 94.0, "pdc": 101.0,
    }
    res_in = compute_insight(bars_in, bin_)
    assert res_in["setup"]["setup_type"] == "CPR_INSIDE"
    assert res_in["setup"]["direction"] == "LONG"
    _assert_setup_invariants(res_in["setup"])


def test_time_window_guard_and_override():
    # 09:15 IST (before 09:20) and 15:10 IST (after 15:05) suppress setups unless overridden
    bars_early = _make_bars([99.0, 101.5], start_ist=(2026, 12, 29, 9, 10))
    bars_early[-1]["open"] = 99.5
    bars_early[-1]["close"] = 101.5
    b = _synthetic_bundle(2)
    b["indicators"]["rvol"][-1] = 1.6
    b["indicators"]["rsi14"][-1] = 55.0

    # Time is 09:15 -> suppressed
    assert compute_insight(bars_early, b, ignore_time_window=False)["setup"] is None
    # Override -> fires
    assert compute_insight(bars_early, b, ignore_time_window=True)["setup"] is not None

    # Market CLOSED -> suppressed unless override
    bars_mid = _make_bars([99.0, 101.5], start_ist=(2026, 12, 29, 10, 0))
    bars_mid[-1]["open"] = 99.5
    bars_mid[-1]["close"] = 101.5
    assert compute_insight(bars_mid, b, market_state="CLOSED")["setup"] is None


def test_deduplication_cooldown_logic():
    t0 = datetime(2026, 12, 29, 10, 0, tzinfo=IST)
    existing = [
        {
            "symbol": "RELIANCE",
            "setup_type": "VWAP_RECLAIM",
            "direction": "LONG",
            "status": "ACTIVE",
            "created_at_ms": int(t0.timestamp() * 1000),
        }
    ]
    cand_10m = {
        "symbol": "RELIANCE",
        "setup_type": "VWAP_RECLAIM",
        "direction": "LONG",
        "created_at_ms": int((t0 + timedelta(minutes=10)).timestamp() * 1000),
    }
    cand_25m = {
        "symbol": "RELIANCE",
        "setup_type": "VWAP_RECLAIM",
        "direction": "LONG",
        "created_at_ms": int((t0 + timedelta(minutes=25)).timestamp() * 1000),
    }
    assert should_deduplicate_signal(existing, cand_10m, cooldown_minutes=20) is True
    assert should_deduplicate_signal(existing, cand_25m, cooldown_minutes=20) is False

    # If previous exited, allow immediately
    existing[0]["status"] = "TARGET_HIT"
    assert should_deduplicate_signal(existing, cand_10m, cooldown_minutes=20) is False


def test_signal_lifecycle_transitions():
    sig_long = {
        "direction": "LONG",
        "status": "ACTIVE",
        "stop_loss": 990.0,
        "target_1": 1015.0,
        "target_2": 1025.0,
        "expires_at_ist": "2026-12-29T15:15:00+05:30",
    }
    t_mid = datetime(2026, 12, 29, 11, 0, tzinfo=IST)
    t_exp = datetime(2026, 12, 29, 15, 15, tzinfo=IST)

    assert resolve_signal_status(sig_long, 1005.0, 995.0, 1002.0, t_mid) == ("ACTIVE", None, None)
    assert resolve_signal_status(sig_long, 1016.0, 1000.0, 1014.0, t_mid) == ("TARGET_HIT", 1015.0, "T1")
    assert resolve_signal_status(sig_long, 1026.0, 1000.0, 1024.0, t_mid) == ("TARGET_HIT", 1025.0, "T2")
    assert resolve_signal_status(sig_long, 1005.0, 989.0, 991.0, t_mid) == ("STOPPED_OUT", 990.0, None)
    # Conservative dual-hit: SL checked before target!
    assert resolve_signal_status(sig_long, 1030.0, 985.0, 1020.0, t_mid) == ("STOPPED_OUT", 990.0, None)
    # Expiry at 15:15 IST
    assert resolve_signal_status(sig_long, 1005.0, 995.0, 1003.0, t_exp) == ("EXPIRED", 1003.0, None)

    sig_short = {
        "direction": "SHORT",
        "status": "ACTIVE",
        "stop_loss": 1010.0,
        "target_1": 985.0,
        "target_2": 975.0,
        "expires_at_ist": "2026-12-29T15:15:00+05:30",
    }
    assert resolve_signal_status(sig_short, 1002.0, 984.0, 986.0, t_mid) == ("TARGET_HIT", 985.0, "T1")
    assert resolve_signal_status(sig_short, 1011.0, 999.0, 1005.0, t_mid) == ("STOPPED_OUT", 1010.0, None)


def test_generate_signals_for_series_validates_against_schema():
    # Create a volatile series likely to generate multiple setups across an IST session
    closes = (
        [1000.0 - i * 0.8 for i in range(20)]
        + [984.0 + i * 2.2 for i in range(20)]
        + [1028.0 - i * 1.8 for i in range(20)]
    )
    vols = [1000.0 if i % 5 != 0 else 2800.0 for i in range(len(closes))]
    bars = _make_bars(closes, volumes=vols, start_ist=(2026, 12, 29, 9, 15), spread=0.9)
    sigs = generate_signals_for_series(
        bars,
        symbol="RELIANCE",
        exchange="NSE",
        prev_day_ohlc={"high": 1005.0, "low": 995.0, "close": 1000.0},
        source="SIMULATION",
    )
    for s in sigs:
        rec = SignalRecord(**s)
        _assert_setup_invariants(s)
        assert rec.symbol == "RELIANCE"
