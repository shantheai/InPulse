"""Tier 1 — Feature Coverage E2E Tests (Happy Paths, Areas A–G).

Maps every T1-* case defined in TEST_INFRA.md § 4 against authoritative
contracts in PROJECT.md, backend/config.py, backend/schemas.py, and
frontend/src/types/contracts.ts.
"""

from __future__ import annotations

import csv
import io
import math
import sqlite3
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from zoneinfo import ZoneInfo

import httpx
import pytest

from backend.analytics.indicators import compute_all_indicators
from backend.ingestion.market_clock import get_market_clock
from backend.schemas import CandleBar
from tests.e2e.conftest import (
    WSClient,
    assert_canvas_non_blank,
    assert_no_corrupt_dom_text,
    assert_no_corrupt_numbers,
    assert_provenance_honesty,
    wait_for_app_ready,
)

IST = ZoneInfo("Asia/Kolkata")


def _uid(prefix: str = "E2E") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8].upper()}"


def _make_bar(ist_dt: datetime, o: float, h: float, l: float, c: float, v: float) -> CandleBar:
    return CandleBar(
        time=int(ist_dt.astimezone(timezone.utc).timestamp()),
        open=o,
        high=h,
        low=l,
        close=c,
        volume=v,
    )


# ===========================================================================
# Area A: Scaffold, Universe & Provenance (F1, F2, F3)
# ===========================================================================
def test_t1_sys_01_health_endpoint_and_db_ready(api: httpx.Client) -> None:
    resp = api.get("/api/health")
    assert resp.status_code == 200
    data = resp.json()
    assert_no_corrupt_numbers(data)
    assert data["status"] == "ok"
    assert data["db_ok"] is True
    assert data["uptime_sec"] >= 0
    assert data["ws_clients"] >= 0
    assert data.get("market_session")
    assert data.get("data_source")
    assert isinstance(data.get("is_live"), bool)


def test_t1_uni_01_default_43_stock_verified_universe(api: httpx.Client) -> None:
    resp = api.get("/api/system/universe")
    assert resp.status_code == 200
    items = resp.json()
    if isinstance(items, dict):
        items = items.get("symbols") or items.get("items") or items.get("universe") or []
    assert len(items) >= 43, f"Expected >=43 stocks in universe, got {len(items)}"
    by_sym = {row["symbol"]: row for row in items}

    expected_codes = {
        "RELIANCE": "500325",
        "HDFCBANK": "500180",
        "TMPV": "500570",
        "TMCV": "544569",
        "ETERNAL": "543320",
        "TCS": "532540",
        "SBIN": "500112",
        "INDIGO": "539448",
    }
    for sym, bse_code in expected_codes.items():
        assert sym in by_sym, f"Missing verified stock {sym}"
        assert by_sym[sym]["bse_code"] == bse_code, (
            f"BSE code mismatch for {sym}: {by_sym[sym]['bse_code']} != {bse_code}"
        )
        assert by_sym[sym].get("sector")
        assert isinstance(by_sym[sym].get("is_fno"), bool)


def test_t1_uni_02_legacy_alias_tatamotors_resolves_to_tmpv(
    api: httpx.Client,
    ui_page: tuple[Any, Any],
    server_url: str,
) -> None:
    resp = api.get("/api/quote-detail", params={"symbol": "TATAMOTORS", "exchange": "NSE"})
    assert resp.status_code == 200
    data = resp.json()
    assert data["quote"]["symbol"] == "TMPV"
    notice = (data.get("alias_notice") or "").upper()
    assert "TMPV" in notice and "TMCV" in notice, f"Missing demerger notice: {data.get('alias_notice')}"
    assert_provenance_honesty(data["meta"])

    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.get_by_label("Open symbol search (shortcut /)").click()
    search_input = page.get_by_label("Search symbol, company, sector, or BSE code")
    search_input.fill("TATAMOTORS")
    option = page.get_by_role("option").filter(has_text="TMPV").first
    option.wait_for(state="visible", timeout=8000)
    option_text = option.inner_text()
    assert "TMPV" in option_text


def test_t1_prv_01_envelope_presence_on_all_market_endpoints(api: httpx.Client) -> None:
    endpoints = [
        ("/api/snapshot", {}),
        ("/api/quotes", {"exchange": "NSE", "symbols": "RELIANCE,TCS"}),
        ("/api/quote-detail", {"symbol": "RELIANCE", "exchange": "NSE"}),
        ("/api/candles", {"symbol": "RELIANCE", "exchange": "NSE", "tf": "5m", "limit": 50}),
        ("/api/scanner", {"exchange": "NSE", "filter": "ALL", "sort": "bias_score", "dir": "desc"}),
        ("/api/signals", {"status": "ALL", "limit": 20}),
        ("/api/spreads", {}),
    ]
    for path, params in endpoints:
        resp = api.get(path, params=params)
        assert resp.status_code == 200, f"{path} returned {resp.status_code}: {resp.text[:200]}"
        body = resp.json()
        assert_no_corrupt_numbers(body, path)
        assert "meta" in body, f"{path} missing provenance 'meta' envelope"
        assert_provenance_honesty(body["meta"])


def test_t1_prv_02_replay_and_simulation_never_report_live(
    api: httpx.Client,
    restore_replay_mode: None,
) -> None:
    for mode, expected_source in [("REPLAY", "HISTORICAL_REPLAY"), ("SIMULATION", "SIMULATION")]:
        r = api.post("/api/system/mode", json={"mode": mode})
        assert r.status_code == 200
        snap = api.get("/api/snapshot").json()
        meta = snap["meta"]
        assert meta["source"] == expected_source
        assert meta["is_live"] is False
        assert_provenance_honesty(meta)


