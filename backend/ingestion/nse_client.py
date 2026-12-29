"""Live NSE India HTTP/1.1 session client with CookieJar warmup and defensive parsers.

Uses stdlib `urllib` + `http.cookiejar.CookieJar` + browser headers + gzip decompression
inside `asyncio.to_thread` (verified HTTP 200 OK against Akamai where HTTP/2 curl gets 403).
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
    CACHE_TTLS_SEC,
    INDEX_BY_NAME,
    NSE_BROWSER_HEADERS,
    NSE_ENDPOINTS,
    NSE_WARMUP_HEADERS,
    UNIVERSE_BY_SYMBOL,
    get_equity_tick_size,
    resolve_symbol_alias,
)
from backend.ingestion.base import (
    CircuitOpenError,
    IngestionError,
    UpstreamBlockedError,
    build_order_book_from_nse,
    coerce_float,
    coerce_int,
    compute_market_breadth,
    downsample_points,
    nse_fake_utc_to_true_utc_sec,
    parse_indian_crores,
    parse_indian_scaled_number,
    round_price,
    utc_ms_now,
)
from backend.ingestion.guards import CircuitBreaker, TokenBucketRateLimiter, TTLCache
from backend.schemas import (
    DataSource,
    Exchange,
    FiiDiiEntry,
    GiftNiftyInfo,
    IndexQuote,
    MarketBreadth,
    MarketState,
    MoverItem,
    ProviderHealth,
    Quote,
    QuoteDetail,
    build_provenance_meta,
)


def _decode_http_body(raw: bytes, content_encoding: str) -> str:
    enc = (content_encoding or "").lower()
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
            try:
                data = zlib.decompress(raw, -zlib.MAX_WBITS)
            except zlib.error:
                data = raw
    return data.decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# Pure Defensive Parsers (directly unit-testable without network)
# ---------------------------------------------------------------------------
def parse_market_status(
    payload: Any,
) -> tuple[Optional[str], Optional[GiftNiftyInfo], dict[str, Any]]:
    """Parse `/api/marketStatus` -> `(capital_market_status, gift_nifty, raw_meta)`."""
    if not isinstance(payload, dict):
        return None, None, {}

    cap_status: Optional[str] = None
    cap_msg: Optional[str] = None
    trade_date: Optional[str] = None
    states = payload.get("marketState")
    if isinstance(states, list):
        for entry in states:
            if not isinstance(entry, dict):
                continue
            mkt = str(entry.get("market") or "").strip().lower()
            if "capital" in mkt or cap_status is None:
                st = entry.get("marketStatus")
                if st:
                    cap_status = str(st).strip()
                    cap_msg = str(entry.get("marketStatusMessage") or "").strip() or None
                    trade_date = str(entry.get("tradeDate") or "").strip() or None
                if "capital" in mkt:
                    break

    gift_info: Optional[GiftNiftyInfo] = None
    raw_gift = payload.get("giftnifty")
    if isinstance(raw_gift, dict):
        last_px = coerce_float(raw_gift.get("LASTPRICE"))
        if last_px is not None and last_px > 0:
            day_chg = coerce_float(raw_gift.get("DAYCHANGE"), default=0.0) or 0.0
            pct_chg = coerce_float(raw_gift.get("PERCHANGE"), default=0.0) or 0.0
            gift_info = GiftNiftyInfo(
                last_price=round_price(last_px, 2),
                day_change=round_price(day_chg, 2),
                pct_change=round_price(pct_chg, 2),
                expiry_date=str(raw_gift.get("EXPIRYDATE") or "").strip() or None,
                contracts_traded=coerce_int(raw_gift.get("CONTRACTSTRADED")),
                timestamp_ist=str(raw_gift.get("TIMESTMP") or "").strip() or None,
                source=DataSource.NSE_LIVE,
            )

    raw_meta = {
        "market_status_message": cap_msg,
        "trade_date": trade_date,
        "marketcap": payload.get("marketcap") if isinstance(payload.get("marketcap"), dict) else None,
        "niftyusd": payload.get("niftyusd") if isinstance(payload.get("niftyusd"), dict) else None,
    }
    return cap_status, gift_info, raw_meta


def parse_all_indices(
    payload: Any,
    *,
    timestamp_ms: Optional[int] = None,
) -> tuple[list[IndexQuote], Optional[MarketBreadth]]:
    """Parse `/api/allIndices` into normalized IndexQuote list + market-wide breadth."""
    if not isinstance(payload, dict):
        return [], None

    ts_ms = timestamp_ms if timestamp_ms is not None else utc_ms_now()
    items = payload.get("data")
    indices: list[IndexQuote] = []
    if isinstance(items, list):
        for row in items:
            if not isinstance(row, dict):
                continue
            name = str(row.get("index") or row.get("indexSymbol") or "").strip()
            if not name:
                continue
            last = coerce_float(row.get("last"))
            if last is None:
                continue
            change = coerce_float(row.get("variation"), default=0.0) or 0.0
            pct_chg = coerce_float(row.get("percentChange"), default=0.0) or 0.0
            cfg = INDEX_BY_NAME.get(name)
            indices.append(
                IndexQuote(
                    name=name,
                    exchange=Exchange.NSE,
                    last=round_price(last, 2),
                    change=round_price(change, 2),
                    pct_change=round_price(pct_chg, 2),
                    open=round_price(o, 2) if (o := coerce_float(row.get("open"))) is not None else None,
                    high=round_price(h, 2) if (h := coerce_float(row.get("high"))) is not None else None,
                    low=round_price(lo, 2) if (lo := coerce_float(row.get("low"))) is not None else None,
                    previous_close=round_price(pc, 2)
                    if (pc := coerce_float(row.get("previousClose"))) is not None
                    else None,
                    year_high=round_price(yh, 2)
                    if (yh := coerce_float(row.get("yearHigh"))) is not None
                    else None,
                    year_low=round_price(yl, 2)
                    if (yl := coerce_float(row.get("yearLow"))) is not None
                    else None,
                    pe=round_price(pe, 2) if (pe := coerce_float(row.get("pe"))) is not None else None,
                    pb=round_price(pb, 2) if (pb := coerce_float(row.get("pb"))) is not None else None,
                    dy=round_price(dy, 2) if (dy := coerce_float(row.get("dy"))) is not None else None,
                    advances=coerce_int(row.get("advances")),
                    declines=coerce_int(row.get("declines")),
                    unchanged=coerce_int(row.get("unchanged")),
                    timestamp_ms=ts_ms,
                    source=DataSource.NSE_LIVE,
                    delay_minutes=0,
                    pinned=bool(cfg.get("pinned", False)) if cfg else False,
                )
            )

    adv = coerce_int(payload.get("advances"))
    dec = coerce_int(payload.get("declines"))
    unc = coerce_int(payload.get("unchanged"), default=0) or 0
    breadth: Optional[MarketBreadth] = None
    if adv is not None and dec is not None and (adv + dec + unc) > 0:
        breadth = compute_market_breadth(adv, dec, unc, scope="NSE ALL")
    else:
        nifty = next((ix for ix in indices if ix.name == "NIFTY 50"), None)
        if nifty and nifty.advances is not None and nifty.declines is not None:
            breadth = compute_market_breadth(
                nifty.advances, nifty.declines, nifty.unchanged or 0, scope="NIFTY 50"
            )

    return indices, breadth


def parse_variations(payload: Any, bucket: str = "NIFTY") -> list[MoverItem]:
    """Parse `/api/live-analysis-variations?index=gainers|loosers` bucket."""
    if not isinstance(payload, dict):
        return []

    block = payload.get(bucket)
    if not isinstance(block, dict):
        for fallback_key in ("NIFTY", "FOSec", "allSec"):
            cand = payload.get(fallback_key)
            if isinstance(cand, dict):
                block = cand
                break
    if not isinstance(block, dict):
        return []

    rows = block.get("data")
    if not isinstance(rows, list):
        return []

    out: list[MoverItem] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("symbol") or "").strip().upper()
        ltp = coerce_float(row.get("ltp"))
        if not sym or ltp is None:
            continue
        pct = coerce_float(row.get("net_price", row.get("perChange")), default=0.0) or 0.0
        vol_raw = parse_indian_scaled_number(row.get("trade_quantity"), default=0.0) or 0.0
        turnover_cr = parse_indian_crores(row.get("turnover"))
        prev_close = coerce_float(row.get("prev_price"))
        uni = UNIVERSE_BY_SYMBOL.get(sym)
        out.append(
            MoverItem(
                symbol=sym,
                company_name=uni["company_name"] if uni else None,
                ltp=round_price(ltp, 2),
                pct_change=round_price(pct, 2),
                volume=max(0, int(round(vol_raw))),
                turnover_cr=round_price(turnover_cr, 2) if turnover_cr is not None else None,
                prev_close=round_price(prev_close, 2) if prev_close is not None else None,
            )
        )
    return out


def parse_volume_gainers(payload: Any) -> list[MoverItem]:
    """Parse `/api/live-analysis-volume-gainers`."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("data")
    if not isinstance(rows, list):
        return []

    out: list[MoverItem] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("symbol") or "").strip().upper()
        ltp = coerce_float(row.get("ltp"))
        if not sym or ltp is None:
            continue
        pct = coerce_float(row.get("pChange"), default=0.0) or 0.0
        vol_raw = parse_indian_scaled_number(row.get("volume"), default=0.0) or 0.0
        turnover_cr = parse_indian_crores(row.get("turnover"))
        rvol = coerce_float(row.get("week1volChange", row.get("week2volChange")))
        company = str(row.get("companyName") or "").strip() or None
        out.append(
            MoverItem(
                symbol=sym,
                company_name=company,
                ltp=round_price(ltp, 2),
                pct_change=round_price(pct, 2),
                volume=max(0, int(round(vol_raw))),
                turnover_cr=round_price(turnover_cr, 2) if turnover_cr is not None else None,
                rvol=round_price(rvol, 2) if rvol is not None else None,
            )
        )
    return out


