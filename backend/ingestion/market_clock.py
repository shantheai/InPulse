"""Strict Asia/Kolkata (IST) NSE/BSE market session state machine with CAS 2.0 & Muhurat support."""

from __future__ import annotations

from datetime import date, datetime, time, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

from backend.config import IST_TZ_NAME, SESSION_TIMINGS, SPECIAL_SESSIONS, TRADING_HOLIDAYS
from backend.schemas import MarketClockInfo, MarketState

IST = ZoneInfo(IST_TZ_NAME)


def _parse_hms(hms: str) -> time:
    parts = [int(p) for p in hms.split(":")]
    return time(parts[0], parts[1], parts[2] if len(parts) > 2 else 0)


def _to_ist(now: Optional[datetime]) -> datetime:
    if now is None:
        return datetime.now(IST)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc).astimezone(IST)
    return now.astimezone(IST)


def format_countdown(seconds: int) -> str:
    """Format a non-negative duration in seconds as a concise human-readable label."""
    sec = max(0, int(seconds))
    days, rem = divmod(sec, 86400)
    hours, rem = divmod(rem, 3600)
    mins, secs = divmod(rem, 60)
    if days > 0:
        return f"{days}d {hours}h {mins:02d}m"
    if hours > 0:
        return f"{hours}h {mins:02d}m {secs:02d}s"
    if mins > 0:
        return f"{mins}m {secs:02d}s"
    return f"{secs}s"


def is_trading_day(d: date) -> bool:
    """Return True if date `d` is a regular NSE/BSE weekday trading day (or has a special session)."""
    iso = d.isoformat()
    if iso in SPECIAL_SESSIONS:
        return True
    if d.weekday() >= 5:
        return False
    return iso not in TRADING_HOLIDAYS


def previous_trading_day(d: date) -> date:
    """Return the most recent trading day strictly before `d`."""
    cur = d - timedelta(days=1)
    for _ in range(30):
        if is_trading_day(cur):
            return cur
        cur -= timedelta(days=1)
    return d - timedelta(days=1)


def get_session_regime_profile(d: date) -> str:
    """Return the market session regime profile for date `d`."""
    iso = d.isoformat()
    if iso in SPECIAL_SESSIONS:
        return str(SPECIAL_SESSIONS[iso].get("type", "MUHURAT"))
    if iso < str(SESSION_TIMINGS["cas_1_0_start_date"]):
        return "PRE_CAS"
    if iso <= str(SESSION_TIMINGS["cas_1_0_end_date"]):
        return "CAS_1_0"
    return "CAS_2_0"


def _find_next_open_ist(dt_ist: datetime) -> datetime:
    """Find the next continuous-session open datetime (IST) strictly after `dt_ist`."""
    d = dt_ist.date()
    cur_t = dt_ist.timetz().replace(tzinfo=None)

    # Check if today still has an upcoming open (normal or special session)
    iso = d.isoformat()
    if iso in SPECIAL_SESSIONS:
        sp_open = _parse_hms(SPECIAL_SESSIONS[iso]["open_start"])
        if cur_t < sp_open:
            return datetime.combine(d, sp_open, tzinfo=IST)
    elif d.weekday() < 5 and iso not in TRADING_HOLIDAYS:
        reg_open = _parse_hms(SESSION_TIMINGS["open_start"])
        if cur_t < reg_open:
            return datetime.combine(d, reg_open, tzinfo=IST)

    # Walk forward to next weekday non-holiday or special session
    for offset in range(1, 31):
        cand = d + timedelta(days=offset)
        cand_iso = cand.isoformat()
        if cand_iso in SPECIAL_SESSIONS:
            sp_open = _parse_hms(SPECIAL_SESSIONS[cand_iso]["open_start"])
            return datetime.combine(cand, sp_open, tzinfo=IST)
        if cand.weekday() < 5 and cand_iso not in TRADING_HOLIDAYS:
            reg_open = _parse_hms(SESSION_TIMINGS["open_start"])
            return datetime.combine(cand, reg_open, tzinfo=IST)

    return datetime.combine(d + timedelta(days=1), _parse_hms(SESSION_TIMINGS["open_start"]), tzinfo=IST)


