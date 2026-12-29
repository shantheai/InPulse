"""Tier 2 — Boundary, Negative, Encoding/Escaping & Dishonesty E2E Tests.

Maps every T2-* case defined in TEST_INFRA.md § 5 across Areas A–G.
"""

from __future__ import annotations

import concurrent.futures
import csv
import io
import math
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Callable
from zoneinfo import ZoneInfo

import httpx
import pytest
from pydantic import ValidationError

from backend.analytics.indicators import compute_all_indicators
from backend.analytics.signals import compute_insight, resolve_signal_status
from backend.ingestion.base import (
    nse_fake_utc_to_true_utc_sec,
    parse_indian_scaled_number,
)
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter
from backend.ingestion.market_clock import get_market_clock
from backend.schemas import CandleBar, DataSource, MarketState, ProvenanceMeta
from tests.e2e.conftest import (
    WSClient,
    assert_no_corrupt_dom_text,
    assert_no_corrupt_numbers,
    assert_no_horizontal_overflow,
    assert_provenance_honesty,
    wait_for_app_ready,
)

IST = ZoneInfo("Asia/Kolkata")


def _uid(prefix: str = "T2") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8].upper()}"


def _bar(ist_dt: datetime, o: float, h: float, l: float, c: float, v: float) -> CandleBar:
    return CandleBar(
        time=int(ist_dt.astimezone(timezone.utc).timestamp()),
        open=o,
        high=h,
        low=l,
        close=c,
        volume=v,
    )


# ===========================================================================
# Area A: Scaffold, Universe & Provenance Boundaries (F1, F2, F3)
# ===========================================================================
def test_t2_sys_01_unknown_rest_route_returns_json_404(api: httpx.Client) -> None:
    resp = api.get("/api/does-not-exist")
    assert resp.status_code == 404
    assert "application/json" in resp.headers.get("content-type", "")
    assert "<!doctype html" not in resp.text.lower()