def parse_most_active(payload: Any) -> list[MoverItem]:
    """Parse `/api/live-analysis-most-active-securities?index=volume` (preferring `*csv` numerics)."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("data")
    if not isinstance(rows, list):
        return []

    out: list[MoverItem] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        sym = str(row.get("symbol") or "").strip().upper()
        ltp = coerce_float(row.get("lastPrice", row.get("ltp")))
        if not sym or ltp is None:
            continue
        pct = coerce_float(row.get("pChange"), default=0.0) or 0.0

        # Prefer raw numeric `*csv` fields over formatted display strings
        vol_csv = coerce_float(row.get("totalTradedVolumecsv"))
        if vol_csv is not None:
            volume = max(0, int(round(vol_csv)))
        else:
            qty_raw = parse_indian_scaled_number(
                row.get("quantityTraded", row.get("totalTradedVolume")), default=0.0
            ) or 0.0
            volume = max(0, int(round(qty_raw)))

        val_csv = coerce_float(row.get("totalTradedValuecsv"))
        if val_csv is not None:
            # NSE totalTradedValuecsv is in INR (or lakhs/crores depending on endpoint).
            # Values > 1e6 are almost certainly INR; smaller may already be Cr.
            turnover_cr = val_csv / 10_000_000.0 if val_csv > 1_000_000 else val_csv
        else:
            turnover_cr = parse_indian_crores(row.get("totalTradedValue"))

        prev_close = coerce_float(row.get("previousClose"))
        uni = UNIVERSE_BY_SYMBOL.get(sym)
        out.append(
            MoverItem(
                symbol=sym,
                company_name=uni["company_name"] if uni else None,
                ltp=round_price(ltp, 2),
                pct_change=round_price(pct, 2),
                volume=volume,
                turnover_cr=round_price(turnover_cr, 2) if turnover_cr is not None else None,
                prev_close=round_price(prev_close, 2) if prev_close is not None else None,
            )
        )
    return out


def parse_fii_dii(payload: Any) -> list[FiiDiiEntry]:
    """Parse `/api/fiidiiTradeReact` (string-encoded numeric values)."""
    rows = payload if isinstance(payload, list) else (payload.get("data") if isinstance(payload, dict) else None)
    if not isinstance(rows, list):
        return []

    entries: list[FiiDiiEntry] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        category = str(row.get("category") or "").strip()
        date_str = str(row.get("date") or "").strip()
        buy = coerce_float(row.get("buyValue"))
        sell = coerce_float(row.get("sellValue"))
        net = coerce_float(row.get("netValue"))
        if not category or (buy is None and sell is None and net is None):
            continue
        buy_val = buy if buy is not None else 0.0
        sell_val = sell if sell is not None else 0.0
        net_val = net if net is not None else (buy_val - sell_val)
        entries.append(
            FiiDiiEntry(
                category=category,
                date=date_str,
                buy_value_cr=round_price(buy_val, 2),
                sell_value_cr=round_price(sell_val, 2),
                net_value_cr=round_price(net_val, 2),
            )
        )
    return entries


def parse_turnover(payload: Any) -> list[dict[str, Any]]:
    """Parse `/api/market-turnover` safely."""
    if not isinstance(payload, dict):
        return []
    rows = payload.get("data")
    if not isinstance(rows, list):
        return []

    cleaned: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        item = dict(row)
        for key in ("todayVolume", "todayValue", "totalVolume", "totalValue", "prevVolume", "prevValue"):
            if key in item:
                val = coerce_float(item[key])
                if val is not None:
                    item[key] = round_price(val, 2)
        cleaned.append(item)
    return cleaned


def parse_quote_detail(
    payload: Any,
    symbol: str,
    *,
    market_state: MarketState = MarketState.OPEN,
    market_sub_phase: Optional[str] = None,
    latency_ms: int = 0,
    alias_notice: Optional[str] = None,
    stale: bool = False,
    fallback_reason: Optional[str] = None,
    timestamp_ms: Optional[int] = None,
) -> QuoteDetail:
    """Parse `/api/NextApi/apiClient/GetQuoteApi?functionName=getSymbolData...` response."""
    if not isinstance(payload, dict):
        raise IngestionError("Malformed NSE NextApi quote payload (expected JSON object)")
    eq_list = payload.get("equityResponse")
    if not isinstance(eq_list, list) or not eq_list or not isinstance(eq_list[0], dict):
        raise IngestionError(f"NSE NextApi quote response missing equityResponse for {symbol}")

    rec = eq_list[0]
    meta_data = rec.get("metaData") if isinstance(rec.get("metaData"), dict) else {}
    trade_info = rec.get("tradeInfo") if isinstance(rec.get("tradeInfo"), dict) else {}
    price_info = rec.get("priceInfo") if isinstance(rec.get("priceInfo"), dict) else {}
    sec_info = rec.get("secInfo") if isinstance(rec.get("secInfo"), dict) else {}
    raw_ob = rec.get("orderBook") if isinstance(rec.get("orderBook"), dict) else {}

    canon_sym = str(meta_data.get("symbol") or symbol).strip().upper()
    uni = UNIVERSE_BY_SYMBOL.get(canon_sym)

    ltp = coerce_float(trade_info.get("lastPrice", meta_data.get("closePrice", meta_data.get("lastPrice"))))
    if ltp is None or ltp <= 0:
        raise IngestionError(f"NSE NextApi quote missing valid lastPrice for {canon_sym}")

    prev_close = coerce_float(meta_data.get("previousClose"), default=ltp) or ltp
    open_px = coerce_float(meta_data.get("open"), default=prev_close) or prev_close
    high_px = coerce_float(meta_data.get("dayHigh"), default=ltp) or ltp
    low_px = coerce_float(meta_data.get("dayLow"), default=ltp) or ltp
    change = coerce_float(meta_data.get("change"), default=(ltp - prev_close))
    if change is None:
        change = ltp - prev_close
    pct_change = coerce_float(
        meta_data.get("pChange"),
        default=((change / prev_close) * 100.0 if prev_close > 0 else 0.0),
    ) or 0.0
    vwap = coerce_float(meta_data.get("averagePrice"))
    volume = coerce_int(trade_info.get("totalTradedVolume"), default=0) or 0
    turnover = coerce_float(trade_info.get("totalTradedValue"))
    tick_size = coerce_float(price_info.get("tickSize")) or get_equity_tick_size(ltp)

    # NSE tradeInfo market cap may be in INR or lakhs/crores depending on API version.
    raw_mcap = coerce_float(trade_info.get("totalMarketCap"))
    raw_ffmc = coerce_float(trade_info.get("ffmc"))
    mcap_cr = (
        round_price(raw_mcap / 10_000_000.0, 2)
        if raw_mcap is not None and raw_mcap > 10_000_000
        else (round_price(raw_mcap, 2) if raw_mcap is not None else None)
    )
    ffmc_cr = (
        round_price(raw_ffmc / 10_000_000.0, 2)
        if raw_ffmc is not None and raw_ffmc > 10_000_000
        else (round_price(raw_ffmc, 2) if raw_ffmc is not None else None)
    )

    ts_ms = timestamp_ms if timestamp_ms is not None else utc_ms_now()
    quote = Quote(
        symbol=canon_sym,
        exchange=Exchange.NSE,
        ltp=round_price(ltp, 2),
        change=round_price(change, 2),
        pct_change=round_price(pct_change, 2),
        open=round_price(open_px, 2),
        high=round_price(high_px, 2),
        low=round_price(low_px, 2),
        previous_close=round_price(prev_close, 2),
        volume=max(0, volume),
        turnover=round_price(turnover, 2) if turnover is not None else None,
        vwap=round_price(vwap, 2) if vwap is not None else None,
        tick_size=tick_size,
        timestamp_ms=ts_ms,
        source=DataSource.NSE_LIVE,
        delay_minutes=0,
        stale=stale,
        is_fno=bool(uni["is_fno"]) if uni else False,
        sector=uni["sector"] if uni else (str(sec_info.get("pdSectorInd") or "").strip() or None),
        company_name=str(meta_data.get("companyName") or (uni["company_name"] if uni else canon_sym)).strip(),
    )

    order_book = build_order_book_from_nse(raw_ob)
    price_band_raw = price_info.get("priceBand")
    price_band = str(price_band_raw).strip() if price_band_raw not in (None, "") else None
    is_suspended = bool(str(sec_info.get("isSuspended") or "").strip().lower() in ("true", "1", "yes", "y"))

    meta = build_provenance_meta(
        source=DataSource.NSE_LIVE,
        market_state=market_state,
        exchange=Exchange.NSE,
        delay_minutes=0,
        market_sub_phase=market_sub_phase,
        latency_ms=latency_ms,
        stale=stale,
        fallback_reason=fallback_reason,
    )

    return QuoteDetail(
        quote=quote,
        order_book=order_book,
        delivery_pct=round_price(d, 2)
        if (d := coerce_float(trade_info.get("deliveryToTradedQuantity"))) is not None
        else None,
        impact_cost=round_price(ic, 4)
        if (ic := coerce_float(trade_info.get("impactCost"))) is not None
        else None,
        daily_volatility=round_price(dv, 2)
        if (dv := coerce_float(price_info.get("cmDailyVolatility"))) is not None
        else None,
        annual_volatility=round_price(av, 2)
        if (av := coerce_float(price_info.get("cmAnnualVolatility"))) is not None
        else None,
        market_cap_cr=mcap_cr,
        free_float_mcap_cr=ffmc_cr,
        applicable_margin_pct=round_price(am, 2)
        if (am := coerce_float(trade_info.get("applicableMargin", sec_info.get("varMargin")))) is not None
        else None,
        year_high=round_price(yh, 2)
        if (yh := coerce_float(price_info.get("yearHigh"))) is not None
        else None,
        year_low=round_price(yl, 2)
        if (yl := coerce_float(price_info.get("yearLow"))) is not None
        else None,
        price_band=price_band,
        sector_pe=round_price(sp, 2)
        if (sp := coerce_float(sec_info.get("pdSectorPe"))) is not None
        else None,
        symbol_pe=round_price(syp, 2)
        if (syp := coerce_float(sec_info.get("pdSymbolPe"))) is not None
        else None,
        basic_industry=str(sec_info.get("basicIndustry") or "").strip() or None,
        isin=str(meta_data.get("isinCode") or (uni["isin"] if uni else "") or "").strip() or None,
        is_suspended=is_suspended,
        alias_notice=alias_notice,
        last_update_time=str(rec.get("lastUpdateTime") or "").strip() or None,
        meta=meta,
    )


def parse_index_chart_dynamic(
    payload: Any,
    max_points: int = 600,
) -> dict[str, Any]:
    """Parse `/api/chart-databyindex-dynamic`, applying the `-19800s` IST-as-UTC epoch fix."""
    if not isinstance(payload, dict):
        return {"name": None, "close_price": 0.0, "identifier": None, "total_raw_points": 0, "points": []}

    raw_pts = payload.get("grapthData")  # Note NSE's exact spelling 'grapthData'
    if not isinstance(raw_pts, list):
        raw_pts = payload.get("graphData")
    if not isinstance(raw_pts, list):
        raw_pts = []

    parsed: list[dict[str, Any]] = []
    for pt in raw_pts:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            continue
        ts_raw = coerce_float(pt[0])
        px = coerce_float(pt[1])
        if ts_raw is None or px is None:
            continue
        true_utc_sec = nse_fake_utc_to_true_utc_sec(ts_raw)
        entry: dict[str, Any] = {
            "time": true_utc_sec,
            "price": round_price(px, 2),
        }
        if len(pt) >= 3 and pt[2] is not None:
            entry["session"] = str(pt[2])
        parsed.append(entry)

    sampled = downsample_points(parsed, max_points=max_points)
    return {
        "name": payload.get("name"),
        "identifier": payload.get("identifier"),
        "close_price": round_price(coerce_float(payload.get("closePrice"), default=0.0) or 0.0, 2),
        "total_raw_points": len(parsed),
        "points": sampled,
    }


# ---------------------------------------------------------------------------
# Async HTTP/1.1 NSE Session Client
# ---------------------------------------------------------------------------
class NSEClient:
    """Async wrapper over stdlib urllib HTTP/1.1 + CookieJar session for NSE India."""

    def __init__(
        self,
        *,
        rate_limiter: Optional[TokenBucketRateLimiter] = None,
        cache: Optional[TTLCache] = None,
        circuit_breaker: Optional[CircuitBreaker] = None,
        timeout_sec: float = 10.0,
        cookie_ttl_sec: float = 240.0,
    ) -> None:
        self.rate_limiter = rate_limiter or TokenBucketRateLimiter()
        self.cache = cache or TTLCache()
        self.cb = circuit_breaker or CircuitBreaker(provider="nse")
        self.timeout_sec = float(timeout_sec)
        self.cookie_ttl_sec = float(cookie_ttl_sec)

        self._session_lock = threading.Lock()
        self._cookie_jar = http.cookiejar.CookieJar()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self._cookie_jar)
        )
        self._warmed_at: float = 0.0

    def _reset_session_sync(self) -> None:
        self._cookie_jar = http.cookiejar.CookieJar()
        self._opener = urllib.request.build_opener(
            urllib.request.HTTPCookieProcessor(self._cookie_jar)
        )
        self._warmed_at = 0.0

    def _warmup_sync(self, force: bool = False) -> None:
        with self._session_lock:
            now = time.monotonic()
            if not force and self._warmed_at > 0 and (now - self._warmed_at) < self.cookie_ttl_sec:
                return
            if force:
                self._reset_session_sync()
            req = urllib.request.Request(
                NSE_ENDPOINTS["warmup"],
                headers=dict(NSE_WARMUP_HEADERS),
                method="GET",
            )
            try:
                with self._opener.open(req, timeout=self.timeout_sec) as resp:
                    _ = resp.read()
                    if resp.status >= 400:
                        raise UpstreamBlockedError(f"NSE warmup HTTP {resp.status}")
                self._warmed_at = time.monotonic()
            except urllib.error.HTTPError as exc:
                raise UpstreamBlockedError(f"NSE warmup HTTP {exc.code}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                raise IngestionError(f"NSE warmup failed: {exc}") from exc

    def _get_json_sync(self, url: str) -> Any:
        # Ensure session is warm
        self._warmup_sync(force=False)

        last_exc: Optional[Exception] = None
        for attempt in range(2):
            req = urllib.request.Request(
                url,
                headers=dict(NSE_BROWSER_HEADERS),
                method="GET",
            )
            try:
                with self._session_lock:
                    opener = self._opener
                with opener.open(req, timeout=self.timeout_sec) as resp:
                    status = int(getattr(resp, "status", 200))
                    raw = resp.read()
                    enc = resp.headers.get("Content-Encoding", "")
                    ctype = resp.headers.get("Content-Type", "")
            except urllib.error.HTTPError as exc:
                code = int(exc.code)
                if code in (401, 403) and attempt == 0:
                    last_exc = UpstreamBlockedError(f"NSE HTTP {code} for {url}")
                    self._warmup_sync(force=True)
                    continue
                if code in (401, 403, 429):
                    raise UpstreamBlockedError(f"NSE HTTP {code} for {url}") from exc
                raise IngestionError(f"NSE HTTP {code} for {url}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                raise IngestionError(f"NSE network error for {url}: {exc}") from exc

            if status in (401, 403) and attempt == 0:
                last_exc = UpstreamBlockedError(f"NSE HTTP {status} for {url}")
                self._warmup_sync(force=True)
                continue
            if status in (401, 403, 429):
                raise UpstreamBlockedError(f"NSE HTTP {status} for {url}")
            if status >= 400:
                raise IngestionError(f"NSE HTTP {status} for {url}")

            text = _decode_http_body(raw, enc)
            stripped = text.lstrip()
            if stripped.startswith("<") or ("html" in ctype.lower() and not stripped.startswith(("{", "["))):
                if attempt == 0:
                    last_exc = UpstreamBlockedError(f"NSE returned HTML/WAF block for {url}")
                    self._warmup_sync(force=True)
                    continue
                raise UpstreamBlockedError(f"NSE returned HTML/WAF block for {url}")

            try:
                return json.loads(text)
            except json.JSONDecodeError as exc:
                raise IngestionError(f"NSE returned malformed JSON for {url}: {exc}") from exc

        raise last_exc or IngestionError(f"NSE request failed for {url}")

    async def _fetch_cached(
        self,
        cache_key: str,
        url: str,
        ttl_sec: float,
        *,
        bypass_cache: bool = False,
    ) -> Any:
        full_key = f"nse:{cache_key}"
        found, cached = self.cache.get(full_key, bypass=bypass_cache)
        if found:
            return cached

        if not self.cb.allow_request():
            rem = self.cb.snapshot().cooldown_remaining_sec
            raise CircuitOpenError(f"NSE circuit OPEN (retry in {rem:.1f}s)")

        await self.rate_limiter.acquire("nse")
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

    async def warmup(self, force: bool = False) -> None:
        await asyncio.to_thread(self._warmup_sync, force)

    async def fetch_market_status(
        self, bypass_cache: bool = False
    ) -> tuple[Optional[str], Optional[GiftNiftyInfo], dict[str, Any]]:
        payload = await self._fetch_cached(
            "market_status",
            NSE_ENDPOINTS["market_status"],
            CACHE_TTLS_SEC["market_status"],
            bypass_cache=bypass_cache,
        )
        return parse_market_status(payload)

    async def fetch_all_indices(
        self, bypass_cache: bool = False
    ) -> tuple[list[IndexQuote], Optional[MarketBreadth]]:
        payload = await self._fetch_cached(
            "all_indices",
            NSE_ENDPOINTS["all_indices"],
            CACHE_TTLS_SEC["indices"],
            bypass_cache=bypass_cache,
        )
        return parse_all_indices(payload)

    async def fetch_gainers_losers(
        self, bypass_cache: bool = False
    ) -> dict[str, list[MoverItem]]:
        g_payload, l_payload = await asyncio.gather(
            self._fetch_cached(
                "gainers",
                NSE_ENDPOINTS["gainers"],
                CACHE_TTLS_SEC["movers"],
                bypass_cache=bypass_cache,
            ),
            self._fetch_cached(
                "losers",
                NSE_ENDPOINTS["losers"],  # exact NSE spelling: index=loosers
                CACHE_TTLS_SEC["movers"],
                bypass_cache=bypass_cache,
            ),
        )
        return {
            "gainers": parse_variations(g_payload, bucket="NIFTY"),
            "losers": parse_variations(l_payload, bucket="NIFTY"),
        }

    async def fetch_volume_gainers(self, bypass_cache: bool = False) -> list[MoverItem]:
        payload = await self._fetch_cached(
            "volume_gainers",
            NSE_ENDPOINTS["volume_gainers"],
            CACHE_TTLS_SEC["movers"],
            bypass_cache=bypass_cache,
        )
        return parse_volume_gainers(payload)

    async def fetch_most_active(self, bypass_cache: bool = False) -> list[MoverItem]:
        payload = await self._fetch_cached(
            "most_active",
            NSE_ENDPOINTS["most_active_volume"],
            CACHE_TTLS_SEC["movers"],
            bypass_cache=bypass_cache,
        )
        return parse_most_active(payload)

    async def fetch_fii_dii(self, bypass_cache: bool = False) -> list[FiiDiiEntry]:
        payload = await self._fetch_cached(
            "fiidii",
            NSE_ENDPOINTS["fiidii"],
            CACHE_TTLS_SEC["fiidii"],
            bypass_cache=bypass_cache,
        )
        return parse_fii_dii(payload)

    async def fetch_turnover(self, bypass_cache: bool = False) -> list[dict[str, Any]]:
        payload = await self._fetch_cached(
            "turnover",
            NSE_ENDPOINTS["market_turnover"],
            CACHE_TTLS_SEC["turnover"],
            bypass_cache=bypass_cache,
        )
        return parse_turnover(payload)

    async def fetch_quote_detail(
        self,
        symbol: str,
        *,
        market_state: MarketState = MarketState.OPEN,
        market_sub_phase: Optional[str] = None,
        bypass_cache: bool = False,
    ) -> QuoteDetail:
        canon, alias_notice = resolve_symbol_alias(symbol)
        encoded = urllib.parse.quote(canon, safe="")
        url = NSE_ENDPOINTS["quote_detail"].format(symbol=encoded)
        t0 = time.monotonic()
        payload = await self._fetch_cached(
            f"quote_detail:{canon}",
            url,
            CACHE_TTLS_SEC["quote_detail"],
            bypass_cache=bypass_cache,
        )
        latency_ms = int(round((time.monotonic() - t0) * 1000.0))
        return parse_quote_detail(
            payload,
            canon,
            market_state=market_state,
            market_sub_phase=market_sub_phase,
            latency_ms=latency_ms,
            alias_notice=alias_notice,
        )

    async def fetch_index_chart_dynamic(
        self,
        index_name: str = "NIFTY 50",
        *,
        max_points: int = 600,
        bypass_cache: bool = False,
    ) -> dict[str, Any]:
        encoded = urllib.parse.quote(index_name, safe="")
        url = NSE_ENDPOINTS["chart_dynamic"].format(index=encoded)
        payload = await self._fetch_cached(
            f"chart_dyn:{index_name}",
            url,
            CACHE_TTLS_SEC["index_chart_dynamic"],
            bypass_cache=bypass_cache,
        )
        return parse_index_chart_dynamic(payload, max_points=max_points)

    def health_snapshot(self) -> ProviderHealth:
        st = self.cache.stats(prefix="nse:")
        return self.cb.snapshot(cache_hit_rate_pct=st["hit_rate_pct"])

    def close(self) -> None:
        with self._session_lock:
            self._cookie_jar.clear()
            self._warmed_at = 0.0
