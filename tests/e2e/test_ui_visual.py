"""Playwright Headless Chromium Visual QA & 12-Screenshot Capture Suite (VS-01..VS-12).

Saves PNG screenshots to INPULSE_SCREENSHOT_DIR (default: tests/e2e/screenshots/).
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from tests.e2e.conftest import (
    BrowserErrorGuard,
    assert_canvas_non_blank,
    assert_no_corrupt_dom_text,
    assert_no_horizontal_overflow,
)


def _save_shot(page: Any, screenshot_dir: Path, shot_id: str, name: str, *, full_page: bool = False) -> Path:
    path = screenshot_dir / f"{shot_id}_{name}.png"
    page.screenshot(path=str(path), full_page=full_page)
    assert path.exists() and path.stat().st_size > 1024, f"Screenshot {path} missing or empty"
    return path


@pytest.mark.ui
@pytest.mark.visual
def test_vs_01_to_07_desktop_1440x900_captures(
    api: httpx.Client,
    playwright_browser: Any,
    server_url: str,
    screenshot_dir: Path,
) -> None:
    # Seed a realistic populated state for View 4 (one rule + one closed trade)
    seeded_rule_id = None
    seeded_pos_id = None
    r_rule = api.post(
        "/api/alerts/rules",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "CROSS_ABOVE",
            "threshold": 99999.0,
            "cooldown_sec": 300,
            "notes": "Visual QA breakout alert",
        },
    )
    if r_rule.status_code in (200, 201):
        seeded_rule_id = r_rule.json()["id"]
    r_pos = api.post(
        "/api/paper/orders",
        json={"symbol": "RELIANCE", "exchange": "NSE", "side": "BUY", "qty": 10, "notes": "Visual QA trade"},
    )
    if r_pos.status_code in (200, 201):
        seeded_pos_id = r_pos.json()["id"]

    ctx = playwright_browser.new_context(viewport={"width": 1440, "height": 900})
    page = ctx.new_page()
    page.set_default_timeout(12000)
    guard = BrowserErrorGuard(page)
    try:
        # VS-01: View 1 — Pulse
        page.goto(server_url, wait_until="domcontentloaded")
        page.get_by_label("Live market indices").wait_for(state="visible", timeout=10000)
        page.wait_for_timeout(800)
        assert_no_horizontal_overflow(page, "VS-01 Pulse")
        pulse_text = page.locator("body").inner_text()
        assert_no_corrupt_dom_text(pulse_text, "VS-01 Pulse")
        assert "sebi" in pulse_text.lower()
        _save_shot(page, screenshot_dir, "VS-01", "pulse_1440x900", full_page=True)

        # VS-02: View 2 — Terminal (RELIANCE, 5m, overlays + non-blank canvas)
        page.keyboard.press("2")
        page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
        for label in ("EMA 9/21/50", "Supertrend"):
            btn = page.get_by_role("button", name=label)
            if btn.count() > 0:
                btn.first.click()
        page.wait_for_timeout(1000)
        assert_canvas_non_blank(page, min_width=350, min_height=220)
        assert_no_horizontal_overflow(page, "VS-02 Terminal")
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "VS-02 Terminal")
        _save_shot(page, screenshot_dir, "VS-02", "terminal_1440x900")

        # VS-03: View 3 — Scanner & Signals
        page.keyboard.press("3")
        page.get_by_role("region", name="Intraday scanner results").wait_for(state="visible", timeout=10000)
        page.wait_for_timeout(700)
        assert_no_horizontal_overflow(page, "VS-03 Scanner")
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "VS-03 Scanner")
        _save_shot(page, screenshot_dir, "VS-03", "scanner_1440x900")

        # VS-04: View 4 — Risk, Alerts & Paper (populated ₹82.72 calculation)
        page.keyboard.press("4")
        page.get_by_role("tablist", name="Risk and paper trading sections").wait_for(state="visible", timeout=10000)
        entry_input = page.get_by_label("Entry Price (₹)")
        if entry_input.count() > 0 and entry_input.is_visible():
            entry_input.fill("1000")
            page.get_by_label("Target Price (₹)").fill("1010")
            qty_inp = page.get_by_label("Qty Override (optional)")
            qty_inp.fill("100")
            qty_inp.blur()
            page.wait_for_timeout(600)
        assert_no_horizontal_overflow(page, "VS-04 RiskPaper")
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "VS-04 RiskPaper")
        _save_shot(page, screenshot_dir, "VS-04", "risk_paper_1440x900", full_page=True)

        # VS-05: View 5 — Data Source / Settings
        page.keyboard.press("5")
        page.get_by_role("button", name="Reset").wait_for(state="visible", timeout=10000)
        page.wait_for_timeout(600)
        settings_text = page.locator("body").inner_text()
        assert "sebi" in settings_text.lower()
        assert_no_horizontal_overflow(page, "VS-05 Settings")
        assert_no_corrupt_dom_text(settings_text, "VS-05 Settings")
        _save_shot(page, screenshot_dir, "VS-05", "settings_1440x900", full_page=True)

        # VS-06: Overlay — Search Modal ('/') showing TATAMOTORS -> TMPV demerger hint
        page.keyboard.press("1")
        page.wait_for_timeout(300)
        page.keyboard.press("/")
        search = page.get_by_label("Search symbol, company, sector, or BSE code")
        search.wait_for(state="visible", timeout=5000)
        search.fill("TATAMOTORS")
        page.wait_for_timeout(400)
        _save_shot(page, screenshot_dir, "VS-06", "search_modal_1440x900")
        page.keyboard.press("Escape")
        search.wait_for(state="hidden", timeout=5000)

        # VS-07: State — BSE 15m Delayed Terminal
        # Fulfill BSE quote-detail with realistic delayed YAHOO_FALLBACK metadata ONLY for visual state check
        def _bse_delay_route(route: Any) -> None:
            resp = route.fetch()
            if resp.status == 200 and "exchange=BSE" in route.request.url:
                try:
                    body = resp.json()
                    if "meta" in body:
                        body["meta"]["source"] = "YAHOO_FALLBACK"
                        body["meta"]["exchange"] = "BSE"
                        body["meta"]["is_live"] = False
                        body["meta"]["delay_minutes"] = 15
                        body["meta"]["fallback_reason"] = (
                            "BSE direct API circuit OPEN (HTTP 403 Akamai); showing 15m delayed Yahoo .BO feed."
                        )
                    if "quote" in body:
                        body["quote"]["source"] = "YAHOO_FALLBACK"
                        body["quote"]["delay_minutes"] = 15
                    route.fulfill(
                        status=200,
                        content_type="application/json",
                        body=json.dumps(body),
                    )
                    return
                except Exception:
                    pass
            route.fulfill(response=resp)

        page.route("**/api/quote-detail*", _bse_delay_route)
        page.keyboard.press("2")
        page.get_by_role("group", name="Chart overlays").wait_for(state="visible", timeout=10000)
        bse_btn = page.get_by_role("button", name="BSE", exact=True).first
        if bse_btn.count() > 0:
            bse_btn.click()
        page.wait_for_timeout(900)
        assert_no_horizontal_overflow(page, "VS-07 BSE Delayed")
        assert_no_corrupt_dom_text(page.locator("body").inner_text(), "VS-07 BSE Delayed")
        _save_shot(page, screenshot_dir, "VS-07", "bse_delayed_1440x900")
        guard.assert_clean()
    finally:
        guard.detach()
        ctx.close()
        if seeded_rule_id is not None:
            api.delete(f"/api/alerts/rules/{seeded_rule_id}")
        if seeded_pos_id is not None:
            api.post(f"/api/paper/positions/{seeded_pos_id}/close")


@pytest.mark.ui
@pytest.mark.visual
def test_vs_08_to_12_tablet_1024x768_captures(
    playwright_browser: Any,
    server_url: str,
    screenshot_dir: Path,
) -> None:
    ctx = playwright_browser.new_context(viewport={"width": 1024, "height": 768})
    page = ctx.new_page()
    page.set_default_timeout(12000)
    guard = BrowserErrorGuard(page)
    try:
        page.goto(server_url, wait_until="domcontentloaded")
        shots = [
            ("1", "VS-08", "pulse_1024x768"),
            ("2", "VS-09", "terminal_1024x768"),
            ("3", "VS-10", "scanner_1024x768"),
            ("4", "VS-11", "risk_paper_1024x768"),
            ("5", "VS-12", "settings_1024x768"),
        ]
        for key, shot_id, slug in shots:
            page.keyboard.press(key)
            page.wait_for_timeout(800)
            assert_no_horizontal_overflow(page, f"{shot_id} {slug}")
            assert_no_corrupt_dom_text(page.locator("body").inner_text(), f"{shot_id} {slug}")
            if key == "2":
                assert_canvas_non_blank(page, min_width=250, min_height=180)
            _save_shot(page, screenshot_dir, shot_id, slug)
        guard.assert_clean()
    finally:
        guard.detach()
        ctx.close()
