"""Live Backend ML Inference Service — loads trained JSON bundle and serves calibrated forecasts."""

from __future__ import annotations

import json
import math
import time
from pathlib import Path
from typing import Any, Optional

from backend.ml.features import (
    FEATURE_NAMES,
    clamp,
    extract_feature_matrix,
    softmax3,
    transform_row,
)
from backend.ml.train_models import (
    DEFAULT_BUNDLE_PATH,
    DEFAULT_REGISTRY_PATH,
    predict_boosted,
    predict_gnb,
    predict_logreg,
)

_cached_bundle: dict[str, Any] | None = None
_cached_mtime: float = 0.0


def load_active_bundle(bundle_path: Path = DEFAULT_BUNDLE_PATH) -> Optional[dict[str, Any]]:
    global _cached_bundle, _cached_mtime
    if not bundle_path.exists():
        return None
    try:
        mtime = bundle_path.stat().st_mtime
        if _cached_bundle is not None and mtime == _cached_mtime:
            return _cached_bundle
        data = json.loads(bundle_path.read_text(encoding="utf-8"))
        if isinstance(data, dict) and "models" in data and "scaler" in data:
            _cached_bundle = data
            _cached_mtime = mtime
            return data
    except Exception:
        return None
    return None


def get_model_registry(
    bundle_path: Path = DEFAULT_BUNDLE_PATH,
    registry_path: Path = DEFAULT_REGISTRY_PATH,
) -> dict[str, Any]:
    bundle = load_active_bundle(bundle_path)
    registry: dict[str, Any] = {"active_version": None, "history": []}
    if registry_path.exists():
        try:
            registry = json.loads(registry_path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "has_active_model": bundle is not None,
        "active_version": bundle.get("model_version") if bundle else None,
        "trained_at": bundle.get("trained_at") if bundle else None,
        "data_source": bundle.get("data_source") if bundle else None,
        "symbols_trained": bundle.get("symbols_trained", []) if bundle else [],
        "sample_count": bundle.get("sample_count", 0) if bundle else 0,
        "feature_names": bundle.get("feature_names", list(FEATURE_NAMES)) if bundle else list(FEATURE_NAMES),
        "class_distribution": bundle.get("class_distribution", {}) if bundle else {},
        "ensemble": bundle.get("ensemble", {}) if bundle else {},
        "purged_cv": bundle.get("purged_cv", {}) if bundle else {},
        "history": registry.get("history", []),
    }


def _to_pct_triple(p: tuple[float, float, float]) -> dict[str, int]:
    b = round(p[0] * 100)
    s = round(p[1] * 100)
    n = 100 - b - s
    if n < 0:
        if b >= s:
            b += n
        else:
            s += n
        n = 0
    return {"p_bull": b, "p_bear": s, "p_side": n}


def _apply_temp(p: tuple[float, float, float], temp: float) -> tuple[float, float, float]:
    eps = 1e-6
    return softmax3(
        math.log(clamp(p[0], eps, 1.0)) / temp,
        math.log(clamp(p[1], eps, 1.0)) / temp,
        math.log(clamp(p[2], eps, 1.0)) / temp,
    )


def _vote(p: tuple[float, float, float]) -> str:
    if p[0] >= p[1] and p[0] >= p[2] and p[0] >= 0.40:
        return "BUY"
    if p[1] >= p[0] and p[1] >= p[2] and p[1] >= 0.40:
        return "SELL"
    return "WAIT"


