"""Pure-Python technical indicators engine for IN-PULSE.

Implements all 13 intraday technical indicators specified in Survey Explorer 2 §2.5
using Python standard library modules only (zero pandas/numpy dependencies):
  1. VWAP + ±1σ / ±2σ bands (session-reset at 09:15 IST daily)
  2. EMA (9, 21, 50, 200)
  3. SMA (20)
  4. RSI (14, Wilder smoothing)
  5. MACD (12, 26, 9) + crossover detection
  6. Bollinger Bands (20, 2, ddof=0) + %B + Bandwidth + Squeeze (pct20 / Keltner fallback)
  7. ATR (14, Wilder smoothing) + ATR%
  8. Supertrend (10, 3.0) with PineScript-exact band & flip logic
  9. ADX (14) + DI+ / DI-
 10. Floor Pivots & CPR (from prev_day_ohlc)
 11. Opening Range Breakout (ORB 15m & 30m)
 12. Relative Volume (RVOL, time-of-day slot or trailing SMA20 excl. current) + spike state
 13. Fractal Swing S/R (k=2, strictly no lookahead, clustered zones)

All series are aligned 1:1 with input bars, use ``None`` during warmup, and never emit
``NaN`` or ``Infinity``.
"""

from __future__ import annotations

import math
from datetime import datetime, time, timezone
from typing import Any, Mapping, Sequence
from zoneinfo import ZoneInfo

from backend.config import IST_TZ_NAME

EPS: float = 1e-12
IST: ZoneInfo = ZoneInfo(IST_TZ_NAME)
MARKET_OPEN_TIME: time = time(9, 15, 0)


# ---------------------------------------------------------------------------
# Helpers & Normalization
# ---------------------------------------------------------------------------
def _clean(value: float | None, digits: int = 6) -> float | None:
    """Return a JSON-safe rounded float, or None for non-finite / missing inputs."""
    if value is None:
        return None
    if not math.isfinite(value):
        return None
    return round(float(value), digits)


def _normalize_bars(bars: Sequence[Any]) -> list[dict[str, float | int]]:
    """Normalize dict or CandleBar objects into clean chronological bar dicts."""
    normalized: list[dict[str, float | int]] = []
    for bar in bars:
        if isinstance(bar, Mapping):
            t = bar["time"]
            o = bar["open"]
            h = bar["high"]
            l = bar["low"]
            c = bar["close"]
            v = bar.get("volume", 0.0)
        else:
            t = bar.time
            o = bar.open
            h = bar.high
            l = bar.low
            c = bar.close
            v = getattr(bar, "volume", 0.0)

        o_f = float(o)
        h_f = float(h)
        l_f = float(l)
        c_f = float(c)
        v_f = float(v) if v is not None else 0.0
        if not (
            math.isfinite(o_f)
            and math.isfinite(h_f)
            and math.isfinite(l_f)
            and math.isfinite(c_f)
        ):
            continue
        if not math.isfinite(v_f) or v_f < 0.0:
            v_f = 0.0

        normalized.append(
            {
                "time": int(t),
                "open": o_f,
                "high": h_f,
                "low": l_f,
                "close": c_f,
                "volume": v_f,
            }
        )
    return normalized


def _epoch_to_ist(epoch_sec: int) -> datetime:
    """Convert UTC epoch seconds to timezone-aware Asia/Kolkata datetime."""
    return datetime.fromtimestamp(int(epoch_sec), tz=timezone.utc).astimezone(IST)


def _ist_slot(dt_ist: datetime) -> str:
    """Return HH:MM IST slot key for time-of-day RVOL baseline matching."""
    return f"{dt_ist.hour:02d}:{dt_ist.minute:02d}"


def _percentile(values: Sequence[float], pct: float) -> float:
    """Compute linear-interpolation percentile (matching numpy.percentile default)."""
    if not values:
        return 0.0
    s = sorted(values)
    n = len(s)
    if n == 1:
        return s[0]
    rank = (pct / 100.0) * (n - 1)
    lo = int(math.floor(rank))
    hi = int(math.ceil(rank))
    if lo == hi:
        return s[lo]
    frac = rank - lo
    return s[lo] + frac * (s[hi] - s[lo])


