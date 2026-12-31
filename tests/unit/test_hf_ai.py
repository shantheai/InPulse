"""Unit & integration tests for Hugging Face AI integration (huggingface_hub + REST endpoints)."""

from __future__ import annotations

from fastapi.testclient import TestClient

from backend.main import create_app
from backend.services.hf_ai import (
    DEFAULT_LLM_MODEL,
    DEFAULT_SENTIMENT_MODEL,
    analyze_headlines_finbert,
    analyze_stock_with_llm,
    get_hf_status,
)


def test_hf_status_honest_without_token(monkeypatch) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    st = get_hf_status()
    assert st["sdk_installed"] is True
    assert st["configured"] is False
    assert st["token_source"] == "NOT_SET"
    assert st["default_sentiment_model"] == DEFAULT_SENTIMENT_MODEL
    assert st["default_llm_model"] == DEFAULT_LLM_MODEL
    assert len(st["available_llm_models"]) >= 4


def test_hf_calls_fail_honestly_without_token(monkeypatch) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    s = analyze_headlines_finbert(["Reliance wins Rs 5000 crore order"])
    assert s["ok"] is False
    assert s["error"] == "HF_TOKEN_REQUIRED"

    a = analyze_stock_with_llm("RELIANCE", {"ltp": 1220})
    assert a["ok"] is False
    assert a["error"] == "HF_TOKEN_REQUIRED"


def test_hf_rest_endpoints(monkeypatch, tmp_path) -> None:
    monkeypatch.delenv("HF_TOKEN", raising=False)
    monkeypatch.setenv("INPULSE_DB_PATH", str(tmp_path / "hf_api.db"))
    monkeypatch.setenv("INPULSE_DEFAULT_MODE", "REPLAY")
    app = create_app()
    with TestClient(app) as client:
        r_st = client.get("/api/ai/hf/status")
        assert r_st.status_code == 200
        assert r_st.json()["sdk_installed"] is True
        assert r_st.json()["configured"] is False

        r_sent = client.post("/api/ai/hf/sentiment", json={"symbol": "RELIANCE", "headlines": ["TCS wins $1B deal"]})
        assert r_sent.status_code == 401
        assert r_sent.json()["error"] == "HF_TOKEN_REQUIRED"

        r_an = client.post("/api/ai/hf/analyze", json={"symbol": "RELIANCE"})
        assert r_an.status_code == 401
        assert r_an.json()["error"] == "HF_TOKEN_REQUIRED"
