"""Zero-dependency ML Training Pipeline with Purged & Embargoed Walk-Forward CV.

Works out-of-the-box in pure Python (no numpy/pandas/lightgbm required!) so the
backend server AND GitHub Actions CI can train, calibrate, validate, version,
and serve real ML predictions via safe JSON artifacts (`model_bundle.json`).

Also supports optional scikit-learn / LightGBM / XGBoost benchmarking when run
inside Google Colab or a local GPU/ML environment.
"""

from __future__ import annotations

import argparse
import json
import math
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from backend.ml.features import (
    FEATURE_NAMES,
    NUM_FEATURES,
    brier3,
    build_triple_barrier_labels,
    clamp,
    extract_feature_matrix,
    fit_scaler,
    purged_embargoed_splits,
    softmax3,
    transform_row,
)

ARTIFACTS_DIR = Path(__file__).resolve().parent / "artifacts"
DEFAULT_BUNDLE_PATH = ARTIFACTS_DIR / "model_bundle.json"
DEFAULT_REGISTRY_PATH = ARTIFACTS_DIR / "model_registry.json"

DEFAULT_TRAIN_SYMBOLS = (
    "RELIANCE",
    "HDFCBANK",
    "ICICIBANK",
    "INFY",
    "TCS",
    "SBIN",
    "LT",
    "ONGC",
    "COALINDIA",
    "NTPC",
)


def _argmax3(p: tuple[float, float, float]) -> int:
    if p[0] >= p[1] and p[0] >= p[2]:
        return 0
    if p[1] >= p[0] and p[1] >= p[2]:
        return 1
    return 2


def _apply_temp(p: tuple[float, float, float], temp: float) -> tuple[float, float, float]:
    eps = 1e-6
    return softmax3(
        math.log(clamp(p[0], eps, 1.0)) / temp,
        math.log(clamp(p[1], eps, 1.0)) / temp,
        math.log(clamp(p[2], eps, 1.0)) / temp,
    )


# ---------- Model 1: L2 Multinomial Logistic Regression ----------
def train_logreg(
    X: list[list[float]], y: list[int], epochs: int = 85, base_lr: float = 0.09, l2: float = 0.08
) -> dict[str, Any]:
    w = [[0.0] * NUM_FEATURES for _ in range(3)]
    b = [0.0, 0.0, 0.0]
    n = len(X)
    if n == 0:
        return {"w": w, "b": b}
    for ep in range(epochs):
        lr = base_lr * (0.25 + 0.75 * 0.5 * (1.0 + math.cos(math.pi * ep / epochs)))
        gw = [[0.0] * NUM_FEATURES for _ in range(3)]
        gb = [0.0, 0.0, 0.0]
        for i in range(n):
            row = X[i]
            tgt = y[i]
            z0 = b[0] + sum(w[0][f] * row[f] for f in range(NUM_FEATURES))
            z1 = b[1] + sum(w[1][f] * row[f] for f in range(NUM_FEATURES))
            z2 = b[2] + sum(w[2][f] * row[f] for f in range(NUM_FEATURES))
            p = softmax3(z0, z1, z2)
            for c in range(3):
                diff = p[c] - (1.0 if tgt == c else 0.0)
                gb[c] += diff
                for f in range(NUM_FEATURES):
                    gw[c][f] += diff * row[f]
        step = lr / n
        for c in range(3):
            b[c] -= step * gb[c]
            for f in range(NUM_FEATURES):
                w[c][f] -= step * (gw[c][f] + l2 * w[c][f])
    return {"w": [[round(v, 6) for v in row] for row in w], "b": [round(v, 6) for v in b]}


def predict_logreg(model: dict[str, Any], row: list[float]) -> tuple[float, float, float]:
    w = model["w"]
    b = model["b"]
    return softmax3(
        b[0] + sum(w[0][f] * row[f] for f in range(NUM_FEATURES)),
        b[1] + sum(w[1][f] * row[f] for f in range(NUM_FEATURES)),
        b[2] + sum(w[2][f] * row[f] for f in range(NUM_FEATURES)),
    )