# ---------------------------------------------------------------------------
# 1. VWAP + ±1σ / ±2σ Bands (09:15 IST session reset)
# ---------------------------------------------------------------------------
def compute_vwap(bars: Sequence[dict[str, float | int]]) -> dict[str, list[float | None]]:
    """Compute session-anchored VWAP and ±1σ / ±2σ bands resetting at 09:15 IST daily."""
    n = len(bars)
    vwap: list[float | None] = [None] * n
    u1: list[float | None] = [None] * n
    l1: list[float | None] = [None] * n
    u2: list[float | None] = [None] * n
    l2: list[float | None] = [None] * n

    prev_session_key: tuple[Any, bool] | None = None
    cum_vol = 0.0
    cum_tp_vol = 0.0
    cum_tp2_vol = 0.0

    for i, b in enumerate(bars):
        dt_ist = _epoch_to_ist(int(b["time"]))
        session_key = (dt_ist.date(), dt_ist.time() >= MARKET_OPEN_TIME)
        if session_key != prev_session_key:
            cum_vol = 0.0
            cum_tp_vol = 0.0
            cum_tp2_vol = 0.0
            prev_session_key = session_key

        tp = (float(b["high"]) + float(b["low"]) + float(b["close"])) / 3.0
        vol = max(0.0, float(b["volume"]))
        cum_vol += vol
        cum_tp_vol += tp * vol
        cum_tp2_vol += (tp * tp) * vol

        if cum_vol <= EPS:
            continue

        v_val = cum_tp_vol / cum_vol
        variance = max(0.0, (cum_tp2_vol / cum_vol) - (v_val * v_val))
        sigma = math.sqrt(variance)

        vwap[i] = _clean(v_val)
        u1[i] = _clean(v_val + sigma)
        l1[i] = _clean(v_val - sigma)
        u2[i] = _clean(v_val + 2.0 * sigma)
        l2[i] = _clean(v_val - 2.0 * sigma)

    return {
        "vwap": vwap,
        "vwap_upper_1": u1,
        "vwap_lower_1": l1,
        "vwap_upper_2": u2,
        "vwap_lower_2": l2,
    }


# ---------------------------------------------------------------------------
# 2. EMA & 3. SMA
# ---------------------------------------------------------------------------
def compute_ema(values: Sequence[float | None], period: int) -> list[float | None]:
    """Compute EMA with alpha = 2/(N+1) and SMA seed of first N non-None values."""
    n = len(values)
    out: list[float | None] = [None] * n
    if period <= 0 or n < period:
        return out

    alpha = 2.0 / (period + 1.0)
    seed_buf: list[float] = []
    ema: float | None = None

    for i, raw in enumerate(values):
        if raw is None or not math.isfinite(raw):
            if ema is None:
                seed_buf.clear()
            continue
        val = float(raw)
        if ema is None:
            seed_buf.append(val)
            if len(seed_buf) == period:
                ema = sum(seed_buf) / period
                out[i] = _clean(ema)
        else:
            ema = alpha * val + (1.0 - alpha) * ema
            out[i] = _clean(ema)
    return out


def compute_sma(values: Sequence[float | None], period: int) -> list[float | None]:
    """Compute simple moving average over ``period`` bars."""
    n = len(values)
    out: list[float | None] = [None] * n
    if period <= 0 or n < period:
        return out

    window_sum = 0.0
    valid_count = 0
    for i in range(n):
        v = values[i]
        if v is not None and math.isfinite(v):
            window_sum += float(v)
            valid_count += 1
        if i >= period:
            old = values[i - period]
            if old is not None and math.isfinite(old):
                window_sum -= float(old)
                valid_count -= 1
        if i >= period - 1 and valid_count == period:
            out[i] = _clean(window_sum / period)
    return out


# ---------------------------------------------------------------------------
# 4. RSI (14, Wilder smoothing)
# ---------------------------------------------------------------------------
def compute_rsi(closes: Sequence[float], period: int = 14) -> list[float | None]:
    """Compute Wilder-smoothed RSI. Warmup is period+1 bars (15 for RSI 14)."""
    n = len(closes)
    out: list[float | None] = [None] * n
    if period <= 0 or n < period + 1:
        return out

    gains: list[float] = []
    losses: list[float] = []
    for i in range(1, period + 1):
        delta = closes[i] - closes[i - 1]
        gains.append(max(delta, 0.0))
        losses.append(max(-delta, 0.0))

    avg_gain = sum(gains) / period
    avg_loss = sum(losses) / period

    def _rsi_value(ag: float, al: float) -> float:
        if ag <= EPS and al <= EPS:
            return 50.0
        if al <= EPS:
            return 100.0
        if ag <= EPS:
            return 0.0
        rs = ag / al
        return 100.0 - (100.0 / (1.0 + rs))

    out[period] = _clean(_rsi_value(avg_gain, avg_loss))
    for i in range(period + 1, n):
        delta = closes[i] - closes[i - 1]
        gain = max(delta, 0.0)
        loss = max(-delta, 0.0)
        avg_gain = ((period - 1) * avg_gain + gain) / period
        avg_loss = ((period - 1) * avg_loss + loss) / period
        out[i] = _clean(_rsi_value(avg_gain, avg_loss))

    return out


