"""Comprehensive unit tests for pure-Python technical indicators engine."""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pytest

from backend.analytics.indicators import (
    compute_adx,
    compute_all_indicators,
    compute_atr,
    compute_bollinger_bands,
    compute_cpr,
    compute_ema,
    compute_macd,
    compute_orb,
    compute_rsi,
    compute_rvol,
    compute_sma,
    compute_supertrend,
    compute_swing_levels,
    compute_swing_points,
    compute_vwap,
)
from backend.schemas import CandleBar, IndicatorSeries, OverlaySeries

IST = ZoneInfo("Asia/Kolkata")


def _ts_ist(year: int, month: int, day: int, hour: int, minute: int) -> int:
    return int(datetime(year, month, day, hour, minute, tzinfo=IST).timestamp())


def _make_bars(
    closes: list[float],
    volumes: list[float] | None = None,
    start_ist: tuple[int, int, int, int, int] = (2026, 12, 29, 9, 15),
    step_min: int = 5,
    spread: float = 1.0,
) -> list[dict[str, float | int]]:
    t0 = datetime(*start_ist, tzinfo=IST)
    bars: list[dict[str, float | int]] = []
    for i, c in enumerate(closes):
        dt = t0 + timedelta(minutes=i * step_min)
        o = closes[i - 1] if i > 0 else c
        h = max(o, c) + spread
        l = min(o, c) - spread
        v = volumes[i] if volumes is not None else 1000.0
        bars.append(
            {
                "time": int(dt.timestamp()),
                "open": o,
                "high": h,
                "low": l,
                "close": c,
                "volume": v,
            }
        )
    return bars


def test_empty_and_single_bar_json_safe():
    empty_res = compute_all_indicators([])
    assert empty_res["overlays"]["vwap"] == []
    assert empty_res["indicators"]["rsi14"] == []
    assert empty_res["overlays"]["orb_15m"]["status"] == "FORMING"
    assert empty_res["overlays"]["cpr"] is None
    json.dumps(empty_res, allow_nan=False)

    one = _make_bars([1000.0], [500.0])
    res1 = compute_all_indicators(one)
    assert len(res1["overlays"]["vwap"]) == 1
    assert res1["overlays"]["vwap"][0] == pytest.approx(1000.0)
    assert res1["overlays"]["ema9"][0] is None
    assert res1["indicators"]["rsi14"][0] is None
    assert res1["indicators"]["rvol"][0] is None
    OverlaySeries(**res1["overlays"])
    IndicatorSeries(**res1["indicators"])
    json.dumps(res1, allow_nan=False)


def test_accepts_candlebar_pydantic_models():
    raw = _make_bars([100.0 + i * 0.5 for i in range(40)])
    models = [CandleBar(**b) for b in raw]
    res = compute_all_indicators(models)
    assert len(res["overlays"]["ema21"]) == 40
    OverlaySeries(**res["overlays"])
    IndicatorSeries(**res["indicators"])


def test_constant_price_and_zero_volume_no_nan_or_inf():
    bars_zero_vol = _make_bars([500.0] * 60, volumes=[0.0] * 60, spread=0.0)
    res = compute_all_indicators(bars_zero_vol)
    # Zero cumulative volume -> VWAP must be None
    assert all(v is None for v in res["overlays"]["vwap"])
    assert all(v is None for v in res["overlays"]["vwap_upper_1"])
    # Constant price RSI = 50.0, BB %B = 0.5, bandwidth = 0.0, ATR = 0.0
    assert res["indicators"]["rsi14"][-1] == pytest.approx(50.0)
    assert res["indicators"]["bb_pct_b"][-1] == pytest.approx(0.5)
    assert res["indicators"]["bb_bandwidth"][-1] == pytest.approx(0.0)
    assert res["indicators"]["atr14"][-1] == pytest.approx(0.0)
    assert all(v is None for v in res["indicators"]["rvol"])
    json.dumps(res, allow_nan=False)


