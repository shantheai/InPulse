"""Integration tests for /api/ai/*, /api/providers, /api/security-master, and /api/fundamentals."""

from __future__ import annotations

from fastapi.testclient import TestClient

from backend.main import create_app


def test_ai_models_and_providers_endpoints(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("INPULSE_DB_PATH", str(tmp_path / "ai_test.db"))
    monkeypatch.setenv("INPULSE_DEFAULT_MODE", "REPLAY")
    app = create_app()
    with TestClient(app) as client:
        r_prov = client.get("/api/providers")
        assert r_prov.status_code == 200
        prov_json = r_prov.json()
        assert prov_json["count"] >= 6
        assert any(p["provider_id"] == "NSE_BHAVCOPY_EOD" for p in prov_json["providers"])

        r_mod = client.get("/api/ai/models")
        assert r_mod.status_code == 200
        mod_json = r_mod.json()
        assert mod_json["has_active_model"] is True
        assert mod_json["purged_cv"]["total_purged_samples"] >= 60

        r_pred = client.get("/api/ai/predict/RELIANCE?exchange=NSE&tf=5m&log=1")
        assert r_pred.status_code == 200
        p = r_pred.json()
        assert p["symbol"] == "RELIANCE"
        assert p["p_bull"] + p["p_bear"] + p["p_side"] == 100
        assert p["action"] in ("BUY", "SELL", "WAIT")
        assert p["logged"] is True

        r_journal = client.get("/api/ai/predictions")
        assert r_journal.status_code == 200
        assert r_journal.json()["summary"]["total"] >= 1

        r_resolve = client.post("/api/ai/predictions/resolve")
        assert r_resolve.status_code == 200
        assert "summary" in r_resolve.json()

        r_sec = client.get("/api/security-master?q=INE002A01018")
        assert r_sec.status_code == 200
        sec_json = r_sec.json()
        assert sec_json["total"] >= 2600
        assert sec_json["items"][0]["symbol"] == "RELIANCE"
        assert sec_json["storage"] == "SQLITE_SECURITY_MASTER"

        r_fund = client.get("/api/fundamentals")
        assert r_fund.status_code == 200
        assert r_fund.json()["count"] >= 40
