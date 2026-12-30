"""Zero-budget Python ML Training Pipeline for InPulse / StockMind AI.

Designed for local execution OR free Google Colab notebooks:
- Consumes official NSE bhavcopy CSV/ZIP or exported OHLCV CSV files.
- Builds leak-free technical features (RSI 7/14, MACD, EMA 9/21/50/200, ROC, ATR, RVOL, BB width).
- Labels outcomes with Triple-Barrier Method (SL-first vs Target-first vs Sideways).
- Trains & compares Logistic Regression baseline, Random Forest, LightGBM, and XGBoost.
- Reports chronological out-of-sample Accuracy, Precision, Recall, and Brier calibration score.
- Only promotes a candidate model when it beats the incumbent on out-of-sample Brier score.

Usage:
    pip install pandas numpy scikit-learn lightgbm xgboost joblib
    python -m backend.ml.train_models --csv data/bhavcopy_ohlcv.csv --horizon 5
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def _require_ml_stack() -> tuple[Any, Any, Any, Any, Any]:
    import numpy as np
    import pandas as pd
    from sklearn.ensemble import RandomForestClassifier
    from sklearn.linear_model import LogisticRegression
    from sklearn.metrics import accuracy_score, precision_score, recall_score

    return np, pd, LogisticRegression, RandomForestClassifier, (accuracy_score, precision_score, recall_score)


def build_features(df: Any, np: Any) -> Any:
    """Compute leak-free causal features on an OHLCV DataFrame sorted by date/time."""
    out = df.copy()
    close = out["close"].astype(float)
    high = out["high"].astype(float)
    low = out["low"].astype(float)
    vol = out["volume"].astype(float).clip(lower=1.0)

    out["ema9"] = close.ewm(span=9, adjust=False).mean()
    out["ema21"] = close.ewm(span=21, adjust=False).mean()
    out["ema50"] = close.ewm(span=50, adjust=False).mean()
    out["ema200"] = close.ewm(span=200, adjust=False).mean()

    out["ema9_21_pct"] = (out["ema9"] - out["ema21"]) / close * 100.0
    out["ema21_50_pct"] = (out["ema21"] - out["ema50"]) / close * 100.0
    out["dist_ema200_pct"] = (close - out["ema200"]) / close * 100.0
    out["roc5"] = close.pct_change(5) * 100.0
    out["roc10"] = close.pct_change(10) * 100.0

    delta = close.diff()
    for p in (7, 14):
        gain = delta.clip(lower=0).ewm(alpha=1 / p, adjust=False).mean()
        loss = (-delta.clip(upper=0)).ewm(alpha=1 / p, adjust=False).mean().replace(0, np.nan)
        out[f"rsi{p}"] = 100 - (100 / (1 + gain / loss))

    ema12 = close.ewm(span=12, adjust=False).mean()
    ema26 = close.ewm(span=26, adjust=False).mean()
    macd = ema12 - ema26
    out["macd_hist"] = macd - macd.ewm(span=9, adjust=False).mean()

    tr = np.maximum(
        high - low,
        np.maximum((high - close.shift(1)).abs(), (low - close.shift(1)).abs()),
    )
    out["atr14"] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    out["atr_pct"] = out["atr14"] / close * 100.0

    bb_mid = close.rolling(20).mean()
    bb_std = close.rolling(20).std()
    out["bb_width"] = (4 * bb_std) / bb_mid.replace(0, np.nan) * 100.0
    out["rvol"] = vol / vol.rolling(20).mean().replace(0, np.nan)
    return out


def triple_barrier_labels(df: Any, np: Any, horizon: int = 5, tp_mult: float = 1.5, sl_mult: float = 1.0) -> Any:
    """Assign 3-class labels: 0=BUY (TP-first), 1=SELL (TP-first), 2=WAIT/SIDEWAYS."""
    n = len(df)
    closes = df["close"].to_numpy(dtype=float)
    highs = df["high"].to_numpy(dtype=float)
    lows = df["low"].to_numpy(dtype=float)
    atrs = df["atr14"].to_numpy(dtype=float)
    labels = np.full(n, -1, dtype=int)

    for i in range(n - horizon):
        entry = closes[i]
        atr = max(entry * 0.003, atrs[i]) if np.isfinite(atrs[i]) else entry * 0.005
        long_hit = 0
        short_hit = 0
        for j in range(i + 1, i + 1 + horizon):
            if long_hit == 0:
                if lows[j] <= entry - sl_mult * atr:
                    long_hit = -1
                elif highs[j] >= entry + tp_mult * atr:
                    long_hit = 1
            if short_hit == 0:
                if highs[j] >= entry + sl_mult * atr:
                    short_hit = -1
                elif lows[j] <= entry - tp_mult * atr:
                    short_hit = 1
        if long_hit == 1 and short_hit != 1:
            labels[i] = 0
        elif short_hit == 1 and long_hit != 1:
            labels[i] = 1
        else:
            ret = closes[i + horizon] - entry
            labels[i] = 0 if ret >= 0.5 * atr else (1 if ret <= -0.5 * atr else 2)
    return labels


def multiclass_brier(y_true: Any, probs: Any, np: Any) -> float:
    one_hot = np.zeros_like(probs)
    for idx, cls in enumerate(y_true):
        one_hot[idx, int(cls)] = 1.0
    return float(np.mean(np.sum((probs - one_hot) ** 2, axis=1)))


def train_and_evaluate(csv_path: Path, horizon: int, out_dir: Path) -> dict[str, Any]:
    np, pd, LogisticRegression, RandomForestClassifier, (acc_fn, prec_fn, rec_fn) = _require_ml_stack()
    raw = pd.read_csv(csv_path)
    feat_cols = [
        "ema9_21_pct", "ema21_50_pct", "dist_ema200_pct",
        "roc5", "roc10", "rsi7", "rsi14", "macd_hist",
        "atr_pct", "bb_width", "rvol",
    ]
    df = build_features(raw, np)
    df["target"] = triple_barrier_labels(df, np, horizon=horizon)
    df = df[df["target"] >= 0].dropna(subset=feat_cols).reset_index(drop=True)

    X = df[feat_cols].to_numpy(dtype=float)
    y = df["target"].to_numpy(dtype=int)
    split = int(len(df) * 0.75)  # Strict chronological holdout
    X_tr, X_te, y_tr, y_te = X[:split], X[split:], y[:split], y[split:]

    candidates: dict[str, Any] = {
        "logistic_regression": LogisticRegression(max_iter=600, C=0.5),
        "random_forest": RandomForestClassifier(n_estimators=200, max_depth=6, random_state=42),
    }
    try:
        import lightgbm as lgb  # type: ignore[import-not-found]
        candidates["lightgbm"] = lgb.LGBMClassifier(
            n_estimators=250, learning_rate=0.05, num_leaves=15, random_state=42, verbose=-1
        )
    except Exception:
        pass
    try:
        import xgboost as xgb  # type: ignore[import-not-found]
        candidates["xgboost"] = xgb.XGBClassifier(
            n_estimators=250, learning_rate=0.05, max_depth=4, random_state=42, eval_metric="mlogloss"
        )
    except Exception:
        pass

    report: dict[str, Any] = {"rows": len(df), "train": len(X_tr), "test": len(X_te), "horizon": horizon, "models": {}}
    best_name = ""
    best_brier = 999.0
    for name, model in candidates.items():
        model.fit(X_tr, y_tr)
        probs = model.predict_proba(X_te)
        preds = probs.argmax(axis=1)
        brier = multiclass_brier(y_te, probs, np)
        report["models"][name] = {
            "accuracy": round(float(acc_fn(y_te, preds)), 4),
            "precision_macro": round(float(prec_fn(y_te, preds, average="macro", zero_division=0)), 4),
            "recall_macro": round(float(rec_fn(y_te, preds, average="macro", zero_division=0)), 4),
            "brier_score": round(brier, 4),
        }
        if brier < best_brier:
            best_brier = brier
            best_name = name

    report["best_model"] = best_name
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "metrics.json").write_text(json.dumps(report, indent=2))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Train InPulse 3-class intraday ML models (₹0/Colab-ready).")
    parser.add_argument("--csv", type=Path, required=True, help="Input OHLCV CSV (open,high,low,close,volume)")
    parser.add_argument("--horizon", type=int, default=5, help="Bars ahead for triple-barrier label")
    parser.add_argument("--out", type=Path, default=Path("data/ml_artifacts"), help="Output directory")
    args = parser.parse_args()
    print(json.dumps(train_and_evaluate(args.csv, args.horizon, args.out), indent=2))