# ---------- Model 2: Gradient Boosted Decision Stumps ----------
def train_boosted_stumps(
    X: list[list[float]], y: list[int], rounds: int = 27, lr: float = 0.20
) -> list[dict[str, Any]]:
    stumps: list[dict[str, Any]] = []
    n = len(X)
    if n < 20:
        return stumps
    scores = [[0.0, 0.0, 0.0] for _ in range(n)]
    thresholds = (-1.2, -0.6, -0.2, 0.0, 0.2, 0.6, 1.2)
    for r in range(rounds):
        cls = r % 3
        residuals = [
            (1.0 if y[i] == cls else 0.0) - softmax3(scores[i][0], scores[i][1], scores[i][2])[cls]
            for i in range(n)
        ]
        best_err = float("inf")
        best: dict[str, Any] | None = None
        for f in range(NUM_FEATURES):
            col = [X[i][f] for i in range(n)]
            for th in thresholds:
                l_sum = r_sum = 0.0
                l_cnt = r_cnt = 0
                for i in range(n):
                    if col[i] <= th:
                        l_sum += residuals[i]
                        l_cnt += 1
                    else:
                        r_sum += residuals[i]
                        r_cnt += 1
                if l_cnt < 5 or r_cnt < 5:
                    continue
                lv = l_sum / (l_cnt + 3.0)
                rv = r_sum / (r_cnt + 3.0)
                err = 0.0
                for i in range(n):
                    d = residuals[i] - (lv if col[i] <= th else rv)
                    err += d * d
                if err < best_err:
                    best_err = err
                    best = {
                        "cls": cls,
                        "feature": f,
                        "threshold": th,
                        "left_val": round(lv * lr, 6),
                        "right_val": round(rv * lr, 6),
                    }
        if best is None:
            continue
        stumps.append(best)
        bf, bth, blv, brv, bc = best["feature"], best["threshold"], best["left_val"], best["right_val"], best["cls"]
        for i in range(n):
            scores[i][bc] += blv if X[i][bf] <= bth else brv
    return stumps


def predict_boosted(stumps: list[dict[str, Any]], row: list[float]) -> tuple[float, float, float]:
    s = [0.0, 0.0, 0.0]
    for st in stumps:
        s[st["cls"]] += st["left_val"] if row[st["feature"]] <= st["threshold"] else st["right_val"]
    return softmax3(s[0], s[1], s[2])


# ---------- Model 3: Regularized Gaussian Naive Bayes ----------
def train_gnb(X: list[list[float]], y: list[int]) -> dict[str, Any]:
    n = max(1, len(X))
    counts = [0, 0, 0]
    means = [[0.0] * NUM_FEATURES for _ in range(3)]
    vars_ = [[1.0] * NUM_FEATURES for _ in range(3)]
    for i, row in enumerate(X):
        c = y[i]
        counts[c] += 1
        for f in range(NUM_FEATURES):
            means[c][f] += row[f]
    for c in range(3):
        denom = max(1, counts[c])
        means[c] = [v / denom for v in means[c]]
    for i, row in enumerate(X):
        c = y[i]
        for f in range(NUM_FEATURES):
            d = row[f] - means[c][f]
            vars_[c][f] += d * d
    for c in range(3):
        denom = max(1, counts[c])
        vars_[c] = [max(0.45, v / denom + 0.35) for v in vars_[c]]
    log_priors = [round(math.log((cnt + 1.0) / (n + 3.0)), 6) for cnt in counts]
    return {
        "log_priors": log_priors,
        "means": [[round(v, 6) for v in row] for row in means],
        "vars": [[round(v, 6) for v in row] for row in vars_],
    }


def predict_gnb(model: dict[str, Any], row: list[float]) -> tuple[float, float, float]:
    z = [0.0, 0.0, 0.0]
    for c in range(3):
        ll = model["log_priors"][c]
        mc = model["means"][c]
        vc = model["vars"][c]
        for f in range(NUM_FEATURES):
            d = row[f] - mc[f]
            ll += -0.14 * (math.log(vc[f]) + (d * d) / vc[f])
        z[c] = ll
    return softmax3(z[0], z[1], z[2])


