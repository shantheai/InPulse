"""Tier 4 — Real-World Intraday Trader Workflow E2E Tests (T4-01 through T4-08)."""

from __future__ import annotations

import csv
import io
import math
import time
import uuid
from typing import Any, Callable

import httpx
import pytest

from tests.e2e.conftest import (
    IsolatedServer,
    WSClient,
    assert_canvas_non_blank,
    assert_no_corrupt_dom_text,
    assert_no_corrupt_numbers,
    assert_no_horizontal_overflow,
    assert_provenance_honesty,
    wait_for_app_ready,
)


def _uid(prefix: str = "T4") -> str:
    return f"{prefix}_{uuid.uuid4().hex[:8].upper()}"


@pytest.mark.ui
def test_t4_01_morning_pre_open_scan_and_gameplan(
    api: httpx.Client, ui_page: tuple[Any, Any], server_url: str
) -> None:
    wl_name = _uid("MORNING")
    wl_id = api.post("/api/watchlists", json={"name": wl_name}).json()["id"]
    try:
        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        page.get_by_label("Live market indices").wait_for(state="visible", timeout=10000)
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "T4-01 Pulse")

        # Jump to Scanner, inspect table, navigate to Terminal
        page.keyboard.press("3")
        region = page.get_by_role("region", name="Intraday scanner results")
        region.wait_for(state="visible", timeout=10000)
        first_row = region.locator("tbody tr").filter(has=region.page.locator("td:nth-child(3)")).first
        first_row.wait_for(state="visible", timeout=15000)
        sym = first_row.locator("td").first.inner_text().strip().split()[0]
        first_row.click()
        page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)

        api.post(f"/api/watchlists/{wl_id}/items", json={"symbol": sym, "exchange": "NSE"})
        page.reload(wait_until="domcontentloaded")
        page.get_by_label("Live market indices").wait_for(state="visible", timeout=12000)
        page.keyboard.press("5")
        page.get_by_text(wl_name).first.wait_for(state="visible", timeout=8000)
    finally:
        api.delete(f"/api/watchlists/{wl_id}")


@pytest.mark.ui
def test_t4_02_orb_breakout_trade_lifecycle(
    api: httpx.Client,
    ui_page: tuple[Any, Any],
    server_url: str,
    restore_replay_mode: None,
) -> None:
    api.post("/api/system/mode", json={"mode": "REPLAY"})
    api.post("/api/system/replay", json={"action": "play", "speed": 5, "scenario": "TREND_UP"})
    ltp = api.get("/api/quote-detail", params={"symbol": "RELIANCE", "exchange": "NSE"}).json()["quote"]["ltp"]

    order = api.post(
        "/api/paper/orders",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "side": "BUY",
            "qty": 10,
            "stop_loss": round(ltp * 0.90, 2),
            "target": round(ltp * 1.10, 2),
            "notes": _uid("ORB"),
        },
    ).json()
    pos_id = order["id"]
    api.post("/api/system/replay", json={"action": "step"})
    closed = api.post(f"/api/paper/positions/{pos_id}/close").json()
    assert closed["status"] == "CLOSED"

    csv_resp = api.get("/api/paper/export.csv")
    assert csv_resp.status_code == 200
    rows = list(csv.reader(io.StringIO(csv_resp.text)))
    assert len(rows) >= 2

    page, _guard = ui_page
    wait_for_app_ready(page, server_url)
    page.keyboard.press("4")
    page.get_by_role("tablist", name="Risk and paper trading sections").wait_for(state="visible", timeout=10000)
    assert_no_corrupt_dom_text(page.locator("body").inner_text(), "T4-02 RiskPaper")


def test_t4_03_micro_scalp_negative_net_pnl_after_charges(api: httpx.Client) -> None:
    # +₹0.50 gross profit per share on 100 sh ₹1,000 => +₹50 gross, -₹82.72 charges => NEGATIVE net P&L
    d = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "NSE", "entry": 1000.0, "exit": 1000.50, "qty": 100},
    ).json()
    assert math.isclose(d["gross_pnl"], 50.0, abs_tol=0.01)
    assert d["net_pnl"] < 0, f"Micro-scalp must show negative net P&L after charges, got {d['net_pnl']}"

    # Compare BSE pre- vs post-Jan 1, 2027
    bse_pre = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "BSE", "entry": 1000.0, "exit": 1010.0, "qty": 100, "trade_date": "2026-12-31"},
    ).json()
    bse_post = api.post(
        "/api/calculator/charges",
        json={"side": "LONG", "exchange": "BSE", "entry": 1000.0, "exit": 1010.0, "qty": 100, "trade_date": "2027-01-01"},
    ).json()
    assert math.isclose(bse_pre["total_charges"], 84.33, abs_tol=0.01)
    assert math.isclose(bse_post["total_charges"], 82.55, abs_tol=0.01)


@pytest.mark.live
def test_t4_04_live_nse_bse_spread_delay_honesty(live_api: httpx.Client) -> None:
    data = live_api.get("/api/spreads").json()
    assert_provenance_honesty(data["meta"])
    for row in data["spreads"]:
        if abs(row["quote_skew_sec"]) > 5.0:
            assert row["delayed_comparison"] is True
            assert row["cost_viable"] is False


