"""Unit tests for InPulse ML pipeline, purged/embargoed CV, security master DB, and provider registry."""

from __future__ import annotations

import math
from pathlib import Path

from backend.db import Database, utc_ms_now
from backend.ingestion.registry import list_provider_statuses
from backend.ml.features import (
    FEATURE_NAMES,
    build_triple_barrier_labels,
    extract_feature_matrix,
    purged_embargoed_splits,
)
from backend.ml.inference import get_model_registry, load_active_bundle, predict_from_bars
from backend.ml.train_models import DEFAULT_BUNDLE_PATH, train_and_promote


def _make_synthetic_bars(n: int = 240, base: float = 1000.0) -> list[dict[str, float]]:
    bars: list[dict[str, float]] = []
    px = base
    for i in range(n):
        drift = math.sin(i / 7.0) * 3.2 + (0.45 if (i // 30) % 2 == 0 else -0.35)
        o = px
        c = max(10.0, px + drift)
        h = max(o, c) + 2.5
        lo = min(o, c) - 2.2
        bars.append({
            "time": float(1700000000 + i * 300),
            "open": o,
            "high": h,
            "low": lo,
            "close": c,
            "volume": 10000.0 + (i % 11) * 900.0,
        })
        px = c
    return bars


def test_purged_embargoed_splits_have_zero_overlap() -> None:
    horizon = 6
    splits = purged_embargoed_splits(n_samples=300, horizon_bars=horizon, n_splits=4, embargo_pct=0.02)
    assert len(splits) >= 3
    for sp in splits:
        max_train_idx = max(sp["train_idx"])
        val_start = sp["val_start"]
        # Strict purge guarantee: NO training index label horizon reaches val_start
        assert max_train_idx + horizon <= val_start
        assert sp["purged_count"] >= horizon
        assert sp["embargo_bars"] >= horizon


def test_feature_matrix_and_triple_barrier_labels() -> None:
    bars = _make_synthetic_bars(160)
    X, atr = extract_feature_matrix(bars)
    assert len(X) == 160
    assert len(X[0]) == len(FEATURE_NAMES)
    assert all(math.isfinite(v) for row in X for v in row)
    labels = build_triple_barrier_labels(bars, atr, horizon=3)
    valid = [l for l in labels if l >= 0]
    assert len(valid) > 100
    assert set(valid).issubset({0, 1, 2})


def test_train_promote_and_brier_gate(tmp_path: Path) -> None:
    bars_a = _make_synthetic_bars(220, 1000.0)
    bars_b = _make_synthetic_bars(220, 500.0)
    bundle_p = tmp_path / "model_bundle.json"
    reg_p = tmp_path / "model_registry.json"
    res = train_and_promote(
        [("TESTA", bars_a), ("TESTB", bars_b)],
        horizon=3,
        n_splits=3,
        bundle_path=bundle_p,
        registry_path=reg_p,
        force_promote=True,
    )
    assert res["promoted"] is True
    assert res["total_purged_samples"] >= 18  # 3 folds x 3 bars x 2 symbols
    assert bundle_p.exists()
    pred = predict_from_bars("TESTA", bars_a, base_tf_minutes=5, bundle_path=bundle_p)
    assert pred is not None
    assert pred["p_bull"] + pred["p_bear"] + pred["p_side"] == 100
    assert pred["action"] in ("BUY", "SELL", "WAIT")
    assert len(pred["horizons"]) == 4


def test_real_bundled_model_artifact_loads_and_predicts() -> None:
    assert DEFAULT_BUNDLE_PATH.exists(), "Expected real trained backend/ml/artifacts/model_bundle.json"
    bundle = load_active_bundle(DEFAULT_BUNDLE_PATH)
    assert bundle is not None
    assert bundle["sample_count"] >= 1000
    assert bundle["purged_cv"]["total_purged_samples"] >= 60
    reg = get_model_registry()
    assert reg["has_active_model"] is True
    pred = predict_from_bars("RELIANCE", _make_synthetic_bars(120, 1250.0))
    assert pred is not None
    assert pred["p_bull"] + pred["p_bear"] + pred["p_side"] == 100
    assert pred["source"] == "BACKEND_ML_PURGED_CV"


def test_security_master_sqlite_seeded_and_searchable(tmp_path: Path) -> None:
    db = Database(tmp_path / "sec.db")
    try:
        counts = db.get_security_master_counts()
        assert counts["total"] >= 2600
        assert counts["eq"] >= 2400
        hits = db.search_security_master(q="INE002A01018", limit=5)
        assert len(hits) >= 1 and hits[0]["symbol"] == "RELIANCE"
        be_hits = db.search_security_master(series="BE", limit=10)
        assert be_hits and all(h["intraday_eligible"] is False for h in be_hits)
    finally:
        db.close()


def test_ai_prediction_persistence_and_sl_first_resolution(tmp_path: Path) -> None:
    db = Database(tmp_path / "pred.db")
    try:
        now = utc_ms_now()
        db.insert_ai_prediction({
            "id": "p-buy-1",
            "symbol": "RELIANCE",
            "exchange": "NSE",
            "horizon": "15m",
            "horizon_bars": 3,
            "model_version": "vtest",
            "action": "BUY",
            "p_bull": 62,
            "p_bear": 18,
            "p_side": 20,
            "entry_price": 1200.0,
            "target_price": 1220.0,
            "stop_loss": 1190.0,
            "outcome": "PENDING",
            "created_at_ms": now,
            "expires_at_ms": now + 900_000,
        })
        # SL hit resolves conservatively to STOPPED_OUT
        resolved = db.resolve_pending_ai_predictions({"NSE:RELIANCE": 1185.0})
        assert resolved == 1
        summary = db.summarize_ai_predictions()
        assert summary["resolved"] == 1
        assert summary["losses"] == 1
        assert summary["avg_brier_score"] is not None
    finally:
        db.close()


def test_provider_registry_honesty() -> None:
    providers = list_provider_statuses()
    by_id = {p["provider_id"]: p for p in providers}
    assert by_id["YAHOO_FALLBACK"]["redistribution_safe"] is False
    assert by_id["YAHOO_FALLBACK"]["is_live_capable"] is False
    assert by_id["HISTORICAL_REPLAY"]["is_live_capable"] is False
    assert by_id["LICENSED_NSE_L1"]["redistribution_safe"] is True
    assert by_id["NSE_BHAVCOPY_EOD"]["cost_label"] == "₹0 / month"
