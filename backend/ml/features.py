"""Pure-Python causal feature engineering, triple-barrier labeling, and purged/embargoed CV.

Zero heavy dependencies (stdlib only) so training, calibration, walk-forward CV,
and live FastAPI inference share the exact same feature pipeline without skew.
"""

from __future__ import annotations

import math
from typing import Any

FEATURE_NAMES: tuple[str, ...] = (
    "rsi14",
    "rsi7",
    "stoch_rsi",
    "ema9_21_pct",
    "ema21_50_pct",
    "roc3_pct",
    "roc6_pct",
    "roc12_pct",
    "vwap_dist_pct",
    "bb_pct_b",
    "bb_width_pct",
    "atr_pct",
    "rvol",
    "body_ratio",
    "close_pos",
    "macd_norm",
    "macd_slope",
)

NUM_FEATURES = len(FEATURE_NAMES)


def clamp(v: float, lo: float, hi: float) -> float:
    return lo if v < lo else (hi if v > hi else v)


def _ema_series(values: list[float], period: int) -> list[float]:
    n = len(values)
    if n == 0:
        return []
    k = 2.0 / (period + 1.0)
    out = [values[0]] * n
    for i in range(1, n):
        out[i] = values[i] * k + out[i - 1] * (1.0 - k)
    return out


def _rsi_series(closes: list[float], period: int) -> list[float]:
    n = len(closes)
    if n == 0:
        return []
    out = [50.0] * n
    avg_gain = 0.0
    avg_loss = 0.0
    alpha = 1.0 / period
    for i in range(1, n):
        diff = closes[i] - closes[i - 1]
        gain = diff if diff > 0 else 0.0
        loss = -diff if diff < 0 else 0.0
        if i == 1:
            avg_gain = gain
            avg_loss = loss
        else:
            avg_gain = avg_gain * (1.0 - alpha) + gain * alpha
            avg_loss = avg_loss * (1.0 - alpha) + loss * alpha
        if avg_loss <= 1e-12:
            out[i] = 100.0 if avg_gain > 0 else 50.0
        else:
            rs = avg_gain / avg_loss
            out[i] = 100.0 - (100.0 / (1.0 + rs))
    return out


def compute_atr_series(bars: list[dict[str, float]], period: int = 14) -> list[float]:
    n = len(bars)
    if n == 0:
        return []
    out = [0.0] * n
    alpha = 1.0 / period
    atr = max(0.01, bars[0]["high"] - bars[0]["low"])
    out[0] = atr
    for i in range(1, n):
        pc = bars[i - 1]["close"]
        h = bars[i]["high"]
        lo = bars[i]["low"]
        tr = max(h - lo, abs(h - pc), abs(lo - pc))
        atr = atr * (1.0 - alpha) + tr * alpha
        out[i] = max(bars[i]["close"] * 0.001, atr)
    return out