def test_vwap_math_and_session_reset_at_0915_ist():
    bars = [
        # Day 1 bar 1: TP = (103+99+101)/3 = 101, V = 100
        {"time": _ts_ist(2026, 12, 28, 9, 15), "open": 100, "high": 103, "low": 99, "close": 101, "volume": 100},
        # Day 1 bar 2: TP = (108+102+105)/3 = 105, V = 300
        # VWAP = (101*100 + 105*300)/400 = 104.0
        # Var = (100*101^2 + 300*105^2)/400 - 104^2 = 10819 - 10816 = 3.0 -> sigma = sqrt(3)
        {"time": _ts_ist(2026, 12, 28, 9, 20), "open": 102, "high": 108, "low": 102, "close": 105, "volume": 300},
        # Day 2 bar 1 (09:15 IST reset!): TP = 200, V = 50 -> VWAP MUST reset to 200.0
        {"time": _ts_ist(2026, 12, 29, 9, 15), "open": 198, "high": 202, "low": 198, "close": 200, "volume": 50},
    ]
    out = compute_vwap(bars)
    assert out["vwap"][0] == pytest.approx(101.0)
    assert out["vwap"][1] == pytest.approx(104.0, abs=1e-6)
    expected_sigma = math.sqrt(3.0)
    assert out["vwap_upper_1"][1] == pytest.approx(104.0 + expected_sigma, abs=1e-5)
    assert out["vwap_lower_1"][1] == pytest.approx(104.0 - expected_sigma, abs=1e-5)
    assert out["vwap_upper_2"][1] == pytest.approx(104.0 + 2.0 * expected_sigma, abs=1e-5)
    assert out["vwap_lower_2"][1] == pytest.approx(104.0 - 2.0 * expected_sigma, abs=1e-5)
    # Reset verified
    assert out["vwap"][2] == pytest.approx(200.0)
    assert out["vwap_upper_1"][2] == pytest.approx(200.0)


def test_ema_and_sma_exact_seed_and_step():
    vals = [float(x) for x in range(1, 25)]
    sma20 = compute_sma(vals, 20)
    assert all(x is None for x in sma20[:19])
    assert sma20[19] == pytest.approx(sum(range(1, 21)) / 20.0)
    assert sma20[20] == pytest.approx(sum(range(2, 22)) / 20.0)

    ema9 = compute_ema(vals, 9)
    assert all(x is None for x in ema9[:8])
    seed = sum(range(1, 10)) / 9.0
    alpha = 2.0 / 10.0
    step1 = alpha * 10.0 + (1.0 - alpha) * seed
    assert ema9[8] == pytest.approx(seed, abs=1e-6)
    assert ema9[9] == pytest.approx(step1, abs=1e-6)


def test_rsi_wilder_reference_and_extremes():
    # Classic textbook sequence
    closes = [
        44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08,
        45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41,
    ]
    # Manual Wilder calculation for exact cross-check within 1e-6
    gains = [max(closes[i] - closes[i - 1], 0.0) for i in range(1, 15)]
    losses = [max(closes[i - 1] - closes[i], 0.0) for i in range(1, 15)]
    ag = sum(gains) / 14.0
    al = sum(losses) / 14.0
    expected_14 = 100.0 - 100.0 / (1.0 + ag / al)

    rsi = compute_rsi(closes, 14)
    assert all(x is None for x in rsi[:14])
    assert rsi[14] == pytest.approx(expected_14, abs=1e-6)

    for i in range(15, len(closes)):
        d = closes[i] - closes[i - 1]
        ag = (13.0 * ag + max(d, 0.0)) / 14.0
        al = (13.0 * al + max(-d, 0.0)) / 14.0
        exp = 100.0 - 100.0 / (1.0 + ag / al)
        assert rsi[i] == pytest.approx(exp, abs=1e-6)

    # Pure uptrend -> 100, pure downtrend -> 0
    assert compute_rsi([float(100 + i) for i in range(25)], 14)[-1] == pytest.approx(100.0)
    assert compute_rsi([float(200 - i) for i in range(25)], 14)[-1] == pytest.approx(0.0)


def test_macd_warmup_and_crossover():
    # Downtrend then sharp reversal to guarantee bullish crossover
    closes = [200.0 - i * 0.5 for i in range(35)] + [182.5 + i * 2.0 for i in range(25)]
    m = compute_macd(closes, 12, 26, 9)
    assert all(x is None for x in m["macd"][:25])
    assert m["macd"][25] is not None
    assert all(x is None for x in m["macd_signal"][:33])
    assert m["macd_signal"][33] is not None
    assert m["macd_hist"][33] == pytest.approx(m["macd"][33] - m["macd_signal"][33], abs=1e-6)
    assert "BULLISH" in m["crossovers"]


