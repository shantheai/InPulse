"""Pure-Python Composite Bias Score, Intraday Setups, Deduplication & Lifecycle Engine.

Implements Survey Explorer 2 §2.6 strictly with stdlib only:
  - Composite Bias Score (-100..+100) with 5-factor breakdown & warmup renormalization
  - 5 discrete regimes (STRONG_BULLISH, BULLISH, NEUTRAL, BEARISH, STRONG_BEARISH)
  - 7 actionable intraday setups with exact trigger conditions, SL/T1/T2 invariants,
    invalidation, rationale, and confidence scoring (10..95)
  - Signal deduplication (20-minute default cooldown)
  - Signal lifecycle resolver (ACTIVE -> TARGET_HIT / STOPPED_OUT / EXPIRED)
"""

from __future__ import annotations

import math
from datetime import datetime, time, timezone
from typing import Any, Mapping, Sequence
from zoneinfo import ZoneInfo

from backend.analytics.indicators import (
    EPS,
    _normalize_bars,
    compute_all_indicators,
    compute_orb,
    compute_swing_points,
)
from backend.config import IST_TZ_NAME, SESSION_TIMINGS

IST: ZoneInfo = ZoneInfo(IST_TZ_NAME)
SIGNAL_WINDOW_START: time = time.fromisoformat(SESSION_TIMINGS["signal_window_start"])
SIGNAL_WINDOW_END: time = time.fromisoformat(SESSION_TIMINGS["signal_window_end"])
SIGNAL_EXPIRY_TIME: time = time.fromisoformat(SESSION_TIMINGS["signal_expiry_time"])


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


def _epoch_to_ist(epoch_sec: int) -> datetime:
    return datetime.fromtimestamp(int(epoch_sec), tz=timezone.utc).astimezone(IST)


def _get_at(seq: Sequence[Any] | None, idx: int) -> Any:
    if seq is None or idx < 0 or idx >= len(seq):
        return None
    return seq[idx]


def _extract_series(indicators_bundle: Mapping[str, Any]) -> tuple[Mapping[str, Any], Mapping[str, Any]]:
    """Support either full compute_all_indicators() dict or merged flat dict."""
    if "overlays" in indicators_bundle and "indicators" in indicators_bundle:
        return indicators_bundle["overlays"], indicators_bundle["indicators"]
    return indicators_bundle, indicators_bundle


def _bias_label(score: float) -> str:
    if score >= 60.0:
        return "STRONG_BULLISH"
    if score >= 20.0:
        return "BULLISH"
    if score <= -60.0:
        return "STRONG_BEARISH"
    if score <= -20.0:
        return "BEARISH"
    return "NEUTRAL"


def _trend_regime(adx: float | None) -> str:
    if adx is None:
        return "WARMUP"
    if adx < 20.0:
        return "RANGING"
    if adx < 25.0:
        return "EMERGING"
    if adx <= 40.0:
        return "TRENDING"
    return "STRONG_TREND"