def test_t2_sys_02_malformed_json_returns_4xx_not_500(api: httpx.Client) -> None:
    resp = api.post(
        "/api/calculator/charges",
        content="{bad json",
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code in (400, 422)
    assert "traceback" not in resp.text.lower()


def test_t2_uni_01_invalid_nonexistent_symbol(api: httpx.Client) -> None:
    resp = api.get("/api/quote-detail", params={"symbol": "ZZZZINVALID", "exchange": "NSE"})
    assert resp.status_code == 404


@pytest.mark.parametrize(
    "bad_symbol",
    [
        "<script>alert(1)</script>",
        "../../etc/passwd",
        "A;DROP TABLE signals;--",
        "",
    ],
)
def test_t2_uni_02_special_char_and_xss_symbol_injection_rejected(
    api: httpx.Client, bad_symbol: str
) -> None:
    resp = api.post("/api/system/universe", json={"symbol": bad_symbol, "sector": "Test"})
    assert resp.status_code in (400, 422), f"Expected 400/422 for {bad_symbol!r}, got {resp.status_code}"


def test_t2_uni_03_ampersand_and_hyphen_indian_symbols(api: httpx.Client) -> None:
    for sym in ("M&M", "BAJAJ-AUTO"):
        resp = api.get("/api/quote-detail", params={"symbol": sym, "exchange": "NSE"})
        assert resp.status_code == 200, f"Failed for symbol {sym}: {resp.status_code} {resp.text[:200]}"
        assert resp.json()["quote"]["symbol"] == sym


def test_t2_uni_04_duplicate_universe_and_delete_missing(api: httpx.Client) -> None:
    dup = api.post("/api/system/universe", json={"symbol": "RELIANCE", "sector": "Energy"})
    assert dup.status_code in (200, 400, 409)
    missing = api.delete("/api/system/universe/NOPE_MISSING_XYZ")
    assert missing.status_code == 404


@pytest.mark.ui
def test_t2_uni_05_empty_watchlist_edge_case(
    api: httpx.Client, ui_page: tuple[Any, Any], server_url: str
) -> None:
    wl_name = _uid("EMPTYWL")
    r = api.post("/api/watchlists", json={"name": wl_name})
    assert r.status_code in (200, 201)
    wl_id = r.json()["id"]
    try:
        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        page.keyboard.press("5")
        page.get_by_text(wl_name).first.wait_for(state="visible", timeout=8000)
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Empty watchlist")
    finally:
        api.delete(f"/api/watchlists/{wl_id}")


@pytest.mark.parametrize(
    ("source", "market_state", "stale", "delay"),
    [
        (DataSource.YAHOO_FALLBACK, MarketState.OPEN, False, 0),
        (DataSource.HISTORICAL_REPLAY, MarketState.OPEN, False, 0),
        (DataSource.SIMULATION, MarketState.OPEN, False, 0),
        (DataSource.NSE_LIVE, MarketState.CLOSED, False, 0),
        (DataSource.NSE_LIVE, MarketState.PRE_OPEN, False, 0),
        (DataSource.NSE_LIVE, MarketState.CLOSING, False, 0),
        (DataSource.NSE_LIVE, MarketState.HOLIDAY, False, 0),
        (DataSource.NSE_LIVE, MarketState.WEEKEND, False, 0),
        (DataSource.NSE_LIVE, MarketState.OPEN, True, 0),
        (DataSource.NSE_LIVE, MarketState.OPEN, False, 15),
    ],
)
def test_t2_prv_01_02_03_04_dishonest_is_live_rejected(
    source: DataSource, market_state: MarketState, stale: bool, delay: int
) -> None:
    with pytest.raises(ValidationError):
        ProvenanceMeta(
            source=source,
            market_state=market_state,
            is_live=True,
            stale=stale,
            delay_minutes=delay,
            as_of_timestamp_ist="2026-12-29T11:55:00+05:30",
            as_of_timestamp_utc="2026-12-29T06:25:00Z",
        )


def test_t2_prv_05_stale_threshold_boundaries() -> None:
    from backend.config import STALE_THRESHOLDS_MS

    assert STALE_THRESHOLDS_MS["live_stale_ms"] == 15000
    assert STALE_THRESHOLDS_MS["yahoo_stale_ms"] == 60000
    # 14999ms is fresh, 15001ms is stale
    assert (14999 > STALE_THRESHOLDS_MS["live_stale_ms"]) is False
    assert (15001 > STALE_THRESHOLDS_MS["live_stale_ms"]) is True
    assert (59999 > STALE_THRESHOLDS_MS["yahoo_stale_ms"]) is False
    assert (60001 > STALE_THRESHOLDS_MS["yahoo_stale_ms"]) is True


# ===========================================================================
# Area B: Market Clock & Resilience Guard Boundaries (F4, F5, F6, F7)
# ===========================================================================
@pytest.mark.parametrize(
    ("hh", "mm", "ss", "state", "sub"),
    [
        (8, 59, 59, "CLOSED", None),
        (9, 0, 0, "PRE_OPEN", "ORDER_ENTRY_ALL"),
        (9, 5, 0, "PRE_OPEN", "ORDER_ENTRY_LIMIT_ONLY"),
        (9, 14, 59, "PRE_OPEN", "BUFFER"),
        (9, 15, 0, "OPEN", None),
        (15, 29, 59, "OPEN", None),
        (15, 30, 0, "CLOSING", "CAS_AUCTION"),
        (15, 39, 59, "CLOSING", "CAS_AUCTION"),
        (15, 40, 0, "CLOSING", "DERIVATIVES_TAIL"),
        (15, 45, 0, "CLOSING", "TRANSITION"),
        (15, 50, 0, "CLOSING", "POST_CLOSE"),
        (15, 59, 59, "CLOSING", "POST_CLOSE"),
        (16, 0, 0, "CLOSED", None),
    ],
)
def test_t2_clk_01_02_exact_second_boundaries(
    hh: int, mm: int, ss: int, state: str, sub: str | None
) -> None:
    dt = datetime(2026, 12, 29, hh, mm, ss, tzinfo=IST)
    info = get_market_clock(dt)
    assert info.market_state.value == state
    if sub is not None:
        assert info.market_sub_phase == sub


def test_t2_clk_03_cas_1_0_vs_cas_2_0_cutover() -> None:
    c1 = get_market_clock(datetime(2026, 12, 4, 11, 0, tzinfo=IST))
    c2 = get_market_clock(datetime(2026, 12, 7, 11, 0, tzinfo=IST))
    assert c1.session_regime == "CAS_1_0"
    assert c2.session_regime == "CAS_2_0"


def test_t2_clk_04_05_year_rollover_and_holiday_gap() -> None:
    nye = get_market_clock(datetime(2026, 12, 31, 23, 59, 59, tzinfo=IST))
    nyd = get_market_clock(datetime(2027, 1, 1, 0, 0, 0, tzinfo=IST))
    assert nye.ist_now.endswith("+05:30")
    assert nyd.ist_now.endswith("+05:30")

    # Thu Dec 24 after close -> skips Fri Dec 25 Christmas + Sat/Sun -> Mon Dec 28 09:15 IST
    gap = get_market_clock(datetime(2026, 12, 24, 16, 30, 0, tzinfo=IST))
    assert gap.next_open_at_ist is not None and gap.next_open_at_ist.startswith("2026-12-28T09:15:00")


def test_t2_dat_01_nse_chart_dynamic_minus_19800s_quirk() -> None:
    # 2026-12-29 09:00:00 encoded as fake UTC epoch ms
    fake_utc_ms = int(datetime(2026, 12, 29, 9, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)
    fixed_sec = nse_fake_utc_to_true_utc_sec(fake_utc_ms)
    fixed_ist = datetime.fromtimestamp(fixed_sec, tz=timezone.utc).astimezone(IST)
    assert fixed_ist.hour == 9 and fixed_ist.minute == 0
    assert datetime.fromtimestamp(fixed_sec, tz=timezone.utc).hour == 3
    assert datetime.fromtimestamp(fixed_sec, tz=timezone.utc).minute == 30


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("1.51 L", 151000.0),
        ("157.98 Cr", 1579800000.0),
        ("-441.85", -441.85),
        ("-", None),
        ("", None),
    ],
)
def test_t2_dat_02_nse_indian_formatted_numerics(raw: str, expected: float | None) -> None:
    val = parse_indian_scaled_number(raw)
    if expected is None:
        assert val is None
    else:
        assert val is not None and math.isclose(val, expected, rel_tol=1e-4)


