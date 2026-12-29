"""Circuit-broken direct BSE India client (falls back cleanly to Yahoo `.BO`/`^BSESN`).

In Akamai-blocked cloud environments `api.bseindia.com` returns HTTP 403 Access Denied.
This client trips its circuit breaker quickly on 403/timeout so callers degrade immediately
without stalling live polling loops.
"""

from __future__ import annotations

import asyncio
import gzip
import http.cookiejar
import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from typing import Any, Optional

from backend.config import (
    BSE_BROWSER_HEADERS,
    BSE_ENDPOINTS,
    CACHE_TTLS_SEC,
    UNIVERSE_BY_SYMBOL,
    get_equity_tick_size,
)
from backend.ingestion.base import (
    CircuitOpenError,
    IngestionError,
    UpstreamBlockedError,
    coerce_float,
    coerce_int,
    round_price,
    utc_ms_now,
)
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter, TTLCache
from backend.schemas import DataSource, Exchange, IndexQuote, ProviderHealth, Quote


def _decode_body(raw: bytes, encoding: str) -> str:
    enc = (encoding or "").lower()
    data = raw
    if "gzip" in enc or (len(raw) >= 2 and raw[:2] == b"\x1f\x8b"):
        try:
            data = gzip.decompress(raw)
        except OSError:
            data = raw
    elif "deflate" in enc:
        try:
            data = zlib.decompress(raw)
        except zlib.error:
            data = raw
    return data.decode("utf-8", errors="replace")


def parse_bse_scrip_header(
    payload: Any,
    symbol: str,
    bse_code: str,
    *,
    timestamp_ms: Optional[int] = None,
) -> Optional[Quote]:
    """Parse BSE `ComHeadernew/w` or `getScripHeaderData/w` payload into a live BSE Quote."""
    if not isinstance(payload, dict):
        return None
    header = payload.get("Header") if isinstance(payload.get("Header"), dict) else payload
    curr = payload.get("CurrRate") if isinstance(payload.get("CurrRate"), dict) else header

    ltp = coerce_float(curr.get("LTP", header.get("LTP", header.get("CurrRate"))))
    if ltp is None or ltp <= 0:
        return None

    prev_close = coerce_float(header.get("PrevClose", header.get("Prev_Close")), default=ltp) or ltp
    open_px = coerce_float(header.get("Open", header.get("OpenPrice")), default=prev_close) or prev_close
    high_px = coerce_float(header.get("High", header.get("DayHigh")), default=ltp) or ltp
    low_px = coerce_float(header.get("Low", header.get("DayLow")), default=ltp) or ltp
    change = coerce_float(curr.get("Chg", header.get("Chg")), default=(ltp - prev_close))
    if change is None:
        change = ltp - prev_close
    pct_chg = coerce_float(
        curr.get("PcChg", header.get("PcChg", header.get("ChgPer"))),
        default=((change / prev_close) * 100.0 if prev_close > 0 else 0.0),
    ) or 0.0
    volume = coerce_int(header.get("TotVol", header.get("Volume")), default=0) or 0
    uni = UNIVERSE_BY_SYMBOL.get(symbol.upper())

    return Quote(
        symbol=symbol.upper(),
        exchange=Exchange.BSE,
        ltp=round_price(ltp, 2),
        change=round_price(change, 2),
        pct_change=round_price(pct_chg, 2),
        open=round_price(open_px, 2),
        high=round_price(high_px, 2),
        low=round_price(low_px, 2),
        previous_close=round_price(prev_close, 2),
        volume=max(0, volume),
        tick_size=get_equity_tick_size(ltp),
        timestamp_ms=timestamp_ms if timestamp_ms is not None else utc_ms_now(),
        source=DataSource.BSE_LIVE,
        delay_minutes=0,
        stale=False,
        is_fno=bool(uni["is_fno"]) if uni else False,
        sector=uni["sector"] if uni else None,
        company_name=uni["company_name"] if uni else symbol.upper(),
    )


def parse_bse_sensex(
    payload: Any,
    *,
    timestamp_ms: Optional[int] = None,
) -> Optional[IndexQuote]:
    """Parse BSE SENSEX response if reachable."""
    if not isinstance(payload, dict):
        return None
    val = coerce_float(payload.get("CurrVal", payload.get("LTP", payload.get("indexval"))))
    if val is None or val <= 0:
        return None
    prev = coerce_float(payload.get("PrevClose"), default=val) or val
    chg = coerce_float(payload.get("Chg", payload.get("change")), default=(val - prev)) or 0.0
    pct = coerce_float(
        payload.get("PcChg", payload.get("chgPer")),
        default=((chg / prev) * 100.0 if prev > 0 else 0.0),
    ) or 0.0
    return IndexQuote(
        name="BSE SENSEX",
        exchange=Exchange.BSE,
        last=round_price(val, 2),
        change=round_price(chg, 2),
        pct_change=round_price(pct, 2),
        previous_close=round_price(prev, 2),
        timestamp_ms=timestamp_ms if timestamp_ms is not None else utc_ms_now(),
        source=DataSource.BSE_LIVE,
        delay_minutes=0,
        pinned=True,
    )