# ---------------------------------------------------------------------------
# 5. MACD (12, 26, 9) + Crossover
# ---------------------------------------------------------------------------
def compute_macd(
    closes: Sequence[float],
    fast: int = 12,
    slow: int = 26,
    signal_period: int = 9,
) -> dict[str, Any]:
    """Compute MACD line, signal line, histogram, and crossover events."""
    n = len(closes)
    ema_fast = compute_ema(closes, fast)
    ema_slow = compute_ema(closes, slow)

    macd_raw: list[float | None] = [None] * n
    for i in range(n):
        f_v = ema_fast[i]
        s_v = ema_slow[i]
        if f_v is not None and s_v is not None:
            macd_raw[i] = f_v - s_v

    signal = compute_ema(macd_raw, signal_period)
    macd = [_clean(v) for v in macd_raw]
    hist: list[float | None] = [None] * n
    crossovers: list[str] = ["NONE"] * n

    for i in range(n):
        m_v = macd_raw[i]
        sg_v = signal[i]
        if m_v is not None and sg_v is not None:
            hist[i] = _clean(m_v - sg_v)
            if i > 0:
                pm = macd_raw[i - 1]
                ps = signal[i - 1]
                if pm is not None and ps is not None:
                    if pm <= ps and m_v > sg_v:
                        crossovers[i] = "BULLISH"
                    elif pm >= ps and m_v < sg_v:
                        crossovers[i] = "BEARISH"

    latest_cross = crossovers[-1] if crossovers else None
    return {
        "macd": macd,
        "macd_signal": signal,
        "macd_hist": hist,
        "crossovers": crossovers,
        "macd_crossover": latest_cross if (n > 0 and hist[-1] is not None) else None,
    }


# ---------------------------------------------------------------------------
# 7. ATR (14, Wilder smoothing) — placed before BB/Supertrend for reuse
# ---------------------------------------------------------------------------
def compute_atr(
    bars: Sequence[dict[str, float | int]],
    period: int = 14,
) -> tuple[list[float | None], list[float | None]]:
    """Compute Wilder-smoothed ATR and ATR%. Warmup is period+1 bars."""
    n = len(bars)
    atr: list[float | None] = [None] * n
    atr_pct: list[float | None] = [None] * n
    if period <= 0 or n < period + 1:
        return atr, atr_pct

    tr_vals: list[float] = [0.0] * n
    tr_vals[0] = float(bars[0]["high"]) - float(bars[0]["low"])
    for i in range(1, n):
        h = float(bars[i]["high"])
        l = float(bars[i]["low"])
        pc = float(bars[i - 1]["close"])
        tr_vals[i] = max(h - l, abs(h - pc), abs(l - pc))

    # Seed from bars 1..period (where prev close exists) => first valid at index `period`
    curr_atr = sum(tr_vals[1 : period + 1]) / period
    atr[period] = _clean(curr_atr)
    c0 = float(bars[period]["close"])
    atr_pct[period] = _clean((curr_atr / c0) * 100.0 if abs(c0) > EPS else 0.0)

    for i in range(period + 1, n):
        curr_atr = ((period - 1) * curr_atr + tr_vals[i]) / period
        atr[i] = _clean(curr_atr)
        ci = float(bars[i]["close"])
        atr_pct[i] = _clean((curr_atr / ci) * 100.0 if abs(ci) > EPS else 0.0)

    return atr, atr_pct


# ---------------------------------------------------------------------------
# 6. Bollinger Bands (20, 2, ddof=0) + %B + Bandwidth + Squeeze
# ---------------------------------------------------------------------------
def compute_bollinger_bands(
    bars: Sequence[dict[str, float | int]],
    period: int = 20,
    num_std: float = 2.0,
    squeeze_lookback: int = 120,
    squeeze_min_bars: int = 40,
    kc_mult: float = 1.5,
) -> dict[str, list[Any]]:
    """Compute Bollinger Bands (ddof=0), %B, bandwidth, and squeeze active/release."""
    n = len(bars)
    closes = [float(b["close"]) for b in bars]
    mid = compute_sma(closes, period)
    upper: list[float | None] = [None] * n
    lower: list[float | None] = [None] * n
    pct_b: list[float | None] = [None] * n
    bandwidth: list[float | None] = [None] * n
    squeeze_active: list[bool] = [False] * n
    squeeze_release: list[bool] = [False] * n

    # Keltner Channel fallback: EMA(20) ± 1.5 * ATR(20)
    kc_mid = compute_ema(closes, period)
    kc_atr, _ = compute_atr(bars, period=period)

    bw_raw: list[float | None] = [None] * n
    for i in range(period - 1, n):
        m = mid[i]
        if m is None:
            continue
        window = closes[i - period + 1 : i + 1]
        var = sum((x - m) * (x - m) for x in window) / period  # ddof=0
        std = math.sqrt(max(0.0, var))
        up = m + num_std * std
        lo = m - num_std * std
        width = up - lo

        upper[i] = _clean(up)
        lower[i] = _clean(lo)
        pct_b[i] = _clean((closes[i] - lo) / width if width > EPS else 0.5)
        bw_val = width / abs(m) if abs(m) > EPS else 0.0
        bw_raw[i] = bw_val
        bandwidth[i] = _clean(bw_val)

        # Collect valid trailing bandwidths up to squeeze_lookback
        start = max(0, i - squeeze_lookback + 1)
        bw_win = [x for x in bw_raw[start : i + 1] if x is not None]
        is_sq = False
        if len(bw_win) >= squeeze_min_bars:
            p20 = _percentile(bw_win, 20.0)
            is_sq = bw_val <= p20 + EPS
        else:
            km = kc_mid[i]
            ka = kc_atr[i]
            if km is not None and ka is not None:
                kc_u = km + kc_mult * ka
                kc_l = km - kc_mult * ka
                is_sq = (up < kc_u) and (lo > kc_l)

        squeeze_active[i] = bool(is_sq)
        if i > 0 and squeeze_active[i - 1] and not squeeze_active[i]:
            squeeze_release[i] = True

    return {
        "bb_upper": upper,
        "bb_mid": mid,
        "bb_lower": lower,
        "bb_pct_b": pct_b,
        "bb_bandwidth": bandwidth,
        "bb_squeeze_active": squeeze_active,
        "bb_squeeze_release": squeeze_release,
    }


