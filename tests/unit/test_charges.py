"""Comprehensive unit tests for Indian statutory charges, position sizing & spread cost."""

from __future__ import annotations

import pytest

from backend.analytics.charges import (
    calculate_position_size,
    calculate_trade_charges,
    evaluate_spread_cost_viability,
)
from backend.schemas import ChargeCalcResponse


def test_verified_nse_benchmark_exact_paisa():
    # Survey Explorer 2 §5: 100 sh ₹1,000 -> ₹1,010 NSE Intraday (DISCOUNT_FLAT_20)
    res = calculate_trade_charges(
        entry=1000.0,
        exit_price=1010.0,
        qty=100,
        side="LONG",
        exchange="NSE",
        brokerage_mode="DISCOUNT_FLAT_20",
        trade_date="2026-12-29",
    )
    assert res["buy_value"] == 100000.0
    assert res["sell_value"] == 101000.0
    assert res["turnover"] == 201000.0
    assert res["brokerage"] == 40.00
    assert res["stt"] == 25.00
    assert res["stamp_duty"] == 3.00
    assert res["exchange_txn"] == 6.17
    assert res["sebi_charges"] == 0.20
    assert res["gst"] == 8.35
    assert res["dp_charges"] == 0.00
    assert res["total_charges"] == 82.72
    assert res["gross_pnl"] == 1000.00
    assert res["net_pnl"] == 917.28
    assert res["breakeven_move"] == 0.83
    assert res["breakeven_price"] == 1000.83
    ChargeCalcResponse(**res)


def test_bse_jan_1_2027_rate_cutover_exact_paisa():
    # 2026-12-31 uses 0.00375% -> txn=7.54, gst=8.59, total=84.33
    pre = calculate_trade_charges(
        entry=1000.0,
        exit_price=1010.0,
        qty=100,
        side="LONG",
        exchange="BSE",
        brokerage_mode="DISCOUNT_FLAT_20",
        trade_date="2026-12-31",
    )
    assert pre["exchange_txn_rate"] == pytest.approx(0.0000375)
    assert pre["exchange_txn"] == 7.54
    assert pre["gst"] == 8.59
    assert pre["total_charges"] == 84.33

    # 2027-01-01 uses 0.00300% -> txn=6.03, gst=8.32, total=82.55
    post = calculate_trade_charges(
        entry=1000.0,
        exit_price=1010.0,
        qty=100,
        side="LONG",
        exchange="BSE",
        brokerage_mode="DISCOUNT_FLAT_20",
        trade_date="2027-01-01",
    )
    assert post["exchange_txn_rate"] == pytest.approx(0.0000300)
    assert post["exchange_txn"] == 6.03
    assert post["gst"] == 8.32
    assert post["total_charges"] == 82.55
    assert post["total_charges"] < pre["total_charges"]


def test_short_trade_stt_and_stamp_sides_reversed():
    # SHORT 100 sh entry 1010 (sell), exit 1000 (buy) -> same buy_val/sell_val as LONG 1000->1010!
    short_res = calculate_trade_charges(
        entry=1010.0,
        exit_price=1000.0,
        qty=100,
        side="SHORT",
        exchange="NSE",
        trade_date="2026-12-29",
    )
    assert short_res["buy_value"] == 100000.0
    assert short_res["sell_value"] == 101000.0
    assert short_res["stt"] == 25.00
    assert short_res["stamp_duty"] == 3.00
    assert short_res["total_charges"] == 82.72
    assert short_res["gross_pnl"] == 1000.00
    assert short_res["net_pnl"] == 917.28
    assert short_res["breakeven_price"] == 1009.17