def fetch_yahoo_bars_for_training(symbol: str, interval: str = "5m", range_str: str = "1mo") -> list[dict[str, float]]:
    """Fetch real free public historical bars from Yahoo Finance v8 chart API."""
    ysym = f"{symbol.upper()}.NS"
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(ysym)}?interval={interval}&range={range_str}&includePrePost=false"
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    raw = urllib.request.urlopen(req, timeout=12).read().decode("utf-8", "ignore")
    data = json.loads(raw)
    res = data["chart"]["result"][0]
    ts = res.get("timestamp") or []
    q = res["indicators"]["quote"][0]
    bars: list[dict[str, float]] = []
    for i, t in enumerate(ts):
        o = q["open"][i]
        h = q["high"][i]
        lo = q["low"][i]
        c = q["close"][i]
        v = q["volume"][i]
        if None in (o, h, lo, c) or float(c) <= 0:
            continue
        bars.append({
            "time": float(t),
            "open": float(o),
            "high": float(h),
            "low": float(lo),
            "close": float(c),
            "volume": float(v or 1.0),
        })
    return bars


def build_dataset_from_bar_groups(
    groups: list[tuple[str, list[dict[str, float]]]], horizon: int = 3
) -> tuple[list[list[float]], list[int], list[str]]:
    """Extract leak-free causal samples per symbol first, then concatenate chronologically."""
    # Sort each symbol's bars strictly by time; interleave only if single symbol or concat in order
    samples: list[tuple[float, list[float], int, str]] = []
    for sym, bars in groups:
        if len(bars) < 60:
            continue
        bars_sorted = sorted(bars, key=lambda b: b.get("time", 0.0))
        feats, atr = extract_feature_matrix(bars_sorted)
        labels = build_triple_barrier_labels(bars_sorted, atr, horizon=horizon)
        for i, lbl in enumerate(labels):
            if lbl >= 0:
                t = float(bars_sorted[i].get("time", i))
                samples.append((t, feats[i], lbl, sym))
    # Strict chronological ordering across the pooled dataset prevents cross-stock lookahead
    samples.sort(key=lambda s: s[0])
    X = [s[1] for s in samples]
    y = [s[2] for s in samples]
    syms = [s[3] for s in samples]
    return X, y, syms


