"""Shared fixtures, isolated server harness, wsproto WS client, and browser guards for IN-PULSE E2E tests."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.parse import urlparse

import httpx
import pytest
from wsproto import ConnectionType, WSConnection
from wsproto.events import (
    AcceptConnection,
    BytesMessage,
    CloseConnection,
    Ping,
    Pong,
    RejectConnection,
    Request,
    TextMessage,
)

# ---------------------------------------------------------------------------
# Environment & Playwright Bootstrap
# ---------------------------------------------------------------------------
PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
DEFAULT_SCREENSHOT_DIR = Path(
    os.environ.get("INPULSE_SCREENSHOT_DIR", str(Path(__file__).parent / "screenshots"))
)
DETERMINISTIC_PORT = int(os.environ.get("INPULSE_E2E_PORT", "8011"))
LIVE_PORT = int(os.environ.get("INPULSE_E2E_LIVE_PORT", "8012"))
RESTART_PORT = int(os.environ.get("INPULSE_E2E_RESTART_PORT", "8013"))
REPLAY_SEED = int(os.environ.get("INPULSE_REPLAY_SEED", "20261229"))

os.environ.setdefault("PLAYWRIGHT_BROWSERS_PATH", "/opt/ms-playwright")

# Fallback if .venv lacks playwright while the matching CPython 3.12 system site-packages has it
_SYS_SITE_FALLBACK = "/opt/pyenv/versions/3.12.16/lib/python3.12/site-packages"
try:
    import playwright  # noqa: F401
except ImportError:
    if Path(_SYS_SITE_FALLBACK).exists() and _SYS_SITE_FALLBACK not in sys.path:
        sys.path.append(_SYS_SITE_FALLBACK)


def pytest_configure(config: pytest.Config) -> None:
    """Register custom markers without modifying pyproject.toml."""
    config.addinivalue_line(
        "markers",
        "live: tests that query real NSE/BSE/Yahoo upstream endpoints in AUTO mode",
    )
    config.addinivalue_line(
        "markers",
        "ui: Playwright headless Chromium browser interaction tests",
    )
    config.addinivalue_line(
        "markers",
        "visual: Playwright screenshot capture and visual layout verification tests",
    )
    config.addinivalue_line(
        "markers",
        "slow: longer stress, cooldown, or restart tests",
    )


# ---------------------------------------------------------------------------
# Authoritative Provenance & Numeric Sanity Oracles
# ---------------------------------------------------------------------------
REQUIRED_META_KEYS = frozenset(
    {
        "source",
        "exchange",
        "is_live",
        "delay_minutes",
        "market_state",
        "market_sub_phase",
        "as_of_timestamp_ist",
        "as_of_timestamp_utc",
        "latency_ms",
        "stale",
        "fallback_reason",
        "disclaimer",
    }
)

CORRUPT_TEXT_TOKENS = ("NaN", "Infinity", "-Infinity", "undefined", "[object Object]")


def assert_provenance_honesty(meta: dict[str, Any], *, require_disclaimer: bool = True) -> None:
    """Enforce the frozen PROJECT.md data honesty invariant on any ProvenanceMeta dict."""
    missing = REQUIRED_META_KEYS - set(meta.keys())
    assert not missing, f"Missing required provenance meta keys: {sorted(missing)}; got={meta}"

    source = meta["source"]
    market_state = meta["market_state"]
    stale = bool(meta["stale"])
    delay_minutes = int(meta["delay_minutes"])
    is_live = meta["is_live"]

    assert isinstance(is_live, bool), f"meta.is_live must be bool, got {type(is_live)}"
    expected_live = (
        source in ("NSE_LIVE", "BSE_LIVE")
        and market_state == "OPEN"
        and not stale
        and delay_minutes == 0
    )
    assert is_live == expected_live, (
        f"Data honesty violation: is_live={is_live}, expected={expected_live} "
        f"for source={source}, market_state={market_state}, stale={stale}, "
        f"delay_minutes={delay_minutes}"
    )
    assert delay_minutes >= 0, f"delay_minutes must be >= 0, got {delay_minutes}"
    assert int(meta["latency_ms"]) >= 0, f"latency_ms must be >= 0, got {meta['latency_ms']}"

    # Timestamp parity
    ist_str = meta["as_of_timestamp_ist"]
    utc_str = meta["as_of_timestamp_utc"]
    assert ist_str.endswith("+05:30"), f"as_of_timestamp_ist must end with +05:30, got {ist_str}"
    assert utc_str.endswith("Z") or utc_str.endswith("+00:00"), (
        f"as_of_timestamp_utc must end with Z or +00:00, got {utc_str}"
    )
    dt_ist = datetime.fromisoformat(ist_str)
    dt_utc = datetime.fromisoformat(utc_str.replace("Z", "+00:00"))
    delta_sec = abs((dt_ist.astimezone(timezone.utc) - dt_utc.astimezone(timezone.utc)).total_seconds())
    assert delta_sec <= 1.0, f"IST/UTC timestamp skew {delta_sec}s > 1s: {ist_str} vs {utc_str}"

    if require_disclaimer:
        disc = str(meta["disclaimer"]).lower()
        assert "educational" in disc or "sebi" in disc, (
            f"Disclaimer missing SEBI/educational language: {meta['disclaimer']!r}"
        )


def assert_no_corrupt_numbers(value: Any, path: str = "$") -> None:
    """Recursively verify JSON structures contain no NaN, Infinity, or corrupt strings."""
    if isinstance(value, float):
        assert value == value and value not in (float("inf"), float("-inf")), (
            f"Non-finite float at {path}: {value}"
        )
    elif isinstance(value, dict):
        for k, v in value.items():
            assert_no_corrupt_numbers(v, f"{path}.{k}")
    elif isinstance(value, list):
        for i, v in enumerate(value):
            assert_no_corrupt_numbers(v, f"{path}[{i}]")


def assert_no_corrupt_dom_text(text: str, context: str = "DOM") -> None:
    """Assert visible rendered UI text contains no JS numeric corruption tokens."""
    for token in CORRUPT_TEXT_TOKENS:
        if token == "NaN":
            # Avoid false positives inside normal English words like 'financial' or 'maintenance'
            import re

            assert not re.search(r"\bNaN\b", text), f"Found corrupt token 'NaN' in {context}"
        elif token == "undefined":
            import re

            assert not re.search(r"\bundefined\b", text), f"Found corrupt token 'undefined' in {context}"
        elif token == "Infinity":
            import re

            assert not re.search(r"-?\bInfinity\b", text), (
                f"Found corrupt token 'Infinity' in {context}"
            )
        else:
            assert token not in text, f"Found corrupt token {token!r} in {context}"


# ---------------------------------------------------------------------------
# Pure-stdlib PNG Unique Color Counter (zero Pillow dependency required)
# ---------------------------------------------------------------------------
def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa = abs(p - a)
    pb = abs(p - b)
    pc = abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    if pb <= pc:
        return b
    return c


def count_png_unique_colors(png_bytes: bytes, *, sample_step: int = 3) -> int:
    """Decode an 8-bit RGB/RGBA PNG using stdlib zlib+struct and return unique sampled RGB tuples."""
    assert png_bytes[:8] == b"\x89PNG\r\n\x1a\n", "Not a valid PNG byte stream"
    pos = 8
    width = height = bit_depth = color_type = 0
    idat_chunks: list[bytes] = []
    while pos < len(png_bytes):
        length = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
        ctype = png_bytes[pos + 4 : pos + 8]
        cdata = png_bytes[pos + 8 : pos + 8 + length]
        pos += 12 + length
        if ctype == b"IHDR":
            width, height, bit_depth, color_type, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", cdata
            )
            assert interlace == 0, "Interlaced PNG not supported"
        elif ctype == b"IDAT":
            idat_chunks.append(cdata)
        elif ctype == b"IEND":
            break

    if bit_depth != 8 or color_type not in (2, 6):
        # Fallback: non-RGB/RGBA PNG — verify non-trivial compressed payload diversity
        return len({png_bytes[i : i + 3] for i in range(0, min(len(png_bytes), 4096), 4)})

    bpp = 4 if color_type == 6 else 3
    raw = zlib.decompress(b"".join(idat_chunks))
    stride = width * bpp
    prev_row = bytearray(stride)
    colors: set[tuple[int, int, int]] = set()
    idx = 0
    for y in range(height):
        filt = raw[idx]
        idx += 1
        row = bytearray(raw[idx : idx + stride])
        idx += stride
        if filt == 1:  # Sub
            for i in range(bpp, stride):
                row[i] = (row[i] + row[i - bpp]) & 0xFF
        elif filt == 2:  # Up
            for i in range(stride):
                row[i] = (row[i] + prev_row[i]) & 0xFF
        elif filt == 3:  # Average
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                row[i] = (row[i] + ((left + up) >> 1)) & 0xFF
        elif filt == 4:  # Paeth
            for i in range(stride):
                left = row[i - bpp] if i >= bpp else 0
                up = prev_row[i]
                ul = prev_row[i - bpp] if i >= bpp else 0
                row[i] = (row[i] + _paeth(left, up, ul)) & 0xFF
        if y % sample_step == 0:
            for x in range(0, width, sample_step):
                off = x * bpp
                colors.add((row[off], row[off + 1], row[off + 2]))
                if len(colors) >= 64:
                    return len(colors)
        prev_row = row
    return len(colors)


# ---------------------------------------------------------------------------
# Pure-wsproto Synchronous WebSocket Client (no `websockets` package needed)
# ---------------------------------------------------------------------------
class WSClient:
    """Minimal synchronous WebSocket client built on wsproto + stdlib socket."""

    def __init__(self, url: str, connect_timeout: float = 10.0) -> None:
        parsed = urlparse(url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "wss" else 80)
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        self._sock = socket.create_connection((host, port), timeout=connect_timeout)
        self._conn = WSConnection(ConnectionType.CLIENT)
        self._buffer: list[str] = []
        self._text_parts: list[str] = []
        self._closed = False
        self.status_code: int | None = None

        out = self._conn.send(Request(host=f"{host}:{port}", target=path))
        self._sock.sendall(out)

        deadline = time.monotonic() + connect_timeout
        while self.status_code is None:
            rem = deadline - time.monotonic()
            if rem <= 0:
                self.close_abrupt()
                raise TimeoutError(f"WebSocket handshake timed out for {url}")
            self._sock.settimeout(rem)
            data = self._sock.recv(65536)
            if not data:
                self.close_abrupt()
                raise ConnectionError(f"WebSocket closed during handshake for {url}")
            self._conn.receive_data(data)
            for event in self._conn.events():
                if isinstance(event, AcceptConnection):
                    self.status_code = 101
                elif isinstance(event, RejectConnection):
                    self.status_code = event.status_code
                    raise ConnectionError(
                        f"WebSocket handshake rejected with HTTP {event.status_code}"
                    )
                else:
                    self._handle_event(event)

    def _handle_event(self, event: Any) -> None:
        if isinstance(event, TextMessage):
            self._text_parts.append(event.data)
            if event.message_finished:
                self._buffer.append("".join(self._text_parts))
                self._text_parts.clear()
        elif isinstance(event, BytesMessage):
            pass
        elif isinstance(event, Ping):
            try:
                self._sock.sendall(self._conn.send(Pong(payload=event.payload)))
            except OSError:
                pass
        elif isinstance(event, CloseConnection):
            self._closed = True

    def send_text(self, text: str) -> None:
        self._sock.sendall(self._conn.send(TextMessage(data=text)))

    def send_json(self, obj: dict[str, Any]) -> None:
        self.send_text(json.dumps(obj))

    def recv_text(self, timeout: float = 5.0) -> str:
        if self._buffer:
            return self._buffer.pop(0)
        deadline = time.monotonic() + timeout
        while not self._buffer:
            if self._closed:
                raise ConnectionError("WebSocket closed by server")
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(f"Timed out waiting for WS message after {timeout:.1f}s")
            self._sock.settimeout(rem)
            try:
                data = self._sock.recv(65536)
            except socket.timeout as exc:
                raise TimeoutError(
                    f"Timed out waiting for WS message after {timeout:.1f}s"
                ) from exc
            if not data:
                self._closed = True
                raise ConnectionError("WebSocket EOF reached")
            self._conn.receive_data(data)
            for event in self._conn.events():
                self._handle_event(event)
        return self._buffer.pop(0)

    def recv_json(self, timeout: float = 5.0) -> dict[str, Any]:
        raw = self.recv_text(timeout=timeout)
        return json.loads(raw)

    def recv_until(
        self,
        predicate: Callable[[dict[str, Any]], bool],
        timeout: float = 10.0,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        seen: list[dict[str, Any]] = []
        deadline = time.monotonic() + timeout
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise TimeoutError(
                    f"Did not receive matching WS event within {timeout:.1f}s; "
                    f"seen types={[e.get('type') for e in seen]}"
                )
            msg = self.recv_json(timeout=rem)
            seen.append(msg)
            if predicate(msg):
                return msg, seen

    def close(self) -> None:
        if not self._closed:
            try:
                self._sock.sendall(self._conn.send(CloseConnection(code=1000)))
            except OSError:
                pass
        self.close_abrupt()

    def close_abrupt(self) -> None:
        """Close underlying TCP socket immediately without sending WS close frame."""
        self._closed = True
        try:
            self._sock.close()
        except OSError:
            pass

    def __enter__(self) -> "WSClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


# ---------------------------------------------------------------------------
# Isolated Uvicorn Server Subprocess Manager
# ---------------------------------------------------------------------------
class IsolatedServer:
    """Manages an isolated uvicorn subprocess pointing at a dedicated temp SQLite DB."""

    def __init__(
        self,
        *,
        port: int,
        db_path: Path,
        default_mode: str = "REPLAY",
        replay_seed: int = REPLAY_SEED,
    ) -> None:
        self.port = port
        self.host = "127.0.0.1"
        self.url = f"http://{self.host}:{self.port}"
        self.ws_url = f"ws://{self.host}:{self.port}/ws/stream"
        self.db_path = db_path
        self.default_mode = default_mode
        self.replay_seed = replay_seed
        self.proc: subprocess.Popen[bytes] | None = None
        self._stderr_file: Any = None
        self._stderr_path: Path | None = None

    def start(self, timeout: float = 20.0) -> None:
        if self.proc is not None and self.proc.poll() is None:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._stderr_path = self.db_path.with_suffix(".uvicorn.log")
        self._stderr_file = open(self._stderr_path, "wb")

        env = os.environ.copy()
        env["INPULSE_DB_PATH"] = str(self.db_path)
        env["INPULSE_DEFAULT_MODE"] = self.default_mode
        env["INPULSE_REPLAY_SEED"] = str(self.replay_seed)
        env["INPULSE_HOST"] = self.host
        env["INPULSE_PORT"] = str(self.port)
        env["PYTHONUNBUFFERED"] = "1"

        python_bin = str(PROJECT_ROOT / ".venv" / "bin" / "python")
        if not Path(python_bin).exists():
            python_bin = sys.executable

        cmd = [
            python_bin,
            "-m",
            "uvicorn",
            "backend.main:app",
            "--host",
            self.host,
            "--port",
            str(self.port),
            "--ws",
            "wsproto",
            "--log-level",
            "warning",
        ]
        self.proc = subprocess.Popen(
            cmd,
            cwd=str(PROJECT_ROOT),
            env=env,
            stdout=self._stderr_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )

        deadline = time.monotonic() + timeout
        last_err: str | None = None
        with httpx.Client(timeout=2.0) as client:
            while time.monotonic() < deadline:
                if self.proc.poll() is not None:
                    log_text = self.read_logs()
                    raise RuntimeError(
                        f"uvicorn exited prematurely (code={self.proc.returncode}) on port {self.port}.\n"
                        f"Logs:\n{log_text}"
                    )
                try:
                    resp = client.get(f"{self.url}/api/health")
                    if resp.status_code == 200:
                        data = resp.json()
                        if data.get("status") == "ok" and data.get("db_ok") is True:
                            return
                        last_err = f"unready health payload: {data}"
                    else:
                        last_err = f"HTTP {resp.status_code}: {resp.text[:200]}"
                except Exception as exc:
                    last_err = repr(exc)
                time.sleep(0.2)

        log_text = self.read_logs()
        self.stop()
        raise RuntimeError(
            f"Timed out waiting for IN-PULSE server at {self.url}/api/health after {timeout}s. "
            f"Last error: {last_err}\nLogs:\n{log_text}"
        )

    def read_logs(self) -> str:
        if self._stderr_path and self._stderr_path.exists():
            return self._stderr_path.read_text(encoding="utf-8", errors="replace")[-4000:]
        return ""

    def stop(self) -> None:
        if self.proc is not None and self.proc.poll() is None:
            try:
                os.killpg(os.getpgid(self.proc.pid), signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                self.proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(os.getpgid(self.proc.pid), signal.SIGKILL)
                except ProcessLookupError:
                    pass
                self.proc.wait(timeout=5.0)
        self.proc = None
        if self._stderr_file is not None:
            try:
                self._stderr_file.close()
            except OSError:
                pass
            self._stderr_file = None

    def restart(self, timeout: float = 20.0) -> None:
        self.stop()
        time.sleep(0.3)
        self.start(timeout=timeout)

    def cleanup_files(self) -> None:
        for suffix in ("", "-wal", "-shm", ".uvicorn.log"):
            p = Path(f"{self.db_path}{suffix}") if suffix != ".uvicorn.log" else self.db_path.with_suffix(suffix)
            if p.exists():
                try:
                    p.unlink()
                except OSError:
                    pass


# ---------------------------------------------------------------------------
# Pytest Session & Function Fixtures
# ---------------------------------------------------------------------------
@pytest.fixture(scope="session")
def _e2e_scratch_dir() -> Iterator[Path]:
    scratch = Path(tempfile.mkdtemp(prefix="inpulse_e2e_"))
    try:
        yield scratch
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


@pytest.fixture(scope="session")
def deterministic_server(_e2e_scratch_dir: Path) -> Iterator[IsolatedServer]:
    srv = IsolatedServer(
        port=DETERMINISTIC_PORT,
        db_path=_e2e_scratch_dir / "e2e_replay.db",
        default_mode="REPLAY",
        replay_seed=REPLAY_SEED,
    )
    srv.start(timeout=25.0)
    try:
        yield srv
    finally:
        srv.stop()
        srv.cleanup_files()


@pytest.fixture(scope="session")
def server_url(deterministic_server: IsolatedServer) -> str:
    return deterministic_server.url


@pytest.fixture(scope="session")
def ws_url(deterministic_server: IsolatedServer) -> str:
    return deterministic_server.ws_url


@pytest.fixture(scope="session")
def db_path(deterministic_server: IsolatedServer) -> Path:
    return deterministic_server.db_path


@pytest.fixture(scope="session")
def live_server(_e2e_scratch_dir: Path) -> Iterator[IsolatedServer]:
    srv = IsolatedServer(
        port=LIVE_PORT,
        db_path=_e2e_scratch_dir / "e2e_live.db",
        default_mode="AUTO",
        replay_seed=REPLAY_SEED,
    )
    srv.start(timeout=30.0)
    try:
        yield srv
    finally:
        srv.stop()
        srv.cleanup_files()


@pytest.fixture(scope="session")
def live_server_url(live_server: IsolatedServer) -> str:
    return live_server.url


@pytest.fixture()
def restartable_server(tmp_path: Path) -> Iterator[IsolatedServer]:
    """Dedicated server instance on :8013 for server-restart survival tests (T3-16, T4-08)."""
    srv = IsolatedServer(
        port=RESTART_PORT,
        db_path=tmp_path / "e2e_restart.db",
        default_mode="REPLAY",
        replay_seed=REPLAY_SEED,
    )
    srv.start(timeout=25.0)
    try:
        yield srv
    finally:
        srv.stop()
        srv.cleanup_files()


@pytest.fixture()
def api(server_url: str) -> Iterator[httpx.Client]:
    with httpx.Client(base_url=server_url, timeout=15.0) as client:
        yield client


@pytest.fixture()
def live_api(live_server_url: str) -> Iterator[httpx.Client]:
    with httpx.Client(base_url=live_server_url, timeout=30.0) as client:
        yield client


@pytest.fixture()
def ws_factory(ws_url: str) -> Iterator[Callable[[str | None], WSClient]]:
    opened: list[WSClient] = []

    def _connect(url: str | None = None) -> WSClient:
        c = WSClient(url or ws_url)
        opened.append(c)
        return c

    try:
        yield _connect
    finally:
        for c in opened:
            c.close_abrupt()


@pytest.fixture()
def restore_replay_mode(api: httpx.Client) -> Iterator[None]:
    """Ensure deterministic REPLAY/TREND_UP/speed=1 state after mode-mutating tests."""
    try:
        yield
    finally:
        try:
            api.post("/api/system/mode", json={"mode": "REPLAY"})
            api.post(
                "/api/system/replay",
                json={"action": "play", "speed": 1, "scenario": "TREND_UP"},
            )
            api.patch(
                "/api/system/settings",
                json={
                    "brokerage_mode": "DISCOUNT_FLAT_20",
                    "broker_flat_cap": 20.0,
                    "broker_pct": 0.0003,
                    "bse_date_override": None,
                },
            )
        except Exception:
            pass


@pytest.fixture(scope="session")
def screenshot_dir() -> Path:
    DEFAULT_SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)
    return DEFAULT_SCREENSHOT_DIR


# ---------------------------------------------------------------------------
# Playwright Headless Chromium Fixtures & Strict Browser Error Guard
# ---------------------------------------------------------------------------
class BrowserErrorGuard:
    """Collects console errors, uncaught pageerrors, and HTTP >= 400 responses."""

    def __init__(self, page: Any) -> None:
        self.page = page
        self.console_errors: list[str] = []
        self.page_errors: list[str] = []
        self.http_errors: list[tuple[str, str, int]] = []
        self._allowed_http: list[tuple[int | None, str]] = []
        self._allowed_console: list[str] = []
        self._active = True

        page.on("console", self._on_console)
        page.on("pageerror", self._on_pageerror)
        page.on("response", self._on_response)

    def _on_console(self, msg: Any) -> None:
        if not self._active:
            return
        if msg.type == "error":
            text = msg.text
            if any(pat in text for pat in self._allowed_console):
                return
            self.console_errors.append(text)

    def _on_pageerror(self, err: Any) -> None:
        if not self._active:
            return
        self.page_errors.append(str(err))

    def _on_response(self, resp: Any) -> None:
        if not self._active:
            return
        status = resp.status
        if status >= 400:
            url = resp.url
            method = resp.request.method
            for allow_status, allow_pat in self._allowed_http:
                if (allow_status is None or allow_status == status) and allow_pat in url:
                    return
            self.http_errors.append((method, url, status))

    @contextmanager
    def allow_network_error(
        self,
        *,
        url_contains: str,
        status: int | None = None,
        console_contains: str | None = None,
    ) -> Iterator[None]:
        entry = (status, url_contains)
        self._allowed_http.append(entry)
        if console_contains:
            self._allowed_console.append(console_contains)
        try:
            yield
        finally:
            if entry in self._allowed_http:
                self._allowed_http.remove(entry)
            if console_contains and console_contains in self._allowed_console:
                self._allowed_console.remove(console_contains)

    def allow_ws_disconnect_console(self) -> contextmanager:
        return self.allow_network_error(
            url_contains="/ws/stream",
            status=None,
            console_contains="WebSocket",
        )

    def assert_clean(self) -> None:
        assert not self.page_errors, f"Uncaught pageerror(s): {self.page_errors}"
        assert not self.console_errors, f"Console error(s): {self.console_errors}"
        assert not self.http_errors, f"Unexpected HTTP >=400 response(s): {self.http_errors}"

    def detach(self) -> None:
        self._active = False


@pytest.fixture(scope="session")
def playwright_browser() -> Iterator[Any]:
    from playwright.sync_api import sync_playwright

    with sync_playwright() as p:
        browser = p.chromium.launch(
            headless=True,
            args=["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu-sandbox"],
        )
        try:
            yield browser
        finally:
            browser.close()


@pytest.fixture()
def ui_page(playwright_browser: Any, server_url: str) -> Iterator[tuple[Any, BrowserErrorGuard]]:
    """Fresh 1440×900 Chromium context & page with strict console/pageerror/HTTP>=400 guard."""
    context = playwright_browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.set_default_timeout(12000)
    guard = BrowserErrorGuard(page)
    try:
        yield page, guard
        guard.assert_clean()
    finally:
        guard.detach()
        context.close()


@pytest.fixture()
def ui_page_live(
    playwright_browser: Any, live_server_url: str
) -> Iterator[tuple[Any, BrowserErrorGuard]]:
    """Fresh 1440×900 Chromium page targeting the live AUTO server (:8012)."""
    context = playwright_browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.set_default_timeout(15000)
    guard = BrowserErrorGuard(page)
    try:
        yield page, guard
        guard.assert_clean()
    finally:
        guard.detach()
        context.close()


def assert_canvas_non_blank(page: Any, *, min_width: int = 300, min_height: int = 200) -> int:
    """Assert at least one lightweight-charts <canvas> is sized properly and non-blank."""
    canvas = page.locator("canvas").first
    canvas.wait_for(state="visible", timeout=10000)
    box = canvas.bounding_box()
    assert box is not None, "Chart <canvas> bounding box is None"
    assert box["width"] >= min_width and box["height"] >= min_height, (
        f"Chart <canvas> too small: {box}"
    )
    png_bytes = canvas.screenshot()
    unique_colors = count_png_unique_colors(png_bytes)
    assert unique_colors >= 6, (
        f"Chart <canvas> appears blank/single-color: only {unique_colors} unique sampled colors"
    )
    return unique_colors


def assert_no_horizontal_overflow(page: Any, label: str = "") -> None:
    """Assert document does not overflow viewport horizontally."""
    metrics = page.evaluate(
        "() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth })"
    )
    assert metrics["scrollWidth"] <= metrics["innerWidth"] + 1, (
        f"Horizontal overflow on {label}: scrollWidth={metrics['scrollWidth']} > "
        f"innerWidth={metrics['innerWidth']}"
    )


def wait_for_app_ready(page: Any, url: str, *, timeout: int = 15000) -> None:
    """Navigate and wait until the React shell mounts its top ribbon and key listeners."""
    page.goto(url, wait_until="domcontentloaded")
    page.get_by_label("Live market indices").wait_for(state="visible", timeout=timeout)
    page.wait_for_timeout(200)
