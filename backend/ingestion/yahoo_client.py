"""Yahoo Finance async client (httpx + browser User-Agent) with honest delay detection.

CRITICAL PROVENANCE RULE (Survey Explorer 1 §1.5 D):
- `.NS` / `^NSEI` / `^NSEBANK` are near-real-time (~1s lag), still badged `YAHOO_FALLBACK`, `is_live=False`.
- `^BSESN` / `*.BO` are ~15 minutes delayed — MUST report `delay_minutes >= 15`, `is_live=False`.
"""

from __future__ import annotations

import asyncio
import time
import urllib.parse
from datetime import datetime, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

import httpx

from backend.config import (
    CACHE_TTLS_SEC,
    INDEX_BY_NAME,
    IST_TZ_NAME,
    UNIVERSE_BY_SYMBOL,
    YAHOO_BROWSER_HEADERS,
    YAHOO_CHART_URL,
    YAHOO_FALLBACK_CHART_URL,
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
    utc_sec_now,
)
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter, TTLCache
from backend.schemas import (
    CandleBar,
    DataSource,
    Exchange,
    IndexQuote,
    ProviderHealth,
    Quote,
)

IST = ZoneInfo(IST_TZ_NAME)


def _is_bse_ticker(yahoo_symbol: str, exchange_name: Optional[str] = None, hint: bool = False) -> bool:
    sym = yahoo_symbol.upper()
    exn = (exchange_name or "").upper()
    return hint or sym.endswith(".BO") or sym == "^BSESN" or exn in ("BSE", "BOM")


def _extract_prev_day_ohlc(bars: list[CandleBar], latest_date_ist: Optional[str]) -> Optional[dict[str, float]]:
    """Extract previous trading day's OHLC from multi-day intraday bars if available."""
    if not bars or not latest_date_ist:
        return None
    by_day: dict[str, list[CandleBar]] = {}
    for b in bars:
        d_ist = datetime.fromtimestamp(b.time, tz=timezone.utc).astimezone(IST).date().isoformat()
        by_day.setdefault(d_ist, []).append(b)
    prior_days = sorted(d for d in by_day if d < latest_date_ist)
    if not prior_days:
        return None
    prev_bars = by_day[prior_days[-1]]
    if not prev_bars:
        return None
    return {
        "open": prev_bars[0].open,
        "high": max(b.high for b in prev_bars),
        "low": min(b.low for b in prev_bars),
        "close": prev_bars[-1].close,
    }