def train_and_promote(
    bar_groups: list[tuple[str, list[dict[str, float]]]],
    horizon: int = 3,
    n_splits: int = 4,
    embargo_pct: float = 0.02,
    data_source: str = "YAHOO_5M_HISTORICAL",
    bundle_path: Path = DEFAULT_BUNDLE_PATH,
    registry_path: Path = DEFAULT_REGISTRY_PATH,
    force_promote: bool = False,
) -> dict[str, Any]:
    """Train 3-model pure-Python ensemble with purged/embargoed walk-forward CV & Brier promotion gate."""
    X_raw, y, syms = build_dataset_from_bar_groups(bar_groups, horizon=horizon)
    if len(X_raw) < 120:
        raise ValueError(f"Need >=120 labeled samples for purged CV; got {len(X_raw)}")

    num_syms = max(1, len(set(syms)))
    effective_purge_rows = horizon * num_syms
    splits = purged_embargoed_splits(
        len(X_raw),
        horizon_bars=effective_purge_rows,
        n_splits=n_splits,
        embargo_pct=embargo_pct,
    )
    if not splits:
        raise ValueError("Unable to construct valid purged/embargoed folds from dataset")

    fold_reports: list[dict[str, Any]] = []
    oof_preds: list[tuple[int, tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]] = []
    m_brier = [0.0, 0.0, 0.0]
    m_corr = [0, 0, 0]
    total_oof = 0
    total_purged = 0

    for sp in splits:
        tr_idx = sp["train_idx"]
        va_idx = sp["val_idx"]
        total_purged += sp["purged_count"]

        X_tr_raw = [X_raw[i] for i in tr_idx]
        y_tr = [y[i] for i in tr_idx]
        means, stds = fit_scaler(X_tr_raw)
        X_tr = [transform_row(r, means, stds) for r in X_tr_raw]

        lr_m = train_logreg(X_tr, y_tr, epochs=60)
        bo_m = train_boosted_stumps(X_tr, y_tr, rounds=21)
        gn_m = train_gnb(X_tr, y_tr)

        f_corr = [0, 0, 0]
        f_brier = [0.0, 0.0, 0.0]
        for idx in va_idx:
            xs = transform_row(X_raw[idx], means, stds)
            yt = y[idx]
            p_lr = predict_logreg(lr_m, xs)
            p_bo = predict_boosted(bo_m, xs)
            p_gn = predict_gnb(gn_m, xs)
            oof_preds.append((yt, p_lr, p_bo, p_gn))
            for m, pm in enumerate((p_lr, p_bo, p_gn)):
                b = brier3(pm, yt)
                f_brier[m] += b
                m_brier[m] += b
                if _argmax3(pm) == yt:
                    f_corr[m] += 1
                    m_corr[m] += 1
            total_oof += 1

        vn = max(1, len(va_idx))
        fold_reports.append({
            "fold": sp["fold"],
            "train_size": len(tr_idx),
            "val_size": len(va_idx),
            "purged_count": sp["purged_count"],
            "embargo_bars": sp["embargo_bars"],
            "logreg_brier": round(f_brier[0] / vn, 4),
            "boost_brier": round(f_brier[1] / vn, 4),
            "gnb_brier": round(f_brier[2] / vn, 4),
            "logreg_acc": round(f_corr[0] / vn, 4),
            "boost_acc": round(f_corr[1] / vn, 4),
            "gnb_acc": round(f_corr[2] / vn, 4),
        })

    # Brier-optimal stacking weights from purged out-of-fold predictions
    avg_briers = [b / max(1, total_oof) for b in m_brier]
    min_b = min(avg_briers)
    exp_w = [math.exp(-6.0 * (b - min_b)) for b in avg_briers]
    sum_w = sum(exp_w) or 1.0
    weights = [clamp(w / sum_w, 0.10, 0.60) for w in exp_w]
    sum_cw = sum(weights) or 1.0
    weights = [round(w / sum_cw, 4) for w in weights]

    # Temperature calibration minimizing purged OOF Brier score
    best_temp = 1.0
    best_brier = 999.0
    for temp in (0.7, 0.85, 1.0, 1.15, 1.35, 1.6):
        bs = 0.0
        for yt, p_lr, p_bo, p_gn in oof_preds:
            p_raw = (
                weights[0] * p_lr[0] + weights[1] * p_bo[0] + weights[2] * p_gn[0],
                weights[0] * p_lr[1] + weights[1] * p_bo[1] + weights[2] * p_gn[1],
                weights[0] * p_lr[2] + weights[1] * p_bo[2] + weights[2] * p_gn[2],
            )
            bs += brier3(_apply_temp(p_raw, temp), yt)
        avg = bs / max(1, total_oof)
        if avg < best_brier:
            best_brier = avg
            best_temp = temp

    ens_corr = 0
    for yt, p_lr, p_bo, p_gn in oof_preds:
        p_raw = (
            weights[0] * p_lr[0] + weights[1] * p_bo[0] + weights[2] * p_gn[0],
            weights[0] * p_lr[1] + weights[1] * p_bo[1] + weights[2] * p_gn[1],
            weights[0] * p_lr[2] + weights[1] * p_bo[2] + weights[2] * p_gn[2],
        )
        if _argmax3(_apply_temp(p_raw, best_temp)) == yt:
            ens_corr += 1

    # Retrain final full bundle on all labeled samples
    f_means, f_stds = fit_scaler(X_raw)
    X_full = [transform_row(r, f_means, f_stds) for r in X_raw]
    final_lr = train_logreg(X_full, y, epochs=85)
    final_bo = train_boosted_stumps(X_full, y, rounds=27)
    final_gn = train_gnb(X_full, y)

    version = datetime.now(timezone.utc).strftime("v%Y%m%d-%H%M%S")
    uniform_brier = 0.6667
    class_counts = [sum(1 for v in y if v == c) for c in range(3)]
    bundle: dict[str, Any] = {
        "model_version": version,
        "trained_at": datetime.now(timezone.utc).isoformat(),
        "data_source": data_source,
        "symbols_trained": sorted(set(syms)),
        "horizon_bars": horizon,
        "feature_names": list(FEATURE_NAMES),
        "sample_count": len(X_raw),
        "class_distribution": {"BUY": class_counts[0], "SELL": class_counts[1], "WAIT": class_counts[2]},
        "scaler": {
            "means": [round(v, 6) for v in f_means],
            "stds": [round(v, 6) for v in f_stds],
        },
        "models": {
            "logistic_regression": final_lr,
            "boosted_stumps": final_bo,
            "gaussian_naive_bayes": final_gn,
        },
        "ensemble": {
            "model_order": ["logistic_regression", "boosted_stumps", "gaussian_naive_bayes"],
            "weights": weights,
            "temperature": best_temp,
        },
        "purged_cv": {
            "n_splits": len(splits),
            "total_oof_samples": total_oof,
            "total_purged_samples": total_purged,
            "embargo_pct": embargo_pct,
            "embargo_bars": splits[0]["embargo_bars"],
            "ensemble_accuracy": round(ens_corr / max(1, total_oof), 4),
            "ensemble_brier": round(best_brier, 4),
            "uniform_baseline_brier": uniform_brier,
            "brier_skill_pct": round(((uniform_brier - best_brier) / uniform_brier) * 100.0, 2),
            "per_model": {
                "logistic_regression": {"accuracy": round(m_corr[0] / max(1, total_oof), 4), "brier": round(avg_briers[0], 4), "weight": weights[0]},
                "boosted_stumps": {"accuracy": round(m_corr[1] / max(1, total_oof), 4), "brier": round(avg_briers[1], 4), "weight": weights[1]},
                "gaussian_naive_bayes": {"accuracy": round(m_corr[2] / max(1, total_oof), 4), "brier": round(avg_briers[2], 4), "weight": weights[2]},
            },
            "folds": fold_reports,
        },
    }

    # Promotion gate: only replace incumbent if OOF purged Brier score improves (or force_promote=True)
    incumbent_brier: float | None = None
    promoted = True
    if bundle_path.exists() and not force_promote:
        try:
            old = json.loads(bundle_path.read_text(encoding="utf-8"))
            incumbent_brier = float(old["purged_cv"]["ensemble_brier"])
            if best_brier >= incumbent_brier:
                promoted = False
        except Exception:
            promoted = True

    bundle_path.parent.mkdir(parents=True, exist_ok=True)
    if promoted:
        bundle_path.write_text(json.dumps(bundle, indent=2), encoding="utf-8")

    reg_entry = {
        "model_version": version,
        "trained_at": bundle["trained_at"],
        "promoted": promoted,
        "ensemble_brier": round(best_brier, 4),
        "incumbent_brier": incumbent_brier,
        "ensemble_accuracy": bundle["purged_cv"]["ensemble_accuracy"],
        "brier_skill_pct": bundle["purged_cv"]["brier_skill_pct"],
        "sample_count": len(X_raw),
        "symbols_count": len(bundle["symbols_trained"]),
        "n_splits": len(splits),
        "total_purged_samples": total_purged,
        "data_source": data_source,
    }
    history: list[dict[str, Any]] = []
    if registry_path.exists():
        try:
            history = json.loads(registry_path.read_text(encoding="utf-8")).get("history", [])
        except Exception:
            history = []
    history.insert(0, reg_entry)
    registry_path.write_text(
        json.dumps({"active_version": version if promoted else (history[1]["model_version"] if len(history) > 1 else version), "history": history[:25]}, indent=2),
        encoding="utf-8",
    )
    return reg_entry


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train InPulse pure-Python ML bundle with Purged & Embargoed CV.")
    parser.add_argument("--horizon", type=int, default=3, help="Bars ahead (3 x 5m = 15m default)")
    parser.add_argument("--splits", type=int, default=4, help="Walk-forward purged CV folds")
    parser.add_argument("--force", action="store_true", help="Force promote bundle over incumbent")
    parser.add_argument("--range", dest="range_str", default="1mo", help="Yahoo historical range (e.g. 5d, 1mo)")
    args = parser.parse_args()

    groups: list[tuple[str, list[dict[str, float]]]] = []
    for sym in DEFAULT_TRAIN_SYMBOLS:
        try:
            b = fetch_yahoo_bars_for_training(sym, interval="5m", range_str=args.range_str)
            print(f"Fetched {sym}: {len(b)} real 5m bars")
            if b:
                groups.append((sym, b))
        except Exception as exc:
            print(f"Skip {sym}: {exc}")

    entry = train_and_promote(groups, horizon=args.horizon, n_splits=args.splits, force_promote=args.force)
    print(json.dumps(entry, indent=2))