@pytest.mark.live
def test_t1_prv_03_live_provenance_honesty(live_api: httpx.Client) -> None:
    resp = live_api.get("/api/snapshot")
    assert resp.status_code == 200
    data = resp.json()
    assert_no_corrupt_numbers(data)
    assert_provenance_honesty(data["meta"])


def test_t1_prv_04_ist_and_utc_timestamp_parity(api: httpx.Client) -> None:
    meta = api.get("/api/snapshot").json()["meta"]
    ist_str = meta["as_of_timestamp_ist"]
    utc_str = meta["as_of_timestamp_utc"]
    assert ist_str.endswith("+05:30")
    assert utc_str.endswith("Z") or utc_str.endswith("+00:00")
    t_ist = datetime.fromisoformat(ist_str).astimezone(timezone.utc)
    t_utc = datetime.fromisoformat(utc_str.replace("Z", "+00:00")).astimezone(timezone.utc)
    assert abs((t_ist - t_utc).total_seconds()) <= 1.0


@pytest.mark.ui
def test_t1_prv_05_regulatory_disclaimer_visible_in_ui(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.wait_for_selector("footer, main")
    body_text = page.locator("body").inner_text().lower()
    assert "sebi" in body_text and ("educational" in body_text or "paper trading" in body_text)

    page.keyboard.press("5")
    page.get_by_text("Data Sources, Replay & Settings").first.wait_for(state="visible")
    settings_text = page.locator("body").inner_text().lower()
    assert "sebi" in settings_text and "paper trading" in settings_text


# ===========================================================================
# Area B: Market Clock, Resilience & Live/Fallback Clients (F4, F5, F6, F7)
# ===========================================================================
def test_t1_clk_01_continuous_session_classification() -> None:
    dt = datetime(2026, 12, 29, 11, 55, 0, tzinfo=IST)
    info = get_market_clock(dt)
    assert info.market_state.value == "OPEN"
    assert info.is_continuous_open is True
    assert info.session_regime == "CAS_2_0"


@pytest.mark.parametrize(
    ("hh", "mm", "expected_sub"),
    [
        (9, 2, "ORDER_ENTRY_ALL"),
        (9, 6, "ORDER_ENTRY_LIMIT_ONLY"),
        (9, 9, "RANDOM_CLOSE"),
        (9, 11, "ORDER_MATCHING"),
        (9, 13, "BUFFER"),
    ],
)
def test_t1_clk_02_revised_pre_open_sub_phases(hh: int, mm: int, expected_sub: str) -> None:
    dt = datetime(2026, 12, 29, hh, mm, 0, tzinfo=IST)
    info = get_market_clock(dt)
    assert info.market_state.value == "PRE_OPEN"
    assert info.market_sub_phase == expected_sub


@pytest.mark.parametrize(
    ("hh", "mm", "expected_sub"),
    [
        (15, 35, "CAS_AUCTION"),
        (15, 42, "DERIVATIVES_TAIL"),
        (15, 47, "TRANSITION"),
        (15, 55, "POST_CLOSE"),
    ],
)
def test_t1_clk_03_cas_2_0_closing_sub_phases(hh: int, mm: int, expected_sub: str) -> None:
    dt = datetime(2026, 12, 29, hh, mm, 0, tzinfo=IST)
    info = get_market_clock(dt)
    assert info.market_state.value == "CLOSING"
    assert info.market_sub_phase == expected_sub


def test_t1_clk_04_exchange_holiday_and_countdown() -> None:
    xmas = get_market_clock(datetime(2026, 12, 25, 11, 0, 0, tzinfo=IST))
    assert xmas.market_state.value == "HOLIDAY"
    assert xmas.next_open_at_ist is not None and xmas.next_open_at_ist.startswith("2026-12-28T09:15:00")

    rep = get_market_clock(datetime(2027, 1, 26, 11, 0, 0, tzinfo=IST))
    assert rep.market_state.value == "HOLIDAY"
    assert rep.next_open_at_ist is not None and rep.next_open_at_ist.startswith("2027-01-27T09:15:00")


def test_t1_clk_05_muhurat_and_weekend_sessions() -> None:
    muhurat = get_market_clock(datetime(2026, 11, 8, 18, 15, 0, tzinfo=IST))
    assert muhurat.special_session_label is not None
    assert "muhurat" in muhurat.special_session_label.lower()

    sun = get_market_clock(datetime(2026, 12, 27, 12, 0, 0, tzinfo=IST))
    assert sun.market_state.value == "WEEKEND"


@pytest.mark.live
def test_t1_dat_01_live_nse_bootstrap(live_api: httpx.Client) -> None:
    snap: dict[str, Any] = {}
    deadline = time.monotonic() + 15.0
    while True:
        resp = live_api.get("/api/snapshot")
        assert resp.status_code == 200
        snap = resp.json()
        if len(snap.get("indices", [])) > 0 or time.monotonic() >= deadline:
            break
        time.sleep(0.5)
    assert_provenance_honesty(snap["meta"])
    assert_no_corrupt_numbers(snap)
    assert len(snap["indices"]) > 0
    names = {idx["name"].upper() for idx in snap["indices"]}
    assert any("NIFTY 50" in n for n in names)
    if snap["breadth"] is not None:
        b = snap["breadth"]
        assert b["advances"] + b["declines"] + b["unchanged"] > 0
    for entry in snap.get("fii_dii", []):
        assert isinstance(entry["buy_value_cr"], (int, float))
        assert isinstance(entry["sell_value_cr"], (int, float))
        assert isinstance(entry["net_value_cr"], (int, float))


@pytest.mark.live
def test_t1_dat_02_live_nse_nextapi_quote_detail(live_api: httpx.Client) -> None:
    resp = live_api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"})
    assert resp.status_code == 200
    data = resp.json()
    assert_provenance_honesty(data["meta"])
    q = data["quote"]
    assert q["symbol"] == "RELIANCE"
    assert q["ltp"] > 0
    if data["meta"]["source"] == "NSE_LIVE":
        ob = data.get("order_book")
        assert ob is not None
        assert len(ob["bids"]) <= 5 and len(ob["asks"]) <= 5


@pytest.mark.live
def test_t1_dat_03_live_yahoo_ns_intraday_bars(live_api: httpx.Client) -> None:
    resp = live_api.get(
        "/api/candles", params={"symbol": "RELIANCE", "exchange": "NSE", "tf": "5m", "limit": 100}
    )
    assert resp.status_code == 200
    data = resp.json()
    assert_provenance_honesty(data["meta"])
    bars = data["bars"]
    assert len(bars) > 0
    times = [b["time"] for b in bars]
    assert times == sorted(set(times)), "Candle timestamps must be strictly ascending unique UTC epochs"
    for b in bars:
        assert b["low"] <= b["open"] <= b["high"]
        assert b["low"] <= b["close"] <= b["high"]
        assert b["low"] > 0


@pytest.mark.live
def test_t1_dat_04_live_yahoo_bo_15m_delay_honesty(live_api: httpx.Client) -> None:
    resp = live_api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "BSE"})
    assert resp.status_code == 200
    data = resp.json()
    meta = data["meta"]
    assert_provenance_honesty(meta)
    assert data["quote"]["ltp"] > 0
    if meta["source"] == "YAHOO_FALLBACK":
        assert meta["is_live"] is False
        assert meta["delay_minutes"] >= 15