# ---------------------------------------------------------------------------
# Composite Bias Score (-100..+100)
# ---------------------------------------------------------------------------
def compute_bias_score(
    bars: Sequence[dict[str, float | int]],
    overlays: Mapping[str, Any],
    indicators: Mapping[str, Any],
    idx: int,
) -> tuple[float, str, float, dict[str, float]]:
    """Compute weighted -100..+100 composite bias score with warmup renormalization."""
    c = float(bars[idx]["close"])
    o = float(bars[idx]["open"])

    total_raw = 0.0
    total_avail = 0.0

    # --- 1. Trend Alignment (±30) ---
    trend_raw = 0.0
    trend_avail = 0.0

    ema9 = _get_at(overlays.get("ema9"), idx)
    ema21 = _get_at(overlays.get("ema21"), idx)
    ema50 = _get_at(overlays.get("ema50"), idx)
    st_dir = _get_at(overlays.get("supertrend_dir"), idx)

    if ema21 is not None:
        trend_avail += 8.0
        trend_raw += 8.0 if c > ema21 else (-8.0 if c < ema21 else 0.0)
    if ema9 is not None and ema21 is not None:
        trend_avail += 8.0
        trend_raw += 8.0 if ema9 > ema21 else (-8.0 if ema9 < ema21 else 0.0)
    if ema21 is not None and ema50 is not None:
        trend_avail += 6.0
        trend_raw += 6.0 if ema21 > ema50 else (-6.0 if ema21 < ema50 else 0.0)
    if st_dir is not None:
        trend_avail += 8.0
        trend_raw += 8.0 if st_dir > 0 else (-8.0 if st_dir < 0 else 0.0)

    total_raw += trend_raw
    total_avail += trend_avail
    trend_factor = _clamp((trend_raw / trend_avail) * 30.0 if trend_avail > 0 else 0.0, -30.0, 30.0)

    # --- 2. VWAP Position & Slope (±20) ---
    vwap_raw = 0.0
    vwap_avail = 0.0

    vwap = _get_at(overlays.get("vwap"), idx)
    vwap_u1 = _get_at(overlays.get("vwap_upper_1"), idx)
    if vwap is not None:
        vwap_avail += 12.0
        vwap_raw += 12.0 if c > vwap else (-12.0 if c < vwap else 0.0)

        if vwap_u1 is not None:
            sigma = abs(float(vwap_u1) - float(vwap))
            vwap_avail += 4.0
            if sigma > EPS:
                vwap_raw += _clamp((c - float(vwap)) / (2.0 * sigma), -1.0, 1.0) * 4.0

        if idx >= 3:
            vwap_prev3 = _get_at(overlays.get("vwap"), idx - 3)
            if vwap_prev3 is not None and abs(float(vwap_prev3)) > EPS:
                slope_pct = (float(vwap) - float(vwap_prev3)) / abs(float(vwap_prev3))
                vwap_avail += 4.0
                vwap_raw += _clamp(slope_pct / 0.002, -1.0, 1.0) * 4.0

    total_raw += vwap_raw
    total_avail += vwap_avail
    vwap_factor = _clamp((vwap_raw / vwap_avail) * 20.0 if vwap_avail > 0 else 0.0, -20.0, 20.0)

    # --- 3. Momentum: RSI + MACD (±20) ---
    mom_raw = 0.0
    mom_avail = 0.0

    rsi = _get_at(indicators.get("rsi14"), idx)
    if rsi is not None:
        mom_avail += 10.0
        mom_raw += _clamp((float(rsi) - 50.0) / 25.0, -1.0, 1.0) * 10.0

    macd_hist = _get_at(indicators.get("macd_hist"), idx)
    if macd_hist is not None:
        mh = float(macd_hist)
        mom_avail += 6.0
        mom_raw += 6.0 if mh > EPS else (-6.0 if mh < -EPS else 0.0)
        prev_mh = _get_at(indicators.get("macd_hist"), idx - 1) if idx > 0 else None
        if prev_mh is not None:
            mom_avail += 4.0
            mom_raw += 4.0 if mh > float(prev_mh) + EPS else (-4.0 if mh < float(prev_mh) - EPS else 0.0)

    total_raw += mom_raw
    total_avail += mom_avail
    mom_factor = _clamp((mom_raw / mom_avail) * 20.0 if mom_avail > 0 else 0.0, -20.0, 20.0)

    # --- 4. Volume Confirmation (±15) ---
    vol_raw = 0.0
    vol_avail = 0.0

    rvol = _get_at(indicators.get("rvol"), idx)
    if rvol is not None:
        rv = max(0.0, float(rvol))
        ref_close = float(bars[max(0, idx - 3)]["close"]) if idx >= 1 else o
        move = c - ref_close
        if abs(move) > EPS:
            move_dir = 1.0 if move > 0 else -1.0
        elif abs(c - o) > EPS:
            move_dir = 1.0 if c > o else -1.0
        else:
            move_dir = 0.0

        if rv < 0.8:
            mult = (rv / 0.8) * 0.4
        elif rv < 1.5:
            mult = 0.4 + ((rv - 0.8) / 0.7) * 0.3
        else:
            mult = min(1.0, 0.7 + ((rv - 1.5) / 1.5) * 0.3)

        vol_avail = 15.0
        vol_raw = move_dir * 15.0 * mult

    total_raw += vol_raw
    total_avail += vol_avail
    vol_factor = _clamp(vol_raw, -15.0, 15.0)

    # --- 5. ADX / Regime Strength (±15) ---
    adx_raw = 0.0
    adx_avail = 0.0

    adx = _get_at(indicators.get("adx14"), idx)
    di_p = _get_at(indicators.get("di_plus"), idx)
    di_m = _get_at(indicators.get("di_minus"), idx)
    if adx is not None and di_p is not None and di_m is not None:
        a_val = max(0.0, float(adx))
        di_diff = float(di_p) - float(di_m)
        di_sign = 1.0 if di_diff > EPS else (-1.0 if di_diff < -EPS else 0.0)
        di_intensity = min(1.0, abs(di_diff) / 5.0)

        if a_val < 18.0:
            strength_cap = (a_val / 18.0) * 3.0
        elif a_val < 25.0:
            strength_cap = 3.0 + ((a_val - 18.0) / 7.0) * 5.0
        else:
            strength_cap = min(15.0, 8.0 + ((a_val - 25.0) / 15.0) * 7.0)

        adx_avail = 15.0
        adx_raw = di_sign * strength_cap * di_intensity

    total_raw += adx_raw
    total_avail += adx_avail
    adx_factor = _clamp(adx_raw, -15.0, 15.0)

    if total_avail > 0:
        bias_score = round(_clamp((total_raw / total_avail) * 100.0, -100.0, 100.0), 2)
    else:
        bias_score = 0.0

    completeness = round(_clamp((total_avail / 100.0) * 100.0, 0.0, 100.0), 1)
    factors = {
        "trend": round(trend_factor, 2),
        "vwap": round(vwap_factor, 2),
        "momentum": round(mom_factor, 2),
        "volume": round(vol_factor, 2),
        "adx": round(adx_factor, 2),
    }
    return bias_score, _bias_label(bias_score), completeness, factors