# ---------------------------------------------------------------------------
# 8. Supertrend (10, 3.0) — exact PineScript/TradingView convention
# ---------------------------------------------------------------------------
def compute_supertrend(
    bars: Sequence[dict[str, float | int]],
    period: int = 10,
    multiplier: float = 3.0,
) -> dict[str, Any]:
    """Compute Supertrend line, direction (+1 bull / -1 bear), and flip events."""
    n = len(bars)
    st_line: list[float | None] = [None] * n
    st_dir: list[int | None] = [None] * n
    flips: list[str] = ["NONE"] * n

    atr, _ = compute_atr(bars, period=period)
    prev_fub: float | None = None
    prev_flb: float | None = None
    prev_st: float | None = None
    prev_dir: int | None = None

    for i in range(n):
        a = atr[i]
        if a is None:
            continue
        h = float(bars[i]["high"])
        l = float(bars[i]["low"])
        c = float(bars[i]["close"])
        hl2 = (h + l) / 2.0
        ub0 = hl2 + multiplier * a
        lb0 = hl2 - multiplier * a

        if prev_fub is None or prev_flb is None or prev_st is None or prev_dir is None:
            fub = ub0
            flb = lb0
            direction = 1 if c >= hl2 else -1
            st_val = flb if direction == 1 else fub
            flip_ev = "NONE"
        else:
            prev_c = float(bars[i - 1]["close"])
            fub = ub0 if (ub0 < prev_fub or prev_c > prev_fub) else prev_fub
            flb = lb0 if (lb0 > prev_flb or prev_c < prev_flb) else prev_flb

            if math.isclose(prev_st, prev_fub, rel_tol=0.0, abs_tol=1e-9):
                direction = 1 if c > fub else -1
            else:
                direction = -1 if c < flb else 1

            st_val = flb if direction == 1 else fub
            if direction != prev_dir:
                flip_ev = "FLIP_BULLISH" if direction == 1 else "FLIP_BEARISH"
            else:
                flip_ev = "NONE"

        st_line[i] = _clean(st_val)
        st_dir[i] = direction
        flips[i] = flip_ev

        prev_fub = fub
        prev_flb = flb
        prev_st = st_val
        prev_dir = direction

    latest_flip = flips[-1] if (n > 0 and st_dir[-1] is not None) else None
    return {
        "supertrend": st_line,
        "supertrend_dir": st_dir,
        "supertrend_flips": flips,
        "supertrend_flip": latest_flip,
    }


# ---------------------------------------------------------------------------
# 9. ADX (14) + DI+ / DI-
# ---------------------------------------------------------------------------
def compute_adx(
    bars: Sequence[dict[str, float | int]],
    period: int = 14,
) -> dict[str, list[float | None]]:
    """Compute Wilder-smoothed ADX, +DI, and -DI. ADX warms up at 2*period bars."""
    n = len(bars)
    adx_out: list[float | None] = [None] * n
    di_p_out: list[float | None] = [None] * n
    di_m_out: list[float | None] = [None] * n

    if period <= 0 or n < period + 1:
        return {"adx14": adx_out, "di_plus": di_p_out, "di_minus": di_m_out}

    tr_vals: list[float] = [0.0] * n
    pdm_vals: list[float] = [0.0] * n
    mdm_vals: list[float] = [0.0] * n

    for i in range(1, n):
        h = float(bars[i]["high"])
        l = float(bars[i]["low"])
        ph = float(bars[i - 1]["high"])
        pl = float(bars[i - 1]["low"])
        pc = float(bars[i - 1]["close"])

        up_move = h - ph
        down_move = pl - l
        pdm_vals[i] = up_move if (up_move > down_move and up_move > 0.0) else 0.0
        mdm_vals[i] = down_move if (down_move > up_move and down_move > 0.0) else 0.0
        tr_vals[i] = max(h - l, abs(h - pc), abs(l - pc))

    sm_tr = sum(tr_vals[1 : period + 1]) / period
    sm_pdm = sum(pdm_vals[1 : period + 1]) / period
    sm_mdm = sum(mdm_vals[1 : period + 1]) / period

    dx_vals: list[float] = []
    curr_adx: float | None = None

    for i in range(period, n):
        if i > period:
            sm_tr = ((period - 1) * sm_tr + tr_vals[i]) / period
            sm_pdm = ((period - 1) * sm_pdm + pdm_vals[i]) / period
            sm_mdm = ((period - 1) * sm_mdm + mdm_vals[i]) / period

        di_p = (100.0 * sm_pdm / sm_tr) if sm_tr > EPS else 0.0
        di_m = (100.0 * sm_mdm / sm_tr) if sm_tr > EPS else 0.0
        di_p_out[i] = _clean(di_p)
        di_m_out[i] = _clean(di_m)

        di_sum = di_p + di_m
        dx = (100.0 * abs(di_p - di_m) / di_sum) if di_sum > EPS else 0.0
        dx_vals.append(dx)

        if len(dx_vals) == period:
            curr_adx = sum(dx_vals) / period
            adx_out[i] = _clean(curr_adx)
        elif len(dx_vals) > period and curr_adx is not None:
            curr_adx = ((period - 1) * curr_adx + dx) / period
            adx_out[i] = _clean(curr_adx)

    return {"adx14": adx_out, "di_plus": di_p_out, "di_minus": di_m_out}