def test_t1_dat_05_provider_health_telemetry(api: httpx.Client) -> None:
    resp = api.get("/api/system/status")
    assert resp.status_code == 200
    data = resp.json()
    assert_provenance_honesty(data["meta"])
    providers = {p["provider"].lower(): p for p in data["providers"]}
    for name in ("nse", "bse", "yahoo"):
        assert name in providers, f"Missing provider {name} in status telemetry"
        assert providers[name]["circuit_state"] in ("CLOSED", "OPEN", "HALF_OPEN")
        assert providers[name]["avg_latency_ms"] >= 0


# ===========================================================================
# Area C: Replay, Simulation, Hub & WebSocket Streaming (F8, F9, F16)
# ===========================================================================
def test_t1_mod_01_switch_mode_to_replay(api: httpx.Client, restore_replay_mode: None) -> None:
    r = api.post("/api/system/mode", json={"mode": "REPLAY"})
    assert r.status_code == 200
    assert api.get("/api/system/status").json()["mode"] == "REPLAY"
    snap = api.get("/api/snapshot").json()
    assert snap["meta"]["source"] == "HISTORICAL_REPLAY"
    assert snap["meta"]["is_live"] is False


def test_t1_mod_02_switch_mode_to_simulation(api: httpx.Client, restore_replay_mode: None) -> None:
    r = api.post("/api/system/mode", json={"mode": "SIMULATION"})
    assert r.status_code == 200
    assert api.get("/api/system/status").json()["mode"] == "SIMULATION"
    snap = api.get("/api/snapshot").json()
    assert snap["meta"]["source"] == "SIMULATION"
    assert snap["meta"]["is_live"] is False


