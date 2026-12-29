"""Pure-Python Indian equity intraday statutory charges, position sizing & spread cost engine.

Uses ``backend.config.CHARGE_RATES`` and ``backend.config.get_exchange_txn_rate``
(including the BSE transaction charge cutover from 0.00375% through 2026-12-31
to 0.00300% w.e.f. 2027-01-01).

Verified contract-note benchmark (100 sh @ ₹1,000 -> ₹1,010, NSE Intraday, DISCOUNT_FLAT_20):
  brokerage=40.00, stt=25.00, stamp_duty=3.00, exchange_txn=6.17,
  sebi_charges=0.20, gst=8.35, total_charges=82.72
"""

from __future__ import annotations

import math
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any
from zoneinfo import ZoneInfo

from backend.config import CHARGE_RATES, IST_TZ_NAME, get_exchange_txn_rate

IST: ZoneInfo = ZoneInfo(IST_TZ_NAME)
_PAISA = Decimal("0.01")
_RUPEE = Decimal("1")


def _r2(val: float) -> float:
    """Round deterministically to nearest paisa (0.01) using ROUND_HALF_UP."""
    return float(Decimal(str(val)).quantize(_PAISA, rounding=ROUND_HALF_UP))


def _r_inr(val: float) -> float:
    """Round deterministically to nearest ₹1 using ROUND_HALF_UP (Indian contract notes)."""
    return float(Decimal(str(val)).quantize(_RUPEE, rounding=ROUND_HALF_UP))


def _normalize_trade_date(trade_date: date | str | None) -> str:
    if trade_date is None:
        return datetime.now(timezone.utc).astimezone(IST).date().isoformat()
    if isinstance(trade_date, date):
        return trade_date.isoformat()
    clean = str(trade_date).strip()
    if len(clean) >= 10:
        # Validate ISO date format
        date.fromisoformat(clean[:10])
        return clean[:10]
    raise ValueError(f"Invalid trade_date format (expected YYYY-MM-DD): {trade_date}")


def _normalize_side(side: str) -> str:
    s = str(side).strip().upper()
    if s in ("LONG", "BUY"):
        return "LONG"
    if s in ("SHORT", "SELL"):
        return "SHORT"
    raise ValueError(f"Unsupported side '{side}'. Expected LONG/BUY or SHORT/SELL.")


def _normalize_exchange(exchange: str) -> str:
    ex = str(exchange).strip().upper()
    if ex not in ("NSE", "BSE"):
        raise ValueError(f"Unsupported exchange '{exchange}'. Expected NSE or BSE.")
    return ex


def _leg_brokerage(
    leg_value: float,
    mode: str,
    flat_cap: float,
    pct: float,
) -> float:
    m = str(mode).strip().upper()
    if m == "ZERO":
        return 0.0
    if m == "CUSTOM_PCT":
        return max(0.0, leg_value * pct)
    if m == "DISCOUNT_FLAT_20":
        return max(0.0, min(flat_cap, leg_value * pct))
    raise ValueError(f"Unsupported brokerage_mode '{mode}'.")