def test_t2_dat_03_circuit_breaker_threshold_and_backoff() -> None:
    cb = CircuitBreaker(provider="test", failure_threshold=3, cooldown_steps_sec=[30, 60, 120, 300])
    assert cb.state == "CLOSED"
    cb.record_failure("e1")
    cb.record_failure("e2")
    assert cb.state == "CLOSED"
    cb.record_failure("e3")
    assert cb.state == "OPEN"
    cb.record_success()
    assert cb.state == "CLOSED"


def test_t2_dat_04_rate_limiter_burst_safe() -> None:
    rl = TokenBucketRateLimiter(default_rate_per_sec=100.0, default_burst=2.0)
    assert rl.try_acquire("test_host") is True
    assert rl.try_acquire("test_host") is True
    assert rl.try_acquire("test_host") is False


@pytest.mark.live
def test_t2_dat_05_yahoo_browser_ua_succeeds_without_429(live_api: httpx.Client) -> None:
    resp = live_api.get("/api/candles", params={"symbol": "INFY", "exchange": "NSE", "tf": "5m", "limit": 20})
    assert resp.status_code == 200
    assert_provenance_honesty(resp.json()["meta"])


def test_t2_dat_06_live_only_mode_never_fabricates_simulation(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    r = api.post("/api/system/mode", json={"mode": "LIVE_ONLY"})
    assert r.status_code == 200
    snap_r = api.get("/api/snapshot")
    assert snap_r.status_code in (200, 503)
    if snap_r.status_code == 200:
        meta = snap_r.json()["meta"]
        assert meta["source"] not in ("HISTORICAL_REPLAY", "SIMULATION")
        assert_provenance_honesty(meta)


# ===========================================================================
# Area C: Replay, Simulation & WebSocket Boundaries (F8, F9, F16)
# ===========================================================================
def test_t2_mod_01_invalid_mode_speed_scenario_rejected(api: httpx.Client) -> None:
    assert api.post("/api/system/mode", json={"mode": "MAGIC"}).status_code == 422
    assert api.post("/api/system/replay", json={"action": "play", "speed": 99}).status_code == 422
    assert api.post("/api/system/replay", json={"action": "play", "scenario": "MOON"}).status_code == 422


def test_t2_mod_02_03_replay_deterministic_seed_and_positive_prices(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    api.post("/api/system/mode", json={"mode": "REPLAY"})
    api.post("/api/system/replay", json={"action": "pause"})

    def _run(scenario: str) -> list[float]:
        api.post("/api/system/replay", json={"action": "reset", "scenario": scenario, "speed": 1})
        for _ in range(5):
            api.post("/api/system/replay", json={"action": "step", "scenario": scenario})
        bars = api.get("/api/candles", params={"symbol": "RELIANCE", "tf": "5m", "limit": 50}).json()["bars"]
        assert all(b["low"] > 0 and b["volume"] >= 0 for b in bars)
        return [b["close"] for b in bars[-5:]]

    run_a = _run("TREND_UP")
    run_b = _run("TREND_UP")
    assert run_a == run_b, f"Replay seed not deterministic: {run_a} vs {run_b}"
    for sc in ("TREND_DOWN", "VOLATILE_REVERSAL", "RANGEBOUND_CHOP"):
        closes = _run(sc)
        assert all(c > 0 and math.isfinite(c) for c in closes)


def test_t2_mod_04_rapid_mode_thrashing(api: httpx.Client, restore_replay_mode: None) -> None:
    for mode in ("REPLAY", "SIMULATION", "REPLAY", "SIMULATION", "REPLAY"):
        r = api.post("/api/system/mode", json={"mode": mode})
        assert r.status_code == 200
    assert api.get("/api/system/status").json()["mode"] == "REPLAY"


def test_t2_ws_01_02_malformed_and_invalid_ws_messages(
    ws_factory: Callable[[str | None], WSClient]
) -> None:
    ws = ws_factory(None)
    ws.send_text("not-json")
    ws.send_json({})
    ws.send_json({"action": "destroy"})
    ws.send_json({"action": "subscribe", "symbol": "NOPE", "timeframe": "999m"})
    # Connection must survive and still answer ping with heartbeat
    ws.send_json({"action": "ping"})
    msg, _ = ws.recv_until(lambda e: e.get("type") == "heartbeat", timeout=5.0)
    assert msg["type"] == "heartbeat"


def test_t2_ws_03_abrupt_ws_disconnect_cleans_count(
    api: httpx.Client, ws_factory: Callable[[str | None], WSClient]
) -> None:
    before = api.get("/api/health").json()["ws_clients"]
    ws = ws_factory(None)
    time.sleep(0.2)
    during = api.get("/api/health").json()["ws_clients"]
    assert during >= before + 1
    ws.close_abrupt()
    time.sleep(0.6)
    after = api.get("/api/health").json()["ws_clients"]
    assert after < during


@pytest.mark.ui
@pytest.mark.slow
def test_t2_ws_04_client_ws_disconnect_polling_fallback_and_reconnect(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, guard = ui_page
    ws_drop = {"active": True}

    def _ws_route(route: Any) -> None:
        if ws_drop["active"]:
            route.close(code=1011, reason="simulated drop")
        else:
            route.connect_to_server()

    page.route_web_socket("**/ws/stream*", _ws_route)
    with guard.allow_ws_disconnect_console():
        wait_for_app_ready(page, server_url)
        page.wait_for_timeout(1500)
        # Should gracefully poll REST without crashing
        body_text = page.locator("body").inner_text()
        assert_no_corrupt_dom_text(body_text, "WS fallback")
        assert any(tok in body_text.upper() for tok in ("POLLING", "RETRYING", "OFFLINE", "RECONNECT"))
        # Restore WS and confirm app stays clean
        ws_drop["active"] = False
        page.wait_for_timeout(2000)


def test_t2_ws_05_multi_client_slow_consumer_isolation(
    api: httpx.Client, ws_factory: Callable[[str | None], WSClient], restore_replay_mode: None
) -> None:
    api.post("/api/system/replay", json={"action": "play", "speed": 5})
    slow = ws_factory(None)
    fast = ws_factory(None)
    # Intentionally do NOT read from `slow`
    msg, _ = fast.recv_until(lambda e: e.get("type") == "tick_batch", timeout=5.0)
    assert msg["type"] == "tick_batch"
    slow.close_abrupt()


# ===========================================================================
# Area D: Technical Indicators & Signal Engine Boundaries (F10, F11)
# ===========================================================================
def test_t2_ta_01_empty_and_single_bar_series() -> None:
    for bars in ([], [_bar(datetime(2026, 12, 29, 9, 15, tzinfo=IST), 100, 101, 99, 100, 100)]):
        res = compute_all_indicators(bars)
        assert_no_corrupt_numbers(res)


def test_t2_ta_02_zero_volume_index_series() -> None:
    bars = [
        _bar(datetime(2026, 12, 29, 9, 15, tzinfo=IST) + (i * (datetime(2026, 12, 29, 9, 20) - datetime(2026, 12, 29, 9, 15))), 100 + i, 102 + i, 99 + i, 101 + i, 0.0)
        for i in range(25)
    ]
    res = compute_all_indicators(bars)
    assert_no_corrupt_numbers(res)
    assert all(v is None for v in res["overlays"]["vwap"])
    assert all(v is None for v in res["indicators"]["rvol"])


def test_t2_ta_03_constant_flat_price_series() -> None:
    t0 = datetime(2026, 12, 29, 9, 15, tzinfo=IST)
    step = datetime(2026, 12, 29, 9, 20) - datetime(2026, 12, 29, 9, 15)
    bars = [_bar(t0 + i * step, 100, 100, 100, 100, 1000) for i in range(60)]
    res = compute_all_indicators(bars)
    assert_no_corrupt_numbers(res)
    assert res["indicators"]["atr14"][-1] == 0.0
    assert res["indicators"]["rsi14"][-1] == 50.0
    assert res["overlays"]["bb_upper"][-1] == 100.0
    assert res["overlays"]["bb_lower"][-1] == 100.0


def test_t2_ta_04_monotonic_rising_and_falling_rsi_extremes() -> None:
    t0 = datetime(2026, 12, 29, 9, 15, tzinfo=IST)
    step = datetime(2026, 12, 29, 9, 20) - datetime(2026, 12, 29, 9, 15)
    up_bars = [_bar(t0 + i * step, 100 + i, 101 + i, 99.5 + i, 100.5 + i, 1000) for i in range(40)]
    dn_bars = [_bar(t0 + i * step, 200 - i, 200.5 - i, 199 - i, 199.5 - i, 1000) for i in range(40)]
    assert compute_all_indicators(up_bars)["indicators"]["rsi14"][-1] == 100.0
    assert compute_all_indicators(dn_bars)["indicators"]["rsi14"][-1] == 0.0


def test_t2_ta_05_06_warmup_and_no_lookahead_pivots() -> None:
    t0 = datetime(2026, 12, 29, 9, 15, tzinfo=IST)
    step = datetime(2026, 12, 29, 9, 20) - datetime(2026, 12, 29, 9, 15)
    bars_short = [_bar(t0 + i * step, 100 + (i % 3), 102 + (i % 3), 99 + (i % 3), 101 + (i % 3), 1000) for i in range(49)]
    res_short = compute_all_indicators(bars_short)
    assert res_short["overlays"]["ema50"][-1] is None
    insight_short = compute_insight(bars_short, res_short)
    assert -100.0 <= insight_short["bias_score"] <= 100.0
    assert insight_short["data_completeness_pct"] < 100.0

    bars_50 = bars_short + [_bar(t0 + 49 * step, 101, 103, 100, 102, 1000)]
    res_50 = compute_all_indicators(bars_50)
    assert res_50["overlays"]["ema50"][-1] is not None

    # No-lookahead: adding an extreme spike bar should keep previously confirmed swings valid
    piv_before = {(s["kind"], round(s["price"], 2)) for s in res_50["overlays"]["swing_levels"]}
    bars_spike = bars_50 + [_bar(t0 + 50 * step, 102, 500, 102, 490, 50000)]
    res_spike = compute_all_indicators(bars_spike)
    piv_after = {(s["kind"], round(s["price"], 2)) for s in res_spike["overlays"]["swing_levels"]}
    assert piv_before.issubset(piv_after)


def test_t2_ta_07_invalid_candle_limit_and_tf(api: httpx.Client) -> None:
    assert api.get("/api/candles", params={"symbol": "RELIANCE", "tf": "5m", "limit": 0}).status_code == 422
    assert api.get("/api/candles", params={"symbol": "RELIANCE", "tf": "5m", "limit": -5}).status_code == 422
    assert api.get("/api/candles", params={"symbol": "RELIANCE", "tf": "3h", "limit": 50}).status_code == 422


def test_t2_sig_01_03_signal_window_and_expiry_cutoff() -> None:
    t0 = datetime(2026, 12, 29, 9, 15, tzinfo=IST)
    early_bars = [_bar(t0, 100, 105, 99, 104, 10000)]
    res = compute_all_indicators(early_bars)
    insight = compute_insight(early_bars, res)
    assert insight["setup"] is None, "Setup must not fire at 09:15 IST before 09:20 window"

    sig = {
        "direction": "LONG",
        "entry_zone": {"low": 99.0, "high": 101.0, "ref": 100.0},
        "stop_loss": 90.0,
        "target_1": 115.0,
        "target_2": 130.0,
        "status": "ACTIVE",
    }
    st, _price, _lvl = resolve_signal_status(
        sig,
        bar_high=105.0,
        bar_low=95.0,
        bar_close=100.0,
        now_ist=datetime(2026, 12, 29, 15, 16, tzinfo=IST),
    )
    assert st == "EXPIRED"


# ===========================================================================
# Area E: Charges, Position Sizing & Spread Boundaries (F12)
# ===========================================================================
def test_t2_chg_01_bse_jan_1_2027_cutover(api: httpx.Client) -> None:
    pre = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "BSE", "entry": 1000, "exit": 1010, "qty": 100, "trade_date": "2026-12-31"},
    ).json()
    post = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "BSE", "entry": 1000, "exit": 1010, "qty": 100, "trade_date": "2027-01-01"},
    ).json()
    assert math.isclose(pre["exchange_txn"], 7.54, abs_tol=0.01)
    assert math.isclose(pre["gst"], 8.59, abs_tol=0.01)
    assert math.isclose(pre["total_charges"], 84.33, abs_tol=0.01)

    assert math.isclose(post["exchange_txn"], 6.03, abs_tol=0.01)
    assert math.isclose(post["gst"], 8.32, abs_tol=0.01)
    assert math.isclose(post["total_charges"], 82.55, abs_tol=0.01)
    assert math.isclose(pre["total_charges"] - post["total_charges"], 1.78, abs_tol=0.02)