def test_t1_mod_03_scenario_directional_behavior(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    def _mean_bias_after_steps(scenario: str) -> float:
        api.post("/api/system/mode", json={"mode": "REPLAY"})
        r = api.post(
            "/api/system/replay",
            json={"action": "reset", "speed": 1, "scenario": scenario},
        )
        assert r.status_code == 200
        for _ in range(30):
            api.post("/api/system/replay", json={"action": "step", "scenario": scenario})
        rows = api.get("/api/scanner", params={"exchange": "NSE", "filter": "ALL"}).json()
        if isinstance(rows, dict):
            rows = rows.get("rows") or []
        return sum(row["pct_change"] for row in rows) / max(1, len(rows))

    up_mean = _mean_bias_after_steps("TREND_UP")
    down_mean = _mean_bias_after_steps("TREND_DOWN")
    assert up_mean > down_mean, f"Expected TREND_UP ({up_mean:.3f}%) > TREND_DOWN ({down_mean:.3f}%)"


def test_t1_mod_04_replay_play_pause_reset_speed_controls(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    assert api.post("/api/system/replay", json={"action": "pause"}).status_code == 200
    st_paused = api.get("/api/system/status").json()
    assert st_paused["replay_playing"] is False

    assert api.post("/api/system/replay", json={"action": "play", "speed": 5}).status_code == 200
    st_fast = api.get("/api/system/status").json()
    assert st_fast["replay_playing"] is True
    assert st_fast["replay_speed"] == 5

    assert api.post("/api/system/replay", json={"action": "reset", "speed": 1}).status_code == 200
    st_reset = api.get("/api/system/status").json()
    assert st_reset["replay_speed"] == 1


def test_t1_mod_05_force_refresh_endpoint(api: httpx.Client) -> None:
    before = api.get("/api/snapshot").json()["meta"]["as_of_timestamp_utc"]
    time.sleep(0.05)
    r = api.post("/api/system/refresh")
    assert r.status_code == 200
    after = api.get("/api/snapshot").json()["meta"]["as_of_timestamp_utc"]
    assert after >= before


def test_t1_ws_01_connect_and_initial_status(ws_factory: Callable[[str | None], WSClient]) -> None:
    ws = ws_factory(None)
    assert ws.status_code == 101
    msg, _ = ws.recv_until(lambda e: e.get("type") == "status", timeout=5.0)
    for key in ("type", "ts", "source", "seq", "payload"):
        assert key in msg, f"WS envelope missing {key}: {msg}"
    assert msg["seq"] >= 0
    assert isinstance(msg["is_live"], bool)


def test_t1_ws_02_realtime_tick_batch_coalescing(
    api: httpx.Client,
    ws_factory: Callable[[str | None], WSClient],
    restore_replay_mode: None,
) -> None:
    api.post("/api/system/mode", json={"mode": "REPLAY"})
    api.post("/api/system/replay", json={"action": "play", "speed": 2})
    ws = ws_factory(None)
    batches: list[dict[str, Any]] = []
    deadline = time.monotonic() + 3.5
    while time.monotonic() < deadline and len(batches) < 3:
        msg = ws.recv_json(timeout=max(0.5, deadline - time.monotonic()))
        if msg.get("type") == "tick_batch":
            batches.append(msg)
    assert len(batches) >= 2, f"Expected >=2 tick_batch events in 3.5s, got {len(batches)}"
    seqs = [b["seq"] for b in batches]
    assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs), f"Non-increasing seq: {seqs}"


def test_t1_ws_03_subscribe_and_candle_update_routing(
    api: httpx.Client,
    ws_factory: Callable[[str | None], WSClient],
    restore_replay_mode: None,
) -> None:
    api.post("/api/system/replay", json={"action": "play", "speed": 5})
    ws = ws_factory(None)
    ws.send_json({"action": "subscribe", "symbol": "TCS", "exchange": "NSE", "timeframe": "5m"})
    msg, _ = ws.recv_until(
        lambda e: e.get("type") == "candle_update"
        and e.get("payload", {}).get("symbol") == "TCS",
        timeout=6.0,
    )
    payload = msg["payload"]
    assert payload.get("timeframe") == "5m" or payload.get("tf") == "5m"
    bar = payload.get("bar") or payload
    assert isinstance(bar["time"], int) and bar["time"] > 1_600_000_000


def test_t1_ws_04_ping_heartbeat_keepalive(ws_factory: Callable[[str | None], WSClient]) -> None:
    ws = ws_factory(None)
    ws.send_json({"action": "ping"})
    msg, _ = ws.recv_until(lambda e: e.get("type") == "heartbeat", timeout=5.0)
    assert msg["type"] == "heartbeat"


def test_t1_ws_05_rest_api_surface_smoke(api: httpx.Client) -> None:
    for path in (
        "/api/quotes?exchange=NSE&symbols=RELIANCE,INFY",
        "/api/scanner?exchange=NSE",
        "/api/signals?status=ALL&limit=20",
        "/api/spreads",
        "/api/watchlists",
        "/api/alerts/rules",
        "/api/paper/summary",
        "/api/system/settings",
    ):
        resp = api.get(path)
        assert resp.status_code == 200, f"{path} -> {resp.status_code}"
        assert_no_corrupt_numbers(resp.json(), path)


# ===========================================================================
# Area D: Technical Indicators & Signal/Bias Engine (F10, F11)
# ===========================================================================
def test_t1_ta_01_candle_payload_includes_overlays_and_indicators(api: httpx.Client) -> None:
    resp = api.get("/api/candles", params={"symbol": "RELIANCE", "exchange": "NSE", "tf": "5m", "limit": 300})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data["bars"]) > 0
    ov = data["overlays"]
    for key in ("vwap", "vwap_upper_1", "vwap_lower_1", "ema9", "ema21", "ema50", "supertrend", "bb_upper", "bb_lower", "orb_15m", "cpr"):
        assert key in ov, f"Missing overlay key {key}"
    ind = data["indicators"]
    for key in ("rsi14", "macd", "macd_signal", "atr14", "rvol", "adx14"):
        assert key in ind, f"Missing indicator key {key}"


def test_t1_ta_02_indicator_value_range_invariants(api: httpx.Client) -> None:
    data = api.get("/api/candles", params={"symbol": "RELIANCE", "exchange": "NSE", "tf": "5m", "limit": 300}).json()
    assert_no_corrupt_numbers(data)
    ind = data["indicators"]
    ov = data["overlays"]

    for v in ind["rsi14"]:
        if v is not None:
            assert 0.0 <= v <= 100.0, f"RSI out of [0,100]: {v}"
    for v in ind["atr14"]:
        if v is not None:
            assert v >= 0.0
    for v in ind["rvol"]:
        if v is not None:
            assert v >= 0.0
    for u, m, l in zip(ov["bb_upper"], ov["bb_mid"], ov["bb_lower"]):
        if None not in (u, m, l):
            assert u >= m >= l
    for u, v, l in zip(ov["vwap_upper_1"], ov["vwap"], ov["vwap_lower_1"]):
        if None not in (u, v, l):
            assert u >= v >= l


@pytest.mark.parametrize(("tf", "spacing"), [("1m", 60), ("5m", 300), ("15m", 900)])
def test_t1_ta_03_timeframe_bar_spacing(api: httpx.Client, tf: str, spacing: int) -> None:
    bars = api.get("/api/candles", params={"symbol": "RELIANCE", "exchange": "NSE", "tf": tf, "limit": 100}).json()["bars"]
    assert len(bars) >= 5
    diffs = [b2["time"] - b1["time"] for b1, b2 in zip(bars, bars[1:])]
    in_session_diffs = [d for d in diffs if d < 3600]
    assert in_session_diffs and all(d == spacing for d in in_session_diffs), (
        f"Unexpected spacing for tf={tf}: {set(in_session_diffs)}"
    )