def calculate_trade_charges(
    entry: float,
    qty: int,
    exit_price: float | None = None,
    *,
    side: str = "LONG",
    exchange: str = "NSE",
    brokerage_mode: str = "DISCOUNT_FLAT_20",
    broker_flat_cap: float = float(CHARGE_RATES["broker_flat_cap"]),
    broker_pct: float = float(CHARGE_RATES["broker_pct"]),
    trade_date: date | str | None = None,
    stop_loss: float | None = None,
) -> dict[str, Any]:
    """Calculate itemized Indian equity intraday statutory charges & P&L."""
    norm_side = _normalize_side(side)
    norm_ex = _normalize_exchange(exchange)
    date_iso = _normalize_trade_date(trade_date)

    entry_f = float(entry)
    exit_f = float(exit_price) if exit_price is not None else entry_f
    if not math.isfinite(entry_f) or entry_f <= 0:
        raise ValueError("entry must be a finite positive number.")
    if not math.isfinite(exit_f) or exit_f <= 0:
        raise ValueError("exit_price must be a finite positive number.")
    if qty < 1 or int(qty) != qty:
        raise ValueError("qty must be a positive integer >= 1.")
    if broker_flat_cap < 0 or broker_pct < 0:
        raise ValueError("broker_flat_cap and broker_pct must be non-negative.")

    qty_i = int(qty)
    if norm_side == "LONG":
        buy_price, sell_price = entry_f, exit_f
        gross_pnl_raw = (exit_f - entry_f) * qty_i
    else:
        buy_price, sell_price = exit_f, entry_f
        gross_pnl_raw = (entry_f - exit_f) * qty_i

    buy_val = buy_price * qty_i
    sell_val = sell_price * qty_i
    turnover = buy_val + sell_val

    brok_buy = _leg_brokerage(buy_val, brokerage_mode, broker_flat_cap, broker_pct)
    brok_sell = _leg_brokerage(sell_val, brokerage_mode, broker_flat_cap, broker_pct)
    brok_raw = brok_buy + brok_sell

    stt_rate = float(CHARGE_RATES["stt_sell_rate"])
    stamp_rate = float(CHARGE_RATES["stamp_duty_buy_rate"])
    ex_rate = get_exchange_txn_rate(norm_ex, date_iso)
    sebi_rate = float(CHARGE_RATES["sebi_turnover_rate"])
    gst_rate = float(CHARGE_RATES["gst_rate"])
    dp_charges = float(CHARGE_RATES["dp_charge_intraday"])

    stt = _r_inr(stt_rate * sell_val)
    stamp_duty = _r_inr(stamp_rate * buy_val)
    ex_txn_raw = ex_rate * turnover
    sebi_raw = sebi_rate * turnover
    gst_raw = gst_rate * (brok_raw + ex_txn_raw + sebi_raw)  # NEVER on STT or Stamp Duty

    brokerage = _r2(brok_raw)
    exchange_txn = _r2(ex_txn_raw)
    sebi_charges = _r2(sebi_raw)
    gst = _r2(gst_raw)
    dp_r = _r2(dp_charges)

    total_charges = _r2(
        brokerage + stt + stamp_duty + exchange_txn + sebi_charges + gst + dp_r
    )
    gross_pnl = _r2(gross_pnl_raw)
    net_pnl = _r2(gross_pnl - total_charges)

    breakeven_move = _r2(total_charges / qty_i)
    breakeven_price = _r2(
        entry_f + breakeven_move if norm_side == "LONG" else entry_f - breakeven_move
    )
    notional = entry_f * qty_i
    round_trip_cost_pct = round((total_charges / notional) * 100.0, 6) if notional > 0 else 0.0

    r_multiple: float | None = None
    if stop_loss is not None:
        sl_f = float(stop_loss)
        risk_total = abs(entry_f - sl_f) * qty_i
        if risk_total > 0:
            r_multiple = round(net_pnl / risk_total, 4)

    return {
        "side": norm_side,
        "exchange": norm_ex,
        "trade_date": date_iso,
        "entry": _r2(entry_f),
        "exit": _r2(exit_f),
        "qty": qty_i,
        "buy_value": _r2(buy_val),
        "sell_value": _r2(sell_val),
        "turnover": _r2(turnover),
        "brokerage": brokerage,
        "stt": stt,
        "stamp_duty": stamp_duty,
        "exchange_txn": exchange_txn,
        "exchange_txn_rate": ex_rate,
        "sebi_charges": sebi_charges,
        "gst": gst,
        "dp_charges": dp_r,
        "total_charges": total_charges,
        "gross_pnl": gross_pnl,
        "net_pnl": net_pnl,
        "breakeven_move": breakeven_move,
        "breakeven_price": breakeven_price,
        "round_trip_cost_pct": round_trip_cost_pct,
        "r_multiple": r_multiple,
    }