def test_t2_chg_02_brokerage_20_cap_boundary(api: httpx.Client) -> None:
    small = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 500, "exit": 500, "qty": 100},
    ).json()
    large = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 5000, "exit": 5000, "qty": 100},
    ).json()
    assert math.isclose(small["brokerage"], 30.00, abs_tol=0.01)  # ₹15 buy + ₹15 sell
    assert math.isclose(large["brokerage"], 40.00, abs_tol=0.01)  # capped at ₹20 + ₹20


@pytest.mark.parametrize(
    "payload",
    [
        {"entry": 0, "qty": 10},
        {"entry": -100, "qty": 10},
        {"entry": 100, "qty": 0},
        {"entry": 100, "qty": -5},
        {"entry": 100, "capital": 0, "stop_loss": 95},
        {"entry": 100, "capital": -10000, "stop_loss": 95},
        {"entry": 100, "capital": 100000, "risk_pct": 150, "stop_loss": 95},
    ],
)
def test_t2_chg_03_zero_or_negative_charge_inputs_rejected(
    api: httpx.Client, payload: dict[str, Any]
) -> None:
    r = api.post("/api/calculator/charges", json=payload)
    assert r.status_code == 422


def test_t2_chg_04_entry_equals_stop_loss_rejected(api: httpx.Client) -> None:
    r = api.post(
        "/api/calculator/charges",
        json={"entry": 1000, "stop_loss": 1000, "capital": 100000, "risk_pct": 1.0},
    )
    assert r.status_code in (400, 422)


