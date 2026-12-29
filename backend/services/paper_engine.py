"""Simulated Paper Trading & Journal Engine with exact statutory charges & auto SL/Target."""

from __future__ import annotations

import csv
import io
import math
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Mapping, Optional
from zoneinfo import ZoneInfo

from backend import config
from backend.analytics.charges import calculate_trade_charges
from backend.db import Database
from backend.schemas import (
    DataSource,
    Direction,
    Exchange,
    ExitReason,
    PaperOrderRequest,
    PaperPosition,
    PaperSide,
    PaperSummary,
    ProvenanceMeta,
    Quote,
)

IST = ZoneInfo(config.IST_TZ_NAME)
_PAISA = Decimal("0.01")
_RUPEE = Decimal("1")


def _r2(val: Decimal) -> float:
    return float(val.quantize(_PAISA, rounding=ROUND_HALF_UP))


def _r0(val: Decimal) -> float:
    return float(val.quantize(_RUPEE, rounding=ROUND_HALF_UP))


def _sanitize_csv_text(val: object) -> str:
    """Protect text cells in CSV exports against spreadsheet formula injection."""
    if val is None:
        return ""
    s = str(val)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{s}"
    return s


def _compute_entry_leg_charges(
    *,
    entry_price: float,
    qty: int,
    side: Direction,
    exchange: Exchange,
    brokerage_mode: str,
    broker_flat_cap: float,
    broker_pct: float,
    trade_date: str,
) -> float:
    """Exact single-leg entry charges matching Indian intraday contract-note rules."""
    turnover = Decimal(str(entry_price)) * Decimal(int(qty))
    if brokerage_mode == "ZERO":
        brokerage = Decimal("0")
    elif brokerage_mode == "CUSTOM_PCT":
        brokerage = turnover * Decimal(str(broker_pct))
    else:
        pct_fee = turnover * Decimal(str(broker_pct))
        brokerage = min(pct_fee, Decimal(str(broker_flat_cap)))
    brokerage_r = brokerage.quantize(_PAISA, rounding=ROUND_HALF_UP)

    if side == Direction.LONG:
        # Entry is BUY -> Stamp Duty applies on buy side, STT does not
        stt_r = Decimal("0")
        stamp_r = (turnover * Decimal(str(config.CHARGE_RATES["stamp_duty_buy_rate"]))).quantize(
            _RUPEE, rounding=ROUND_HALF_UP
        )
    else:
        # Entry is SELL -> STT applies on sell side, Stamp Duty does not
        stt_r = (turnover * Decimal(str(config.CHARGE_RATES["stt_sell_rate"]))).quantize(
            _RUPEE, rounding=ROUND_HALF_UP
        )
        stamp_r = Decimal("0")

    txn_rate = Decimal(str(config.get_exchange_txn_rate(exchange.value, trade_date)))
    txn_r = (turnover * txn_rate).quantize(_PAISA, rounding=ROUND_HALF_UP)
    sebi_r = (turnover * Decimal(str(config.CHARGE_RATES["sebi_turnover_rate"]))).quantize(
        _PAISA, rounding=ROUND_HALF_UP
    )
    gst_r = ((brokerage_r + txn_r + sebi_r) * Decimal(str(config.CHARGE_RATES["gst_rate"]))).quantize(
        _PAISA, rounding=ROUND_HALF_UP
    )
    total = brokerage_r + stt_r + stamp_r + txn_r + sebi_r + gst_r
    return float(total.quantize(_PAISA, rounding=ROUND_HALF_UP))


