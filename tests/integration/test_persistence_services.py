"""Integration tests for SQLite WAL persistence, AlertEngine, and PaperEngine."""

from __future__ import annotations

import csv
import io
from pathlib import Path

import pytest

from backend.analytics.charges import calculate_trade_charges
from backend.db import Database, utc_ms_now
from backend.schemas import (
    AlertMetric,
    AlertOperator,
    AlertRule,
    AppSettings,
    CandleBar,
    DataSource,
    Direction,
    Exchange,
    ExitReason,
    FeedMode,
    PaperOrderRequest,
    PaperSide,
    Quote,
    ReplayScenario,
    SignalRecord,
    SpreadRow,
    build_provenance_meta,
    MarketState,
)
from backend.services.alert_engine import AlertEngine
from backend.services.paper_engine import PaperEngine


def _make_quote(symbol: str, ltp: float, *, vwap: float | None = None, pct: float = 0.0, exchange: Exchange = Exchange.NSE) -> Quote:
    return Quote(
        symbol=symbol,
        exchange=exchange,
        ltp=ltp,
        change=round(ltp * pct / 100.0, 2),
        pct_change=pct,
        open=ltp,
        high=ltp,
        low=ltp,
        previous_close=ltp,
        volume=100000,
        vwap=vwap,
        timestamp_ms=utc_ms_now(),
        source=DataSource.HISTORICAL_REPLAY,
    )


def test_sqlite_wal_schema_and_default_seeding(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "wal_test.db"
    monkeypatch.setenv("INPULSE_DB_PATH", str(db_file))
    db = Database()
    try:
        health = db.health_check()
        assert health["ok"] is True
        assert health["journal_mode"] == "wal"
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
        assert expected_tables.issubset(set(health["tables"]))

        wls = db.list_watchlists()
        names = {w.name for w in wls}
        assert {"Core NIFTY", "High Beta"} == names
        core = next(w for w in wls if w.name == "Core NIFTY")
        assert core.is_default is True
        assert "TMPV" in [item.symbol for item in core.items]

        # Re-init is idempotent (no duplicate defaults)
        db.init_schema()
        assert len(db.list_watchlists()) == 2
    finally:
        db.close()


def test_persistence_survives_restart(tmp_path: Path) -> None:
    db_file = tmp_path / "restart.db"
    db1 = Database(db_file)
    wl = db1.create_watchlist("Momentum")
    db1.add_watchlist_item(wl.id, "TATAMOTORS", "NSE")  # alias -> TMPV
    rule = db1.create_alert_rule(
        AlertRule(
            symbol="RELIANCE",
            exchange=Exchange.NSE,
            metric=AlertMetric.PRICE,
            operator=AlertOperator.GT,
            threshold=1300.0,
            cooldown_sec=60,
        )
    )
    db1.save_candles(
        "RELIANCE",
        Exchange.NSE,
        "5m",
        [CandleBar(time=1798515900, open=1200, high=1210, low=1195, close=1205, volume=50000)],
        DataSource.HISTORICAL_REPLAY,
    )
    db1.save_settings(AppSettings(mode=FeedMode.REPLAY, replay_speed=5, replay_scenario=ReplayScenario.TREND_DOWN))
    db1.close()

    # Re-open from fresh connection simulating server restart
    db2 = Database(db_file)
    try:
        wls = db2.list_watchlists()
        mom = next(w for w in wls if w.name == "Momentum")
        assert [i.symbol for i in mom.items] == ["TMPV"]
        loaded_rule = db2.get_alert_rule(rule.id)  # type: ignore[arg-type]
        assert loaded_rule is not None
        assert loaded_rule.threshold == 1300.0
        bars = db2.load_candles("RELIANCE", Exchange.NSE, "5m")
        assert len(bars) == 1
        assert bars[0].close == 1205.0
        settings = db2.get_settings()
        assert settings.mode == FeedMode.REPLAY
        assert settings.replay_speed == 5
        assert settings.replay_scenario == ReplayScenario.TREND_DOWN
    finally:
        db2.close()


def test_alert_engine_edge_trigger_cooldown_and_ack(tmp_path: Path) -> None:
    db = Database(tmp_path / "alerts.db")
    try:
        engine = AlertEngine(db)
        rule = db.create_alert_rule(
            AlertRule(
                symbol="RELIANCE",
                exchange=Exchange.NSE,
                metric=AlertMetric.PRICE,
                operator=AlertOperator.GT,
                threshold=1250.0,
                cooldown_sec=300,
                notes="breakout level",
            )
        )
        vwap_rule = db.create_alert_rule(
            AlertRule(
                symbol="RELIANCE",
                exchange=Exchange.NSE,
                metric=AlertMetric.VWAP_CROSS,
                operator=AlertOperator.CROSS_ABOVE,
                threshold=0.0,
                cooldown_sec=120,
            )
        )
        spread_rule = db.create_alert_rule(
            AlertRule(
                symbol="RELIANCE",
                exchange=Exchange.NSE,
                metric=AlertMetric.SPREAD,
                operator=AlertOperator.GT,
                threshold=0.5,
                cooldown_sec=60,
            )
        )

        t0 = 1_798_520_000_000
        # Below threshold first -> no alert
        fired0 = engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1240.0, vwap=1245.0)},
            now_ms=t0,
        )
        assert fired0 == []

        # Cross above both 1250 and VWAP -> both fire once
        sp = SpreadRow(
            symbol="RELIANCE",
            nse_ltp=1260.0,
            bse_ltp=1270.0,
            spread_abs=10.0,
            spread_pct=0.79,
            cheaper_exchange=Exchange.NSE,
            richer_exchange=Exchange.BSE,
            nse_ts_ms=t0 + 1000,
            bse_ts_ms=t0 + 1000,
            quote_skew_sec=0.0,
        )
        fired1 = engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1260.0, vwap=1245.0)},
            spreads={"RELIANCE": sp},
            now_ms=t0 + 1000,
        )
        fired_ids = {a.rule_id for a in fired1}
        assert rule.id in fired_ids
        assert vwap_rule.id in fired_ids
        assert spread_rule.id in fired_ids

        # Staying above threshold on next tick -> edge-triggered, must NOT re-fire
        fired2 = engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1270.0, vwap=1245.0)},
            spreads={"RELIANCE": sp},
            now_ms=t0 + 2000,
        )
        assert fired2 == []

        # Dip below and cross again INSIDE cooldown -> deduplicated!
        engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1240.0, vwap=1245.0)},
            now_ms=t0 + 10_000,
        )
        fired3 = engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1260.0, vwap=1245.0)},
            now_ms=t0 + 15_000,
        )
        assert fired3 == []

        # Dip below and cross again AFTER cooldown -> fires again!
        engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1240.0, vwap=1245.0)},
            now_ms=t0 + 350_000,
        )
        fired4 = engine.evaluate_tick(
            quotes={("RELIANCE", "NSE"): _make_quote("RELIANCE", 1260.0, vwap=1245.0)},
            now_ms=t0 + 355_000,
        )
        assert any(a.rule_id == rule.id for a in fired4)

        # Acknowledge alert
        alert_id = fired1[0].id
        acked = engine.acknowledge(alert_id)
        assert acked is not None and acked.acknowledged is True
    finally:
        db.close()


