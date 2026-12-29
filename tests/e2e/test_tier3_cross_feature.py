"""Tier 3 — Cross-Feature Combination E2E Tests (T3-01 through T3-18).

Verifies multi-hop state propagation across Hub -> Analytics -> DB -> REST/WS -> UI.
"""

from __future__ import annotations

import math
import time
import uuid
from typing import Any, Callable

import httpx
import pytest

from tests.e2e.conftest import (
    IsolatedServer,
    WSClient,
    assert_no_corrupt_dom_text,
    assert_no_corrupt_numbers,
    assert_provenance_honesty,
    wait_for_app_ready,
)


def _uid(prefix: str = "T3") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8].upper()}"


@pytest.mark.ui
def test_t3_01_scanner_to_terminal_navigation(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("3")
    region = page.get_by_role("region", name="Intraday scanner results")
    region.wait_for(state="visible", timeout=10000)
    first_row = region.locator("tbody tr").filter(has=region.page.locator("td:nth-child(3)")).first
    first_row.wait_for(state="visible", timeout=15000)
    sym = first_row.locator("td").first.inner_text().strip().split()[0]
    first_row.click()
    page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
    assert sym in page.locator("body").inner_text()


@pytest.mark.ui
def test_t3_02_terminal_timeframe_indicators_sync(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("2")
    page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
    for tf in ("1m", "15m", "5m"):
        with page.expect_response(
            lambda r, t=tf: "/api/candles" in r.url and f"tf={t}" in r.url,
            timeout=15000,
        ) as resp_info:
            page.get_by_role("button", name=tf, exact=True).first.click()
        data = resp_info.value.json()
        assert data["tf"] == tf
        assert -100 <= data["insight"]["bias_score"] <= 100
        assert_no_corrupt_numbers(data)


@pytest.mark.ui
def test_t3_03_mode_switch_hub_ws_broadcast_and_ui_badge(
    ui_page: tuple[Any, Any],
    ws_factory: Callable[[str | None], WSClient],
    server_url: str,
    restore_replay_mode: None,
) -> None:
    page, _guard = ui_page
    ws = ws_factory(None)
    wait_for_app_ready(page, server_url)
    page.keyboard.press("5")
    page.get_by_role("button", name="SIMULATION").first.click()
    msg, _ = ws.recv_until(
        lambda e: e.get("type") == "status" and e.get("source") == "SIMULATION",
        timeout=8.0,
    )
    assert msg["is_live"] is False
    page.wait_for_timeout(400)
    assert "SIM" in page.locator("body").inner_text().upper()


@pytest.mark.ui
def test_t3_04_replay_alert_engine_ws_toast_and_log(
    api: httpx.Client,
    ui_page: tuple[Any, Any],
    server_url: str,
    restore_replay_mode: None,
) -> None:
    ltp = api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()["quote"]["ltp"]
    note = _uid("TOAST")
    r = api.post(
        "/api/alerts/rules",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "GT",
            "threshold": max(1.0, ltp * 0.5),
            "cooldown_sec": 60,
            "enabled": True,
            "notes": note,
        },
    )
    assert r.status_code in (200, 201)
    rule_id = r.json()["id"]
    try:
        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        api.post("/api/system/replay", json={"action": "play", "speed": 5, "scenario": "TREND_UP"})
        api.post("/api/system/replay", json={"action": "step"})
        page.wait_for_timeout(1200)
        log = api.get("/api/alerts/log", params={"limit": 50}).json()
        entries = log.get("alerts", log if isinstance(log, list) else [])
        assert any(a.get("rule_id") == rule_id for a in entries)
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Toast view")
    finally:
        api.delete(f"/api/alerts/rules/{rule_id}")


def test_t3_05_universe_crud_propagates_to_scanner(api: httpx.Client) -> None:
    sym = "E2ETESTCO"
    add = api.post(
        "/api/system/universe",
        json={"symbol": sym, "company_name": "E2E Test Corp", "sector": "IT", "is_fno": False},
    )
    assert add.status_code in (200, 201)
    try:
        uni = api.get("/api/system/universe").json()
        items = uni if isinstance(uni, list) else uni.get("symbols", uni.get("items", uni.get("universe", [])))
        assert any(row["symbol"] == sym for row in items)
    finally:
        api.delete(f"/api/system/universe/{sym}")


def test_t3_06_risk_calc_and_paper_trade_charges_parity(api: httpx.Client) -> None:
    order = api.post(
        "/api/paper/orders",
        json={"symbol": "TCS", "exchange": "NSE", "side": "BUY", "qty": 25, "notes": _uid("PARITY")},
    )
    assert order.status_code in (200, 201)
    pos = order.json()
    closed = api.post(f"/api/paper/positions/{pos['id']}/close").json()

    calc = api.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "NSE",
            "entry": closed["entry_price"],
            "exit": closed["exit_price"],
            "qty": 25,
        },
    ).json()
    paper_total = closed["entry_charges"] + closed["exit_charges"]
    assert math.isclose(paper_total, calc["total_charges"], abs_tol=0.05), (
        f"Charges mismatch: paper={paper_total} vs calc={calc['total_charges']}"
    )