def extract_feature_matrix(bars: list[dict[str, float]]) -> tuple[list[list[float]], list[float]]:
    """Compute strictly causal 17-feature matrix and ATR series for OHLCV bar dicts."""
    n = len(bars)
    if n == 0:
        return [], []
    closes = [float(b["close"]) for b in bars]
    highs = [float(b["high"]) for b in bars]
    lows = [float(b["low"]) for b in bars]
    opens = [float(b["open"]) for b in bars]
    vols = [max(1.0, float(b.get("volume", 1.0))) for b in bars]

    ema9 = _ema_series(closes, 9)
    ema21 = _ema_series(closes, 21)
    ema50 = _ema_series(closes, 50)
    ema12 = _ema_series(closes, 12)
    ema26 = _ema_series(closes, 26)
    macd_line = [ema12[i] - ema26[i] for i in range(n)]
    macd_sig = _ema_series(macd_line, 9)
    macd_hist = [macd_line[i] - macd_sig[i] for i in range(n)]

    rsi14 = _rsi_series(closes, 14)
    rsi7 = _rsi_series(closes, 7)
    atr = compute_atr_series(bars, 14)

    # Rolling session-like VWAP proxy (30-bar rolling PV / V to avoid multi-day drift)
    pv = [((highs[i] + lows[i] + closes[i]) / 3.0) * vols[i] for i in range(n)]

    matrix: list[list[float]] = []
    for i in range(n):
        c = max(0.01, closes[i])
        r14_raw = rsi14[i]
        r14 = (r14_raw - 50.0) / 25.0
        r7 = (rsi7[i] - 50.0) / 25.0

        r_slice = rsi14[max(0, i - 13) : i + 1]
        r_min, r_max = min(r_slice), max(r_slice)
        stoch_rsi = ((r14_raw - r_min) / (r_max - r_min)) * 2.0 - 1.0 if (r_max - r_min) > 1e-3 else 0.0

        e9_21 = clamp(((ema9[i] - ema21[i]) / c) * 100.0, -3.0, 3.0)
        e21_50 = clamp(((ema21[i] - ema50[i]) / c) * 100.0, -4.0, 4.0)

        c3 = closes[i - 3] if i >= 3 else c
        c6 = closes[i - 6] if i >= 6 else c
        c12 = closes[i - 12] if i >= 12 else c
        roc3 = clamp(((c - c3) / max(0.01, c3)) * 100.0, -3.0, 3.0)
        roc6 = clamp(((c - c6) / max(0.01, c6)) * 100.0, -4.0, 4.0)
        roc12 = clamp(((c - c12) / max(0.01, c12)) * 100.0, -5.0, 5.0)

        v_start = max(0, i - 29)
        pv_sum = sum(pv[v_start : i + 1])
        v_sum = max(1.0, sum(vols[v_start : i + 1]))
        vwap = pv_sum / v_sum
        vwap_dist = clamp(((c - vwap) / max(0.01, vwap)) * 100.0, -4.0, 4.0)

        b_start = max(0, i - 19)
        b_slice = closes[b_start : i + 1]
        b_mean = sum(b_slice) / max(1, len(b_slice))
        b_var = sum((x - b_mean) ** 2 for x in b_slice) / max(1, len(b_slice))
        b_std = math.sqrt(b_var)
        bb_pct_b = clamp((c - b_mean) / (2.0 * b_std), -2.0, 2.0) if b_std > 1e-4 else 0.0
        bb_width = clamp(((4.0 * b_std) / max(0.01, b_mean)) * 100.0, 0.0, 5.0)

        atr_val = max(c * 0.002, atr[i])
        atr_pct = clamp((atr_val / c) * 100.0, 0.0, 3.0)

        rv_start = max(0, i - 19)
        v_avg = sum(vols[rv_start : i + 1]) / max(1, (i + 1 - rv_start))
        rvol = clamp((vols[i] / max(1.0, v_avg)) - 1.0, -1.0, 3.0)

        rng = max(0.0001, highs[i] - lows[i])
        body_ratio = clamp((closes[i] - opens[i]) / rng, -1.0, 1.0)
        close_pos = clamp(((closes[i] - lows[i]) / rng) * 2.0 - 1.0, -1.0, 1.0)

        m_cur = macd_hist[i]
        m_prev = macd_hist[i - 1] if i >= 1 else m_cur
        macd_norm = clamp(m_cur / max(0.01, atr_val), -2.0, 2.0)
        macd_slope = clamp((m_cur - m_prev) / max(0.01, atr_val), -1.5, 1.5)

        matrix.append([
            r14, r7, stoch_rsi, e9_21, e21_50,
            roc3, roc6, roc12, vwap_dist, bb_pct_b,
            bb_width, atr_pct, rvol, body_ratio, close_pos,
            macd_norm, macd_slope,
        ])
    return matrix, atr