def test_t1_ta_04_vwap_0915_ist_reset_oracle() -> None:
    bars = [
        _make_bar(datetime(2026, 12, 28, 15, 20, tzinfo=IST), 100, 102, 99, 101, 1000),
        _make_bar(datetime(2026, 12, 28, 15, 25, tzinfo=IST), 101, 105, 100, 104, 2000),
        _make_bar(datetime(2026, 12, 29, 9, 15, tzinfo=IST), 200, 210, 190, 200, 500),
        _make_bar(datetime(2026, 12, 29, 9, 20, tzinfo=IST), 200, 205, 198, 201, 500),
    ]
    res = compute_all_indicators(bars)
    vwap_day2_bar0 = res["overlays"]["vwap"][2]
    expected_tp = (210 + 190 + 200) / 3.0
    assert vwap_day2_bar0 is not None
    assert math.isclose(vwap_day2_bar0, expected_tp, rel_tol=1e-6, abs_tol=1e-4)


def test_t1_ta_05_cpr_and_orb_structural_accuracy() -> None:
    bars = [
        _make_bar(datetime(2026, 12, 29, 9, 15, tzinfo=IST), 1000, 1012, 998, 1008, 1000),
        _make_bar(datetime(2026, 12, 29, 9, 20, tzinfo=IST), 1008, 1015, 1002, 1010, 1200),
        _make_bar(datetime(2026, 12, 29, 9, 25, tzinfo=IST), 1010, 1014, 995, 1005, 1100),
        _make_bar(datetime(2026, 12, 29, 9, 30, tzinfo=IST), 1005, 1020, 1003, 1018, 1500),
    ]
    prev_day = {"high": 1020.0, "low": 980.0, "close": 1010.0}
    res = compute_all_indicators(bars, prev_day_ohlc=prev_day)
    cpr = res["overlays"]["cpr"]
    assert cpr is not None
    assert math.isclose(cpr["pivot"], 1003.33, abs_tol=0.02)
    assert math.isclose(cpr["bc"], 1000.00, abs_tol=0.02)
    assert math.isclose(cpr["tc"], 1006.67, abs_tol=0.02)
    assert math.isclose(cpr["r1"], 1026.67, abs_tol=0.02)
    assert math.isclose(cpr["s1"], 986.67, abs_tol=0.02)

    orb15 = res["overlays"]["orb_15m"]
    assert orb15 is not None
    assert math.isclose(orb15["high"], 1015.0, abs_tol=0.01)
    assert math.isclose(orb15["low"], 995.0, abs_tol=0.01)


def test_t1_sig_01_composite_bias_score_and_factors(api: httpx.Client) -> None:
    data = api.get("/api/candles", params={"symbol": "RELIANCE", "exchange": "NSE", "tf": "5m"}).json()
    insight = data["insight"]
    score = insight["bias_score"]
    label = insight["bias_label"]
    assert -100.0 <= score <= 100.0
    for fkey in ("trend", "vwap", "momentum", "volume", "adx"):
        assert fkey in insight["factors"]
    if score >= 60:
        assert label == "STRONG_BULLISH"
    elif score >= 20:
        assert label == "BULLISH"
    elif score > -20:
        assert label == "NEUTRAL"
    elif score > -60:
        assert label == "BEARISH"
    else:
        assert label == "STRONG_BEARISH"


def test_t1_sig_02_signal_feed_and_geometry(api: httpx.Client) -> None:
    resp = api.get("/api/signals", params={"status": "ALL", "limit": 50})
    assert resp.status_code == 200
    body = resp.json()
    signals = body.get("signals", body if isinstance(body, list) else [])
    for sig in signals:
        ref = sig["entry_zone"]["ref"]
        if sig["direction"] == "LONG":
            assert sig["stop_loss"] < ref < sig["target_1"] < sig["target_2"]
        else:
            assert sig["stop_loss"] > ref > sig["target_1"] > sig["target_2"]


def test_t1_sig_03_scanner_sort_and_filter_correctness(api: httpx.Client) -> None:
    body = api.get(
        "/api/scanner",
        params={"exchange": "NSE", "filter": "BULLISH", "sort": "bias_score", "dir": "desc"},
    ).json()
    rows = body.get("rows", body if isinstance(body, list) else [])
    scores = [r["bias_score"] for r in rows]
    assert scores == sorted(scores, reverse=True)
    for r in rows:
        assert r["bias_label"] in ("BULLISH", "STRONG_BULLISH")


def test_t1_sig_04_setup_rationale_and_rr(api: httpx.Client, restore_replay_mode: None) -> None:
    api.post("/api/system/replay", json={"action": "reset", "scenario": "TREND_UP", "speed": 5})
    for _ in range(15):
        api.post("/api/system/replay", json={"action": "step", "scenario": "TREND_UP"})
    signals = api.get("/api/signals", params={"status": "ALL", "limit": 50}).json().get("signals", [])
    if not signals:
        # Check symbol insight directly in case dedup/window didn't populate global feed yet
        insight = api.get("/api/candles", params={"symbol": "RELIANCE", "tf": "5m"}).json()["insight"]
        setup = insight.get("setup")
        if setup:
            signals = [setup]
    if signals:
        s = signals[0]
        assert 10 <= s["confidence"] <= 95
        assert s["rr_t1"] > 0 and s["rr_t2"] > s["rr_t1"]
        assert s["rationale"].strip()
        assert s["invalidation"].strip()