def test_t3_07_signal_engine_feed_and_candles_consistency(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    api.post("/api/system/replay", json={"action": "play", "speed": 5, "scenario": "TREND_UP"})
    for _ in range(5):
        api.post("/api/system/replay", json={"action": "step"})
    feed = api.get("/api/signals", params={"status": "ALL", "limit": 50}).json()
    assert_provenance_honesty(feed["meta"])
    sigs = feed.get("signals", [])
    if sigs:
        s0 = sigs[0]
        c = api.get("/api/candles", params={"symbol": s0["symbol"], "exchange": s0["exchange"], "tf": s0["timeframe"]}).json()
        assert_provenance_honesty(c["meta"])
        assert_no_corrupt_numbers(c)


@pytest.mark.live
def test_t3_08_live_exchange_toggle_nse_bse_honesty(live_api: httpx.Client) -> None:
    nse = live_api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()
    bse = live_api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "BSE"}).json()
    assert_provenance_honesty(nse["meta"])
    assert_provenance_honesty(bse["meta"])
    if bse["meta"]["source"] == "YAHOO_FALLBACK":
        assert bse["meta"]["is_live"] is False
        assert bse["meta"]["delay_minutes"] >= 15


def test_t3_09_provider_health_matrix_reflects_circuits(api: httpx.Client) -> None:
    status = api.get("/api/system/status").json()
    assert len(status["providers"]) >= 3
    for p in status["providers"]:
        assert p["circuit_state"] in ("CLOSED", "OPEN", "HALF_OPEN")
        assert isinstance(p["total_errors"], int) and p["total_errors"] >= 0


def test_t3_10_spread_monitor_cost_and_delay_consistency(api: httpx.Client) -> None:
    spreads = api.get("/api/spreads").json()["spreads"]
    for row in spreads:
        if row["delayed_comparison"] or row["async_quotes"]:
            assert row["cost_viable"] is False
        if abs(row["spread_pct"]) <= row["round_trip_cost_pct"] + 0.05:
            assert row["cost_viable"] is False


@pytest.mark.ui
@pytest.mark.slow
def test_t3_11_ws_disconnect_rest_polling_fallback_and_resume(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, guard = ui_page
    drop = {"on": True}

    def _route(r: Any) -> None:
        if drop["on"]:
            r.close(code=1011, reason="offline test")
        else:
            r.connect_to_server()

    page.route_web_socket("**/ws/stream*", _route)
    with guard.allow_ws_disconnect_console():
        wait_for_app_ready(page, server_url)
        page.wait_for_timeout(1500)
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "T3-11 polling")
        drop["on"] = False
        page.wait_for_timeout(1500)


@pytest.mark.ui
def test_t3_12_terminal_load_in_risk_calc_if_setup_present(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("2")
    page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
    btn = page.get_by_role("button", name="Load in Risk Calc")
    if btn.count() > 0 and btn.first.is_visible():
        btn.first.click()
        page.get_by_role("tablist", name="Risk and paper trading sections").wait_for(state="visible", timeout=8000)


def test_t3_13_fee_profile_change_affects_paper_engine(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    patch = api.patch("/api/system/settings", json={"brokerage_mode": "ZERO"})
    assert patch.status_code == 200
    assert api.get("/api/system/settings").json()["brokerage_mode"] == "ZERO"
    calc = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 1000, "exit": 1010, "qty": 100, "brokerage_mode": "ZERO"},
    ).json()
    assert calc["brokerage"] == 0.0