def _match_sub_phase(t: time, phases: list[tuple[str, str, str]], default: str) -> str:
    for start_s, end_s, label in phases:
        if _parse_hms(start_s) <= t < _parse_hms(end_s):
            return label
    return default


def get_market_clock(now: Optional[datetime] = None) -> MarketClockInfo:
    """Evaluate the canonical NSE/BSE session state machine strictly in Asia/Kolkata."""
    dt_ist = _to_ist(now)
    dt_utc = dt_ist.astimezone(timezone.utc)
    d = dt_ist.date()
    iso = d.isoformat()
    cur_t = dt_ist.timetz().replace(tzinfo=None)

    regime = get_session_regime_profile(d)
    holiday_name = TRADING_HOLIDAYS.get(iso)
    special = SPECIAL_SESSIONS.get(iso)
    special_label = special.get("label") if special else None

    total_trading_minutes = int(SESSION_TIMINGS["trading_minutes"])
    session_elapsed = 0

    if special is not None:
        sp_pre = _parse_hms(special["pre_open_start"])
        sp_open = _parse_hms(special["open_start"])
        sp_end = _parse_hms(special["open_end"])
        sp_close_end = _parse_hms(special["close_end"])

        if cur_t < sp_pre:
            if holiday_name:
                state = MarketState.HOLIDAY
                sub_phase = "MUHURAT_LATER"
            elif d.weekday() >= 5:
                state = MarketState.WEEKEND
                sub_phase = "MUHURAT_LATER"
            else:
                state = MarketState.CLOSED
                sub_phase = "MUHURAT_LATER"
            target = datetime.combine(d, sp_open, tzinfo=IST)
            countdown_sec = max(0, int((target - dt_ist).total_seconds()))
            next_open = target
            countdown_label = f"Muhurat opens in {format_countdown(countdown_sec)}"
        elif sp_pre <= cur_t < sp_open:
            state = MarketState.PRE_OPEN
            sub_phase = "MUHURAT_PRE_OPEN"
            target = datetime.combine(d, sp_open, tzinfo=IST)
            countdown_sec = max(0, int((target - dt_ist).total_seconds()))
            next_open = target
            countdown_label = f"Muhurat opens in {format_countdown(countdown_sec)}"
        elif sp_open <= cur_t < sp_end:
            state = MarketState.OPEN
            sub_phase = "MUHURAT_CONTINUOUS"
            target = datetime.combine(d, sp_end, tzinfo=IST)
            countdown_sec = max(0, int((target - dt_ist).total_seconds()))
            next_open = None
            open_dt = datetime.combine(d, sp_open, tzinfo=IST)
            muhurat_mins = max(1, int((target - open_dt).total_seconds() // 60))
            session_elapsed = max(0, min(muhurat_mins, int((dt_ist - open_dt).total_seconds() // 60)))
            countdown_label = f"Muhurat closes in {format_countdown(countdown_sec)}"
        elif sp_end <= cur_t < sp_close_end:
            state = MarketState.CLOSING
            sub_phase = "MUHURAT_POST_CLOSE"
            next_open = _find_next_open_ist(dt_ist)
            target = datetime.combine(d, sp_close_end, tzinfo=IST)
            countdown_sec = max(0, int((target - dt_ist).total_seconds()))
            countdown_label = f"Post-close ends in {format_countdown(countdown_sec)}"
            open_dt = datetime.combine(d, sp_open, tzinfo=IST)
            session_elapsed = max(0, int((datetime.combine(d, sp_end, tzinfo=IST) - open_dt).total_seconds() // 60))
        else:
            if holiday_name:
                state = MarketState.HOLIDAY
            elif d.weekday() >= 5:
                state = MarketState.WEEKEND
            else:
                state = MarketState.CLOSED
            sub_phase = "MUHURAT_ENDED"
            next_open = _find_next_open_ist(dt_ist)
            countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
            countdown_label = f"Opens in {format_countdown(countdown_sec)}"

    elif d.weekday() >= 5:
        state = MarketState.WEEKEND
        sub_phase = "WEEKEND"
        next_open = _find_next_open_ist(dt_ist)
        countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
        countdown_label = f"Opens in {format_countdown(countdown_sec)}"

    elif holiday_name is not None:
        state = MarketState.HOLIDAY
        sub_phase = "HOLIDAY"
        next_open = _find_next_open_ist(dt_ist)
        countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
        countdown_label = f"Holiday ({holiday_name}) · Opens in {format_countdown(countdown_sec)}"

    else:
        block_start = _parse_hms(SESSION_TIMINGS["block_deal_am_start"])
        pre_start = _parse_hms(SESSION_TIMINGS["pre_open_start"])
        open_start = _parse_hms(SESSION_TIMINGS["open_start"])
        open_end = _parse_hms(SESSION_TIMINGS["open_end"])
        closing_end = _parse_hms(SESSION_TIMINGS["closing_end"])

        if cur_t < pre_start:
            state = MarketState.CLOSED
            sub_phase = "BLOCK_DEAL_AM" if cur_t >= block_start else "PRE_MARKET"
            next_open = datetime.combine(d, open_start, tzinfo=IST)
            countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
            countdown_label = f"Opens in {format_countdown(countdown_sec)}"

        elif pre_start <= cur_t < open_start:
            state = MarketState.PRE_OPEN
            sub_phase = _match_sub_phase(
                cur_t, SESSION_TIMINGS["pre_open_sub_phases"], "BUFFER"
            )
            next_open = datetime.combine(d, open_start, tzinfo=IST)
            countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
            countdown_label = f"Opens in {format_countdown(countdown_sec)}"

        elif open_start <= cur_t < open_end:
            state = MarketState.OPEN
            cas_1_0_fno_end = _parse_hms(SESSION_TIMINGS["cas_1_0_fno_cts_end"])
            if regime == "CAS_1_0" and cur_t >= cas_1_0_fno_end:
                sub_phase = "CAS_1_0_WINDOW"
            else:
                sub_phase = "CONTINUOUS"
            close_dt = datetime.combine(d, open_end, tzinfo=IST)
            open_dt = datetime.combine(d, open_start, tzinfo=IST)
            countdown_sec = max(0, int((close_dt - dt_ist).total_seconds()))
            session_elapsed = max(
                0, min(total_trading_minutes, int((dt_ist - open_dt).total_seconds() // 60))
            )
            next_open = None
            countdown_label = f"Closes in {format_countdown(countdown_sec)}"

        elif open_end <= cur_t < closing_end:
            state = MarketState.CLOSING
            sub_phase = _match_sub_phase(
                cur_t, SESSION_TIMINGS["closing_sub_phases"], "POST_CLOSE"
            )
            phase_end_dt = datetime.combine(d, closing_end, tzinfo=IST)
            countdown_sec = max(0, int((phase_end_dt - dt_ist).total_seconds()))
            session_elapsed = total_trading_minutes
            next_open = _find_next_open_ist(dt_ist)
            countdown_label = f"Session ends in {format_countdown(countdown_sec)}"

        else:
            state = MarketState.CLOSED
            sub_phase = "POST_MARKET"
            session_elapsed = total_trading_minutes
            next_open = _find_next_open_ist(dt_ist)
            countdown_sec = max(0, int((next_open - dt_ist).total_seconds()))
            countdown_label = f"Opens in {format_countdown(countdown_sec)}"

    return MarketClockInfo(
        market_state=state,
        market_sub_phase=sub_phase,
        session_regime=regime,
        is_continuous_open=(state == MarketState.OPEN),
        ist_now=dt_ist.isoformat(),
        utc_now=dt_utc.isoformat().replace("+00:00", "Z"),
        next_open_at_ist=next_open.isoformat() if next_open is not None else None,
        countdown_label=countdown_label,
        countdown_sec=countdown_sec,
        session_elapsed_minutes=session_elapsed,
        holiday_name=holiday_name,
        special_session_label=special_label,
    )
