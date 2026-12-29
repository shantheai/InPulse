"""Unit tests for the Asia/Kolkata NSE/BSE market session state machine (CAS 2.0)."""

from __future__ import annotations

from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from backend.ingestion.market_clock import get_market_clock
from backend.schemas import MarketState

IST = ZoneInfo("Asia/Kolkata")


def _ist(y: int, m: int, d: int, hh: int, mm: int, ss: int = 0) -> datetime:
    return datetime(y, m, d, hh, mm, ss, tzinfo=IST)


@pytest.mark.parametrize(
    ("dt_ist", "expected_state", "expected_sub", "expected_open"),
    [
        # Regular Tuesday 2026-12-29 (CAS 2.0 regime)
        (_ist(2026, 12, 29, 8, 30, 0), MarketState.CLOSED, "PRE_MARKET", False),
        (_ist(2026, 12, 29, 8, 45, 0), MarketState.CLOSED, "BLOCK_DEAL_AM", False),
        (_ist(2026, 12, 29, 8, 59, 59), MarketState.CLOSED, "BLOCK_DEAL_AM", False),
        # Sep 2026 revised Pre-Open sub-phases
        (_ist(2026, 12, 29, 9, 0, 0), MarketState.PRE_OPEN, "ORDER_ENTRY_ALL", False),
        (_ist(2026, 12, 29, 9, 4, 59), MarketState.PRE_OPEN, "ORDER_ENTRY_ALL", False),
        (_ist(2026, 12, 29, 9, 5, 0), MarketState.PRE_OPEN, "ORDER_ENTRY_LIMIT_ONLY", False),
        (_ist(2026, 12, 29, 9, 8, 0), MarketState.PRE_OPEN, "RANDOM_CLOSE", False),
        (_ist(2026, 12, 29, 9, 10, 0), MarketState.PRE_OPEN, "ORDER_MATCHING", False),
        (_ist(2026, 12, 29, 9, 12, 0), MarketState.PRE_OPEN, "BUFFER", False),
        (_ist(2026, 12, 29, 9, 14, 59), MarketState.PRE_OPEN, "BUFFER", False),
        # Continuous Trading Session (CTS)
        (_ist(2026, 12, 29, 9, 15, 0), MarketState.OPEN, "CONTINUOUS", True),
        (_ist(2026, 12, 29, 12, 0, 0), MarketState.OPEN, "CONTINUOUS", True),
        (_ist(2026, 12, 29, 15, 29, 59), MarketState.OPEN, "CONTINUOUS", True),
        # CAS 2.0 Closing sub-phases
        (_ist(2026, 12, 29, 15, 30, 0), MarketState.CLOSING, "CAS_AUCTION", False),
        (_ist(2026, 12, 29, 15, 39, 59), MarketState.CLOSING, "CAS_AUCTION", False),
        (_ist(2026, 12, 29, 15, 40, 0), MarketState.CLOSING, "DERIVATIVES_TAIL", False),
        (_ist(2026, 12, 29, 15, 45, 0), MarketState.CLOSING, "TRANSITION", False),
        (_ist(2026, 12, 29, 15, 50, 0), MarketState.CLOSING, "POST_CLOSE", False),
        (_ist(2026, 12, 29, 15, 59, 59), MarketState.CLOSING, "POST_CLOSE", False),
        # Post-market
        (_ist(2026, 12, 29, 16, 0, 0), MarketState.CLOSED, "POST_MARKET", False),
        (_ist(2026, 12, 29, 23, 30, 0), MarketState.CLOSED, "POST_MARKET", False),
    ],
)
def test_regular_day_boundaries_cas_2_0(
    dt_ist: datetime,
    expected_state: MarketState,
    expected_sub: str,
    expected_open: bool,
) -> None:
    info = get_market_clock(dt_ist)
    assert info.market_state == expected_state
    assert info.market_sub_phase == expected_sub
    assert info.is_continuous_open is expected_open
    assert info.session_regime == "CAS_2_0"


