"""WebSocket client registry, subscription router, heartbeat, and non-blocking fanout."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional

from fastapi import WebSocket

from backend import config
from backend.db import utc_ms_now
from backend.schemas import DataSource, Exchange, ProvenanceMeta, WSEnvelope

logger = logging.getLogger(__name__)

VALID_TIMEFRAMES = {"1m", "5m", "15m", "1d"}


def sanitize_for_json(obj: Any) -> Any:
    """Recursively replace non-finite floats (NaN/Inf) with None for strict JSON safety."""
    if isinstance(obj, float):
        return obj if math.isfinite(obj) else None
    if isinstance(obj, dict):
        return {k: sanitize_for_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_for_json(v) for v in obj]
    return obj


def safe_json_dumps(data: Any) -> str:
    return json.dumps(sanitize_for_json(data), allow_nan=False, separators=(",", ":"))


@dataclass
class ClientSession:
    ws: WebSocket
    symbol: str = "RELIANCE"
    exchange: str = "NSE"
    timeframe: str = "5m"
    connected_at: float = field(default_factory=time.monotonic)
    last_seen: float = field(default_factory=time.monotonic)
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)

    @property
    def sub_key(self) -> tuple[str, str, str]:
        return (self.symbol, self.exchange, self.timeframe)


class WSManager:
    """Manages /ws/stream connections with non-blocking fanout and 15s heartbeats."""

    def __init__(
        self,
        *,
        on_count_change: Optional[Callable[[int], None]] = None,
        send_timeout_sec: float = 1.5,
        heartbeat_sec: float = float(config.WS_HEARTBEAT_SEC),
    ) -> None:
        self._clients: dict[WebSocket, ClientSession] = {}
        self._lock = asyncio.Lock()
        self._on_count_change = on_count_change
        self._send_timeout_sec = send_timeout_sec
        self._heartbeat_sec = heartbeat_sec
        self._heartbeat_task: Optional[asyncio.Task[None]] = None
        self._seq = 0
        self._meta_provider: Optional[Callable[[], ProvenanceMeta]] = None

    def set_meta_provider(self, provider: Callable[[], ProvenanceMeta]) -> None:
        self._meta_provider = provider

    def _next_seq(self) -> int:
        self._seq += 1
        return self._seq

    def _notify_count(self) -> None:
        if self._on_count_change is not None:
            try:
                self._on_count_change(len(self._clients))
            except Exception:
                pass

    @property
    def client_count(self) -> int:
        return len(self._clients)

    async def start(self) -> None:
        if self._heartbeat_task is None or self._heartbeat_task.done():
            self._heartbeat_task = asyncio.create_task(self._heartbeat_loop(), name="ws-heartbeat")

    async def stop(self) -> None:
        if self._heartbeat_task is not None:
            self._heartbeat_task.cancel()
            try:
                await self._heartbeat_task
            except asyncio.CancelledError:
                pass
            self._heartbeat_task = None
        async with self._lock:
            sockets = list(self._clients.keys())
            self._clients.clear()
        self._notify_count()
        for ws in sockets:
            try:
                await ws.close()
            except Exception:
                pass

    async def connect(
        self,
        ws: WebSocket,
        *,
        symbol: str = "RELIANCE",
        exchange: str = "NSE",
        timeframe: str = "5m",
    ) -> ClientSession:
        await ws.accept()
        canon, _ = config.resolve_symbol_alias(symbol)
        ex = exchange.strip().upper()
        if ex not in ("NSE", "BSE"):
            ex = "NSE"
        tf = timeframe if timeframe in VALID_TIMEFRAMES else "5m"
        session = ClientSession(ws=ws, symbol=canon, exchange=ex, timeframe=tf)
        async with self._lock:
            self._clients[ws] = session
        self._notify_count()
        return session

    async def disconnect(self, ws: WebSocket) -> None:
        async with self._lock:
            removed = self._clients.pop(ws, None) is not None
        if removed:
            self._notify_count()

    async def send_envelope(self, ws: WebSocket, env: WSEnvelope) -> bool:
        session = self._clients.get(ws)
        if session is None:
            return False
        raw = safe_json_dumps(env.model_dump(mode="json"))
        return await self._send_raw(session, raw)

    async def _send_raw(self, session: ClientSession, raw: str) -> bool:
        try:
            async with session.send_lock:
                await asyncio.wait_for(
                    session.ws.send_text(raw), timeout=self._send_timeout_sec
                )
            return True
        except Exception:
            await self.disconnect(session.ws)
            try:
                await session.ws.close()
            except Exception:
                pass
            return False

    async def broadcast_envelope(self, env: WSEnvelope) -> None:
        async with self._lock:
            sessions = list(self._clients.values())
        if not sessions:
            return
        raw = safe_json_dumps(env.model_dump(mode="json"))
        await asyncio.gather(
            *(self._send_raw(s, raw) for s in sessions),
            return_exceptions=True,
        )

    async def broadcast_event(
        self,
        event_type: str,
        payload: dict[str, Any],
        *,
        meta: Optional[ProvenanceMeta] = None,
        source: Optional[DataSource] = None,
    ) -> None:
        if not self._clients:
            return
        resolved_meta = meta or (self._meta_provider() if self._meta_provider else None)
        resolved_src = (
            resolved_meta.source
            if resolved_meta is not None
            else (source or DataSource.HISTORICAL_REPLAY)
        )
        is_live = resolved_meta.is_live if resolved_meta is not None else False
        env = WSEnvelope(
            type=event_type,  # type: ignore[arg-type]
            ts=utc_ms_now(),
            source=resolved_src,
            seq=self._next_seq(),
            is_live=is_live,
            meta=resolved_meta,
            payload=sanitize_for_json(payload),
        )
        await self.broadcast_envelope(env)

    def active_subscriptions(self) -> set[tuple[str, str, str]]:
        return {s.sub_key for s in list(self._clients.values())}

    async def broadcast_candle_updates(
        self,
        fetch_fn: Callable[[str, str, str], Awaitable[Optional[tuple[dict[str, Any], ProvenanceMeta]]]],
    ) -> None:
        """Push deduplicated candle_update events only for active client subscriptions."""
        async with self._lock:
            sessions = list(self._clients.values())
        if not sessions:
            return
        by_key: dict[tuple[str, str, str], list[ClientSession]] = {}
        for s in sessions:
            by_key.setdefault(s.sub_key, []).append(s)
        for (sym, ex, tf), group in by_key.items():
            try:
                res = await fetch_fn(sym, ex, tf)
            except Exception as exc:
                logger.debug("candle_update fetch failed for %s %s %s: %s", sym, ex, tf, exc)
                continue
            if res is None:
                continue
            payload, meta = res
            env = WSEnvelope(
                type="candle_update",
                ts=utc_ms_now(),
                source=meta.source,
                seq=self._next_seq(),
                is_live=meta.is_live,
                meta=meta,
                payload=sanitize_for_json(payload),
            )
            raw = safe_json_dumps(env.model_dump(mode="json"))
            await asyncio.gather(*(self._send_raw(s, raw) for s in group), return_exceptions=True)

    async def handle_client_message(
        self,
        ws: WebSocket,
        raw_text: str,
        *,
        on_subscribe: Optional[Callable[[ClientSession], Awaitable[None]]] = None,
    ) -> None:
        """Process JSON actions from a connected client (`subscribe`, `ping`)."""
        session = self._clients.get(ws)
        if session is None:
            return
        session.last_seen = time.monotonic()
        try:
            msg = json.loads(raw_text)
        except Exception:
            return
        if not isinstance(msg, dict):
            return

        action = str(msg.get("action", "")).strip().lower()
        if action == "ping":
            meta = self._meta_provider() if self._meta_provider else None
            env = WSEnvelope(
                type="heartbeat",
                ts=utc_ms_now(),
                source=meta.source if meta else DataSource.HISTORICAL_REPLAY,
                seq=self._next_seq(),
                is_live=meta.is_live if meta else False,
                meta=meta,
                payload={"pong": True, "ts": utc_ms_now()},
            )
            await self.send_envelope(ws, env)
        elif action == "subscribe":
            raw_sym = str(msg.get("symbol", session.symbol)).strip()
            if raw_sym:
                canon, _ = config.resolve_symbol_alias(raw_sym)
                session.symbol = canon
            raw_ex = str(msg.get("exchange", session.exchange)).strip().upper()
            if raw_ex in ("NSE", "BSE"):
                session.exchange = raw_ex
            raw_tf = str(msg.get("timeframe", msg.get("tf", session.timeframe))).strip()
            if raw_tf in VALID_TIMEFRAMES:
                session.timeframe = raw_tf
            meta = self._meta_provider() if self._meta_provider else None
            ack = WSEnvelope(
                type="status",
                ts=utc_ms_now(),
                source=meta.source if meta else DataSource.HISTORICAL_REPLAY,
                seq=self._next_seq(),
                is_live=meta.is_live if meta else False,
                meta=meta,
                payload={
                    "subscribed": {
                        "symbol": session.symbol,
                        "exchange": session.exchange,
                        "timeframe": session.timeframe,
                    }
                },
            )
            await self.send_envelope(ws, ack)
            if on_subscribe is not None:
                try:
                    await on_subscribe(session)
                except Exception as exc:
                    logger.debug("on_subscribe hook error: %s", exc)

    async def _heartbeat_loop(self) -> None:
        while True:
            await asyncio.sleep(self._heartbeat_sec)
            if not self._clients:
                continue
            meta = self._meta_provider() if self._meta_provider else None
            await self.broadcast_event(
                "heartbeat",
                {"ping": True, "ts": utc_ms_now(), "clients": len(self._clients)},
                meta=meta,
            )