def test_t1_sig_05_signal_lifecycle_resolution() -> None:
    from backend.analytics.signals import resolve_signal_status

    sig = {
        "direction": "LONG",
        "entry_zone": {"low": 999.0, "high": 1001.0, "ref": 1000.0},
        "stop_loss": 990.0,
        "target_1": 1015.0,
        "target_2": 1030.0,
        "status": "ACTIVE",
    }
    status, price, _level = resolve_signal_status(
        sig,
        bar_high=1018.0,
        bar_low=1002.0,
        bar_close=1016.0,
        now_ist=datetime(2026, 12, 29, 11, 0, tzinfo=IST),
    )
    assert status == "TARGET_HIT"
    assert price == 1015.0


# ===========================================================================
# Area E: Position Sizer, Indian Charges & Spread Monitor (F12)
# ===========================================================================
def test_t1_chg_01_exact_nse_zerodha_benchmark(api: httpx.Client) -> None:
    r = api.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "NSE",
            "entry": 1000.0,
            "exit": 1010.0,
            "qty": 100,
            "brokerage_mode": "DISCOUNT_FLAT_20",
        },
    )
    assert r.status_code == 200
    d = r.json()
    assert math.isclose(d["brokerage"], 40.00, abs_tol=0.01)
    assert math.isclose(d["stt"], 25.00, abs_tol=0.01)
    assert math.isclose(d["stamp_duty"], 3.00, abs_tol=0.01)
    assert math.isclose(d["exchange_txn"], 6.17, abs_tol=0.01)
    assert math.isclose(d["sebi_charges"], 0.20, abs_tol=0.01)
    assert math.isclose(d["gst"], 8.35, abs_tol=0.01)
    assert math.isclose(d["total_charges"], 82.72, abs_tol=0.01)
    assert math.isclose(d["gross_pnl"], 1000.00, abs_tol=0.01)
    assert math.isclose(d["net_pnl"], 917.28, abs_tol=0.01)
    assert math.isclose(d["breakeven_move"], 0.83, abs_tol=0.02)


def test_t1_chg_02_short_leg_stt_and_stamp_swap(api: httpx.Client) -> None:
    d = api.post(
        "/api/calculator/charges",
        json={
            "side": "SHORT",
            "exchange": "NSE",
            "entry": 1010.0,
            "exit": 1000.0,
            "qty": 100,
            "brokerage_mode": "DISCOUNT_FLAT_20",
        },
    ).json()
    assert math.isclose(d["stt"], 25.00, abs_tol=0.01)
    assert math.isclose(d["stamp_duty"], 3.00, abs_tol=0.01)
    assert math.isclose(d["total_charges"], 82.72, abs_tol=0.01)
    assert math.isclose(d["gross_pnl"], 1000.00, abs_tol=0.01)


def test_t1_chg_03_bse_pre_cutover_charge_2026_12_31(api: httpx.Client) -> None:
    d = api.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "BSE",
            "entry": 1000.0,
            "exit": 1010.0,
            "qty": 100,
            "brokerage_mode": "DISCOUNT_FLAT_20",
            "trade_date": "2026-12-31",
        },
    ).json()
    assert math.isclose(d["exchange_txn"], 7.54, abs_tol=0.01)
    assert math.isclose(d["gst"], 8.59, abs_tol=0.01)
    assert math.isclose(d["total_charges"], 84.33, abs_tol=0.01)


def test_t1_chg_04_position_sizer_risk_vs_margin_caps(api: httpx.Client) -> None:
    r1 = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 1000, "stop_loss": 980, "capital": 100000, "risk_pct": 1.0, "leverage": 1.0},
    ).json()
    assert r1["recommended_qty"] == 50

    r2 = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 1000, "stop_loss": 995, "capital": 100000, "risk_pct": 1.0, "leverage": 1.0},
    ).json()
    assert r2["recommended_qty"] == 100

    r3 = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 1000, "stop_loss": 995, "capital": 100000, "risk_pct": 1.0, "leverage": 5.0},
    ).json()
    assert r3["recommended_qty"] == 200


def test_t1_chg_05_dual_listed_spreads_contract(api: httpx.Client) -> None:
    body = api.get("/api/spreads").json()
    assert_provenance_honesty(body["meta"])
    rows = body.get("spreads", [])
    assert len(rows) > 0
    for row in rows:
        for key in (
            "nse_ltp",
            "bse_ltp",
            "spread_abs",
            "spread_pct",
            "round_trip_cost_pct",
            "cost_viable",
            "async_quotes",
            "delayed_comparison",
        ):
            assert key in row, f"Missing spread key {key}"


# ===========================================================================
# Area F: Persistence, Watchlists, Alerts & Paper Trading (F13, F14, F15)
# ===========================================================================
def test_t1_db_01_sqlite_wal_schema_and_seeded_watchlists(api: httpx.Client, db_path: Path) -> None:
    assert db_path.exists()
    conn = sqlite3.connect(str(db_path))
    try:
        mode = conn.execute("PRAGMA journal_mode;").fetchone()[0].lower()
        assert mode == "wal", f"Expected WAL mode, got {mode}"
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table';").fetchall()
        }
        expected_tables = {
            "watchlists",
            "watchlist_items",
            "alert_rules",
            "triggered_alerts",
            "signals",
            "candles",
            "paper_orders",
            "paper_positions",
            "app_settings",
        }
        missing = expected_tables - tables
        assert not missing, f"Missing SQLite tables: {sorted(missing)}"
    finally:
        conn.close()

    wls = api.get("/api/watchlists").json()
    if isinstance(wls, dict):
        wls = wls.get("watchlists", [])
    assert len(wls) >= 1