# ---------------------------------------------------------------------------
# 10. Floor Pivots & CPR
# ---------------------------------------------------------------------------
def compute_cpr(
    prev_day_ohlc: Mapping[str, Any] | None,
    narrow_threshold_pct: float = 0.25,
    wide_threshold_pct: float = 0.50,
) -> dict[str, Any] | None:
    """Compute standard Floor Pivots and Central Pivot Range (CPR) from prior day OHLC."""
    if not prev_day_ohlc:
        return None
    h_raw = prev_day_ohlc.get("high", prev_day_ohlc.get("h"))
    l_raw = prev_day_ohlc.get("low", prev_day_ohlc.get("l"))
    c_raw = prev_day_ohlc.get("close", prev_day_ohlc.get("c"))
    if h_raw is None or l_raw is None or c_raw is None:
        return None

    h = float(h_raw)
    l = float(l_raw)
    c = float(c_raw)
    if not (math.isfinite(h) and math.isfinite(l) and math.isfinite(c)):
        return None
    if h < l:
        h, l = l, h

    pivot = (h + l + c) / 3.0
    if abs(pivot) <= EPS:
        return None

    bc = (h + l) / 2.0
    tc = 2.0 * pivot - bc
    cpr_top = max(tc, bc)
    cpr_bottom = min(tc, bc)
    r1 = 2.0 * pivot - l
    s1 = 2.0 * pivot - h
    r2 = pivot + (h - l)
    s2 = pivot - (h - l)
    r3 = h + 2.0 * (pivot - l)
    s3 = l - 2.0 * (h - pivot)
    width_pct = (abs(tc - bc) / abs(pivot)) * 100.0

    if width_pct < narrow_threshold_pct:
        classification = "NARROW"
    elif width_pct <= wide_threshold_pct:
        classification = "AVERAGE"
    else:
        classification = "WIDE"

    return {
        "pivot": _clean(pivot, 4),
        "bc": _clean(bc, 4),
        "tc": _clean(tc, 4),
        "cpr_top": _clean(cpr_top, 4),
        "cpr_bottom": _clean(cpr_bottom, 4),
        "r1": _clean(r1, 4),
        "r2": _clean(r2, 4),
        "r3": _clean(r3, 4),
        "s1": _clean(s1, 4),
        "s2": _clean(s2, 4),
        "s3": _clean(s3, 4),
        "cpr_width_pct": _clean(width_pct, 4),
        "classification": classification,
        "pdh": _clean(h, 4),
        "pdl": _clean(l, 4),
        "pdc": _clean(c, 4),
    }


