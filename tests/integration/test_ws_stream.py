"""Integration tests for WebSocket /ws/stream lifecycle, ping/pong, subscribe, and provenance."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.main import create_app
from backend.schemas import WSEnvelope


def test_ws_stream_connect_ping_subscribe_and_disconnect(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db_file = tmp_path / "ws_test.db"
    monkeypatch.setenv("INPULSE_DB_PATH", str(db_file))
    monkeypatch.setenv("INPULSE_DEFAULT_MODE", "REPLAY")
    app = create_app()

    with TestClient(app) as client:
        with client.websocket_connect("/ws/stream") as ws:
            # 1. Receives initial status envelope
            msg1 = ws.receive_json()
            env1 = WSEnvelope(**msg1)
            assert env1.type == "status"
            assert env1.is_live is False
            assert env1.meta is not None

            # 2. Receives tick_batch envelope (may be preceded by hub startup status frame)
            env2 = None
            for _ in range(5):
                m = ws.receive_json()
                e = WSEnvelope(**m)
                assert e.is_live is False
                assert e.meta is not None
                if e.type == "tick_batch":
                    env2 = e
                    break
            assert env2 is not None
            assert len(env2.payload.get("quotes", [])) >= 40

            # 3. Ping -> heartbeat pong
            ws.send_json({"action": "ping"})
            pong_env = None
            for _ in range(10):
                m = ws.receive_json()
                e = WSEnvelope(**m)
                if e.type == "heartbeat" and e.payload.get("pong") is True:
                    pong_env = e
                    break
            assert pong_env is not None
            assert pong_env.is_live is False

            # 4. Subscribe switch (with TATAMOTORS -> TMPV alias!)
            ws.send_json({"action": "subscribe", "symbol": "TATAMOTORS", "exchange": "NSE", "timeframe": "15m"})
            sub_ack = None
            candle_ev = None
            for _ in range(15):
                m = ws.receive_json()
                e = WSEnvelope(**m)
                if e.type == "status" and "subscribed" in e.payload:
                    sub_ack = e
                if e.type == "candle_update" and e.payload.get("symbol") == "TMPV":
                    candle_ev = e
                if sub_ack is not None and candle_ev is not None:
                    break
            assert sub_ack is not None
            assert sub_ack.payload["subscribed"] == {
                "symbol": "TMPV",
                "exchange": "NSE",
                "timeframe": "15m",
            }
            assert candle_ev is not None
            assert candle_ev.payload["tf"] == "15m"
            assert candle_ev.is_live is False

        # After clean disconnect, client count drops back to 0
        health = client.get("/api/health").json()
        assert health["ws_clients"] == 0