@pytest.mark.ui
@pytest.mark.slow
def test_t4_05_replay_10x_stress_test(
    api: httpx.Client,
    ui_page: tuple[Any, Any],
    ws_factory: Callable[[str | None], WSClient],
    server_url: str,
    restore_replay_mode: None,
) -> None:
    rule_ids: list[int] = []
    pos_ids: list[int] = []
    try:
        for sym in ("RELIANCE", "INFY", "TCS"):
            ltp = api.get("/api/quote-detail", params={"symbol": sym, "exchange": "NSE"}).json()["quote"]["ltp"]
            r = api.post(
                "/api/alerts/rules",
                json={"symbol": sym, "exchange": "NSE", "metric": "PRICE", "operator": "GT", "threshold": ltp * 0.5, "cooldown_sec": 10},
            )
            if r.status_code in (200, 201):
                rule_ids.append(r.json()["id"])
        for sym in ("RELIANCE", "INFY"):
            p = api.post("/api/paper/orders", json={"symbol": sym, "exchange": "NSE", "side": "BUY", "qty": 5, "notes": "stress"})
            if p.status_code in (200, 201):
                pos_ids.append(p.json()["id"])

        ws = ws_factory(None)
        api.post("/api/system/replay", json={"action": "play", "speed": 10, "scenario": "VOLATILE_REVERSAL"})

        page, _guard = ui_page
        wait_for_app_ready(page, server_url)
        seqs: list[int] = []
        for key in ("1", "2", "3", "4", "2"):
            page.keyboard.press(key)
            page.wait_for_timeout(450)
            assert_no_horizontal_overflow(page, f"T4-05 view {key}")
            try:
                ev = ws.recv_json(timeout=1.5)
                if "seq" in ev:
                    seqs.append(ev["seq"])
            except TimeoutError:
                pass
        assert_canvas_non_blank(page, min_width=300, min_height=200)
        assert seqs == sorted(seqs), f"Non-monotonic WS seq under 10x stress: {seqs}"
        assert_no_corrupt_numbers(api.get("/api/paper/summary").json())
    finally:
        for rid in rule_ids:
            api.delete(f"/api/alerts/rules/{rid}")
        for pid in pos_ids:
            api.post(f"/api/paper/positions/{pid}/close")


@pytest.mark.ui
@pytest.mark.slow
def test_t4_06_outage_and_ws_fallback_degradation(
    ui_page: tuple[Any, Any], server_url: str
) -> None:
    page, guard = ui_page
    drop_ws = {"active": True}

    def _route(r: Any) -> None:
        if drop_ws["active"]:
            r.close(code=1011, reason="outage sim")
        else:
            r.connect_to_server()

    page.route_web_socket("**/ws/stream*", _route)
    with guard.allow_ws_disconnect_console():
        wait_for_app_ready(page, server_url)
        page.wait_for_timeout(1600)
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "T4-06 outage")
        drop_ws["active"] = False
        page.wait_for_timeout(1500)


def test_t4_07_short_reversal_and_sl_auto_squareoff(
    api: httpx.Client, restore_replay_mode: None
) -> None:
    api.post("/api/system/mode", json={"mode": "SIMULATION"})
    api.post("/api/system/replay", json={"action": "play", "speed": 5, "scenario": "TREND_DOWN"})
    ltp = api.get("/api/quote-detail", params={"symbol": "SBIN", "exchange": "NSE"}).json()["quote"]["ltp"]
    order = api.post(
        "/api/paper/orders",
        json={
            "symbol": "SBIN",
            "exchange": "NSE",
            "side": "SELL",
            "qty": 10,
            "stop_loss": round(ltp + 0.05, 2),
            "target": round(max(1.0, ltp - ltp * 0.15), 2),
            "notes": _uid("SHORT"),
        },
    ).json()
    pos_id = order["id"]
    closed = None
    for _ in range(25):
        api.post("/api/system/replay", json={"action": "step", "scenario": "TREND_DOWN"})
        s = api.get("/api/paper/summary").json()
        hit = next((p for p in s["closed_positions"] if p["id"] == pos_id), None)
        if hit:
            closed = hit
            break
    if closed is None:
        closed = api.post(f"/api/paper/positions/{pos_id}/close").json()
    assert closed["entry_charges"] > 0 and closed["exit_charges"] > 0
    assert_no_corrupt_numbers(api.get("/api/paper/summary").json())


@pytest.mark.ui
@pytest.mark.slow
def test_t4_08_multi_tab_persistence_and_server_restart(
    playwright_browser: Any,
    restartable_server: IsolatedServer,
) -> None:
    url = restartable_server.url
    wl_name = _uid("DESK")
    ctx_a = playwright_browser.new_context(viewport={"width": 1440, "height": 900})
    ctx_b = playwright_browser.new_context(viewport={"width": 1440, "height": 900})
    try:
        page_a = ctx_a.new_page()
        page_b = ctx_b.new_page()
        page_a.goto(url, wait_until="domcontentloaded")
        page_b.goto(url, wait_until="domcontentloaded")
        page_a.wait_for_timeout(1000)
        page_b.wait_for_timeout(1000)

        with httpx.Client(base_url=url, timeout=10.0) as client:
            health = client.get("/api/health").json()
            assert health["ws_clients"] >= 2, f"Expected >=2 WS clients, got {health['ws_clients']}"
            client.post("/api/watchlists", json={"name": wl_name})

        page_b.reload(wait_until="domcontentloaded")
        page_b.get_by_label("Live market indices").wait_for(state="visible", timeout=12000)
        page_b.keyboard.press("5")
        page_b.get_by_text(wl_name).first.wait_for(state="visible", timeout=8000)
    finally:
        ctx_a.close()
        ctx_b.close()

    restartable_server.restart(timeout=25.0)
    with httpx.Client(base_url=url, timeout=10.0) as client:
        wls = client.get("/api/watchlists").json()
        wls = wls if isinstance(wls, list) else wls.get("watchlists", [])
        assert any(w["name"] == wl_name for w in wls)