class BSEClient:
    """Circuit-broken direct BSE India client for residential-IP compatibility."""

    def __init__(
        self,
        *,
        rate_limiter: Optional[TokenBucketRateLimiter] = None,
        cache: Optional[TTLCache] = None,
        circuit_breaker: Optional[CircuitBreaker] = None,
        timeout_sec: float = 5.0,
    ) -> None:
        self.rate_limiter = rate_limiter or TokenBucketRateLimiter()
        self.cache = cache or TTLCache()
        self.cb = circuit_breaker or CircuitBreaker(provider="bse")
        self.timeout_sec = float(timeout_sec)

        self._session_lock = threading.Lock()
        self._cookie_jar = http.cookiejar.CookieJar()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self._cookie_jar)
        )
        self._warmed_at = 0.0

    def _warmup_sync(self) -> None:
        with self._session_lock:
            if self._warmed_at > 0 and (time.monotonic() - self._warmed_at) < 240.0:
                return
            req = urllib.request.Request(
                BSE_ENDPOINTS["warmup"],
                headers={
                    "User-Agent": BSE_BROWSER_HEADERS["User-Agent"],
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9",
                    "Accept-Encoding": "gzip, deflate",
                },
                method="GET",
            )
            try:
                with self._opener.open(req, timeout=self.timeout_sec) as resp:
                    _ = resp.read()
                self._warmed_at = time.monotonic()
            except Exception as exc:
                raise IngestionError(f"BSE warmup failed: {exc}") from exc

    def _get_json_sync(self, url: str) -> Any:
        self._warmup_sync()
        req = urllib.request.Request(url, headers=dict(BSE_BROWSER_HEADERS), method="GET")
        try:
            with self._session_lock:
                opener = self._opener
            with opener.open(req, timeout=self.timeout_sec) as resp:
                raw = resp.read()
                enc = resp.headers.get("Content-Encoding", "")
                status = int(getattr(resp, "status", 200))
        except urllib.error.HTTPError as exc:
            code = int(exc.code)
            if code in (401, 403, 429):
                raise UpstreamBlockedError(f"BSE HTTP {code} (Akamai blocked)") from exc
            raise IngestionError(f"BSE HTTP {code}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise IngestionError(f"BSE network error: {exc}") from exc

        if status in (401, 403, 429):
            raise UpstreamBlockedError(f"BSE HTTP {status} (Akamai blocked)")
        text = _decode_body(raw, enc)
        if text.lstrip().startswith("<"):
            raise UpstreamBlockedError("BSE returned HTML/Akamai block page")
        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise IngestionError(f"BSE malformed JSON: {exc}") from exc

    async def _fetch_cached(
        self, cache_key: str, url: str, ttl_sec: float, bypass_cache: bool = False
    ) -> Any:
        full_key = f"bse:{cache_key}"
        found, cached = self.cache.get(full_key, bypass=bypass_cache)
        if found:
            return cached

        if not self.cb.allow_request():
            rem = self.cb.snapshot().cooldown_remaining_sec
            raise CircuitOpenError(f"BSE circuit OPEN (retry in {rem:.1f}s)")

        await self.rate_limiter.acquire("bse")
        t0 = time.monotonic()
        try:
            payload = await asyncio.to_thread(self._get_json_sync, url)
        except Exception as exc:
            latency_ms = (time.monotonic() - t0) * 1000.0
            self.cb.record_failure(str(exc), latency_ms=latency_ms)
            raise

        latency_ms = (time.monotonic() - t0) * 1000.0
        self.cb.record_success(latency_ms=latency_ms)
        self.cache.set(full_key, payload, ttl_sec=ttl_sec)
        return payload

    async def fetch_quote(
        self, symbol: str, bse_code: str, bypass_cache: bool = False
    ) -> Optional[Quote]:
        encoded = urllib.parse.quote(str(bse_code), safe="")
        url = BSE_ENDPOINTS["scrip_header"].format(scripcode=encoded)
        payload = await self._fetch_cached(
            f"quote:{bse_code}", url, CACHE_TTLS_SEC["quotes"], bypass_cache=bypass_cache
        )
        return parse_bse_scrip_header(payload, symbol, bse_code)

    async def fetch_sensex(self, bypass_cache: bool = False) -> Optional[IndexQuote]:
        payload = await self._fetch_cached(
            "sensex_graph",
            BSE_ENDPOINTS["sensex_graph"],
            CACHE_TTLS_SEC["indices"],
            bypass_cache=bypass_cache,
        )
        return parse_bse_sensex(payload)

    def health_snapshot(self) -> ProviderHealth:
        st = self.cache.stats(prefix="bse:")
        return self.cb.snapshot(cache_hit_rate_pct=st["hit_rate_pct"])

    def close(self) -> None:
        with self._session_lock:
            self._cookie_jar.clear()
            self._warmed_at = 0.0