# ---------------------------------------------------------------------------
# 11. Opening Range Breakout (ORB 15m & 30m)
# ---------------------------------------------------------------------------
def _infer_bar_seconds(session_bars: Sequence[dict[str, float | int]]) -> int:
    """Infer bar interval in seconds from median positive spacing (default 300s)."""
    diffs = [
        int(session_bars[i]["time"]) - int(session_bars[i - 1]["time"])
        for i in range(1, len(session_bars))
        if int(session_bars[i]["time"]) > int(session_bars[i - 1]["time"])
    ]
    if not diffs:
        return 300
    diffs.sort()
    return diffs[len(diffs) // 2]


def compute_orb(
    bars: Sequence[dict[str, float | int]],
    window_minutes: int = 15,
) -> dict[str, Any]:
    """Compute ORB levels and breakout status for the latest IST session."""
    if not bars:
        return {
            "window_minutes": window_minutes,
            "high": None,
            "low": None,
            "mid": None,
            "range_pct": None,
            "status": "FORMING",
        }

    latest_date = _epoch_to_ist(int(bars[-1]["time"])).date()
    session_bars: list[tuple[datetime, dict[str, float | int]]] = []
    for b in bars:
        dt_ist = _epoch_to_ist(int(b["time"]))
        if dt_ist.date() == latest_date and dt_ist.time() >= MARKET_OPEN_TIME:
            session_bars.append((dt_ist, b))

    if not session_bars:
        return {
            "window_minutes": window_minutes,
            "high": None,
            "low": None,
            "mid": None,
            "range_pct": None,
            "status": "FORMING",
        }

    open_dt = datetime(
        latest_date.year, latest_date.month, latest_date.day, 9, 15, 0, tzinfo=IST
    )
    open_epoch = int(open_dt.timestamp())
    end_epoch = open_epoch + window_minutes * 60
    bar_sec = _infer_bar_seconds([b for _, b in session_bars])

    range_bars = [b for _, b in session_bars if open_epoch <= int(b["time"]) < end_epoch]
    if not range_bars:
        return {
            "window_minutes": window_minutes,
            "high": None,
            "low": None,
            "mid": None,
            "range_pct": None,
            "status": "FORMING",
        }

    orb_high = max(float(b["high"]) for b in range_bars)
    orb_low = min(float(b["low"]) for b in range_bars)
    orb_mid = (orb_high + orb_low) / 2.0
    orb_range_pct = ((orb_high - orb_low) / orb_mid) * 100.0 if abs(orb_mid) > EPS else 0.0

    last_bar = session_bars[-1][1]
    last_bar_time = int(last_bar["time"])
    last_close = float(last_bar["close"])

    has_post_range_bar = last_bar_time >= end_epoch
    full_range_covered = (len(range_bars) * bar_sec) >= (window_minutes * 60)

    if not has_post_range_bar and not full_range_covered:
        status = "FORMING"
    elif last_close > orb_high:
        status = "BREAKOUT_LONG"
    elif last_close < orb_low:
        status = "BREAKOUT_SHORT"
    else:
        status = "INSIDE"

    return {
        "window_minutes": window_minutes,
        "high": _clean(orb_high, 4),
        "low": _clean(orb_low, 4),
        "mid": _clean(orb_mid, 4),
        "range_pct": _clean(orb_range_pct, 4),
        "status": status,
    }


# ---------------------------------------------------------------------------
# 12. Relative Volume (RVOL) & Spike Detection
# ---------------------------------------------------------------------------
def compute_rvol(
    bars: Sequence[dict[str, float | int]],
    intraday_slot_baseline: Mapping[str, float] | None = None,
    lookback: int = 20,
    min_fallback_bars: int = 2,
) -> tuple[list[float | None], str | None]:
    """Compute RVOL using IST time-of-day baseline or trailing SMA excluding current bar."""
    n = len(bars)
    out: list[float | None] = [None] * n
    volumes = [max(0.0, float(b["volume"])) for b in bars]

    for i, b in enumerate(bars):
        v = volumes[i]
        baseline: float | None = None

        if intraday_slot_baseline:
            slot_key = _ist_slot(_epoch_to_ist(int(b["time"])))
            slot_val = intraday_slot_baseline.get(slot_key)
            if slot_val is not None and math.isfinite(float(slot_val)) and float(slot_val) > EPS:
                baseline = float(slot_val)

        if baseline is None:
            start = max(0, i - lookback)
            prior = volumes[start:i]  # STRICTLY excludes current bar i
            if len(prior) >= min_fallback_bars:
                avg = sum(prior) / len(prior)
                if avg > EPS:
                    baseline = avg

        if baseline is not None and baseline > EPS:
            out[i] = _clean(v / baseline)

    latest = out[-1] if n > 0 else None
    if latest is None:
        spike_state: str | None = None
    elif latest >= 3.0:
        spike_state = "HIGH_SHOCKER"
    elif latest >= 2.0:
        spike_state = "MODERATE"
    else:
        spike_state = "NONE"

    return out, spike_state


# ---------------------------------------------------------------------------
# 13. Fractal Swing S/R (strictly NO lookahead)
# ---------------------------------------------------------------------------
def compute_swing_points(
    bars: Sequence[dict[str, float | int]],
    k: int = 2,
) -> dict[str, list[dict[str, Any]]]:
    """Detect fractal swing highs/lows confirmed strictly after k subsequent bars close."""
    n = len(bars)
    highs: list[dict[str, Any]] = []
    lows: list[dict[str, Any]] = []
    if k < 1 or n < (2 * k + 1):
        return {"highs": highs, "lows": lows}

    for i in range(k, n - k):
        hi = float(bars[i]["high"])
        lo = float(bars[i]["low"])

        is_sh = all(hi > float(bars[j]["high"]) for j in range(i - k, i)) and all(
            hi >= float(bars[j]["high"]) for j in range(i + 1, i + k + 1)
        )
        if is_sh:
            highs.append(
                {
                    "index": i,
                    "confirmed_at_index": i + k,
                    "time": int(bars[i]["time"]),
                    "price": _clean(hi, 4),
                }
            )

        is_sl = all(lo < float(bars[j]["low"]) for j in range(i - k, i)) and all(
            lo <= float(bars[j]["low"]) for j in range(i + 1, i + k + 1)
        )
        if is_sl:
            lows.append(
                {
                    "index": i,
                    "confirmed_at_index": i + k,
                    "time": int(bars[i]["time"]),
                    "price": _clean(lo, 4),
                }
            )

    return {"highs": highs, "lows": lows}


def _cluster_pivots(
    pivots: Sequence[dict[str, Any]],
    kind: str,
    last_atr: float,
    total_bars: int,
) -> list[dict[str, Any]]:
    """Cluster swing pivots within max(0.15% price, 0.3*ATR) into S/R zones."""
    if not pivots:
        return []

    sorted_pivots = sorted(pivots, key=lambda p: float(p["price"]))
    clusters: list[list[dict[str, Any]]] = [[sorted_pivots[0]]]

    for p in sorted_pivots[1:]:
        p_price = float(p["price"])
        anchor_price = sum(float(x["price"]) for x in clusters[-1]) / len(clusters[-1])
        tol = max(anchor_price * 0.0015, 0.3 * last_atr)
        if abs(p_price - anchor_price) <= tol:
            clusters[-1].append(p)
        else:
            clusters.append([p])

    zones: list[dict[str, Any]] = []
    denom = max(total_bars - 1, 1)
    for cl in clusters:
        avg_price = sum(float(x["price"]) for x in cl) / len(cl)
        touches = len(cl)
        newest_idx = max(int(x["index"]) for x in cl)
        recency = 1.0 + 0.5 * (newest_idx / denom)
        strength = round(touches * recency, 3)
        zones.append(
            {
                "price": _clean(avg_price, 4),
                "kind": kind,
                "touches": touches,
                "strength": strength,
            }
        )
    return zones


def compute_swing_levels(
    bars: Sequence[dict[str, float | int]],
    atr14: Sequence[float | None] | None = None,
    k: int = 2,
    max_levels: int = 12,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]]]:
    """Compute clustered Swing S/R zones and underlying confirmed pivot points."""
    points = compute_swing_points(bars, k=k)
    last_atr = 0.0
    if atr14:
        for val in reversed(atr14):
            if val is not None and math.isfinite(val):
                last_atr = float(val)
                break

    res_zones = _cluster_pivots(points["highs"], "RESISTANCE", last_atr, len(bars))
    sup_zones = _cluster_pivots(points["lows"], "SUPPORT", last_atr, len(bars))
    combined = sorted(res_zones + sup_zones, key=lambda z: (-z["strength"], z["price"]))
    return combined[:max_levels], points