def test_brokerage_modes_and_gst_excludes_stt_stamp():
    zero = calculate_trade_charges(
        entry=1000.0,
        exit_price=1010.0,
        qty=100,
        brokerage_mode="ZERO",
        trade_date="2026-12-29",
    )
    assert zero["brokerage"] == 0.00
    # GST only on (0 + 6.1707 + 0.201) = 6.3717 -> 18% = 1.15
    assert zero["gst"] == 1.15
    assert zero["total_charges"] == pytest.approx(25.0 + 3.0 + 6.17 + 0.20 + 1.15, abs=1e-9)

    custom = calculate_trade_charges(
        entry=1000.0,
        exit_price=1000.0,
        qty=200,
        brokerage_mode="CUSTOM_PCT",
        broker_pct=0.0005,  # 0.05% uncapped = 100 per leg
        trade_date="2026-12-29",
    )
    assert custom["brokerage"] == 200.00


def test_position_sizer_risk_and_margin_constraints():
    # Risk-constrained: capital 100,000, risk 1% = ₹1,000, SL dist = ₹10 -> qty_by_risk=100, margin=100
    res = calculate_position_size(
        capital=100000.0,
        risk_pct=1.0,
        entry=1000.0,
        stop_loss=990.0,
        target=1020.0,
        side="LONG",
        exchange="NSE",
        leverage=1.0,
        trade_date="2026-12-29",
    )
    assert res["risk_amount"] == 1000.0
    assert res["risk_per_share"] == 10.0
    assert res["qty_by_risk"] == 100
    assert res["qty_by_margin"] == 100
    assert res["recommended_qty"] == 100
    assert res["expected_reward"] == 2000.0
    assert res["r_multiple"] is not None
    ChargeCalcResponse(**res)

    # Margin-constrained when risk is large relative to entry price
    margin_cap = calculate_position_size(
        capital=50000.0,
        risk_pct=5.0,
        entry=2500.0,
        stop_loss=2490.0,
        leverage=1.0,
    )
    assert margin_cap["qty_by_risk"] == 250
    assert margin_cap["qty_by_margin"] == 20
    assert margin_cap["recommended_qty"] == 20

    # With 5x MIS leverage -> qty_by_margin = 100
    lev5 = calculate_position_size(
        capital=50000.0,
        risk_pct=5.0,
        entry=2500.0,
        stop_loss=2490.0,
        leverage=5.0,
    )
    assert lev5["qty_by_margin"] == 100
    assert lev5["recommended_qty"] == 100

    # Zero recommended qty when share price > buying power
    zero_q = calculate_position_size(
        capital=1000.0,
        risk_pct=1.0,
        entry=5000.0,
        stop_loss=4900.0,
        leverage=1.0,
    )
    assert zero_q["recommended_qty"] == 0
    assert zero_q["total_charges"] == 0.0
    assert zero_q["qty"] == 0


def test_position_sizer_rejects_invalid_inputs():
    with pytest.raises(ValueError):
        calculate_position_size(capital=0, risk_pct=1, entry=100, stop_loss=95)
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=0, entry=100, stop_loss=95)
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=0, stop_loss=95)
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=100, stop_loss=100)
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=100, stop_loss=105, side="LONG")
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=100, stop_loss=95, side="SHORT")
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=100, stop_loss=95, target=98, side="LONG")
    with pytest.raises(ValueError):
        calculate_position_size(capital=10000, risk_pct=1, entry=100, stop_loss=95, leverage=10.0)


def test_spread_cost_viability():
    narrow = evaluate_spread_cost_viability(1000.0, 1000.5, qty=100, trade_date="2026-12-29")
    assert narrow["cheaper_exchange"] == "NSE"
    assert narrow["richer_exchange"] == "BSE"
    assert narrow["spread_abs"] == pytest.approx(0.5)
    assert narrow["cost_viable"] is False

    wide = evaluate_spread_cost_viability(1000.0, 1003.0, qty=100, trade_date="2026-12-29")
    assert wide["spread_pct"] > wide["round_trip_cost_pct"] + 0.05
    assert wide["cost_viable"] is True

    # Reverse: BSE cheaper than NSE
    rev = evaluate_spread_cost_viability(1003.0, 1000.0, qty=100, trade_date="2027-01-01")
    assert rev["cheaper_exchange"] == "BSE"
    assert rev["richer_exchange"] == "NSE"
    assert rev["spread_abs"] == pytest.approx(-3.0)
    assert rev["cost_viable"] is True