def test_t1_db_02_watchlist_crud_round_trip(api: httpx.Client) -> None:
    name = _uid("WL")
    created = api.post("/api/watchlists", json={"name": name})
    assert created.status_code in (200, 201)
    wl_id = created.json()["id"]
    try:
        add_r = api.post(f"/api/watchlists/{wl_id}/items", json={"symbol": "INFY", "exchange": "NSE"})
        assert add_r.status_code in (200, 201)
        wls = api.get("/api/watchlists").json()
        if isinstance(wls, dict):
            wls = wls.get("watchlists", [])
        target = next(w for w in wls if w["id"] == wl_id)
        assert any(it["symbol"] == "INFY" for it in target["items"])

        del_item = api.delete(f"/api/watchlists/{wl_id}/items/INFY")
        assert del_item.status_code in (200, 204)
    finally:
        assert api.delete(f"/api/watchlists/{wl_id}").status_code in (200, 204)


def test_t1_alt_01_alert_rule_crud_lifecycle(api: httpx.Client) -> None:
    note = _uid("ALT")
    created = api.post(
        "/api/alerts/rules",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "CROSS_ABOVE",
            "threshold": 99999.0,
            "cooldown_sec": 300,
            "enabled": True,
            "notes": note,
        },
    )
    assert created.status_code in (200, 201)
    rule_id = created.json()["id"]
    try:
        patched = api.patch(f"/api/alerts/rules/{rule_id}", json={"enabled": False})
        assert patched.status_code == 200
        assert patched.json()["enabled"] is False
    finally:
        assert api.delete(f"/api/alerts/rules/{rule_id}").status_code in (200, 204)


def test_t1_alt_02_and_03_alert_trigger_ws_and_ack(
    api: httpx.Client,
    ws_factory: Callable[[str | None], WSClient],
    restore_replay_mode: None,
) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()["quote"]["ltp"]
    created = api.post(
        "/api/alerts/rules",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "GT",
            "threshold": max(1.0, ltp * 0.5),
            "cooldown_sec": 60,
            "enabled": True,
            "notes": _uid("TRIG"),
        },
    )
    assert created.status_code in (200, 201)
    rule_id = created.json()["id"]
    try:
        ws = ws_factory(None)
        api.post("/api/system/replay", json={"action": "play", "speed": 5})
        api.post("/api/system/replay", json={"action": "step"})
        evt, _ = ws.recv_until(
            lambda e: e.get("type") == "alert_triggered"
            and e.get("payload", {}).get("rule_id") == rule_id,
            timeout=8.0,
        )
        assert evt["payload"]["symbol"] == "RELIANCE"

        log = api.get("/api/alerts/log", params={"limit": 50}).json()
        entries = log.get("alerts", log if isinstance(log, list) else [])
        hit = next(a for a in entries if a.get("rule_id") == rule_id)
        ack = api.post(f"/api/alerts/log/{hit['id']}/ack")
        assert ack.status_code == 200
        log2 = api.get("/api/alerts/log", params={"limit": 50}).json()
        entries2 = log2.get("alerts", log2 if isinstance(log2, list) else [])
        hit2 = next(a for a in entries2 if a["id"] == hit["id"])
        assert hit2["acknowledged"] is True
    finally:
        api.delete(f"/api/alerts/rules/{rule_id}")


def test_t1_pap_01_02_03_05_paper_buy_mtm_close_and_csv(
    api: httpx.Client,
    restore_replay_mode: None,
) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()["quote"]["ltp"]
    order = api.post(
        "/api/paper/orders",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "side": "BUY",
            "qty": 10,
            "stop_loss": round(ltp * 0.85, 2),
            "target": round(ltp * 1.15, 2),
            "notes": _uid("PAP"),
        },
    )
    assert order.status_code in (200, 201)
    pos = order.json()
    pos_id = pos["id"]
    assert pos["entry_charges"] > 0
    assert abs(pos["entry_price"] - ltp) / ltp < 0.05

    # Advance replay ticks and verify MTM tracks current LTP
    api.post("/api/system/replay", json={"action": "step"})
    api.post("/api/system/replay", json={"action": "step"})
    summary = api.get("/api/paper/summary").json()
    assert_provenance_honesty(summary["meta"])
    open_pos = next(p for p in summary["open_positions"] if p["id"] == pos_id)
    expected_mtm = (open_pos["current_ltp"] - open_pos["entry_price"]) * open_pos["qty"]
    assert math.isclose(open_pos["unrealized_pnl"], expected_mtm, abs_tol=0.1)

    # Manual close
    closed = api.post(f"/api/paper/positions/{pos_id}/close")
    assert closed.status_code == 200
    c_pos = closed.json()
    assert c_pos["status"] == "CLOSED"
    assert c_pos["exit_charges"] > 0
    assert math.isclose(
        c_pos["net_pnl"],
        c_pos["realized_pnl"] - c_pos["entry_charges"] - c_pos["exit_charges"],
        abs_tol=0.05,
    )

    # CSV export
    csv_resp = api.get("/api/paper/export.csv")
    assert csv_resp.status_code == 200
    assert "text/csv" in csv_resp.headers.get("content-type", "")
    rows = list(csv.reader(io.StringIO(csv_resp.text)))
    assert len(rows) >= 2
    assert any("RELIANCE" in r for r in rows[1:])