def calculate_position_size(
    capital: float,
    risk_pct: float,
    entry: float,
    stop_loss: float,
    *,
    target: float | None = None,
    exit_price: float | None = None,
    side: str = "LONG",
    exchange: str = "NSE",
    leverage: float = 1.0,
    brokerage_mode: str = "DISCOUNT_FLAT_20",
    broker_flat_cap: float = float(CHARGE_RATES["broker_flat_cap"]),
    broker_pct: float = float(CHARGE_RATES["broker_pct"]),
    trade_date: date | str | None = None,
) -> dict[str, Any]:
    """Compute risk- and margin-constrained intraday position size plus full charge breakdown."""
    norm_side = _normalize_side(side)
    norm_ex = _normalize_exchange(exchange)
    date_iso = _normalize_trade_date(trade_date)

    cap_f = float(capital)
    rp_f = float(risk_pct)
    entry_f = float(entry)
    sl_f = float(stop_loss)
    lev_f = float(leverage)

    if not math.isfinite(cap_f) or cap_f <= 0:
        raise ValueError("capital must be positive.")
    if not math.isfinite(rp_f) or rp_f <= 0 or rp_f > 100.0:
        raise ValueError("risk_pct must be in (0, 100].")
    if not math.isfinite(entry_f) or entry_f <= 0:
        raise ValueError("entry must be positive.")
    if not math.isfinite(sl_f) or sl_f <= 0:
        raise ValueError("stop_loss must be positive.")
    if not math.isfinite(lev_f) or lev_f < 1.0 or lev_f > 5.0:
        raise ValueError("leverage must be between 1.0 and 5.0 (SEBI MIS peak margin cap).")
    if math.isclose(entry_f, sl_f, rel_tol=0.0, abs_tol=1e-9):
        raise ValueError("entry and stop_loss must not be equal.")

    if norm_side == "LONG" and sl_f >= entry_f:
        raise ValueError("For LONG trades, stop_loss must be strictly below entry.")
    if norm_side == "SHORT" and sl_f <= entry_f:
        raise ValueError("For SHORT trades, stop_loss must be strictly above entry.")

    target_f: float | None = None
    if target is not None:
        target_f = float(target)
        if not math.isfinite(target_f) or target_f <= 0:
            raise ValueError("target must be positive.")
        if norm_side == "LONG" and target_f <= entry_f:
            raise ValueError("For LONG trades, target must be strictly above entry.")
        if norm_side == "SHORT" and target_f >= entry_f:
            raise ValueError("For SHORT trades, target must be strictly below entry.")

    eff_exit = float(exit_price) if exit_price is not None else (target_f if target_f is not None else entry_f)
    if not math.isfinite(eff_exit) or eff_exit <= 0:
        raise ValueError("exit_price must be positive.")

    risk_amount = cap_f * (rp_f / 100.0)
    risk_per_share = abs(entry_f - sl_f)
    qty_by_risk = math.floor(risk_amount / risk_per_share)
    qty_by_margin = math.floor((cap_f * lev_f) / entry_f)
    recommended_qty = max(0, min(qty_by_risk, qty_by_margin))

    expected_reward: float | None = None
    if target_f is not None:
        expected_reward = _r2(abs(target_f - entry_f) * recommended_qty)

    if recommended_qty >= 1:
        charges = calculate_trade_charges(
            entry=entry_f,
            exit_price=eff_exit,
            qty=recommended_qty,
            side=norm_side,
            exchange=norm_ex,
            brokerage_mode=brokerage_mode,
            broker_flat_cap=broker_flat_cap,
            broker_pct=broker_pct,
            trade_date=date_iso,
            stop_loss=sl_f,
        )
    else:
        ex_rate = get_exchange_txn_rate(norm_ex, date_iso)
        charges = {
            "side": norm_side,
            "exchange": norm_ex,
            "trade_date": date_iso,
            "entry": _r2(entry_f),
            "exit": _r2(eff_exit),
            "qty": 0,
            "buy_value": 0.0,
            "sell_value": 0.0,
            "turnover": 0.0,
            "brokerage": 0.0,
            "stt": 0.0,
            "stamp_duty": 0.0,
            "exchange_txn": 0.0,
            "exchange_txn_rate": ex_rate,
            "sebi_charges": 0.0,
            "gst": 0.0,
            "dp_charges": 0.0,
            "total_charges": 0.0,
            "gross_pnl": 0.0,
            "net_pnl": 0.0,
            "breakeven_move": 0.0,
            "breakeven_price": _r2(entry_f),
            "round_trip_cost_pct": 0.0,
            "r_multiple": None,
        }

    charges.update(
        {
            "recommended_qty": recommended_qty,
            "qty_by_risk": qty_by_risk,
            "qty_by_margin": qty_by_margin,
            "risk_amount": _r2(risk_amount),
            "risk_per_share": _r2(risk_per_share),
            "expected_reward": expected_reward,
        }
    )
    return charges