# ---------------------------------------------------------------------------
# Confidence Scoring & Level Invariants
# ---------------------------------------------------------------------------
def _compute_confidence(
    direction: str,
    rvol: float | None,
    bias_label: str,
    adx: float | None,
    rr_t1: float,
    rr_t2: float,
    entry_ref: float,
    cpr: Mapping[str, Any] | None,
    sector_change_pct: float | None,
    index_bias: float | None,
) -> int:
    conf = 50.0

    if rvol is not None:
        if rvol >= 2.5:
            conf += 20.0
        elif rvol >= 1.5:
            conf += 15.0

    if direction == "LONG" and bias_label in ("BULLISH", "STRONG_BULLISH"):
        conf += 10.0
    elif direction == "SHORT" and bias_label in ("BEARISH", "STRONG_BEARISH"):
        conf += 10.0

    if index_bias is not None:
        if direction == "LONG" and index_bias >= 15.0:
            conf += 10.0
        elif direction == "SHORT" and index_bias <= -15.0:
            conf += 10.0

    if adx is not None:
        if adx >= 25.0:
            conf += 10.0
        elif adx >= 20.0:
            conf += 5.0

    if rr_t1 >= 1.5 and rr_t2 >= 2.2:
        conf += 5.0

    if sector_change_pct is not None:
        if (direction == "LONG" and sector_change_pct < -0.3) or (
            direction == "SHORT" and sector_change_pct > 0.3
        ):
            conf -= 15.0

    # Wall proximity penalty (within 0.25% of R2/PDH for LONG or S2/PDL for SHORT)
    if cpr and entry_ref > EPS:
        walls = (
            [cpr.get("r2"), cpr.get("pdh")]
            if direction == "LONG"
            else [cpr.get("s2"), cpr.get("pdl")]
        )
        for wall in walls:
            if wall is None:
                continue
            w = float(wall)
            if direction == "LONG" and w > entry_ref and ((w - entry_ref) / entry_ref) <= 0.0025:
                conf -= 15.0
                break
            if direction == "SHORT" and w < entry_ref and ((entry_ref - w) / entry_ref) <= 0.0025:
                conf -= 15.0
                break

    return int(round(_clamp(conf, 10.0, 95.0)))


def _build_setup_dict(
    setup_type: str,
    direction: str,
    entry_ref: float,
    raw_struct_sl: float,
    atr: float,
    invalidation: str,
    rationale: str,
    *,
    bias_label: str,
    rvol: float | None,
    adx: float | None,
    cpr: Mapping[str, Any] | None,
    sector_change_pct: float | None,
    index_bias: float | None,
    max_atr_cap: float = 2.5,
    custom_t1: float | None = None,
    custom_t2: float | None = None,
) -> dict[str, Any] | None:
    """Build setup dict enforcing strict LONG/SHORT SL < entry < T1 < T2 invariants."""
    safe_atr = atr if (atr is not None and math.isfinite(atr) and atr > EPS) else max(entry_ref * 0.004, 0.05)

    if direction == "LONG":
        struct_risk = entry_ref - raw_struct_sl if raw_struct_sl < entry_ref else safe_atr
        risk = min(max(struct_risk, 1.0 * safe_atr), max_atr_cap * safe_atr)
        if risk <= EPS:
            return None

        sl = round(entry_ref - risk, 2)
        default_t1 = entry_ref + 1.5 * risk
        default_t2 = entry_ref + 2.5 * risk

        t1 = default_t1
        if custom_t1 is not None and custom_t1 >= entry_ref + 1.2 * risk and custom_t1 < default_t2:
            t1 = custom_t1
        t2 = max(default_t2, t1 + 0.5 * risk)
        if custom_t2 is not None and custom_t2 >= entry_ref + 2.0 * risk and custom_t2 > t1:
            t2 = custom_t2

        t1 = round(t1, 2)
        t2 = round(t2, 2)
        ref_r = round(entry_ref, 2)
        if not (sl < ref_r < t1 < t2):
            sl = round(ref_r - max(risk, 0.02), 2)
            t1 = round(ref_r + max(1.5 * risk, 0.03), 2)
            t2 = round(ref_r + max(2.5 * risk, 0.05), 2)

        actual_risk = max(ref_r - sl, EPS)
        rr_t1 = round((t1 - ref_r) / actual_risk, 2)
        rr_t2 = round((t2 - ref_r) / actual_risk, 2)
        entry_low = round(ref_r - 0.1 * safe_atr, 2)
        entry_high = round(ref_r + 0.1 * safe_atr, 2)
    else:
        struct_risk = raw_struct_sl - entry_ref if raw_struct_sl > entry_ref else safe_atr
        risk = min(max(struct_risk, 1.0 * safe_atr), max_atr_cap * safe_atr)
        if risk <= EPS:
            return None

        sl = round(entry_ref + risk, 2)
        default_t1 = entry_ref - 1.5 * risk
        default_t2 = entry_ref - 2.5 * risk

        t1 = default_t1
        if custom_t1 is not None and custom_t1 <= entry_ref - 1.2 * risk and custom_t1 > default_t2:
            t1 = custom_t1
        t2 = min(default_t2, t1 - 0.5 * risk)
        if custom_t2 is not None and custom_t2 <= entry_ref - 2.0 * risk and custom_t2 < t1:
            t2 = custom_t2

        t1 = round(t1, 2)
        t2 = round(t2, 2)
        ref_r = round(entry_ref, 2)
        if not (sl > ref_r > t1 > t2):
            sl = round(ref_r + max(risk, 0.02), 2)
            t1 = round(ref_r - max(1.5 * risk, 0.03), 2)
            t2 = round(ref_r - max(2.5 * risk, 0.05), 2)

        actual_risk = max(sl - ref_r, EPS)
        rr_t1 = round((ref_r - t1) / actual_risk, 2)
        rr_t2 = round((ref_r - t2) / actual_risk, 2)
        entry_low = round(ref_r - 0.1 * safe_atr, 2)
        entry_high = round(ref_r + 0.1 * safe_atr, 2)

    confidence = _compute_confidence(
        direction=direction,
        rvol=rvol,
        bias_label=bias_label,
        adx=adx,
        rr_t1=rr_t1,
        rr_t2=rr_t2,
        entry_ref=ref_r,
        cpr=cpr,
        sector_change_pct=sector_change_pct,
        index_bias=index_bias,
    )

    return {
        "setup_type": setup_type,
        "direction": direction,
        "confidence": confidence,
        "entry_zone": {"low": entry_low, "high": entry_high, "ref": ref_r},
        "stop_loss": sl,
        "target_1": t1,
        "target_2": t2,
        "rr_t1": rr_t1,
        "rr_t2": rr_t2,
        "invalidation": invalidation,
        "rationale": rationale,
    }