def test_bollinger_bands_ddof0_and_squeeze():
    # 50 wide bars followed by 15 very tight bars (percentile squeeze) -> big breakout bar (release)
    wide = [100.0 + (4.0 if i % 2 == 0 else -4.0) for i in range(50)]
    tight = [100.0 + (0.05 if i % 2 == 0 else -0.05) for i in range(15)]
    breakout = [115.0]
    bars = _make_bars(wide + tight + breakout, spread=0.2)
    bb = compute_bollinger_bands(bars, period=20, num_std=2.0)

    # Verify ddof=0 at bar 19
    w = [b["close"] for b in bars[:20]]
    mean = sum(w) / 20.0
    std0 = math.sqrt(sum((x - mean) ** 2 for x in w) / 20.0)
    assert bb["bb_mid"][19] == pytest.approx(mean, abs=1e-6)
    assert bb["bb_upper"][19] == pytest.approx(mean + 2.0 * std0, abs=1e-6)
    assert bb["bb_lower"][19] == pytest.approx(mean - 2.0 * std0, abs=1e-6)

    # Tight regime must trigger squeeze_active; breakout must trigger squeeze_release
    assert bb["bb_squeeze_active"][-2] is True
    assert any(bb["bb_squeeze_release"][-3:]) is True

    # Short series (<40 bars) triggers Keltner fallback cleanly
    short_bars = _make_bars([100.0 + (0.02 if i % 2 == 0 else -0.02) for i in range(25)], spread=2.0)
    bb_short = compute_bollinger_bands(short_bars, period=20, num_std=2.0)
    assert bb_short["bb_squeeze_active"][-1] is True


def test_atr_wilder_exact_match():
    bars = _make_bars([100.0 + (i % 3) for i in range(25)], spread=2.0)
    # Introduce a gap on bar 10
    bars[10]["open"] = 115.0
    bars[10]["high"] = 116.0
    bars[10]["low"] = 114.0
    bars[10]["close"] = 115.0

    trs = [0.0] * len(bars)
    for i in range(1, len(bars)):
        h, l, pc = bars[i]["high"], bars[i]["low"], bars[i - 1]["close"]
        trs[i] = max(h - l, abs(h - pc), abs(l - pc))
    exp = sum(trs[1:15]) / 14.0

    atr, atr_pct = compute_atr(bars, 14)
    assert all(x is None for x in atr[:14])
    assert atr[14] == pytest.approx(exp, abs=1e-6)
    assert atr_pct[14] == pytest.approx((exp / bars[14]["close"]) * 100.0, abs=1e-5)

    for i in range(15, len(bars)):
        exp = (13.0 * exp + trs[i]) / 14.0
        assert atr[i] == pytest.approx(exp, abs=1e-6)


def test_supertrend_flip_detection():
    # Steady downtrend followed by strong rally should flip -1 -> +1
    closes = [200.0 - i * 1.2 for i in range(25)] + [170.0 + i * 3.0 for i in range(20)]
    bars = _make_bars(closes, spread=0.8)
    st = compute_supertrend(bars, period=10, multiplier=3.0)
    assert all(x is None for x in st["supertrend"][:10])
    assert st["supertrend_dir"][10] in (-1, 1)
    assert "FLIP_BULLISH" in st["supertrend_flips"]
    assert st["supertrend_dir"][-1] == 1


def test_adx_strong_trend_and_warmup():
    closes = [100.0 + i * 2.0 for i in range(45)]
    bars = _make_bars(closes, spread=0.5)
    adx = compute_adx(bars, period=14)
    assert all(x is None for x in adx["di_plus"][:14])
    assert adx["di_plus"][14] is not None
    assert all(x is None for x in adx["adx14"][:27])
    assert adx["adx14"][27] is not None
    assert adx["di_plus"][-1] > adx["di_minus"][-1]
    assert adx["adx14"][-1] > 40.0


def test_cpr_and_floor_pivots_classifications():
    # Narrow: H=1002, L=998, C=1000 -> P=1000, BC=1000, TC=1000 -> width=0% -> NARROW
    c_narrow = compute_cpr({"high": 1002.0, "low": 998.0, "close": 1000.0})
    assert c_narrow["pivot"] == pytest.approx(1000.0)
    assert c_narrow["r1"] == pytest.approx(1002.0)
    assert c_narrow["s1"] == pytest.approx(998.0)
    assert c_narrow["r2"] == pytest.approx(1004.0)
    assert c_narrow["s2"] == pytest.approx(996.0)
    assert c_narrow["cpr_width_pct"] == pytest.approx(0.0)
    assert c_narrow["classification"] == "NARROW"

    # Average: H=1020, L=980, C=1010 -> P=1003.3333, BC=1000, TC=1006.6667, width ~0.66% -> WIDE
    c_wide = compute_cpr({"high": 1020.0, "low": 980.0, "close": 1010.0})
    assert c_wide["classification"] == "WIDE"
    assert c_wide["cpr_top"] >= c_wide["cpr_bottom"]

    # Exact average (0.25%..0.50%): H=1010, L=990, C=1005 -> P=1001.6667, BC=1000, TC=1003.3333, width=0.3328%
    c_avg = compute_cpr({"high": 1010.0, "low": 990.0, "close": 1005.0})
    assert c_avg["classification"] == "AVERAGE"
    assert 0.25 <= c_avg["cpr_width_pct"] <= 0.50