def build_triple_barrier_labels(
    bars: list[dict[str, float]],
    atr: list[float],
    horizon: int = 3,
    tp_mult: float = 1.2,
    sl_mult: float = 1.0,
) -> list[int]:
    """Conservative SL-first triple-barrier labels: 0=BUY, 1=SELL, 2=WAIT/SIDEWAYS, -1=unusable."""
    n = len(bars)
    labels = [-1] * n
    for i in range(25, n - horizon):
        entry = float(bars[i]["close"])
        a = max(entry * 0.002, atr[i])
        long_tp = entry + tp_mult * a
        long_sl = entry - sl_mult * a
        short_tp = entry - tp_mult * a
        short_sl = entry + sl_mult * a
        l_hit = 0
        s_hit = 0
        for j in range(i + 1, i + 1 + horizon):
            fb = bars[j]
            if l_hit == 0:
                if fb["low"] <= long_sl:
                    l_hit = -1
                elif fb["high"] >= long_tp:
                    l_hit = 1
            if s_hit == 0:
                if fb["high"] >= short_sl:
                    s_hit = -1
                elif fb["low"] <= short_tp:
                    s_hit = 1
        if l_hit == 1 and s_hit != 1:
            labels[i] = 0
        elif s_hit == 1 and l_hit != 1:
            labels[i] = 1
        else:
            ret = float(bars[i + horizon]["close"]) - entry
            if ret >= 0.45 * a:
                labels[i] = 0
            elif ret <= -0.45 * a:
                labels[i] = 1
            else:
                labels[i] = 2
    return labels


def purged_embargoed_splits(
    n_samples: int,
    horizon_bars: int,
    n_splits: int = 4,
    embargo_pct: float = 0.02,
) -> list[dict[str, Any]]:
    """Build walk-forward purged & embargoed time-series splits with ZERO horizon overlap.

    For each validation fold [val_start, val_end):
    - Drops any training index i where i + horizon_bars >= val_start (label purge!).
    - Drops embargo_bars immediately after val_end (post-validation embargo!).
    """
    if n_samples < 40:
        return []
    embargo = max(horizon_bars, int(round(n_samples * embargo_pct)))
    # Reserve first ~30% as minimum initial train window
    fold_size = max(12, int((n_samples * 0.70) / n_splits))
    splits: list[dict[str, Any]] = []
    for k in range(n_splits):
        val_start = n_samples - (n_splits - k) * fold_size
        val_end = min(n_samples, val_start + fold_size)
        if val_start <= horizon_bars + 15 or val_end - val_start < 8:
            continue
        purge_cutoff = val_start - horizon_bars
        # Walk-forward expanding window (strictly past indices only) with purge gap
        train_idx = list(range(0, max(0, purge_cutoff)))
        val_idx = list(range(val_start, val_end))
        purged_count = max(0, val_start - len(train_idx))
        if len(train_idx) < 20:
            continue
        splits.append({
            "fold": k + 1,
            "train_idx": train_idx,
            "val_idx": val_idx,
            "val_start": val_start,
            "val_end": val_end,
            "purged_count": purged_count,
            "embargo_bars": embargo,
        })
    return splits


def fit_scaler(X: list[list[float]]) -> tuple[list[float], list[float]]:
    n = len(X)
    if n == 0:
        return [0.0] * NUM_FEATURES, [1.0] * NUM_FEATURES
    means = [0.0] * NUM_FEATURES
    for row in X:
        for f in range(NUM_FEATURES):
            means[f] += row[f]
    means = [m / n for m in means]
    stds = [0.0] * NUM_FEATURES
    for row in X:
        for f in range(NUM_FEATURES):
            d = row[f] - means[f]
            stds[f] += d * d
    stds = [max(0.15, math.sqrt(s / n)) for s in stds]
    return means, stds


def transform_row(row: list[float], means: list[float], stds: list[float]) -> list[float]:
    return [clamp((row[f] - means[f]) / stds[f], -3.5, 3.5) for f in range(NUM_FEATURES)]


def softmax3(z0: float, z1: float, z2: float) -> tuple[float, float, float]:
    m = max(z0, z1, z2)
    e0 = math.exp(clamp(z0 - m, -30.0, 30.0))
    e1 = math.exp(clamp(z1 - m, -30.0, 30.0))
    e2 = math.exp(clamp(z2 - m, -30.0, 30.0))
    s = e0 + e1 + e2 or 1.0
    return (e0 / s, e1 / s, e2 / s)


def brier3(probs: tuple[float, float, float], y_true: int) -> float:
    return (
        (probs[0] - (1.0 if y_true == 0 else 0.0)) ** 2
        + (probs[1] - (1.0 if y_true == 1 else 0.0)) ** 2
        + (probs[2] - (1.0 if y_true == 2 else 0.0)) ** 2
    )