# ---------------------------------------------------------------------------
# 7 Actionable Setup Detectors
# ---------------------------------------------------------------------------
def _detect_setups_at(
    bars: Sequence[dict[str, float | int]],
    overlays: Mapping[str, Any],
    indicators: Mapping[str, Any],
    swing_points: Mapping[str, list[dict[str, Any]]],
    idx: int,
    *,
    bias_label: str,
    sector_change_pct: float | None = None,
    index_bias: float | None = None,
) -> list[dict[str, Any]]:
    """Evaluate all 7 intraday setups strictly using data up to index ``idx``."""
    if idx < 1:
        return []

    b = bars[idx]
    pb = bars[idx - 1]
    o = float(b["open"])
    h = float(b["high"])
    l = float(b["low"])
    c = float(b["close"])
    po = float(pb["open"])
    ph = float(pb["high"])
    pl = float(pb["low"])
    pc = float(pb["close"])

    dt_ist = _epoch_to_ist(int(b["time"]))
    t_ist = dt_ist.time()

    vwap = _get_at(overlays.get("vwap"), idx)
    pvwap = _get_at(overlays.get("vwap"), idx - 1)
    vwap_u2 = _get_at(overlays.get("vwap_upper_2"), idx)
    vwap_l2 = _get_at(overlays.get("vwap_lower_2"), idx)

    ema9 = _get_at(overlays.get("ema9"), idx)
    pema9 = _get_at(overlays.get("ema9"), idx - 1)
    ema21 = _get_at(overlays.get("ema21"), idx)
    pema21 = _get_at(overlays.get("ema21"), idx - 1)

    st_line = _get_at(overlays.get("supertrend"), idx)
    st_dir = _get_at(overlays.get("supertrend_dir"), idx)
    pst_dir = _get_at(overlays.get("supertrend_dir"), idx - 1)

    bb_u = _get_at(overlays.get("bb_upper"), idx)
    bb_m = _get_at(overlays.get("bb_mid"), idx)
    bb_l = _get_at(overlays.get("bb_lower"), idx)
    bb_sq = indicators.get("bb_squeeze_active") or []

    rsi = _get_at(indicators.get("rsi14"), idx)
    prsi = _get_at(indicators.get("rsi14"), idx - 1)
    atr_raw = _get_at(indicators.get("atr14"), idx)
    atr = float(atr_raw) if atr_raw is not None else max(c * 0.004, 0.05)
    adx = _get_at(indicators.get("adx14"), idx)
    rvol = _get_at(indicators.get("rvol"), idx)
    rvol_val = float(rvol) if rvol is not None else 0.0
    cpr = overlays.get("cpr")

    candidates: list[dict[str, Any]] = []

    def _add(res: dict[str, Any] | None) -> None:
        if res is not None:
            candidates.append(res)

    # 1. VWAP_RECLAIM / VWAP_REJECTION
    if vwap is not None and pvwap is not None and rsi is not None:
        if pc <= pvwap and c > vwap and c > o and rvol_val >= 1.2 and rsi >= 45.0:
            struct_sl = min(l, pl) - 0.3 * atr
            _add(
                _build_setup_dict(
                    "VWAP_RECLAIM",
                    "LONG",
                    c,
                    struct_sl,
                    atr,
                    f"5m candle close below VWAP (₹{vwap:.2f})",
                    f"Reclaimed session VWAP (₹{vwap:.2f}) on {rvol_val:.2f}x RVOL with RSI {rsi:.1f}.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    custom_t2=float(vwap_u2) if vwap_u2 is not None else None,
                )
            )
        elif pc >= pvwap and c < vwap and c < o and rvol_val >= 1.2 and rsi <= 55.0:
            struct_sl = max(h, ph) + 0.3 * atr
            _add(
                _build_setup_dict(
                    "VWAP_REJECTION",
                    "SHORT",
                    c,
                    struct_sl,
                    atr,
                    f"5m candle close above VWAP (₹{vwap:.2f})",
                    f"Rejected session VWAP (₹{vwap:.2f}) on {rvol_val:.2f}x RVOL with RSI {rsi:.1f}.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    custom_t2=float(vwap_l2) if vwap_l2 is not None else None,
                )
            )

    # 2. ORB_BREAKOUT (15m after 09:30, 30m after 09:45)
    if vwap is not None:
        sub_bars = bars[: idx + 1]
        orb_candidates: list[tuple[int, dict[str, Any]]] = []
        if t_ist >= time(9, 30, 0):
            orb_candidates.append((15, compute_orb(sub_bars, 15)))
        if t_ist >= time(9, 45, 0):
            orb_candidates.append((30, compute_orb(sub_bars, 30)))

        for win_m, orb in orb_candidates:
            oh = orb.get("high")
            ol = orb.get("low")
            om = orb.get("mid")
            or_pct = orb.get("range_pct")
            if oh is None or ol is None or om is None or or_pct is None:
                continue
            if orb.get("status") == "FORMING" or float(or_pct) > 1.8:
                continue
            orb_range = float(oh) - float(ol)

            if pc <= float(oh) and c > float(oh) and rvol_val >= 1.3 and c > float(vwap):
                struct_sl = max(float(om), float(oh) - 1.2 * atr)
                _add(
                    _build_setup_dict(
                        "ORB_BREAKOUT",
                        "LONG",
                        c,
                        struct_sl,
                        atr,
                        f"Close back inside ORB {win_m}m past mid (₹{float(om):.2f})",
                        f"Broke above {win_m}m ORB high (₹{float(oh):.2f}) on {rvol_val:.2f}x RVOL above VWAP.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=float(oh) + orb_range,
                        custom_t2=float(oh) + 2.0 * orb_range,
                    )
                )
                break
            elif pc >= float(ol) and c < float(ol) and rvol_val >= 1.3 and c < float(vwap):
                struct_sl = min(float(om), float(ol) + 1.2 * atr)
                _add(
                    _build_setup_dict(
                        "ORB_BREAKOUT",
                        "SHORT",
                        c,
                        struct_sl,
                        atr,
                        f"Close back inside ORB {win_m}m past mid (₹{float(om):.2f})",
                        f"Broke below {win_m}m ORB low (₹{float(ol):.2f}) on {rvol_val:.2f}x RVOL below VWAP.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=float(ol) - orb_range,
                        custom_t2=float(ol) - 2.0 * orb_range,
                    )
                )
                break

    # 3. EMA_9_21_CROSS
    if (
        ema9 is not None
        and pema9 is not None
        and ema21 is not None
        and pema21 is not None
        and vwap is not None
        and adx is not None
    ):
        if pema9 <= pema21 and ema9 > ema21 and rvol_val >= 1.25 and c > float(vwap) and adx >= 18.0:
            struct_sl = min(float(ema21), pl, l) - 0.3 * atr
            _add(
                _build_setup_dict(
                    "EMA_9_21_CROSS",
                    "LONG",
                    c,
                    struct_sl,
                    atr,
                    "Reverse EMA 9/21 bearish cross",
                    f"EMA9 crossed above EMA21 above VWAP on {rvol_val:.2f}x RVOL (ADX {adx:.1f}).",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                )
            )
        elif pema9 >= pema21 and ema9 < ema21 and rvol_val >= 1.25 and c < float(vwap) and adx >= 18.0:
            struct_sl = max(float(ema21), ph, h) + 0.3 * atr
            _add(
                _build_setup_dict(
                    "EMA_9_21_CROSS",
                    "SHORT",
                    c,
                    struct_sl,
                    atr,
                    "Reverse EMA 9/21 bullish cross",
                    f"EMA9 crossed below EMA21 below VWAP on {rvol_val:.2f}x RVOL (ADX {adx:.1f}).",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                )
            )

    # 4. SUPERTREND_FLIP
    if st_line is not None and st_dir is not None and pst_dir is not None and adx is not None:
        if pst_dir == -1 and st_dir == 1 and rvol_val >= 1.1 and adx >= 20.0:
            _add(
                _build_setup_dict(
                    "SUPERTREND_FLIP",
                    "LONG",
                    c,
                    float(st_line),
                    atr,
                    "Opposite bearish Supertrend flip",
                    f"Supertrend flipped bullish (line ₹{float(st_line):.2f}) with ADX {adx:.1f} and {rvol_val:.2f}x RVOL.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    max_atr_cap=2.2,
                )
            )
        elif pst_dir == 1 and st_dir == -1 and rvol_val >= 1.1 and adx >= 20.0:
            _add(
                _build_setup_dict(
                    "SUPERTREND_FLIP",
                    "SHORT",
                    c,
                    float(st_line),
                    atr,
                    "Opposite bullish Supertrend flip",
                    f"Supertrend flipped bearish (line ₹{float(st_line):.2f}) with ADX {adx:.1f} and {rvol_val:.2f}x RVOL.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    max_atr_cap=2.2,
                )
            )

    # 5. RSI_BOUNCE_DIV (strictly using confirmed swing points <= idx)
    if rsi is not None and prsi is not None:
        confirmed_lows = [
            p for p in swing_points.get("lows", []) if int(p["confirmed_at_index"]) <= idx
        ]
        confirmed_highs = [
            p for p in swing_points.get("highs", []) if int(p["confirmed_at_index"]) <= idx
        ]

        bull_div = False
        div_low = min(l, pl)
        if len(confirmed_lows) >= 2:
            l1, l2 = confirmed_lows[-2], confirmed_lows[-1]
            r1 = _get_at(indicators.get("rsi14"), int(l1["index"]))
            r2 = _get_at(indicators.get("rsi14"), int(l2["index"]))
            if (
                r1 is not None
                and r2 is not None
                and float(l2["price"]) < float(l1["price"])
                and float(r2) > float(r1)
                and float(r1) < 35.0
            ):
                bull_div = True
                div_low = float(l2["price"])

        bear_div = False
        div_high = max(h, ph)
        if len(confirmed_highs) >= 2:
            h1, h2 = confirmed_highs[-2], confirmed_highs[-1]
            r1 = _get_at(indicators.get("rsi14"), int(h1["index"]))
            r2 = _get_at(indicators.get("rsi14"), int(h2["index"]))
            if (
                r1 is not None
                and r2 is not None
                and float(h2["price"]) > float(h1["price"])
                and float(r2) < float(r1)
                and float(r1) > 65.0
            ):
                bear_div = True
                div_high = float(h2["price"])

        oversold_bounce = (float(prsi) < 30.0 and float(rsi) >= 30.0) or bull_div
        overbought_reject = (float(prsi) > 70.0 and float(rsi) <= 70.0) or bear_div

        if oversold_bounce and c > o and c > ph:
            struct_sl = div_low - 0.4 * atr
            tag = "bullish RSI divergence" if bull_div else "RSI oversold recovery"
            _add(
                _build_setup_dict(
                    "RSI_BOUNCE_DIV",
                    "LONG",
                    c,
                    struct_sl,
                    atr,
                    f"Break below swing low (₹{div_low:.2f})",
                    f"Triggered {tag} (RSI {float(prsi):.1f}→{float(rsi):.1f}) with bullish reversal candle.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    custom_t1=float(vwap) if (vwap is not None and float(vwap) > c) else None,
                )
            )
        elif overbought_reject and c < o and c < pl:
            struct_sl = div_high + 0.4 * atr
            tag = "bearish RSI divergence" if bear_div else "RSI overbought rejection"
            _add(
                _build_setup_dict(
                    "RSI_BOUNCE_DIV",
                    "SHORT",
                    c,
                    struct_sl,
                    atr,
                    f"Break above swing high (₹{div_high:.2f})",
                    f"Triggered {tag} (RSI {float(prsi):.1f}→{float(rsi):.1f}) with bearish reversal candle.",
                    bias_label=bias_label,
                    rvol=rvol,
                    adx=adx,
                    cpr=cpr,
                    sector_change_pct=sector_change_pct,
                    index_bias=index_bias,
                    custom_t1=float(vwap) if (vwap is not None and float(vwap) < c) else None,
                )
            )

    # 6. BB_SQUEEZE_BREAKOUT
    if bb_u is not None and bb_m is not None and bb_l is not None:
        sq_window = bb_sq[max(0, idx - 3) : idx]
        had_squeeze = any(bool(flag) for flag in sq_window)
        if had_squeeze and rvol_val >= 1.5:
            if c > float(bb_u):
                _add(
                    _build_setup_dict(
                        "BB_SQUEEZE_BREAKOUT",
                        "LONG",
                        c,
                        float(bb_m),
                        atr,
                        f"Close back below BB mid (₹{float(bb_m):.2f})",
                        f"Volatility squeeze breakout above upper BB (₹{float(bb_u):.2f}) on {rvol_val:.2f}x RVOL.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                    )
                )
            elif c < float(bb_l):
                _add(
                    _build_setup_dict(
                        "BB_SQUEEZE_BREAKOUT",
                        "SHORT",
                        c,
                        float(bb_m),
                        atr,
                        f"Close back above BB mid (₹{float(bb_m):.2f})",
                        f"Volatility squeeze breakdown below lower BB (₹{float(bb_l):.2f}) on {rvol_val:.2f}x RVOL.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                    )
                )

    # 7. CPR_BREAKOUT / CPR_INSIDE
    if cpr:
        c_top = float(cpr["cpr_top"])
        c_bot = float(cpr["cpr_bottom"])
        c_pivot = float(cpr["pivot"])
        c_cls = cpr.get("classification", "AVERAGE")
        r1, r2 = cpr.get("r1"), cpr.get("r2")
        s1, s2 = cpr.get("s1"), cpr.get("s2")

        if vwap is not None:
            if pc <= c_top and c > c_top and rvol_val >= 1.2 and c > float(vwap):
                _add(
                    _build_setup_dict(
                        "CPR_BREAKOUT",
                        "LONG",
                        c,
                        c_bot - 0.3 * atr,
                        atr,
                        f"Close back below CPR pivot (₹{c_pivot:.2f})",
                        f"Broke above {c_cls} CPR top (₹{c_top:.2f}) on {rvol_val:.2f}x RVOL above VWAP.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=float(r1) if r1 is not None else None,
                        custom_t2=float(r2) if r2 is not None else None,
                    )
                )
            elif pc >= c_bot and c < c_bot and rvol_val >= 1.2 and c < float(vwap):
                _add(
                    _build_setup_dict(
                        "CPR_BREAKOUT",
                        "SHORT",
                        c,
                        c_top + 0.3 * atr,
                        atr,
                        f"Close back above CPR pivot (₹{c_pivot:.2f})",
                        f"Broke below {c_cls} CPR bottom (₹{c_bot:.2f}) on {rvol_val:.2f}x RVOL below VWAP.",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=float(s1) if s1 is not None else None,
                        custom_t2=float(s2) if s2 is not None else None,
                    )
                )

        if c_cls == "WIDE" and (c_bot <= o <= c_top):
            if l <= c_bot * 1.001 and c > o and c_bot < c < c_top:
                _add(
                    _build_setup_dict(
                        "CPR_INSIDE",
                        "LONG",
                        c,
                        c_bot - 0.3 * atr,
                        atr,
                        f"Close below CPR bottom (₹{c_bot:.2f})",
                        f"WIDE CPR range bounce from bottom (₹{c_bot:.2f}) toward top (₹{c_top:.2f}).",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=c_top,
                    )
                )
            elif h >= c_top * 0.999 and c < o and c_bot < c < c_top:
                _add(
                    _build_setup_dict(
                        "CPR_INSIDE",
                        "SHORT",
                        c,
                        c_top + 0.3 * atr,
                        atr,
                        f"Close above CPR top (₹{c_top:.2f})",
                        f"WIDE CPR range rejection from top (₹{c_top:.2f}) toward bottom (₹{c_bot:.2f}).",
                        bias_label=bias_label,
                        rvol=rvol,
                        adx=adx,
                        cpr=cpr,
                        sector_change_pct=sector_change_pct,
                        index_bias=index_bias,
                        custom_t1=c_bot,
                    )
                )

    return candidates


# ---------------------------------------------------------------------------
# Public Insight API
# ---------------------------------------------------------------------------
def compute_insight(
    bars: Sequence[Any],
    indicators: Mapping[str, Any] | None = None,
    prev_day_ohlc: Mapping[str, Any] | None = None,
    market_state: str = "OPEN",
    sector_change_pct: float | None = None,
    index_bias: float | None = None,
    *,
    ignore_time_window: bool = False,
    at_index: int | None = None,
) -> dict[str, Any]:
    """Compute composite bias score, 5-factor breakdown, and best active setup."""
    clean_bars = _normalize_bars(bars)
    if not clean_bars:
        return {
            "bias_score": 0.0,
            "bias_label": "NEUTRAL",
            "data_completeness_pct": 0.0,
            "factors": {
                "trend": 0.0,
                "vwap": 0.0,
                "momentum": 0.0,
                "volume": 0.0,
                "adx": 0.0,
            },
            "setup": None,
            "trend_regime": "WARMUP",
            "summary": "Insufficient bar data for intraday bias calculation.",
        }

    bundle = (
        indicators
        if indicators is not None
        else compute_all_indicators(clean_bars, prev_day_ohlc=prev_day_ohlc)
    )
    overlays, ind_series = _extract_series(bundle)

    idx = len(clean_bars) - 1 if at_index is None else min(max(0, at_index), len(clean_bars) - 1)
    bias_score, label, completeness, factors = compute_bias_score(
        clean_bars, overlays, ind_series, idx
    )
    adx_val = _get_at(ind_series.get("adx14"), idx)
    regime = _trend_regime(adx_val)

    dt_ist = _epoch_to_ist(int(clean_bars[idx]["time"]))
    in_window = SIGNAL_WINDOW_START <= dt_ist.time() <= SIGNAL_WINDOW_END
    state_ok = str(market_state).upper() in ("OPEN", "REPLAY", "SIMULATION")

    best_setup: dict[str, Any] | None = None
    if ignore_time_window or (state_ok and in_window):
        swing_points = bundle.get("swing_points")
        if swing_points is None:
            swing_points = compute_swing_points(clean_bars[: idx + 1], k=2)

        setups = _detect_setups_at(
            clean_bars,
            overlays,
            ind_series,
            swing_points,
            idx,
            bias_label=label,
            sector_change_pct=sector_change_pct,
            index_bias=index_bias,
        )
        if setups:
            # Prefer highest confidence, tie-break by R:R to T1
            setups.sort(key=lambda s: (-s["confidence"], -s["rr_t1"]))
            best_setup = setups[0]

    if best_setup:
        summary = (
            f"{label.replace('_', ' ').title()} bias ({bias_score:+.1f}) · "
            f"{best_setup['setup_type']} {best_setup['direction']} "
            f"(Conf {best_setup['confidence']}%, R:R {best_setup['rr_t1']:.2f})."
        )
    else:
        summary = (
            f"{label.replace('_', ' ').title()} bias ({bias_score:+.1f}) · "
            f"Regime: {regime.replace('_', ' ').title()} · Completeness {completeness:.0f}%."
        )

    return {
        "bias_score": bias_score,
        "bias_label": label,
        "data_completeness_pct": completeness,
        "factors": factors,
        "setup": best_setup,
        "trend_regime": regime,
        "summary": summary,
    }


# ---------------------------------------------------------------------------
# Deduplication & Lifecycle
# ---------------------------------------------------------------------------
def _signal_time_ms(sig: Mapping[str, Any]) -> int:
    ms = sig.get("created_at_ms")
    if ms is not None:
        return int(ms)
    iso = sig.get("created_at_ist")
    if iso:
        dt = datetime.fromisoformat(str(iso))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=IST)
        return int(dt.timestamp() * 1000)
    return 0


def should_deduplicate_signal(
    existing_signals: Sequence[Mapping[str, Any]],
    candidate: Mapping[str, Any],
    cooldown_minutes: int = 20,
) -> bool:
    """Return True if candidate duplicates an active signal within cooldown_minutes."""
    c_sym = str(candidate.get("symbol", "")).upper()
    c_setup = str(candidate.get("setup_type", "")).upper()
    c_dir = str(candidate.get("direction", "")).upper()
    c_ms = _signal_time_ms(candidate)
    cooldown_ms = int(cooldown_minutes * 60 * 1000)

    for ex in existing_signals:
        if str(ex.get("status", "ACTIVE")).upper() != "ACTIVE":
            continue
        if (
            str(ex.get("symbol", "")).upper() == c_sym
            and str(ex.get("setup_type", "")).upper() == c_setup
            and str(ex.get("direction", "")).upper() == c_dir
        ):
            ex_ms = _signal_time_ms(ex)
            if abs(c_ms - ex_ms) < cooldown_ms:
                return True
    return False


def resolve_signal_status(
    signal: Mapping[str, Any],
    bar_high: float,
    bar_low: float,
    bar_close: float,
    now_ist: datetime | str,
) -> tuple[str, float | None, str | None]:
    """Resolve lifecycle transition for an intraday signal against a bar and timestamp.

    Returns ``(status, resolved_price, hit_level)`` where:
      - status in ``{"ACTIVE", "TARGET_HIT", "STOPPED_OUT", "EXPIRED"}``
      - hit_level is ``"T1"``, ``"T2"``, or ``None``.
    """
    current_status = str(signal.get("status", "ACTIVE")).upper()
    if current_status != "ACTIVE":
        return (
            current_status,
            signal.get("resolved_price"),
            signal.get("hit_level"),
        )

    direction = str(signal.get("direction", "LONG")).upper()
    sl = float(signal["stop_loss"])
    t1 = float(signal["target_1"])
    t2 = float(signal["target_2"])

    if direction == "LONG":
        if bar_low <= sl:
            return ("STOPPED_OUT", round(sl, 2), None)
        if bar_high >= t2:
            return ("TARGET_HIT", round(t2, 2), "T2")
        if bar_high >= t1:
            return ("TARGET_HIT", round(t1, 2), "T1")
    else:
        if bar_high >= sl:
            return ("STOPPED_OUT", round(sl, 2), None)
        if bar_low <= t2:
            return ("TARGET_HIT", round(t2, 2), "T2")
        if bar_low <= t1:
            return ("TARGET_HIT", round(t1, 2), "T1")

    if isinstance(now_ist, str):
        dt = datetime.fromisoformat(now_ist)
        dt_ist = dt.replace(tzinfo=IST) if dt.tzinfo is None else dt.astimezone(IST)
    else:
        dt_ist = now_ist.replace(tzinfo=IST) if now_ist.tzinfo is None else now_ist.astimezone(IST)

    expires_iso = signal.get("expires_at_ist")
    if expires_iso:
        exp_dt = datetime.fromisoformat(str(expires_iso))
        exp_ist = exp_dt.replace(tzinfo=IST) if exp_dt.tzinfo is None else exp_dt.astimezone(IST)
        if dt_ist >= exp_ist:
            return ("EXPIRED", round(float(bar_close), 2), None)
    elif dt_ist.time() >= SIGNAL_EXPIRY_TIME:
        return ("EXPIRED", round(float(bar_close), 2), None)

    return ("ACTIVE", None, None)


def generate_signals_for_series(
    bars: Sequence[Any],
    symbol: str,
    exchange: str = "NSE",
    prev_day_ohlc: Mapping[str, Any] | None = None,
    intraday_slot_baseline: Mapping[str, float] | None = None,
    source: str = "NSE_LIVE",
    timeframe: str = "5m",
    cooldown_minutes: int = 20,
    ignore_time_window: bool = False,
    market_state: str = "OPEN",
    sector_change_pct: float | None = None,
    index_bias: float | None = None,
) -> list[dict[str, Any]]:
    """Scan a chronological bar series causally and emit deduplicated SignalRecord dicts."""
    clean_bars = _normalize_bars(bars)
    if len(clean_bars) < 2:
        return []

    bundle = compute_all_indicators(
        clean_bars,
        prev_day_ohlc=prev_day_ohlc,
        intraday_slot_baseline=intraday_slot_baseline,
    )

    signals: list[dict[str, Any]] = []
    sym_upper = symbol.strip().upper()
    ex_upper = exchange.strip().upper()

    for idx in range(1, len(clean_bars)):
        bar = clean_bars[idx]
        dt_ist = _epoch_to_ist(int(bar["time"]))

        # Resolve previously active signals against this bar first
        for sig in signals:
            if sig["status"] == "ACTIVE":
                new_status, res_price, hit_lvl = resolve_signal_status(
                    sig,
                    float(bar["high"]),
                    float(bar["low"]),
                    float(bar["close"]),
                    dt_ist,
                )
                if new_status != "ACTIVE":
                    sig["status"] = new_status
                    sig["resolved_price"] = res_price
                    sig["hit_level"] = hit_lvl
                    sig["resolved_at_ist"] = dt_ist.isoformat()
                    if res_price is not None:
                        ref = float(sig["entry_zone"]["ref"])
                        if sig["direction"] == "LONG":
                            sig["outcome_pnl_pct"] = round(((res_price - ref) / ref) * 100.0, 4)
                        else:
                            sig["outcome_pnl_pct"] = round(((ref - res_price) / ref) * 100.0, 4)

        insight = compute_insight(
            clean_bars,
            indicators=bundle,
            prev_day_ohlc=prev_day_ohlc,
            market_state=market_state,
            sector_change_pct=sector_change_pct,
            index_bias=index_bias,
            ignore_time_window=ignore_time_window,
            at_index=idx,
        )
        setup = insight.get("setup")
        if not setup:
            continue

        expires_ist = dt_ist.replace(
            hour=SIGNAL_EXPIRY_TIME.hour,
            minute=SIGNAL_EXPIRY_TIME.minute,
            second=SIGNAL_EXPIRY_TIME.second,
            microsecond=0,
        )
        created_ms = int(bar["time"]) * 1000
        sig_id = f"sig_{sym_upper}_{dt_ist.strftime('%Y%m%d_%H%M')}_{setup['setup_type']}"

        candidate: dict[str, Any] = {
            "id": sig_id,
            "symbol": sym_upper,
            "exchange": ex_upper,
            "direction": setup["direction"],
            "setup_type": setup["setup_type"],
            "timeframe": timeframe,
            "confidence": setup["confidence"],
            "bias_score": insight["bias_score"],
            "entry_zone": setup["entry_zone"],
            "stop_loss": setup["stop_loss"],
            "target_1": setup["target_1"],
            "target_2": setup["target_2"],
            "rr_t1": setup["rr_t1"],
            "rr_t2": setup["rr_t2"],
            "invalidation": setup["invalidation"],
            "rationale": setup["rationale"],
            "factors": insight["factors"],
            "status": "ACTIVE",
            "hit_level": None,
            "outcome_pnl_pct": None,
            "created_at_ist": dt_ist.isoformat(),
            "created_at_ms": created_ms,
            "expires_at_ist": expires_ist.isoformat() if expires_ist > dt_ist else None,
            "resolved_at_ist": None,
            "resolved_price": None,
            "source": source,
        }

        if not should_deduplicate_signal(signals, candidate, cooldown_minutes=cooldown_minutes):
            signals.append(candidate)

    return signals