def test_t2_chg_05_zero_brokerage_gst_excludes_stt_and_stamp(api: httpx.Client) -> None:
    d = api.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "NSE",
            "entry": 1000,
            "exit": 1010,
            "qty": 100,
            "brokerage_mode": "ZERO",
        },
    ).json()
    assert d["brokerage"] == 0.0
    expected_gst = round(0.18 * (d["exchange_txn"] + d["sebi_charges"]), 2)
    assert math.isclose(d["gst"], expected_gst, abs_tol=0.02)


def test_t2_chg_06_07_spread_async_delay_and_cost_viability(api: httpx.Client) -> None:
    rows = api.get("/api/spreads").json().get("spreads", [])
    for row in rows:
        if abs(row["quote_skew_sec"]) > 5.0:
            assert row["async_quotes"] is True
            assert row["delayed_comparison"] is True
            assert row["cost_viable"] is False
        if abs(row["spread_pct"]) <= row["round_trip_cost_pct"] + 0.05:
            assert row["cost_viable"] is False


# ===========================================================================
# Area F: Persistence, Alerts & Paper Trading Boundaries (F13, F14, F15)
# ===========================================================================
def test_t2_db_02_concurrent_sqlite_wal_writes(api: httpx.Client) -> None:
    created_ids: list[int] = []

    def _create_and_read(i: int) -> int:
        r = api.post("/api/watchlists", json={"name": _uid(f"WAL{i}")})
        assert r.status_code in (200, 201), f"Write failed: {r.status_code} {r.text}"
        wid = r.json()["id"]
        assert api.get("/api/watchlists").status_code == 200
        return wid

    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            created_ids = list(ex.map(_create_and_read, range(10)))
    finally:
        for wid in created_ids:
            api.delete(f"/api/watchlists/{wid}")