def evaluate_spread_cost_viability(
    nse_ltp: float,
    bse_ltp: float,
    qty: int = 100,
    trade_date: date | str | None = None,
    *,
    brokerage_mode: str = "DISCOUNT_FLAT_20",
    slippage_buffer_pct: float = 0.05,
) -> dict[str, Any]:
    """Compare |NSE-BSE spread %| against exact dual-exchange round-trip cost + slippage buffer."""
    nse_f = float(nse_ltp)
    bse_f = float(bse_ltp)
    if not math.isfinite(nse_f) or nse_f <= 0:
        raise ValueError("nse_ltp must be positive.")
    if not math.isfinite(bse_f) or bse_f <= 0:
        raise ValueError("bse_ltp must be positive.")
    if qty < 1 or int(qty) != qty:
        raise ValueError("qty must be a positive integer >= 1.")

    date_iso = _normalize_trade_date(trade_date)
    qty_i = int(qty)
    mid = (nse_f + bse_f) / 2.0
    spread_abs = round(bse_f - nse_f, 4)
    spread_pct = round(((bse_f - nse_f) / mid) * 100.0, 6)

    if nse_f <= bse_f:
        cheaper_ex, richer_ex = "NSE", "BSE"
        buy_price, sell_price = nse_f, bse_f
    else:
        cheaper_ex, richer_ex = "BSE", "NSE"
        buy_price, sell_price = bse_f, nse_f

    buy_val = buy_price * qty_i
    sell_val = sell_price * qty_i

    flat_cap = float(CHARGE_RATES["broker_flat_cap"])
    b_pct = float(CHARGE_RATES["broker_pct"])
    brok_raw = _leg_brokerage(buy_val, brokerage_mode, flat_cap, b_pct) + _leg_brokerage(
        sell_val, brokerage_mode, flat_cap, b_pct
    )
    stt = _r_inr(float(CHARGE_RATES["stt_sell_rate"]) * sell_val)
    stamp = _r_inr(float(CHARGE_RATES["stamp_duty_buy_rate"]) * buy_val)
    ex_buy_raw = get_exchange_txn_rate(cheaper_ex, date_iso) * buy_val
    ex_sell_raw = get_exchange_txn_rate(richer_ex, date_iso) * sell_val
    ex_txn_raw = ex_buy_raw + ex_sell_raw
    sebi_raw = float(CHARGE_RATES["sebi_turnover_rate"]) * (buy_val + sell_val)
    gst_raw = float(CHARGE_RATES["gst_rate"]) * (brok_raw + ex_txn_raw + sebi_raw)

    total_charges = _r2(_r2(brok_raw) + stt + stamp + _r2(ex_txn_raw) + _r2(sebi_raw) + _r2(gst_raw))
    notional = mid * qty_i
    round_trip_cost_pct = round((total_charges / notional) * 100.0, 6) if notional > 0 else 0.0
    cost_viable = abs(spread_pct) > (round_trip_cost_pct + float(slippage_buffer_pct))

    return {
        "nse_ltp": _r2(nse_f),
        "bse_ltp": _r2(bse_f),
        "spread_abs": spread_abs,
        "spread_pct": spread_pct,
        "cheaper_exchange": cheaper_ex,
        "richer_exchange": richer_ex,
        "qty": qty_i,
        "total_charges": total_charges,
        "round_trip_cost_pct": round_trip_cost_pct,
        "cost_viable": bool(cost_viable),
    }
