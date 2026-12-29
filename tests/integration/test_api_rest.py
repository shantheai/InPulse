"""Integration tests covering ALL FastAPI REST endpoints against an isolated temp DB in REPLAY mode."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.main import create_app
from backend.schemas import (
    CandleResponse,
    ChargeCalcResponse,
    MarketSnapshot,
    PaperPosition,
    PaperSummary,
    QuoteDetail,
    SystemStatus,
)


@pytest.fixture()
def client(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    db_file = tmp_path / "api_test.db"
    monkeypatch.setenv("INPULSE_DB_PATH", str(db_file))
    monkeypatch.setenv("INPULSE_DEFAULT_MODE", "REPLAY")
    app = create_app()
    with TestClient(app) as tc:
        yield tc


def test_health_and_security_headers_and_api_404(client: TestClient) -> None:
    resp = client.get("/api/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["db_ok"] is True
    assert data["db_journal_mode"] == "wal"
    assert data["is_live"] is False
    assert resp.headers.get("X-Content-Type-Options") == "nosniff"
    assert resp.headers.get("X-Frame-Options") == "DENY"

    # Unknown API route MUST return JSON 404 (not SPA HTML!)
    missing = client.get("/api/nonexistent/route")
    assert missing.status_code == 404
    assert "application/json" in missing.headers.get("content-type", "")
    assert "detail" in missing.json()


def test_market_endpoints_and_alias_and_errors(client: TestClient) -> None:
    # Snapshot
    snap_resp = client.get("/api/snapshot")
    assert snap_resp.status_code == 200
    snap = MarketSnapshot(**snap_resp.json())
    assert snap.meta.is_live is False
    assert snap.meta.source.value == "HISTORICAL_REPLAY"
    assert len(snap.quotes) >= 40
    assert len(snap.indices) >= 3

    # Quotes
    q_resp = client.get("/api/quotes?exchange=NSE&symbols=RELIANCE,TATAMOTORS")
    assert q_resp.status_code == 200
    q_data = q_resp.json()
    syms = {q["symbol"] for q in q_data["quotes"]}
    assert "RELIANCE" in syms and "TMPV" in syms
    assert "TATAMOTORS" in q_data.get("alias_notices", {})

    # Quote detail with alias
    qd_resp = client.get("/api/quote-detail?symbol=TATAMOTORS&exchange=NSE")
    assert qd_resp.status_code == 200
    qd = QuoteDetail(**qd_resp.json())
    assert qd.quote.symbol == "TMPV"
    assert qd.alias_notice is not None
    assert qd.order_book is not None
    assert qd.meta.is_live is False

    # Candles with alias + M2 indicators/insight/signals
    c_resp = client.get("/api/candles?symbol=TATAMOTORS&exchange=NSE&tf=5m&limit=120")
    assert c_resp.status_code == 200
    cr = CandleResponse(**c_resp.json())
    assert cr.symbol == "TMPV"
    assert cr.alias_notice is not None
    assert len(cr.bars) > 0
    assert len(cr.overlays.vwap) == len(cr.bars)
    assert len(cr.indicators.rsi14) == len(cr.bars)
    assert -100.0 <= cr.insight.bias_score <= 100.0
    assert cr.meta.is_live is False

    # Invalid tf -> 422, invalid symbol -> 404
    assert client.get("/api/candles?symbol=RELIANCE&tf=7m").status_code == 422
    assert client.get("/api/candles?symbol=NOTAREALSTOCK&tf=5m").status_code == 404
    assert client.get("/api/quote-detail?symbol=NOTAREALSTOCK").status_code == 404
    assert client.get("/api/quotes?exchange=CRYPTO").status_code == 422

    # Scanner
    sc_resp = client.get("/api/scanner?exchange=NSE&filter=ALL&sort=bias_score&dir=desc")
    assert sc_resp.status_code == 200
    sc = sc_resp.json()
    assert sc["total"] >= 40
    scores = [r["bias_score"] for r in sc["rows"]]
    assert scores == sorted(scores, reverse=True)

    # Signals
    sig_resp = client.get("/api/signals?status=ALL&limit=20")
    assert sig_resp.status_code == 200
    sig_json = sig_resp.json()
    assert "signals" in sig_json and "stats" in sig_json
    assert client.get("/api/signals?status=INVALID").status_code == 422

    # Spreads
    sp_resp = client.get("/api/spreads")
    assert sp_resp.status_code == 200
    sp_json = sp_resp.json()
    assert len(sp_json["spreads"]) > 0
    assert sp_json["meta"]["is_live"] is False


def test_charges_calculator_exact_benchmarks(client: TestClient) -> None:
    # NSE benchmark: ₹82.72
    r_nse = client.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "NSE",
            "entry": 1000.0,
            "exit": 1010.0,
            "qty": 100,
            "trade_date": "2026-12-29",
        },
    )
    assert r_nse.status_code == 200
    c_nse = ChargeCalcResponse(**r_nse.json())
    assert c_nse.total_charges == 82.72
    assert c_nse.brokerage == 40.0
    assert c_nse.stt == 25.0
    assert c_nse.stamp_duty == 3.0
    assert c_nse.exchange_txn == 6.17
    assert c_nse.gst == 8.35

    # BSE pre-2027 benchmark: ₹84.33
    r_bse26 = client.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "BSE",
            "entry": 1000.0,
            "exit": 1010.0,
            "qty": 100,
            "trade_date": "2026-12-31",
        },
    )
    assert r_bse26.status_code == 200
    assert r_bse26.json()["total_charges"] == 84.33

    # BSE 2027 cutover benchmark: ₹82.55
    r_bse27 = client.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "BSE",
            "entry": 1000.0,
            "exit": 1010.0,
            "qty": 100,
            "trade_date": "2027-01-01",
        },
    )
    assert r_bse27.status_code == 200
    assert r_bse27.json()["total_charges"] == 82.55

    # Sizing mode
    r_size = client.post(
        "/api/calculator/charges",
        json={
            "side": "LONG",
            "exchange": "NSE",
            "entry": 1000.0,
            "stop_loss": 990.0,
            "target": 1020.0,
            "capital": 100000.0,
            "risk_pct": 1.0,
            "trade_date": "2026-12-29",
        },
    )
    assert r_size.status_code == 200
    assert r_size.json()["recommended_qty"] == 100


def test_workspace_crud_paper_and_system_endpoints(client: TestClient) -> None:
    # Watchlists CRUD
    wls = client.get("/api/watchlists").json()["watchlists"]
    assert len(wls) == 2
    created_wl = client.post("/api/watchlists", json={"name": "Scalp List"})
    assert created_wl.status_code == 201
    wl_id = created_wl.json()["id"]
    added_wl = client.post(f"/api/watchlists/{wl_id}/items", json={"symbol": "TATAMOTORS", "exchange": "NSE"})
    assert added_wl.status_code == 200
    assert [i["symbol"] for i in added_wl.json()["items"]] == ["TMPV"]
    assert client.delete(f"/api/watchlists/{wl_id}/items/TMPV").status_code == 200
    assert client.delete(f"/api/watchlists/{wl_id}").status_code == 200

    # Alerts CRUD
    rule_resp = client.post(
        "/api/alerts/rules",
        json={
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "metric": "PRICE",
            "operator": "GT",
            "threshold": 1500.0,
            "cooldown_sec": 60,
        },
    )
    assert rule_resp.status_code == 201
    rid = rule_resp.json()["id"]
    assert client.patch(f"/api/alerts/rules/{rid}", json={"enabled": False, "threshold": 1600.0}).json()["threshold"] == 1600.0
    assert client.get("/api/alerts/log?limit=10").status_code == 200
    assert client.delete(f"/api/alerts/rules/{rid}").status_code == 200

    # Paper trading REST lifecycle + CSV
    ord_resp = client.post(
        "/api/paper/orders",
        json={"symbol": "RELIANCE", "exchange": "NSE", "side": "BUY", "qty": 10},
    )
    assert ord_resp.status_code == 201
    pos = PaperPosition(**ord_resp.json())
    sum_resp = client.get("/api/paper/summary")
    assert sum_resp.status_code == 200
    summary = PaperSummary(**sum_resp.json())
    assert len(summary.open_positions) == 1
    close_resp = client.post(f"/api/paper/positions/{pos.id}/close")
    assert close_resp.status_code == 200
    assert close_resp.json()["status"] == "CLOSED"
    csv_resp = client.get("/api/paper/export.csv")
    assert csv_resp.status_code == 200
    assert "text/csv" in csv_resp.headers["content-type"]
    assert "RELIANCE" in csv_resp.text

    # System controls & universe & settings
    st = SystemStatus(**client.get("/api/system/status").json())
    assert st.mode.value == "REPLAY"
    assert client.post("/api/system/mode", json={"mode": "SIMULATION"}).json()["mode"] == "SIMULATION"
    assert client.post("/api/system/replay", json={"action": "pause", "speed": 5, "scenario": "TREND_DOWN"}).json()["replay_speed"] == 5
    assert client.post("/api/system/refresh").status_code == 200

    uni_before = client.get("/api/system/universe").json()["count"]
    add_u = client.post("/api/system/universe", json={"symbol": "ZOMATOTEST", "company_name": "Test Co", "sector": "Tech"})
    assert add_u.status_code == 201
    assert client.get("/api/system/universe").json()["count"] == uni_before + 1
    assert client.delete("/api/system/universe/ZOMATOTEST").status_code == 200

    patch_s = client.patch("/api/system/settings", json={"default_capital": 250000.0, "bse_date_override": "2027-01-01"})
    assert patch_s.status_code == 200
    assert patch_s.json()["default_capital"] == 250000.0
    assert client.get("/api/system/settings").json()["bse_date_override"] == "2027-01-01"


@pytest.mark.parametrize(
    "bad_symbol",
    [
        "<script>alert(1)</script>",
        "../../etc/passwd",
        "A;DROP TABLE signals;--",
        "",
        "   ",
        "A" * 21,
        "-ABC",
        "&ABC",
        "ZOM\x00ATO",
        "ZOMATO\n",
        "ZOMATO\t",
    ],
)
def test_universe_add_rejects_invalid_symbols_with_422(client: TestClient, bad_symbol: str) -> None:
    resp = client.post("/api/system/universe", json={"symbol": bad_symbol, "sector": "Test"})
    assert resp.status_code == 422, f"Expected 422 for {bad_symbol!r}, got {resp.status_code}"


def test_universe_metadata_validation_and_sanitization(client: TestClient) -> None:
    # Invalid bse_code (non-digits / too long / control chars)
    assert client.post("/api/system/universe", json={"symbol": "TESTBSE", "bse_code": "50032A"}).status_code == 422
    assert client.post("/api/system/universe", json={"symbol": "TESTBSE", "bse_code": "1" * 11}).status_code == 422
    assert client.post("/api/system/universe", json={"symbol": "TESTBSE", "bse_code": "50032\n"}).status_code == 422

    # Overlong company_name / sector rejected with 422
    assert (
        client.post(
            "/api/system/universe",
            json={"symbol": "TESTLEN", "company_name": "X" * 121},
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/system/universe",
            json={"symbol": "TESTLEN", "sector": "S" * 61},
        ).status_code
        == 422
    )

    # Valid special-char Indian tickers + control char stripping on company_name/sector
    ok = client.post(
        "/api/system/universe",
        json={
            "symbol": "are&m-1",
            "bse_code": "500008",
            "company_name": "Amara\x00 Raja\n Energy",
            "sector": "Auto\t Anc",
        },
    )
    assert ok.status_code == 201
    data = ok.json()
    assert data["symbol"] == "ARE&M-1"
    assert data["bse_code"] == "500008"
    assert data["company_name"] == "Amara Raja Energy"
    assert data["sector"] == "Auto Anc"

    # Cleanup
    assert client.delete("/api/system/universe/ARE&M-1").status_code == 200


def test_universe_duplicate_returns_409_and_tmpv_alias_from(client: TestClient) -> None:
    # BUG-E2E-03: TMPV exposes alias_from == "TATAMOTORS"
    uni = client.get("/api/system/universe").json()["symbols"]
    by_sym = {item["symbol"]: item for item in uni}
    assert "TMPV" in by_sym
    assert by_sym["TMPV"]["alias_from"] == "TATAMOTORS"

    # BUG-E2E-02: exact duplicate, case-insensitive duplicate, and alias duplicate -> 409
    r_exact = client.post("/api/system/universe", json={"symbol": "RELIANCE", "sector": "Energy"})
    assert r_exact.status_code == 409
    r_lower = client.post("/api/system/universe", json={"symbol": "reliance", "sector": "Energy"})
    assert r_lower.status_code == 409
    r_alias = client.post("/api/system/universe", json={"symbol": "TATAMOTORS", "sector": "Auto"})
    assert r_alias.status_code == 409
    assert "TMPV" in r_alias.json()["detail"]

    # Re-adding a deleted symbol succeeds with 201
    assert client.post("/api/system/universe", json={"symbol": "NEWTEST1"}).status_code == 201
    assert client.post("/api/system/universe", json={"symbol": "NEWTEST1"}).status_code == 409
    assert client.delete("/api/system/universe/NEWTEST1").status_code == 200
    assert client.post("/api/system/universe", json={"symbol": "NEWTEST1"}).status_code == 201
    assert client.delete("/api/system/universe/NEWTEST1").status_code == 200


@pytest.mark.anyio
async def test_hub_add_universe_symbol_rejects_invalid_direct_calls() -> None:
    from backend.ingestion.hub import MarketDataHub
    from backend.schemas import FeedMode

    hub = MarketDataHub(mode=FeedMode.SIMULATION)
    for bad in ("<script>alert(1)</script>", "../../etc/passwd", "A;DROP TABLE signals;--", "   ", "X\x00Y"):
        with pytest.raises(ValueError):
            await hub.add_universe_symbol(bad)
    with pytest.raises(ValueError):
        await hub.add_universe_symbol("VALIDSYM", bse_code="ABC123")