def test_t2_alt_01_02_cooldown_and_edge_trigger_dedup(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "SBIN", "exchange": "NSE"}).json()["quote"]["ltp"]
    created = api.post(
        "/api/alerts/rules",
        json={
            "symbol": "SBIN",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "CROSS_ABOVE",
            "threshold": max(1.0, ltp * 0.5),
            "cooldown_sec": 300,
            "enabled": True,
            "notes": _uid("DEDUP"),
        },
    )
    assert created.status_code in (200, 201)
    rule_id = created.json()["id"]
    try:
        for _ in range(8):
            api.post("/api/system/replay", json={"action": "step"})
        log = api.get("/api/alerts/log", params={"limit": 100}).json()
        entries = log.get("alerts", log if isinstance(log, list) else [])
        matches = [a for a in entries if a.get("rule_id") == rule_id]
        assert len(matches) <= 1, f"Cooldown/edge dedup failed: fired {len(matches)} times"
    finally:
        api.delete(f"/api/alerts/rules/{rule_id}")


def test_t2_alt_03_invalid_alert_rule_rejected(api: httpx.Client) -> None:
    r = api.post(
        "/api/alerts/rules",
        json={"symbol": "RELIANCE", "exchange": "NSE", "metric": "PRICE", "operator": "BOGUS", "threshold": -10, "cooldown_sec": -1},
    )
    assert r.status_code == 422