def parse_yahoo_chart(
    payload: Any,
    requested_symbol: str,
    *,
    now_utc_sec: Optional[int] = None,
    is_bse_hint: bool = False,
    market_open: bool = True,
) -> dict[str, Any]:
    """Parse Yahoo Finance `/v8/finance/chart/{symbol}` payload cleanly with lag detection."""
    if not isinstance(payload, dict):
        raise IngestionError(f"Malformed Yahoo payload for {requested_symbol}")

    chart = payload.get("chart")
    if not isinstance(chart, dict):
        raise IngestionError(f"Yahoo payload missing 'chart' key for {requested_symbol}")
    err = chart.get("error")
    if err:
        raise IngestionError(f"Yahoo chart error for {requested_symbol}: {err}")
    results = chart.get("result")
    if not isinstance(results, list) or not results or not isinstance(results[0], dict):
        raise IngestionError(f"Yahoo chart empty result for {requested_symbol}")

    res = results[0]
    meta = res.get("meta") if isinstance(res.get("meta"), dict) else {}
    timestamps = res.get("timestamp") if isinstance(res.get("timestamp"), list) else []
    indicators = res.get("indicators") if isinstance(res.get("indicators"), dict) else {}
    quote_list = indicators.get("quote") if isinstance(indicators.get("quote"), list) else []
    q_data = quote_list[0] if (quote_list and isinstance(quote_list[0], dict)) else {}

    opens = q_data.get("open") if isinstance(q_data.get("open"), list) else []
    highs = q_data.get("high") if isinstance(q_data.get("high"), list) else []
    lows = q_data.get("low") if isinstance(q_data.get("low"), list) else []
    closes = q_data.get("close") if isinstance(q_data.get("close"), list) else []
    volumes = q_data.get("volume") if isinstance(q_data.get("volume"), list) else []

    bars: list[CandleBar] = []
    seen_ts: set[int] = set()
    for idx, raw_ts in enumerate(timestamps):
        ts_val = coerce_int(raw_ts)
        if ts_val is None or ts_val in seen_ts:
            continue
        o = coerce_float(opens[idx]) if idx < len(opens) else None
        h = coerce_float(highs[idx]) if idx < len(highs) else None
        lo = coerce_float(lows[idx]) if idx < len(lows) else None
        c = coerce_float(closes[idx]) if idx < len(closes) else None
        if o is None or h is None or lo is None or c is None:
            continue
        if o <= 0 or h <= 0 or lo <= 0 or c <= 0:
            continue
        v = coerce_float(volumes[idx], default=0.0) if idx < len(volumes) else 0.0
        vol = max(0.0, v if v is not None else 0.0)

        # Clean float precision artifacts
        dec = 4 if c < 1.0 else 2
        o_r = round_price(o, dec)
        h_r = round_price(max(o, h, lo, c), dec)
        l_r = round_price(min(o, h, lo, c), dec)
        c_r = round_price(c, dec)

        seen_ts.add(ts_val)
        bars.append(CandleBar(time=ts_val, open=o_r, high=h_r, low=l_r, close=c_r, volume=round_price(vol, 2)))

    bars.sort(key=lambda b: b.time)

    exchange_name = str(meta.get("exchangeName") or "").strip() or None
    is_bse = _is_bse_ticker(requested_symbol, exchange_name=exchange_name, hint=is_bse_hint)

    reg_time_sec = coerce_int(meta.get("regularMarketTime"))
    if reg_time_sec is None and bars:
        reg_time_sec = bars[-1].time
    if reg_time_sec is None:
        reg_time_sec = now_utc_sec if now_utc_sec is not None else utc_sec_now()

    now_sec = now_utc_sec if now_utc_sec is not None else utc_sec_now()
    lag_sec = max(0, now_sec - reg_time_sec)

    # Honest delay detection: BSE on Yahoo is always ~15m delayed (never claim 0m live)
    if is_bse:
        if market_open and lag_sec >= 600:
            delay_minutes = max(15, int(round(lag_sec / 60.0)))
        else:
            delay_minutes = 15
    else:
        if market_open and lag_sec >= 180:
            delay_minutes = max(1, int(round(lag_sec / 60.0)))
        else:
            delay_minutes = 0

    price = coerce_float(meta.get("regularMarketPrice"))
    if price is None and bars:
        price = bars[-1].close
    if price is None:
        raise IngestionError(f"Yahoo response missing regularMarketPrice for {requested_symbol}")

    dec = 4 if price < 1.0 else 2
    price_r = round_price(price, dec)

    prev_close = coerce_float(meta.get("previousClose"))
    if prev_close is None:
        prev_close = coerce_float(meta.get("chartPreviousClose"))
    if prev_close is None and bars:
        prev_close = bars[0].open
    prev_close_r = round_price(prev_close if prev_close is not None else price_r, dec)

    change = round_price(price_r - prev_close_r, dec)
    pct_chg = coerce_float(meta.get("regularMarketChangePercent"))
    if pct_chg is None:
        pct_chg = ((change / prev_close_r) * 100.0) if prev_close_r > 0 else 0.0
    pct_chg_r = round_price(pct_chg, 2)

    day_open = coerce_float(meta.get("regularMarketOpen"))
    if day_open is None and bars:
        latest_d = datetime.fromtimestamp(bars[-1].time, tz=timezone.utc).astimezone(IST).date().isoformat()
        day_bars = [
            b for b in bars
            if datetime.fromtimestamp(b.time, tz=timezone.utc).astimezone(IST).date().isoformat() == latest_d
        ]
        day_open = day_bars[0].open if day_bars else bars[0].open
    day_high = coerce_float(meta.get("regularMarketDayHigh"))
    if day_high is None and bars:
        latest_d = datetime.fromtimestamp(bars[-1].time, tz=timezone.utc).astimezone(IST).date().isoformat()
        day_bars = [
            b for b in bars
            if datetime.fromtimestamp(b.time, tz=timezone.utc).astimezone(IST).date().isoformat() == latest_d
        ]
        day_high = max(b.high for b in day_bars) if day_bars else max(b.high for b in bars)
    day_low = coerce_float(meta.get("regularMarketDayLow"))
    if day_low is None and bars:
        latest_d = datetime.fromtimestamp(bars[-1].time, tz=timezone.utc).astimezone(IST).date().isoformat()
        day_bars = [
            b for b in bars
            if datetime.fromtimestamp(b.time, tz=timezone.utc).astimezone(IST).date().isoformat() == latest_d
        ]
        day_low = min(b.low for b in day_bars) if day_bars else min(b.low for b in bars)

    day_vol = coerce_int(meta.get("regularMarketVolume"))
    if day_vol is None and bars:
        day_vol = int(round(sum(b.volume for b in bars)))

    latest_date_ist = (
        datetime.fromtimestamp(bars[-1].time, tz=timezone.utc).astimezone(IST).date().isoformat()
        if bars
        else None
    )
    prev_day_ohlc = _extract_prev_day_ohlc(bars, latest_date_ist)

    return {
        "symbol": requested_symbol,
        "exchange": Exchange.BSE if is_bse else Exchange.NSE,
        "exchange_name": exchange_name,
        "ltp": price_r,
        "change": change,
        "pct_change": pct_chg_r,
        "open": round_price(day_open if day_open is not None else prev_close_r, dec),
        "high": round_price(day_high if day_high is not None else price_r, dec),
        "low": round_price(day_low if day_low is not None else price_r, dec),
        "previous_close": prev_close_r,
        "volume": max(0, day_vol or 0),
        "year_high": round_price(yh, 2) if (yh := coerce_float(meta.get("fiftyTwoWeekHigh"))) is not None else None,
        "year_low": round_price(yl, 2) if (yl := coerce_float(meta.get("fiftyTwoWeekLow"))) is not None else None,
        "regular_market_time_sec": reg_time_sec,
        "timestamp_ms": reg_time_sec * 1000,
        "lag_sec": lag_sec,
        "delay_minutes": delay_minutes,
        "is_bse": is_bse,
        "is_live": False,  # ALWAYS False for YAHOO_FALLBACK
        "source": DataSource.YAHOO_FALLBACK,
        "bars": bars,
        "prev_day_ohlc": prev_day_ohlc,
    }