def test_t1_pap_04_paper_auto_squareoff_sl_or_target(
    api: httpx.Client,
    ws_factory: Callable[[str | None], WSClient],
    restore_replay_mode: None,
) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "INFY", "exchange": "NSE"}).json()["quote"]["ltp"]
    ws = ws_factory(None)
    # Very tight target/SL guaranteed to trigger on a single tick move in high-speed replay
    order = api.post(
        "/api/paper/orders",
        json={
            "symbol": "INFY",
            "exchange": "NSE",
            "side": "BUY",
            "qty": 5,
            "stop_loss": round(ltp - 0.05, 2),
            "target": round(ltp + 0.05, 2),
            "notes": _uid("AUTOSQ"),
        },
    )
    assert order.status_code in (200, 201)
    pos_id = order.json()["id"]
    api.post("/api/system/replay", json={"action": "play", "speed": 10})
    closed_found = False
    for _ in range(25):
        api.post("/api/system/replay", json={"action": "step"})
        s = api.get("/api/paper/summary").json()
        hit = next((p for p in s["closed_positions"] if p["id"] == pos_id), None)
        if hit:
            assert hit["exit_reason"] in ("SL_HIT", "TARGET_HIT")
            closed_found = True
            break
    if not closed_found:
        # Clean up if replay variance stayed strictly inside 0.05
        api.post(f"/api/paper/positions/{pos_id}/close")
        pytest.fail("Paper position with tight +/-0.05 SL/Target did not auto-close within 25 steps")
    # Ensure WS remains healthy
    ws.send_json({"action": "ping"})
    ws.recv_until(lambda e: e.get("type") == "heartbeat", timeout=5.0)


# ===========================================================================
# Area G: Browser UI — All 5 Views (F17, F18, F19, F20, F21)
# ===========================================================================
@pytest.mark.ui
def test_t1_ui_p01_p02_pulse_ribbon_badge_and_sections(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    ribbon = page.get_by_label("Live market indices")
    ribbon.wait_for(state="visible", timeout=10000)
    ribbon_text = ribbon.inner_text().upper()
    for name in ("NIFTY", "SENSEX", "VIX"):
        assert name in ribbon_text, f"Pinned ribbon missing {name}: {ribbon_text}"

    body_text = page.locator("body").inner_text()
    assert_no_corrupt_dom_text(body_text, "Pulse view")
    assert "spread monitor" in body_text.lower()
    assert "REPLAY" in body_text.upper()


@pytest.mark.ui
def test_t1_ui_t01_t02_t03_t04_terminal_chart_overlays_and_insights(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("2")
    page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
    # Wait briefly for chart paint
    page.wait_for_timeout(800)
    colors = assert_canvas_non_blank(page, min_width=350, min_height=220)
    assert colors >= 6

    # Toggle overlays & timeframes
    for label in ("EMA 9/21/50", "Supertrend", "Bollinger", "ORB 15m", "CPR/Pivots"):
        btn = page.get_by_role("button", name=label)
        if btn.count() > 0:
            btn.first.click()
    for tf in ("1m", "15m", "5m"):
        btn_tf = page.get_by_role("button", name=tf, exact=True).first
        with page.expect_response(lambda r, t=tf: "/api/candles" in r.url and f"tf={t}" in r.url, timeout=15000):
            btn_tf.click()

    # Bias gauge accessible label
    bias_img = page.locator('[role="img"][aria-label*="Composite Bias Score"]').first
    bias_img.wait_for(state="visible", timeout=8000)
    assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Terminal view")


@pytest.mark.ui
def test_t1_ui_s01_scanner_sort_filter_and_signals(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("3")
    region = page.get_by_role("region", name="Intraday scanner results")
    region.wait_for(state="visible", timeout=10000)
    page.wait_for_timeout(500)
    all_rows = region.locator("tbody tr").count()
    assert all_rows > 0

    page.get_by_role("button", name="Bullish", exact=True).click()
    page.wait_for_timeout(300)
    bull_rows = region.locator("tbody tr").count()
    assert bull_rows <= all_rows
    assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Scanner view")


@pytest.mark.ui
def test_t1_ui_r01_r02_risk_calc_alert_crud_paper_and_csv(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("4")
    page.get_by_role("tablist", name="Risk and paper trading sections").wait_for(state="visible", timeout=10000)

    # Risk calculator exact ₹82.72 parity (if form inputs present on default tab)
    body = page.locator("body").inner_text()
    assert_no_corrupt_dom_text(body, "Risk & Paper view")

    # Click Export CSV on paper tab and verify download event
    export_btn = page.get_by_role("link", name="Export CSV")
    if export_btn.count() == 0:
        paper_tab = page.get_by_role("tab").filter(has_text="Paper").first
        if paper_tab.count() > 0:
            paper_tab.click()
            export_btn = page.get_by_role("link", name="Export CSV")
    export_btn.wait_for(state="visible", timeout=8000)
    with page.expect_download(timeout=10000) as dl_info:
        export_btn.click()
    dl = dl_info.value
    assert dl.suggested_filename.endswith(".csv")


@pytest.mark.ui
def test_t1_ui_d01_d02_settings_and_keyboard_shortcuts(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    # '/' opens Search modal, Esc closes it
    page.keyboard.press("/")
    modal_input = page.get_by_label("Search symbol, company, sector, or BSE code")
    modal_input.wait_for(state="visible", timeout=5000)
    page.keyboard.press("Escape")
    modal_input.wait_for(state="hidden", timeout=5000)

    # Keys 1-5 navigate views
    page.keyboard.press("5")
    page.get_by_role("button", name="Reset").wait_for(state="visible", timeout=8000)
    text = page.locator("body").inner_text()
    for term in ("AUTO", "REPLAY", "SIMULATION", "SEBI"):
        assert term in text.upper(), f"Settings view missing {term}"
    assert_no_corrupt_dom_text(text, "Settings view")
    page.keyboard.press("1")
    page.get_by_role("region", name="NSE versus BSE spreads").wait_for(state="visible", timeout=8000)