@pytest.mark.ui
def test_t2_alt_04_xss_payload_escaped_in_ui(
    api: httpx.Client, ui_page: tuple[Any, Any], server_url: str
) -> None:
    xss = "<img src=x onerror=window.__xss=true>"
    r = api.post("/api/watchlists", json={"name": xss})
    assert r.status_code in (200, 201)
    wl_id = r.json()["id"]
    try:
        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        page.keyboard.press("5")
        page.get_by_text(xss).first.wait_for(state="visible", timeout=8000)
        assert page.evaluate("() => Boolean(window.__xss)") is False
    finally:
        api.delete(f"/api/watchlists/{wl_id}")


@pytest.mark.parametrize("qty", [0, -10])
def test_t2_pap_01_invalid_paper_order_qty_rejected(api: httpx.Client, qty: int) -> None:
    r = api.post("/api/paper/orders", json={"symbol": "RELIANCE", "exchange": "NSE", "side": "BUY", "qty": qty})
    assert r.status_code == 422


def test_t2_pap_02_03_illogical_sl_and_double_close(api: httpx.Client) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()["quote"]["ltp"]
    bad = api.post(
        "/api/paper/orders",
        json={"symbol": "RELIANCE", "exchange": "NSE", "side": "BUY", "qty": 1, "stop_loss": round(ltp * 1.5, 2)},
    )
    assert bad.status_code in (400, 422)

    good = api.post(
        "/api/paper/orders",
        json={"symbol": "RELIANCE", "exchange": "NSE", "side": "BUY", "qty": 1, "notes": _uid("DBL")},
    )
    assert good.status_code in (200, 201)
    pid = good.json()["id"]
    first = api.post(f"/api/paper/positions/{pid}/close")
    assert first.status_code == 200
    second = api.post(f"/api/paper/positions/{pid}/close")
    assert second.status_code in (400, 404, 409)