def test_paper_engine_lifecycle_charges_auto_sl_target_and_csv(tmp_path: Path) -> None:
    db = Database(tmp_path / "paper.db")
    try:
        db.save_settings(AppSettings(bse_date_override="2026-12-29"))
        engine = PaperEngine(db)
        meta = build_provenance_meta(DataSource.HISTORICAL_REPLAY, MarketState.CLOSED)

        # Place BUY order at live LTP 1000.00 (TATAMOTORS resolves to TMPV)
        req = PaperOrderRequest(
            symbol="TATAMOTORS",
            exchange=Exchange.NSE,
            side=PaperSide.BUY,
            qty=100,
            stop_loss=990.0,
            target=1010.0,
            notes="=SUM(A1:A2) test note",
        )
        pos = engine.place_order(req, _make_quote("TMPV", 1000.0))
        assert pos.symbol == "TMPV"
        assert pos.side == Direction.LONG
        assert pos.entry_price == 1000.0
        assert pos.entry_charges > 0

        # Invalid SL direction rejected
        with pytest.raises(ValueError):
            engine.place_order(
                PaperOrderRequest(
                    symbol="RELIANCE",
                    exchange=Exchange.NSE,
                    side=PaperSide.BUY,
                    qty=10,
                    stop_loss=1050.0,
                ),
                _make_quote("RELIANCE", 1000.0),
            )

        # Live MTM update (+₹500 unrealized)
        closed, changed = engine.on_quotes_update({("TMPV", "NSE"): _make_quote("TMPV", 1005.0)})
        assert closed == []
        assert changed is True
        summary_open = engine.get_summary(meta)
        assert summary_open.unrealized_mtm_pnl == 500.0
        assert "low sample" in summary_open.return_vol_ratio_label

        # Target hit auto-close at 1010.00
        closed2, changed2 = engine.on_quotes_update({("TMPV", "NSE"): _make_quote("TMPV", 1010.0)})
        assert len(closed2) == 1
        assert changed2 is True
        c_pos = closed2[0]
        assert c_pos.status == "CLOSED"
        assert c_pos.exit_reason == ExitReason.TARGET_HIT
        expected_rt = calculate_trade_charges(
            1000.0, 100, exit_price=1010.0, side="LONG", exchange="NSE", trade_date="2026-12-29"
        )
        assert round(c_pos.entry_charges + c_pos.exit_charges, 2) == expected_rt["total_charges"]
        assert expected_rt["total_charges"] == 82.72
        assert c_pos.realized_pnl == 1000.0
        assert c_pos.net_pnl == round(1000.0 - 82.72, 2)

        # Open a SHORT position and trigger conservative SL_HIT
        s_pos = engine.place_order(
            PaperOrderRequest(
                symbol="RELIANCE",
                exchange=Exchange.NSE,
                side=PaperSide.SELL,
                qty=50,
                stop_loss=1210.0,
                target=1180.0,
            ),
            _make_quote("RELIANCE", 1200.0),
        )
        closed3, _ = engine.on_quotes_update({("RELIANCE", "NSE"): _make_quote("RELIANCE", 1215.0)})
        assert len(closed3) == 1
        assert closed3[0].id == s_pos.id
        assert closed3[0].exit_reason == ExitReason.SL_HIT
        assert closed3[0].net_pnl < 0

        # Summary stats
        summary = engine.get_summary(meta)
        assert summary.total_trades == 2
        assert summary.winning_trades == 1
        assert summary.losing_trades == 1
        assert summary.win_rate_pct == 50.0
        assert summary.profit_factor is not None and summary.profit_factor > 0
        assert summary.max_intraday_drawdown > 0
        assert summary.return_vol_ratio is not None

        # CSV export: RFC-4180 + formula injection protected + numeric negatives intact
        csv_text = engine.export_csv()
        rows = list(csv.DictReader(io.StringIO(csv_text)))
        assert len(rows) == 2
        tmpv_row = next(r for r in rows if r["symbol"] == "TMPV")
        assert tmpv_row["notes"].startswith("'=SUM(")
        rel_row = next(r for r in rows if r["symbol"] == "RELIANCE")
        assert float(rel_row["net_pnl"]) < 0
    finally:
        db.close()