def _tf_to_yahoo_params(tf: str, limit: int = 300) -> tuple[str, str]:
    clean = tf.strip().lower()
    if clean in ("1m", "1min"):
        return "1m", ("5d" if limit > 380 else "1d")
    if clean in ("5m", "5min"):
        return "5m", "5d"
    if clean in ("15m", "15min"):
        return "15m", "5d"
    if clean in ("1d", "d", "day"):
        return "1d", "6mo"
    return "5m", "5d"


class YahooFinanceClient:
    """Async Yahoo Finance chart/quote client using httpx + browser User-Agent."""

    def __init__(
        self,
        *,
        rate_limiter: Optional[TokenBucketRateLimiter] = None,
        cache: Optional[TTLCache] = None,
        circuit_breaker: Optional[CircuitBreaker] = None,
        timeout_sec: float = 10.0,
        http_client: Optional[httpx.AsyncClient] = None,
    ) -> None:
        self.rate_limiter = rate_limiter or TokenBucketRateLimiter()
        self.cache = cache or TTLCache()
        self.cb = circuit_breaker or CircuitBreaker(provider="yahoo")
        self.timeout_sec = float(timeout_sec)
        self._external_client = http_client is not None
        self._client: Optional[httpx.AsyncClient] = http_client

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                headers=dict(YAHOO_BROWSER_HEADERS),
                timeout=httpx.Timeout(self.timeout_sec),
                follow_redirects=True,
            )
            self._external_client = False
        return self._client

    async def _fetch_chart_json(
        self,
        yahoo_symbol: str,
        interval: str,
        range_: str,
        *,
        ttl_sec: float,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        cache_key = f"yahoo:chart:{yahoo_symbol}:{interval}:{range_}"
        found, cached = self.cache.get(cache_key, bypass=bypass_cache)
        if found:
            return cached

        if not self.cb.allow_request():
            rem = self.cb.snapshot().cooldown_remaining_sec
            raise CircuitOpenError(f"Yahoo circuit OPEN (retry in {rem:.1f}s)")

        await self.rate_limiter.acquire("yahoo")
        encoded = urllib.parse.quote(yahoo_symbol, safe="")
        urls = [
            YAHOO_CHART_URL.format(symbol=encoded, interval=interval, range=range_),
            YAHOO_FALLBACK_CHART_URL.format(symbol=encoded, interval=interval, range=range_),
        ]

        client = self._get_client()
        t0 = time.monotonic()
        last_err: Optional[Exception] = None

        for url in urls:
            try:
                resp = await client.get(url, headers=dict(YAHOO_BROWSER_HEADERS))
            except (httpx.TimeoutException, httpx.NetworkError, httpx.HTTPError) as exc:
                last_err = IngestionError(f"Yahoo network error for {yahoo_symbol}: {exc}")
                continue

            if resp.status_code == 429:
                last_err = UpstreamBlockedError(f"Yahoo 429 Too Many Requests for {yahoo_symbol}")
                continue
            if resp.status_code >= 500:
                last_err = IngestionError(f"Yahoo HTTP {resp.status_code} for {yahoo_symbol}")
                continue
            if resp.status_code >= 400:
                latency_ms = (time.monotonic() - t0) * 1000.0
                err = IngestionError(f"Yahoo HTTP {resp.status_code} for {yahoo_symbol}")
                self.cb.record_failure(str(err), latency_ms=latency_ms)
                raise err

            try:
                payload = resp.json()
            except ValueError as exc:
                last_err = IngestionError(f"Yahoo malformed JSON for {yahoo_symbol}: {exc}")
                continue

            latency_ms = (time.monotonic() - t0) * 1000.0
            self.cb.record_success(latency_ms=latency_ms)
            self.cache.set(cache_key, payload, ttl_sec=ttl_sec)
            return payload

        latency_ms = (time.monotonic() - t0) * 1000.0
        self.cb.record_failure(str(last_err or "Yahoo request failed"), latency_ms=latency_ms)
        raise last_err or IngestionError(f"Yahoo request failed for {yahoo_symbol}")

    async def fetch_chart(
        self,
        yahoo_symbol: str,
        *,
        interval: str = "5m",
        range_: str = "1d",
        is_bse_hint: bool = False,
        market_open: bool = True,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        ttl = CACHE_TTLS_SEC["candles"] if interval != "1m" else min(CACHE_TTLS_SEC["candles"], 10.0)
        payload = await self._fetch_chart_json(
            yahoo_symbol, interval, range_, ttl_sec=ttl, bypass_cache=bypass_cache
        )
        return parse_yahoo_chart(
            payload,
            yahoo_symbol,
            is_bse_hint=is_bse_hint,
            market_open=market_open,
        )

    async def fetch_quote(
        self,
        yahoo_symbol: str,
        *,
        display_symbol: Optional[str] = None,
        exchange: Optional[Exchange] = None,
        market_open: bool = True,
        bypass_cache: bool = False,
    ) -> Quote:
        is_bse_hint = (exchange == Exchange.BSE) or yahoo_symbol.upper().endswith(".BO") or yahoo_symbol.upper() == "^BSESN"
        payload = await self._fetch_chart_json(
            yahoo_symbol,
            "1m",
            "1d",
            ttl_sec=max(CACHE_TTLS_SEC["quotes"], 8.0),
            bypass_cache=bypass_cache,
        )
        parsed = parse_yahoo_chart(
            payload,
            yahoo_symbol,
            is_bse_hint=is_bse_hint,
            market_open=market_open,
        )
        sym = (display_symbol or yahoo_symbol.replace(".NS", "").replace(".BO", "")).upper()
        uni = UNIVERSE_BY_SYMBOL.get(sym)
        ltp = parsed["ltp"]
        return Quote(
            symbol=sym,
            exchange=exchange or parsed["exchange"],
            ltp=ltp,
            change=parsed["change"],
            pct_change=parsed["pct_change"],
            open=parsed["open"],
            high=parsed["high"],
            low=parsed["low"],
            previous_close=parsed["previous_close"],
            volume=parsed["volume"],
            tick_size=get_equity_tick_size(ltp),
            timestamp_ms=parsed["timestamp_ms"],
            source=DataSource.YAHOO_FALLBACK,
            delay_minutes=parsed["delay_minutes"],
            stale=False,
            is_fno=bool(uni["is_fno"]) if uni else False,
            sector=uni["sector"] if uni else None,
            company_name=uni["company_name"] if uni else sym,
        )

    async def fetch_index_quote(
        self,
        index_cfg: dict[str, Any],
        *,
        market_open: bool = True,
        bypass_cache: bool = False,
    ) -> Optional[IndexQuote]:
        candidates: list[str] = []
        if index_cfg.get("yahoo_ticker"):
            candidates.append(str(index_cfg["yahoo_ticker"]))
        if index_cfg.get("yahoo_alt_ticker"):
            candidates.append(str(index_cfg["yahoo_alt_ticker"]))
        for extra in index_cfg.get("yahoo_candidates") or []:
            if extra not in candidates:
                candidates.append(str(extra))
        if not candidates:
            return None

        is_bse = str(index_cfg.get("exchange", "NSE")).upper() == "BSE" or bool(
            index_cfg.get("is_delayed_on_yahoo", False)
        )
        name = str(index_cfg["name"])
        for ticker in candidates:
            try:
                parsed = await self.fetch_chart(
                    ticker,
                    interval="1m",
                    range_="1d",
                    is_bse_hint=is_bse,
                    market_open=market_open,
                    bypass_cache=bypass_cache,
                )
            except (IngestionError, CircuitOpenError):
                continue
            return IndexQuote(
                name=name,
                exchange=Exchange.BSE if is_bse else Exchange.NSE,
                last=parsed["ltp"],
                change=parsed["change"],
                pct_change=parsed["pct_change"],
                open=parsed["open"],
                high=parsed["high"],
                low=parsed["low"],
                previous_close=parsed["previous_close"],
                year_high=parsed["year_high"],
                year_low=parsed["year_low"],
                timestamp_ms=parsed["timestamp_ms"],
                source=DataSource.YAHOO_FALLBACK,
                delay_minutes=parsed["delay_minutes"],
                pinned=bool(index_cfg.get("pinned", False)),
            )
        return None

    async def fetch_quotes_batch(
        self,
        items: list[tuple[str, str, Exchange]],
        *,
        max_concurrency: int = 5,
        market_open: bool = True,
        bypass_cache: bool = False,
    ) -> list[Quote]:
        """Fetch quotes for `(display_symbol, yahoo_symbol, exchange)` tuples with bounded concurrency."""
        sem = asyncio.Semaphore(max(1, max_concurrency))

        async def _one(disp: str, ysym: str, ex: Exchange) -> Optional[Quote]:
            async with sem:
                try:
                    return await self.fetch_quote(
                        ysym,
                        display_symbol=disp,
                        exchange=ex,
                        market_open=market_open,
                        bypass_cache=bypass_cache,
                    )
                except (IngestionError, CircuitOpenError):
                    return None

        results = await asyncio.gather(*(_one(d, y, e) for d, y, e in items))
        return [q for q in results if q is not None]

    async def fetch_candles(
        self,
        symbol: str,
        exchange: Exchange,
        tf: str = "5m",
        limit: int = 300,
        *,
        market_open: bool = True,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        """Fetch OHLCV candles for an equity symbol or index name."""
        upper = symbol.strip().upper()
        idx_cfg = INDEX_BY_NAME.get(upper)
        if idx_cfg:
            ticker = idx_cfg.get("yahoo_ticker") or idx_cfg.get("yahoo_alt_ticker")
            if not ticker:
                raise IngestionError(f"No Yahoo ticker configured for index {symbol}")
            is_bse = idx_cfg.get("exchange") == "BSE"
        else:
            uni = UNIVERSE_BY_SYMBOL.get(upper)
            if uni:
                ticker = uni["yahoo_bse"] if exchange == Exchange.BSE else uni["yahoo_nse"]
            else:
                suffix = ".BO" if exchange == Exchange.BSE else ".NS"
                ticker = upper if (upper.endswith(".NS") or upper.endswith(".BO") or upper.startswith("^")) else f"{upper}{suffix}"
            is_bse = exchange == Exchange.BSE

        interval, range_ = _tf_to_yahoo_params(tf, limit=limit)
        parsed = await self.fetch_chart(
            ticker,
            interval=interval,
            range_=range_,
            is_bse_hint=is_bse,
            market_open=market_open,
            bypass_cache=bypass_cache,
        )
        if limit > 0 and len(parsed["bars"]) > limit:
            parsed["bars"] = parsed["bars"][-limit:]
        return parsed

    def health_snapshot(self) -> ProviderHealth:
        st = self.cache.stats(prefix="yahoo:")
        return self.cb.snapshot(cache_hit_rate_pct=st["hit_rate_pct"])

    async def aclose(self) -> None:
        if self._client is not None and not self._external_client and not self._client.is_closed:
            await self._client.aclose()