def test_session_elapsed_minutes_and_utc_conversion() -> None:
    # 06:30 UTC == 12:00 IST (165 minutes after 09:15 IST)
    dt_utc = datetime(2026, 12, 29, 6, 30, 0, tzinfo=timezone.utc)
    info = get_market_clock(dt_utc)
    assert info.market_state == MarketState.OPEN
    assert info.session_elapsed_minutes == 165
    assert info.countdown_sec == (3 * 3600 + 30 * 60)
    assert "3h 30m" in info.countdown_label
    assert info.next_open_at_ist is None

    # Clamped at 375 after close
    after = get_market_clock(_ist(2026, 12, 29, 16, 5, 0))
    assert after.session_elapsed_minutes == 375
    assert after.next_open_at_ist is not None
    assert after.next_open_at_ist.startswith("2026-12-30T09:15:00")


def test_weekend_and_holidays_2025_2026_2027() -> None:
    # Sunday 2026-12-27
    sun = get_market_clock(_ist(2026, 12, 27, 11, 0, 0))
    assert sun.market_state == MarketState.WEEKEND
    assert sun.is_continuous_open is False
    assert sun.next_open_at_ist is not None
    assert sun.next_open_at_ist.startswith("2026-12-28T09:15:00")

    # Christmas 2026 (Fri 2026-12-25) -> skips Sat/Sun to Mon 2026-12-28
    xmas = get_market_clock(_ist(2026, 12, 25, 10, 0, 0))
    assert xmas.market_state == MarketState.HOLIDAY
    assert xmas.holiday_name == "Christmas"
    assert xmas.next_open_at_ist is not None
    assert xmas.next_open_at_ist.startswith("2026-12-28T09:15:00")

    # Republic Day 2027 (Tue 2027-01-26)
    rep = get_market_clock(_ist(2027, 1, 26, 10, 0, 0))
    assert rep.market_state == MarketState.HOLIDAY
    assert rep.holiday_name == "Republic Day"


def test_muhurat_special_session_sunday_2026_11_08() -> None:
    # Before Muhurat pre-open on Sunday 2026-11-08 (17:45–18:00 pre-open, 18:00–19:00 open)
    before = get_market_clock(_ist(2026, 11, 8, 15, 0, 0))
    assert before.session_regime == "MUHURAT"
    assert before.market_state == MarketState.WEEKEND
    assert before.next_open_at_ist is not None
    assert before.next_open_at_ist.startswith("2026-11-08T18:00:00")

    pre = get_market_clock(_ist(2026, 11, 8, 17, 50, 0))
    assert pre.market_state == MarketState.PRE_OPEN
    assert pre.market_sub_phase == "MUHURAT_PRE_OPEN"

    live = get_market_clock(_ist(2026, 11, 8, 18, 30, 0))
    assert live.market_state == MarketState.OPEN
    assert live.market_sub_phase == "MUHURAT_CONTINUOUS"
    assert live.is_continuous_open is True
    assert live.session_elapsed_minutes == 30

    closing = get_market_clock(_ist(2026, 11, 8, 19, 5, 0))
    assert closing.market_state == MarketState.CLOSING
    assert closing.market_sub_phase == "MUHURAT_POST_CLOSE"


def test_historical_regime_profiles() -> None:
    assert get_market_clock(_ist(2026, 7, 1, 10, 0, 0)).session_regime == "PRE_CAS"
    assert get_market_clock(_ist(2026, 10, 15, 10, 0, 0)).session_regime == "CAS_1_0"
    assert get_market_clock(_ist(2026, 10, 15, 15, 20, 0)).market_sub_phase == "CAS_1_0_WINDOW"
    assert get_market_clock(_ist(2026, 12, 7, 10, 0, 0)).session_regime == "CAS_2_0"