class PaperEngine:
    """Server-authoritative paper trading engine (never trusts client fill prices)."""

    def __init__(self, db: Database) -> None:
        self.db = db

    def _effective_trade_date(self) -> str:
        settings = self.db.get_settings()
        if settings.bse_date_override:
            return settings.bse_date_override[:10]
        return datetime.now(timezone.utc).astimezone(IST).date().isoformat()

    def _fee_params(self) -> dict[str, object]:
        settings = self.db.get_settings()
        return {
            "brokerage_mode": settings.brokerage_mode,
            "broker_flat_cap": settings.broker_flat_cap,
            "broker_pct": settings.broker_pct,
            "trade_date": self._effective_trade_date(),
        }

    def place_order(self, req: PaperOrderRequest, live_quote: Optional[Quote]) -> PaperPosition:
        """Open a simulated intraday paper position at live/replay LTP."""
        canon, _ = config.resolve_symbol_alias(req.symbol)
        if req.exchange == Exchange.MIXED:
            raise ValueError("Paper orders require exchange NSE or BSE.")
        if live_quote is None or live_quote.ltp <= 0:
            raise ValueError(f"No live/replay LTP available for {canon} ({req.exchange.value}).")

        fill_price = round(float(live_quote.ltp), 2)
        direction = Direction.LONG if req.side == PaperSide.BUY else Direction.SHORT

        # Validate SL / Target direction relative to server fill price
        if direction == Direction.LONG:
            if req.stop_loss is not None and req.stop_loss >= fill_price:
                raise ValueError(
                    f"LONG stop_loss ({req.stop_loss}) must be below fill price ({fill_price})."
                )
            if req.target is not None and req.target <= fill_price:
                raise ValueError(
                    f"LONG target ({req.target}) must be above fill price ({fill_price})."
                )
        else:
            if req.stop_loss is not None and req.stop_loss <= fill_price:
                raise ValueError(
                    f"SHORT stop_loss ({req.stop_loss}) must be above fill price ({fill_price})."
                )
            if req.target is not None and req.target >= fill_price:
                raise ValueError(
                    f"SHORT target ({req.target}) must be below fill price ({fill_price})."
                )

        fees = self._fee_params()
        entry_charges = _compute_entry_leg_charges(
            entry_price=fill_price,
            qty=req.qty,
            side=direction,
            exchange=req.exchange,
            brokerage_mode=str(fees["brokerage_mode"]),
            broker_flat_cap=float(fees["broker_flat_cap"]),
            broker_pct=float(fees["broker_pct"]),
            trade_date=str(fees["trade_date"]),
        )

        return self.db.create_paper_position(
            symbol=canon,
            exchange=req.exchange,
            side=direction,
            order_side=req.side.value,
            qty=req.qty,
            entry_price=fill_price,
            stop_loss=req.stop_loss,
            target=req.target,
            entry_charges=entry_charges,
            linked_signal_id=req.linked_signal_id,
            notes=req.notes,
            source=live_quote.source,
        )

    def close_position(
        self,
        position_id: int,
        exit_price: float,
        *,
        reason: ExitReason = ExitReason.MANUAL,
        source: Optional[DataSource] = None,
    ) -> PaperPosition:
        """Close an open paper position and reconcile exact round-trip statutory charges."""
        pos = self.db.get_paper_position(position_id)
        if pos is None:
            raise KeyError(f"Paper position {position_id} not found.")
        if pos.status != "OPEN":
            raise ValueError(f"Paper position {position_id} is already CLOSED.")
        if exit_price <= 0:
            raise ValueError("Exit price must be positive.")

        fill_exit = round(float(exit_price), 2)
        fees = self._fee_params()
        rt = calculate_trade_charges(
            entry=pos.entry_price,
            qty=pos.qty,
            exit_price=fill_exit,
            side=pos.side.value,
            exchange=pos.exchange.value,
            brokerage_mode=str(fees["brokerage_mode"]),
            broker_flat_cap=float(fees["broker_flat_cap"]),
            broker_pct=float(fees["broker_pct"]),
            trade_date=str(fees["trade_date"]),
        )
        total_charges = float(rt["total_charges"])
        exit_charges = round(max(0.0, total_charges - pos.entry_charges), 2)
        gross_pnl = float(rt["gross_pnl"])
        net_pnl = round(gross_pnl - total_charges, 2)
        close_order_side = PaperSide.SELL.value if pos.side == Direction.LONG else PaperSide.BUY.value

        closed = self.db.close_paper_position(
            position_id,
            exit_price=fill_exit,
            exit_charges=exit_charges,
            realized_pnl=gross_pnl,
            net_pnl=net_pnl,
            exit_reason=reason,
            order_side=close_order_side,
            source=source or pos.source,
        )
        if closed is None:
            raise ValueError(f"Failed to close paper position {position_id}.")
        return closed

    def on_quotes_update(
        self, quotes: Mapping[tuple[str, str], Quote]
    ) -> tuple[list[PaperPosition], bool]:
        """Update MTM P&L and execute conservative auto SL/Target exits on live ticks.

        SL_HIT is strictly checked BEFORE TARGET_HIT on ambiguous levels (matching M2).
        Returns (closed_positions, any_mtm_changed).
        """
        open_positions = self.db.list_paper_positions(status="OPEN")
        if not open_positions:
            return [], False

        closed_list: list[PaperPosition] = []
        mtm_changed = False

        for pos in open_positions:
            quote = quotes.get((pos.symbol, pos.exchange.value))
            if quote is None or quote.ltp <= 0:
                continue
            ltp = float(quote.ltp)

            # Conservative SL-first check
            if pos.side == Direction.LONG:
                if pos.stop_loss is not None and ltp <= pos.stop_loss:
                    closed_list.append(
                        self.close_position(
                            pos.id, ltp, reason=ExitReason.SL_HIT, source=quote.source
                        )
                    )
                    mtm_changed = True
                    continue
                if pos.target is not None and ltp >= pos.target:
                    closed_list.append(
                        self.close_position(
                            pos.id, ltp, reason=ExitReason.TARGET_HIT, source=quote.source
                        )
                    )
                    mtm_changed = True
                    continue
                unrealized = round((ltp - pos.entry_price) * pos.qty, 2)
            else:
                if pos.stop_loss is not None and ltp >= pos.stop_loss:
                    closed_list.append(
                        self.close_position(
                            pos.id, ltp, reason=ExitReason.SL_HIT, source=quote.source
                        )
                    )
                    mtm_changed = True
                    continue
                if pos.target is not None and ltp <= pos.target:
                    closed_list.append(
                        self.close_position(
                            pos.id, ltp, reason=ExitReason.TARGET_HIT, source=quote.source
                        )
                    )
                    mtm_changed = True
                    continue
                unrealized = round((pos.entry_price - ltp) * pos.qty, 2)

            if pos.current_ltp != ltp or pos.unrealized_pnl != unrealized:
                net_est = round(unrealized - pos.entry_charges, 2)
                self.db.update_paper_position_mtm(pos.id, ltp, unrealized, net_est)
                mtm_changed = True

        return closed_list, mtm_changed

    def get_summary(
        self,
        meta: ProvenanceMeta,
        quotes: Optional[Mapping[tuple[str, str], Quote]] = None,
    ) -> PaperSummary:
        """Compute complete live MTM + closed journal analytics summary."""
        open_positions = self.db.list_paper_positions(status="OPEN")
        closed_positions = self.db.list_paper_positions(status="CLOSED")

        # Refresh live MTM values for open positions if quotes supplied
        if quotes:
            refreshed_open: list[PaperPosition] = []
            for pos in open_positions:
                q = quotes.get((pos.symbol, pos.exchange.value))
                if q is not None and q.ltp > 0:
                    ltp = float(q.ltp)
                    unrealized = (
                        round((ltp - pos.entry_price) * pos.qty, 2)
                        if pos.side == Direction.LONG
                        else round((pos.entry_price - ltp) * pos.qty, 2)
                    )
                    pos = pos.model_copy(
                        update={
                            "current_ltp": ltp,
                            "unrealized_pnl": unrealized,
                            "net_pnl": round(unrealized - pos.entry_charges, 2),
                        }
                    )
                refreshed_open.append(pos)
            open_positions = refreshed_open

        unrealized_mtm = round(sum(p.unrealized_pnl for p in open_positions), 2)
        realized_pnl = round(sum(p.realized_pnl for p in closed_positions), 2)
        open_charges = sum(p.entry_charges for p in open_positions)
        closed_charges = sum(p.entry_charges + p.exit_charges for p in closed_positions)
        total_charges = round(open_charges + closed_charges, 2)
        net_pnl = round((realized_pnl + unrealized_mtm) - total_charges, 2)

        total_trades = len(closed_positions)
        wins = [p.net_pnl for p in closed_positions if p.net_pnl > 0]
        losses = [p.net_pnl for p in closed_positions if p.net_pnl < 0]
        winning_trades = len(wins)
        losing_trades = len(losses)

        win_rate_pct = round((winning_trades / total_trades) * 100.0, 2) if total_trades > 0 else None
        avg_win = round(sum(wins) / len(wins), 2) if wins else None
        avg_loss = round(sum(losses) / len(losses), 2) if losses else None

        gross_win_sum = sum(wins)
        gross_loss_abs = abs(sum(losses))
        profit_factor: Optional[float] = None
        if gross_loss_abs > 0:
            profit_factor = round(gross_win_sum / gross_loss_abs, 2)

        expectancy = (
            round(sum(p.net_pnl for p in closed_positions) / total_trades, 2)
            if total_trades > 0
            else None
        )

        # Max intraday drawdown across chronological closed equity curve
        chrono = sorted(closed_positions, key=lambda p: (p.closed_at_ms or p.opened_at_ms, p.id))
        equity = 0.0
        peak = 0.0
        max_dd = 0.0
        for p in chrono:
            equity += p.net_pnl
            if equity > peak:
                peak = equity
            dd = peak - equity
            if dd > max_dd:
                max_dd = dd

        # Per-trade return/volatility ratio (labeled clearly when sample < 20)
        return_vol_ratio: Optional[float] = None
        if total_trades >= 2:
            pnls = [p.net_pnl for p in chrono]
            mean_p = sum(pnls) / len(pnls)
            var_p = sum((x - mean_p) ** 2 for x in pnls) / (len(pnls) - 1)
            std_p = math.sqrt(var_p)
            if std_p > 1e-9:
                return_vol_ratio = round(mean_p / std_p, 3)

        if total_trades < 20:
            ratio_label = f"Per-Trade Return/Volatility Ratio (low sample: {total_trades}/20 trades)"
        else:
            ratio_label = "Per-Trade Return/Volatility Ratio"

        return PaperSummary(
            open_positions=open_positions,
            closed_positions=closed_positions,
            total_trades=total_trades,
            winning_trades=winning_trades,
            losing_trades=losing_trades,
            unrealized_mtm_pnl=unrealized_mtm,
            realized_pnl=realized_pnl,
            total_est_charges=total_charges,
            net_pnl=net_pnl,
            win_rate_pct=win_rate_pct,
            avg_win=avg_win,
            avg_loss=avg_loss,
            profit_factor=profit_factor,
            expectancy_per_trade=expectancy,
            max_intraday_drawdown=round(max_dd, 2),
            return_vol_ratio=return_vol_ratio,
            return_vol_ratio_label=ratio_label,
            meta=meta,
        )

    def export_csv(self) -> str:
        """Export all paper positions as RFC-4180 CSV with formula-injection protection."""
        positions = self.db.list_paper_positions()
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="\r\n")
        writer.writerow(
            [
                "id",
                "symbol",
                "exchange",
                "side",
                "qty",
                "status",
                "entry_price",
                "exit_price",
                "stop_loss",
                "target",
                "entry_charges",
                "exit_charges",
                "unrealized_pnl",
                "realized_pnl",
                "net_pnl",
                "exit_reason",
                "linked_signal_id",
                "notes",
                "opened_at_ist",
                "closed_at_ist",
                "source",
            ]
        )
        for p in positions:
            writer.writerow(
                [
                    p.id,
                    _sanitize_csv_text(p.symbol),
                    _sanitize_csv_text(p.exchange.value),
                    _sanitize_csv_text(p.side.value),
                    p.qty,
                    _sanitize_csv_text(p.status),
                    f"{p.entry_price:.2f}",
                    f"{p.exit_price:.2f}" if p.exit_price is not None else "",
                    f"{p.stop_loss:.2f}" if p.stop_loss is not None else "",
                    f"{p.target:.2f}" if p.target is not None else "",
                    f"{p.entry_charges:.2f}",
                    f"{p.exit_charges:.2f}",
                    f"{p.unrealized_pnl:.2f}",
                    f"{p.realized_pnl:.2f}",
                    f"{p.net_pnl:.2f}",
                    _sanitize_csv_text(p.exit_reason.value if p.exit_reason else ""),
                    _sanitize_csv_text(p.linked_signal_id or ""),
                    _sanitize_csv_text(p.notes or ""),
                    _sanitize_csv_text(p.opened_at_ist),
                    _sanitize_csv_text(p.closed_at_ist or ""),
                    _sanitize_csv_text(p.source.value),
                ]
            )
        return buf.getvalue()
