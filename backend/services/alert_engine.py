"""Edge-triggered Alert Rules Engine with per-rule cooldown deduplication."""

from __future__ import annotations

import logging
import math
from typing import Any, Mapping, Optional, Sequence

from backend import config
from backend.db import Database, utc_ms_now
from backend.schemas import (
    AlertMetric,
    AlertOperator,
    AlertRule,
    DataSource,
    Exchange,
    Quote,
    SignalRecord,
    SpreadRow,
    TriggeredAlert,
)

logger = logging.getLogger(__name__)


class AlertEngine:
    """Evaluates alert rules on transitions (edge-triggered) with cooldown deduplication."""

    def __init__(self, db: Database) -> None:
        self.db = db
        self._prev_values: dict[int, float] = {}
        self._prev_matched: dict[int, bool] = {}
        self._last_signal_id_by_rule: dict[int, str] = {}

    def reset_rule_state(self, rule_id: int) -> None:
        self._prev_values.pop(rule_id, None)
        self._prev_matched.pop(rule_id, None)
        self._last_signal_id_by_rule.pop(rule_id, None)

    def acknowledge(self, alert_id: int) -> Optional[TriggeredAlert]:
        return self.db.acknowledge_alert(alert_id)

    def evaluate_tick(
        self,
        *,
        quotes: Mapping[tuple[str, str], Quote],
        insights: Optional[Mapping[str, Mapping[str, Any]]] = None,
        spreads: Optional[Mapping[str, SpreadRow]] = None,
        signals: Optional[Sequence[SignalRecord]] = None,
        now_ms: Optional[int] = None,
    ) -> list[TriggeredAlert]:
        """Evaluate all enabled alert rules against latest market state.

        Returns newly triggered alerts (persisted to SQLite).
        """
        ts_ms = now_ms if now_ms is not None else utc_ms_now()
        rules = self.db.list_alert_rules(enabled_only=True)
        if not rules:
            return []

        insights_map = insights or {}
        spreads_map = spreads or {}
        signals_list = list(signals or [])

        triggered: list[TriggeredAlert] = []
        for rule in rules:
            if rule.id is None:
                continue
            try:
                fired = self._evaluate_rule(
                    rule,
                    quotes=quotes,
                    insights=insights_map,
                    spreads=spreads_map,
                    signals=signals_list,
                    now_ms=ts_ms,
                )
                if fired is not None:
                    triggered.append(fired)
            except Exception as exc:
                logger.debug("Alert rule %s evaluation error: %s", rule.id, exc)
        return triggered

    def _in_cooldown(self, rule: AlertRule, now_ms: int) -> bool:
        if rule.last_triggered_at_ms is None:
            return False
        elapsed_ms = now_ms - rule.last_triggered_at_ms
        return elapsed_ms < (int(rule.cooldown_sec) * 1000)

    def _evaluate_rule(
        self,
        rule: AlertRule,
        *,
        quotes: Mapping[tuple[str, str], Quote],
        insights: Mapping[str, Mapping[str, Any]],
        spreads: Mapping[str, SpreadRow],
        signals: Sequence[SignalRecord],
        now_ms: int,
    ) -> Optional[TriggeredAlert]:
        assert rule.id is not None
        canon, _ = config.resolve_symbol_alias(rule.symbol)
        ex_key = rule.exchange.value
        quote = quotes.get((canon, ex_key)) or quotes.get((canon, Exchange.NSE.value))
        insight = insights.get(canon) or insights.get(f"{canon}:{ex_key}")
        spread = spreads.get(canon)

        # Special handling for SIGNAL metric
        if rule.metric == AlertMetric.SIGNAL:
            return self._eval_signal_rule(rule, canon, signals, quote, now_ms)

        value, source, context_str = self._extract_metric(rule, quote, insight, spread)
        if value is None or not math.isfinite(value):
            return None

        prev_val = self._prev_values.get(rule.id)
        prev_matched = self._prev_matched.get(rule.id, False)

        # Compute current match & transition flag
        threshold = float(rule.threshold)
        matched = False
        should_fire = False

        if rule.operator == AlertOperator.GT:
            matched = value > threshold
            should_fire = matched and (not prev_matched)
        elif rule.operator == AlertOperator.LT:
            matched = value < threshold
            should_fire = matched and (not prev_matched)
        elif rule.operator == AlertOperator.EQ:
            tol = 1e-4 if abs(threshold) < 1 else max(0.01, abs(threshold) * 0.0005)
            matched = abs(value - threshold) <= tol
            should_fire = matched and (not prev_matched)
        elif rule.operator == AlertOperator.CROSS_ABOVE:
            if rule.metric == AlertMetric.VWAP_CROSS:
                # For VWAP_CROSS, value is (ltp - vwap); crossing above 0 means <= 0 -> > 0
                matched = value > threshold
                if prev_val is not None:
                    should_fire = prev_val <= threshold and value > threshold
            else:
                matched = value > threshold
                if prev_val is not None:
                    should_fire = prev_val <= threshold and value > threshold
        elif rule.operator == AlertOperator.CROSS_BELOW:
            matched = value < threshold
            if prev_val is not None:
                should_fire = prev_val >= threshold and value < threshold

        self._prev_values[rule.id] = value
        self._prev_matched[rule.id] = matched

        if not should_fire or self._in_cooldown(rule, now_ms):
            return None

        severity = self._infer_severity(rule, value)
        op_symbol = {
            AlertOperator.GT: ">",
            AlertOperator.LT: "<",
            AlertOperator.CROSS_ABOVE: "crossed above",
            AlertOperator.CROSS_BELOW: "crossed below",
            AlertOperator.EQ: "=",
        }[rule.operator]
        msg = (
            f"{canon} ({rule.exchange.value}) {rule.metric.value} "
            f"{op_symbol} {threshold:.2f} (value: {value:.2f}){context_str}"
        )
        if rule.notes:
            msg = f"{msg} — {rule.notes}"

        return self.db.insert_triggered_alert(
            rule_id=rule.id,
            symbol=canon,
            exchange=rule.exchange,
            metric=rule.metric,
            message=msg,
            value=round(value, 4),
            severity=severity,
            source=source,
            triggered_at_ms=now_ms,
        )

    def _eval_signal_rule(
        self,
        rule: AlertRule,
        canon: str,
        signals: Sequence[SignalRecord],
        quote: Optional[Quote],
        now_ms: int,
    ) -> Optional[TriggeredAlert]:
        assert rule.id is not None
        matching = [
            s
            for s in signals
            if s.symbol == canon and s.confidence >= float(rule.threshold)
        ]
        if not matching:
            return None
        latest = max(matching, key=lambda s: s.created_at_ms)
        if self._last_signal_id_by_rule.get(rule.id) == latest.id:
            return None
        if self._in_cooldown(rule, now_ms):
            return None

        self._last_signal_id_by_rule[rule.id] = latest.id
        src = latest.source if latest else (quote.source if quote else DataSource.HISTORICAL_REPLAY)
        msg = (
            f"{canon} ({latest.exchange.value}) SIGNAL {latest.direction.value} "
            f"{latest.setup_type.value} (conf {latest.confidence}%, SL {latest.stop_loss:.2f}, T1 {latest.target_1:.2f})"
        )
        return self.db.insert_triggered_alert(
            rule_id=rule.id,
            symbol=canon,
            exchange=latest.exchange,
            metric=AlertMetric.SIGNAL,
            message=msg,
            value=float(latest.confidence),
            severity="WARNING" if latest.confidence >= 70 else "INFO",
            source=src,
            triggered_at_ms=now_ms,
        )

    def _extract_metric(
        self,
        rule: AlertRule,
        quote: Optional[Quote],
        insight: Optional[Mapping[str, Any]],
        spread: Optional[SpreadRow],
    ) -> tuple[Optional[float], DataSource, str]:
        fallback_src = quote.source if quote else DataSource.HISTORICAL_REPLAY
        metric = rule.metric

        if metric == AlertMetric.PRICE:
            if quote is None:
                return None, fallback_src, ""
            return float(quote.ltp), quote.source, ""

        if metric == AlertMetric.PCT_CHG:
            if quote is None:
                return None, fallback_src, ""
            return float(quote.pct_change), quote.source, "%"

        if metric == AlertMetric.RSI:
            if not insight or insight.get("rsi14") is None:
                return None, fallback_src, ""
            return float(insight["rsi14"]), fallback_src, ""

        if metric == AlertMetric.RVOL:
            if not insight or insight.get("rvol") is None:
                return None, fallback_src, ""
            return float(insight["rvol"]), fallback_src, "x"

        if metric == AlertMetric.BIAS:
            if not insight or insight.get("bias_score") is None:
                return None, fallback_src, ""
            return float(insight["bias_score"]), fallback_src, ""

        if metric == AlertMetric.VWAP_CROSS:
            ltp = quote.ltp if quote is not None else None
            vwap = None
            if quote is not None and quote.vwap is not None:
                vwap = float(quote.vwap)
            elif insight and insight.get("vwap") is not None:
                vwap = float(insight["vwap"])
            if ltp is None or vwap is None or vwap <= 0:
                return None, fallback_src, ""
            diff = float(ltp) - vwap
            return diff, fallback_src, f" (LTP {ltp:.2f}, VWAP {vwap:.2f})"

        if metric == AlertMetric.SPREAD:
            if spread is None:
                return None, fallback_src, ""
            val = float(spread.spread_pct)
            if rule.threshold >= 0 and rule.operator in (
                AlertOperator.GT,
                AlertOperator.CROSS_ABOVE,
            ):
                val = abs(val)
            warn = " [DELAYED]" if spread.delayed_comparison else ""
            return val, fallback_src, f"%{warn}"

        return None, fallback_src, ""

    @staticmethod
    def _infer_severity(rule: AlertRule, value: float) -> str:
        if rule.metric in (AlertMetric.SIGNAL, AlertMetric.VWAP_CROSS):
            return "WARNING"
        if rule.metric == AlertMetric.BIAS and abs(value) >= 60:
            return "WARNING"
        if rule.metric == AlertMetric.RVOL and value >= 3.0:
            return "CRITICAL"
        if rule.metric == AlertMetric.PCT_CHG and abs(value) >= 3.0:
            return "WARNING"
        return "INFO"