def predict_from_bars(
    symbol: str,
    bars: list[dict[str, float]],
    base_tf_minutes: int = 5,
    bundle_path: Path = DEFAULT_BUNDLE_PATH,
) -> Optional[dict[str, Any]]:
    """Run live calibrated 3-class backend ML inference on bar series."""
    bundle = load_active_bundle(bundle_path)
    if bundle is None or len(bars) < 30:
        return None
    feats, atr_arr = extract_feature_matrix(bars)
    if not feats:
        return None

    means = bundle["scaler"]["means"]
    stds = bundle["scaler"]["stds"]
    cur_raw = feats[-1]
    cur_scaled = transform_row(cur_raw, means, stds)

    p_lr = predict_logreg(bundle["models"]["logistic_regression"], cur_scaled)
    p_bo = predict_boosted(bundle["models"]["boosted_stumps"], cur_scaled)
    p_gn = predict_gnb(bundle["models"]["gaussian_naive_bayes"], cur_scaled)

    weights = bundle["ensemble"]["weights"]
    temp = float(bundle["ensemble"]["temperature"])
    p_raw = (
        weights[0] * p_lr[0] + weights[1] * p_bo[0] + weights[2] * p_gn[0],
        weights[0] * p_lr[1] + weights[1] * p_bo[1] + weights[2] * p_gn[1],
        weights[0] * p_lr[2] + weights[1] * p_bo[2] + weights[2] * p_gn[2],
    )
    p_cal = _apply_temp(p_raw, temp)
    pct = _to_pct_triple(p_cal)

    votes = [_vote(p_lr), _vote(p_bo), _vote(p_gn)]
    b_cnt = votes.count("BUY")
    s_cnt = votes.count("SELL")
    w_cnt = votes.count("WAIT")
    if b_cnt >= s_cnt and b_cnt >= w_cnt:
        consensus = f"{b_cnt}/3 BULLISH"
        agree = b_cnt
    elif s_cnt >= b_cnt and s_cnt >= w_cnt:
        consensus = f"{s_cnt}/3 BEARISH"
        agree = s_cnt
    else:
        consensus = f"{w_cnt}/3 WAIT"
        agree = w_cnt

    action = "WAIT"
    wait_reason: Optional[str] = None
    if pct["p_bull"] >= 46 and pct["p_bull"] > pct["p_bear"] + 9:
        action = "BUY"
    elif pct["p_bear"] >= 46 and pct["p_bear"] > pct["p_bull"] + 9:
        action = "SELL"
    else:
        wait_reason = "No strong calibrated directional edge — sideways or mixed probabilities."
    if action != "WAIT" and agree < 2:
        action = "WAIT"
        wait_reason = f"Model disagreement ({consensus}) — WAIT gate suppressed low-consensus call."

    ltp = float(bars[-1]["close"])
    atr = max(ltp * 0.002, float(atr_arr[-1]))
    risk = clamp(atr * 1.4, ltp * 0.0025, ltp * 0.025)
    is_short = action == "SELL" or (action == "WAIT" and pct["p_bear"] > pct["p_bull"])
    stop_loss = round(ltp + risk if is_short else ltp - risk, 2)
    tp1 = round(ltp - risk * 1.5 if is_short else ltp + risk * 1.5, 2)
    tp2 = round(ltp - risk * 2.4 if is_short else ltp + risk * 2.4, 2)
    tp3 = round(ltp - risk * 3.5 if is_short else ltp + risk * 3.5, 2)
    exp_move_pct = round((p_cal[0] - p_cal[1]) * 1.85 * (atr / max(0.01, ltp)) * 100.0, 2)

    # Multi-horizon projections (5m, 15m, 30m, 60m)
    horizons: list[dict[str, Any]] = []
    primary_bars = max(1, int(bundle.get("horizon_bars", 3)))
    for label, mins in (("5m", 5), ("15m", 15), ("30m", 30), ("1h", 60)):
        bars_ahead = max(1, round(mins / max(1, base_tf_minutes)))
        scale = math.sqrt(bars_ahead / primary_bars)
        hr = (
            clamp(p_cal[0], 0.02, 0.96),
            clamp(p_cal[1], 0.02, 0.96),
            clamp(p_cal[2] / clamp(scale, 0.78, 1.25), 0.02, 0.96),
        )
        hs = hr[0] + hr[1] + hr[2]
        hp = _to_pct_triple((hr[0] / hs, hr[1] / hs, hr[2] / hs))
        h_act = (
            "BUY" if hp["p_bull"] >= 46 and hp["p_bull"] > hp["p_bear"] + 9
            else ("SELL" if hp["p_bear"] >= 46 and hp["p_bear"] > hp["p_bull"] + 9 else "WAIT")
        )
        h_risk = risk * clamp(scale, 0.7, 1.85)
        h_short = h_act == "SELL" or (h_act == "WAIT" and hp["p_bear"] > hp["p_bull"])
        horizons.append({
            "horizon": label,
            "bars_ahead": bars_ahead,
            "action": h_act,
            **hp,
            "expected_move_pct": round(((hr[0] - hr[1]) / hs) * scale * (atr / max(0.01, ltp)) * 185.0, 2),
            "target_price": round(ltp - h_risk * 1.5 if h_short else ltp + h_risk * 1.5, 2),
            "stop_price": round(ltp + h_risk if h_short else ltp - h_risk, 2),
        })

    lr_w = bundle["models"]["logistic_regression"]["w"]
    top_features = sorted(
        [
            {
                "feature": FEATURE_NAMES[i],
                "weight": round((lr_w[0][i] - lr_w[1][i]) * 10.0, 2),
                "value": round(cur_scaled[i], 2),
            }
            for i in range(len(FEATURE_NAMES))
        ],
        key=lambda r: abs(r["weight"]),
        reverse=True,
    )[:6]

    cv = bundle.get("purged_cv", {})
    pm = cv.get("per_model", {})
    return {
        "symbol": symbol.upper(),
        "source": "BACKEND_ML_PURGED_CV",
        "model_version": bundle["model_version"],
        "trained_at": bundle["trained_at"],
        "training_data_source": bundle.get("data_source"),
        "action": action,
        **pct,
        "expected_move_pct": exp_move_pct,
        "entry_low": round(ltp - min(risk * 0.12, ltp * 0.001), 2),
        "entry_high": round(ltp + min(risk * 0.12, ltp * 0.001), 2),
        "entry_ref": round(ltp, 2),
        "target_1": tp1,
        "target_2": tp2,
        "target_3": tp3,
        "stop_loss": stop_loss,
        "rr_ratio": 1.5,
        "wait_reason": wait_reason,
        "consensus_label": consensus,
        "agreement_count": agree,
        "total_models": 3,
        "models": [
            {"model": "Logistic Reg (L2)", **_to_pct_triple(p_lr), "vote": votes[0], "accuracy_pct": round(pm.get("logistic_regression", {}).get("accuracy", 0) * 100, 1), "brier": pm.get("logistic_regression", {}).get("brier"), "weight_pct": round(weights[0] * 100)},
            {"model": "Boosted Stumps (GB)", **_to_pct_triple(p_bo), "vote": votes[1], "accuracy_pct": round(pm.get("boosted_stumps", {}).get("accuracy", 0) * 100, 1), "brier": pm.get("boosted_stumps", {}).get("brier"), "weight_pct": round(weights[1] * 100)},
            {"model": "Gaussian Naive Bayes", **_to_pct_triple(p_gn), "vote": votes[2], "accuracy_pct": round(pm.get("gaussian_naive_bayes", {}).get("accuracy", 0) * 100, 1), "brier": pm.get("gaussian_naive_bayes", {}).get("brier"), "weight_pct": round(weights[2] * 100)},
            {"model": "Stacked Ensemble", **pct, "vote": action, "accuracy_pct": round(cv.get("ensemble_accuracy", 0) * 100, 1), "brier": cv.get("ensemble_brier"), "weight_pct": 100},
        ],
        "horizons": horizons,
        "purged_cv": {
            "n_splits": cv.get("n_splits"),
            "total_oof_samples": cv.get("total_oof_samples"),
            "total_purged_samples": cv.get("total_purged_samples"),
            "embargo_bars": cv.get("embargo_bars"),
            "ensemble_accuracy_pct": round(cv.get("ensemble_accuracy", 0) * 100, 1),
            "ensemble_brier": cv.get("ensemble_brier"),
            "brier_skill_pct": cv.get("brier_skill_pct"),
            "temperature": temp,
        },
        "top_features": top_features,
        "predicted_at_ms": int(time.time() * 1000),
    }