# ---------------------------------------------------------------------------
# Master Entrypoint
# ---------------------------------------------------------------------------
def compute_all_indicators(
    bars: Sequence[Any],
    prev_day_ohlc: Mapping[str, Any] | None = None,
    intraday_slot_baseline: Mapping[str, float] | None = None,
) -> dict[str, Any]:
    """Compute all 13 intraday technical indicators in one JSON-safe pass.

    Args:
        bars: Chronological OHLCV bars (dicts or ``CandleBar`` instances; ``time`` UTC epoch sec).
        prev_day_ohlc: Optional previous trading day OHLC dict (``high``, ``low``, ``close``).
        intraday_slot_baseline: Optional ``{"HH:MM": avg_volume}`` IST slot baseline for RVOL.

    Returns:
        Dict containing ``overlays`` (aligned with ``OverlaySeries``),
        ``indicators`` (aligned with ``IndicatorSeries``), ``latest`` snapshot,
        ``swing_points``, ``supertrend_flips``, and ``macd_crossovers``.
    """
    clean_bars = _normalize_bars(bars)
    n = len(clean_bars)
    closes = [float(b["close"]) for b in clean_bars]

    vwap_data = compute_vwap(clean_bars)
    ema9 = compute_ema(closes, 9)
    ema21 = compute_ema(closes, 21)
    ema50 = compute_ema(closes, 50)
    ema200 = compute_ema(closes, 200)
    sma20 = compute_sma(closes, 20)
    rsi14 = compute_rsi(closes, 14)
    macd_data = compute_macd(closes, 12, 26, 9)
    bb_data = compute_bollinger_bands(clean_bars, period=20, num_std=2.0)
    atr14, atr14_pct = compute_atr(clean_bars, period=14)
    st_data = compute_supertrend(clean_bars, period=10, multiplier=3.0)
    adx_data = compute_adx(clean_bars, period=14)
    cpr = compute_cpr(prev_day_ohlc)
    orb_15m = compute_orb(clean_bars, window_minutes=15)
    orb_30m = compute_orb(clean_bars, window_minutes=30)
    rvol, spike_state = compute_rvol(clean_bars, intraday_slot_baseline=intraday_slot_baseline)
    swing_levels, swing_points = compute_swing_levels(clean_bars, atr14=atr14, k=2)

    # Current-session day high/low
    day_high: float | None = None
    day_low: float | None = None
    if n > 0:
        latest_date = _epoch_to_ist(int(clean_bars[-1]["time"])).date()
        sess_bars = [
            b
            for b in clean_bars
            if _epoch_to_ist(int(b["time"])).date() == latest_date
        ]
        if sess_bars:
            day_high = _clean(max(float(b["high"]) for b in sess_bars), 4)
            day_low = _clean(min(float(b["low"]) for b in sess_bars), 4)

    def _last(arr: Sequence[Any]) -> Any:
        return arr[-1] if arr else None

    latest: dict[str, Any] = {
        "close": _clean(closes[-1], 4) if n > 0 else None,
        "vwap": _last(vwap_data["vwap"]),
        "vwap_upper_1": _last(vwap_data["vwap_upper_1"]),
        "vwap_lower_1": _last(vwap_data["vwap_lower_1"]),
        "vwap_upper_2": _last(vwap_data["vwap_upper_2"]),
        "vwap_lower_2": _last(vwap_data["vwap_lower_2"]),
        "ema9": _last(ema9),
        "ema21": _last(ema21),
        "ema50": _last(ema50),
        "ema200": _last(ema200),
        "sma20": _last(sma20),
        "rsi14": _last(rsi14),
        "macd": _last(macd_data["macd"]),
        "macd_signal": _last(macd_data["macd_signal"]),
        "macd_hist": _last(macd_data["macd_hist"]),
        "macd_crossover": macd_data["macd_crossover"],
        "bb_upper": _last(bb_data["bb_upper"]),
        "bb_mid": _last(bb_data["bb_mid"]),
        "bb_lower": _last(bb_data["bb_lower"]),
        "bb_pct_b": _last(bb_data["bb_pct_b"]),
        "bb_bandwidth": _last(bb_data["bb_bandwidth"]),
        "bb_squeeze_active": bool(_last(bb_data["bb_squeeze_active"])) if n > 0 else False,
        "bb_squeeze_release": bool(_last(bb_data["bb_squeeze_release"])) if n > 0 else False,
        "atr14": _last(atr14),
        "atr14_pct": _last(atr14_pct),
        "supertrend": _last(st_data["supertrend"]),
        "supertrend_dir": _last(st_data["supertrend_dir"]),
        "supertrend_flip": st_data["supertrend_flip"],
        "adx14": _last(adx_data["adx14"]),
        "di_plus": _last(adx_data["di_plus"]),
        "di_minus": _last(adx_data["di_minus"]),
        "rvol": _last(rvol),
        "volume_spike_state": spike_state,
        "day_high": day_high,
        "day_low": day_low,
        "pdh": cpr["pdh"] if cpr else None,
        "pdl": cpr["pdl"] if cpr else None,
    }

    overlays: dict[str, Any] = {
        "vwap": vwap_data["vwap"],
        "vwap_upper_1": vwap_data["vwap_upper_1"],
        "vwap_lower_1": vwap_data["vwap_lower_1"],
        "vwap_upper_2": vwap_data["vwap_upper_2"],
        "vwap_lower_2": vwap_data["vwap_lower_2"],
        "ema9": ema9,
        "ema21": ema21,
        "ema50": ema50,
        "ema200": ema200,
        "sma20": sma20,
        "supertrend": st_data["supertrend"],
        "supertrend_dir": st_data["supertrend_dir"],
        "supertrend_flip": st_data["supertrend_flip"],
        "bb_upper": bb_data["bb_upper"],
        "bb_mid": bb_data["bb_mid"],
        "bb_lower": bb_data["bb_lower"],
        "orb_15m": orb_15m,
        "orb_30m": orb_30m,
        "cpr": cpr,
        "swing_levels": swing_levels,
    }

    indicators: dict[str, Any] = {
        "rsi14": rsi14,
        "macd": macd_data["macd"],
        "macd_signal": macd_data["macd_signal"],
        "macd_hist": macd_data["macd_hist"],
        "atr14": atr14,
        "atr14_pct": atr14_pct,
        "adx14": adx_data["adx14"],
        "di_plus": adx_data["di_plus"],
        "di_minus": adx_data["di_minus"],
        "rvol": rvol,
        "bb_pct_b": bb_data["bb_pct_b"],
        "bb_bandwidth": bb_data["bb_bandwidth"],
        "bb_squeeze_active": bb_data["bb_squeeze_active"],
        "bb_squeeze_release": bb_data["bb_squeeze_release"],
        "macd_crossover": macd_data["macd_crossover"],
        "volume_spike_state": spike_state,
    }

    return {
        "overlays": overlays,
        "indicators": indicators,
        "latest": latest,
        "swing_points": swing_points,
        "supertrend_flips": st_data["supertrend_flips"],
        "macd_crossovers": macd_data["crossovers"],
    }