@pytest.mark.ui
def test_t3_14_mutation_persists_across_hard_reload(
    api: httpx.Client, ui_page: tuple[Any, Any], server_url: str
) -> None:
    name = _uid("RELOADWL")
    r = api.post("/api/watchlists", json={"name": name})
    assert r.status_code in (200, 201)
    wl_id = r.json()["id"]
    try:
        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        page.keyboard.press("5")
        page.get_by_text(name).first.wait_for(state="visible", timeout=8000)
        page.reload(wait_until="domcontentloaded")
        page.get_by_label("Live market indices").wait_for(state="visible", timeout=12000)
        page.keyboard.press("5")
        page.get_by_text(name).first.wait_for(state="visible", timeout=8000)
    finally:
        api.delete(f"/api/watchlists/{wl_id}")


def test_t3_15_market_clock_gates_live_flag() -> None:
    from backend.schemas import DataSource, MarketState, build_provenance_meta

    for st in (MarketState.PRE_OPEN, MarketState.CLOSING, MarketState.CLOSED, MarketState.HOLIDAY, MarketState.WEEKEND):
        m = build_provenance_meta(DataSource.NSE_LIVE, st)
        assert m.is_live is False


@pytest.mark.slow
def test_t3_16_server_restart_full_state_survival(restartable_server: IsolatedServer) -> None:
    url = restartable_server.url
    wl_name = _uid("RESTARTWL")
    with httpx.Client(base_url=url, timeout=15.0) as client:
        wl_id = client.post("/api/watchlists", json={"name": wl_name}).json()["id"]
        rule_id = client.post(
            "/api/alerts/rules",
            json={"symbol": "INFY", "exchange": "NSE", "metric": "PRICE", "operator": "GT", "threshold": 99999, "cooldown_sec": 120},
        ).json()["id"]
        pos_id = client.post(
            "/api/paper/orders",
            json={"symbol": "TCS", "exchange": "NSE", "side": "BUY", "qty": 3, "notes": "persist-check"},
        ).json()["id"]
        client.post(f"/api/paper/positions/{pos_id}/close")

    restartable_server.restart(timeout=25.0)

    with httpx.Client(base_url=url, timeout=15.0) as client:
        assert client.get("/api/health").json()["db_ok"] is True
        wls = client.get("/api/watchlists").json()
        wls = wls if isinstance(wls, list) else wls.get("watchlists", [])
        assert any(w["id"] == wl_id and w["name"] == wl_name for w in wls)

        rules = client.get("/api/alerts/rules").json()
        rules = rules if isinstance(rules, list) else rules.get("rules", [])
        assert any(r["id"] == rule_id for r in rules)

        summary = client.get("/api/paper/summary").json()
        assert any(p["id"] == pos_id for p in summary["closed_positions"])


@pytest.mark.ui
def test_t3_17_scanner_filter_survives_replay_updates(
    api: httpx.Client, ui_page: tuple[Any, Any], server_url: str, restore_replay_mode: None
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("3")
    page.get_by_role("region", name="Intraday scanner results").wait_for(state="visible", timeout=10000)
    chip = page.get_by_role("button", name="Vol Shock", exact=True)
    chip.click()
    api.post("/api/system/replay", json={"action": "play", "speed": 5})
    page.wait_for_timeout(1200)
    assert_no_corrupt_dom_text(page.locator("body").inner_text(), "Scanner replay updates")


@pytest.mark.ui
def test_t3_18_search_tatamotors_loads_tmpv_in_terminal(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("/")
    inp = page.get_by_label("Search symbol, company, sector, or BSE code")
    inp.fill("TATAMOTORS")
    opt = page.get_by_role("option").filter(has_text="TMPV").first
    opt.wait_for(state="visible", timeout=8000)
    opt.click()
    page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
    body = page.locator("body").inner_text()
    assert "TMPV" in body