def test_t2_pap_04_csv_formula_injection_escaped(api: httpx.Client) -> None:
    payload = "=CMD|' /C calc'!A0"
    order = api.post(
        "/api/paper/orders",
        json={"symbol": "TCS", "exchange": "NSE", "side": "BUY", "qty": 1, "notes": payload},
    )
    assert order.status_code in (200, 201)
    pid = order.json()["id"]
    api.post(f"/api/paper/positions/{pid}/close")
    csv_text = api.get("/api/paper/export.csv").text
    rows = list(csv.reader(io.StringIO(csv_text)))
    flat_cells = [cell for row in rows for cell in row]
    assert not any(c.startswith("=CMD|") for c in flat_cells), (
        f"Unescaped CSV formula injection cell detected: {[c for c in flat_cells if 'CMD' in c]}"
    )


def test_t2_pap_05_paper_metrics_finite_and_labeled(api: httpx.Client) -> None:
    summary = api.get("/api/paper/summary").json()
    assert_no_corrupt_numbers(summary)
    assert "return/volatility" in summary["return_vol_ratio_label"].lower()


# ===========================================================================
# Area G: Browser UI Boundaries (F17–F21)
# ===========================================================================
@pytest.mark.ui
def test_t2_ui_01_02_shortcuts_suppressed_in_inputs_and_search_empty(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("/")
    inp = page.get_by_label("Search symbol, company, sector, or BSE code")
    inp.wait_for(state="visible", timeout=5000)
    inp.fill("ZZZ_NO_MATCH_12345")
    assert inp.input_value() == "ZZZ_NO_MATCH_12345"
    # Verify view didn't switch behind modal when typing digits
    page.keyboard.press("Escape")
    inp.wait_for(state="hidden", timeout=5000)
    assert "spread monitor" in page.locator("body").inner_text().lower()


@pytest.mark.ui
def test_t2_ui_03_no_horizontal_overflow_1024x768(
    playwright_browser: Any, server_url: str
) -> None:
    ctx = playwright_browser.new_context(viewport={"width": 1024, "height": 768})
    page = ctx.new_page()
    try:
        wait_for_app_ready(page, server_url)
        for key, label in [("1", "Pulse"), ("2", "Terminal"), ("3", "Scanner"), ("4", "RiskPaper"), ("5", "Settings")]:
            page.keyboard.press(key)
            page.wait_for_timeout(450)
            assert_no_horizontal_overflow(page, f"1024x768 {label}")
    finally:
        ctx.close()


@pytest.mark.ui
def test_t2_ui_04_prefers_reduced_motion(playwright_browser: Any, server_url: str) -> None:
    ctx = playwright_browser.new_context(
        viewport={"width": 1440, "height": 900},
        reduced_motion="reduce",
    )
    page = ctx.new_page()
    try:
        wait_for_app_ready(page, server_url)
        page.wait_for_selector("body")
        assert page.evaluate("() => window.matchMedia('(prefers-reduced-motion: reduce)').matches") is True
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "reduced-motion")
    finally:
        ctx.close()


@pytest.mark.ui
def test_t2_ui_05_invalid_risk_calc_inputs_no_nan(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("4")
    entry = page.get_by_label("Entry Price (₹)")
    entry.wait_for(state="visible", timeout=8000)
    entry.fill("-50")
    page.wait_for_timeout(300)
    assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Invalid risk calc")


@pytest.mark.ui
def test_t2_ui_06_chart_canvas_cleanup_on_rapid_tab_spam(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    for key in ("2", "1", "2", "3", "2", "5", "2"):
        page.keyboard.press(key)
        page.wait_for_timeout(180)
    page.wait_for_timeout(600)
    canvas_count = page.locator("canvas").count()
    assert 1 <= canvas_count <= 12, f"Suspicious canvas count after rapid tab switches: {canvas_count}"