def test_orb_15m_and_30m_states():
    # Only 2 x 5m bars (09:15, 09:20) -> FORMING
    b2 = _make_bars([100.0, 101.0], spread=1.0)
    assert compute_orb(b2, 15)["status"] == "FORMING"

    # 3 x 5m bars (09:15, 09:20, 09:25) -> INSIDE
    b3 = _make_bars([100.0, 102.0, 101.0], spread=1.0)
    orb3 = compute_orb(b3, 15)
    assert orb3["status"] == "INSIDE"
    assert orb3["high"] == pytest.approx(103.0)
    assert orb3["low"] == pytest.approx(99.0)
    assert orb3["mid"] == pytest.approx(101.0)

    # 4th bar (09:30) breaks above 103 -> BREAKOUT_LONG
    b4_long = _make_bars([100.0, 102.0, 101.0, 105.0], spread=0.5)
    assert compute_orb(b4_long, 15)["status"] == "BREAKOUT_LONG"
    assert compute_orb(b4_long, 30)["status"] == "FORMING"

    # 4th bar breaks below 99 -> BREAKOUT_SHORT
    b4_short = _make_bars([100.0, 102.0, 101.0, 96.0], spread=0.5)
    assert compute_orb(b4_short, 15)["status"] == "BREAKOUT_SHORT"


def test_rvol_slot_baseline_and_sma20_excludes_current():
    # Fallback SMA20 strictly excludes current bar: 20 bars of volume 100, then spike 350 -> RVOL = 3.5!
    vols = [100.0] * 20 + [350.0]
    bars = _make_bars([100.0] * 21, volumes=vols)
    rvol, spike = compute_rvol(bars)
    assert rvol[0] is None
    assert rvol[1] is None
    assert rvol[2] == pytest.approx(1.0)
    assert rvol[-1] == pytest.approx(3.5, abs=1e-6)
    assert spike == "HIGH_SHOCKER"

    # Moderate spike (2.2x)
    bars_mod = _make_bars([100.0] * 21, volumes=[100.0] * 20 + [220.0])
    rvol_m, spike_m = compute_rvol(bars_mod)
    assert rvol_m[-1] == pytest.approx(2.2, abs=1e-6)
    assert spike_m == "MODERATE"

    # Slot baseline overrides SMA fallback
    slot_baseline = {"09:15": 200.0}
    b_slot = _make_bars([100.0], volumes=[600.0])
    rvol_s, spike_s = compute_rvol(b_slot, intraday_slot_baseline=slot_baseline)
    assert rvol_s[0] == pytest.approx(3.0)
    assert spike_s == "HIGH_SHOCKER"


def test_fractal_swing_sr_strictly_no_lookahead_and_clustering():
    # Peak at index 4 (high = 110), needs k=2 subsequent bars (5 and 6) to confirm!
    closes = [100.0, 102.0, 104.0, 107.0, 110.0, 106.0, 103.0]
    bars = _make_bars(closes, spread=0.0)
    bars[4]["high"] = 110.0

    # At len=6 (indices 0..5, only 1 bar after peak), index 4 MUST NOT be confirmed!
    pts_before = compute_swing_points(bars[:6], k=2)
    assert all(p["index"] != 4 for p in pts_before["highs"])

    # At len=7 (indices 0..6, k=2 bars after peak), index 4 IS confirmed with confirmed_at_index=6
    pts_after = compute_swing_points(bars, k=2)
    assert len(pts_after["highs"]) == 1
    assert pts_after["highs"][0]["index"] == 4
    assert pts_after["highs"][0]["confirmed_at_index"] == 6
    assert pts_after["highs"][0]["price"] == pytest.approx(110.0)

    # Clustering: two peaks at 110.00 and 110.10 (0.09% apart < 0.15%) merge into 1 zone w/ touches=2
    closes2 = [100, 102, 110.0, 104, 101, 103, 110.1, 105, 102, 100]
    bars2 = _make_bars([float(x) for x in closes2], spread=0.0)
    levels, _ = compute_swing_levels(bars2, atr14=[0.2] * len(bars2), k=2)
    res_zones = [lv for lv in levels if lv["kind"] == "RESISTANCE"]
    assert len(res_zones) == 1
    assert res_zones[0]["touches"] == 2
    assert res_zones[0]["price"] == pytest.approx(110.05, abs=0.01)
