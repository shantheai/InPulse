"""Shared ingestion helpers, defensive numeric coercers, exceptions, and raw DTOs."""

from __future__ import annotations

import math
import random
import re
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

from backend.config import IST_OFFSET_SECONDS, IST_TZ_NAME, get_equity_tick_size
from backend.schemas import (
    CandleBar,
    Exchange,
    MarketBreadth,
    OrderBook,
    OrderBookLevel,
    ProvenanceMeta,
    Quote,
    SectorPerformance,
)

IST = ZoneInfo(IST_TZ_NAME)

_NULL_TOKENS = frozenset({"", "-", "--", "n/a", "na", "null", "none", "nan", "inf", "-inf"})
_SCALED_RE = re.compile(
    r"^\s*([+-]?\d+(?:,\d+)*(?:\.\d+)?)\s*(k|thousand|l|lac|lacs|lakh|lakhs|cr|crore|crores|m|b)?\s*$",
    re.IGNORECASE,
)


class IngestionError(RuntimeError):
    """Base error for ingestion layer failures."""


class CircuitOpenError(IngestionError):
    """Raised when a provider circuit breaker is OPEN and requests fail fast."""


class UpstreamBlockedError(IngestionError):
    """Raised when an upstream endpoint returns 401/403/429 or WAF block HTML."""


@dataclass(slots=True)
class RawCandlesResult:
    """Raw OHLCV bars plus provenance returned by MarketDataHub.get_candles()."""

    symbol: str
    exchange: Exchange
    tf: str
    bars: list[CandleBar]
    prev_day_ohlc: Optional[dict[str, float]] = None
    alias_notice: Optional[str] = None
    meta: Optional[ProvenanceMeta] = None


def utc_ms_now() -> int:
    """Current UTC epoch time in milliseconds."""
    return int(time.time() * 1000)


def utc_sec_now() -> int:
    """Current UTC epoch time in whole seconds."""
    return int(time.time())


def ist_iso(dt: Optional[datetime] = None) -> str:
    """Format a datetime (default now) as ISO-8601 in Asia/Kolkata."""
    if dt is None:
        dt = datetime.now(timezone.utc)
    elif dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(IST).isoformat()


def round_price(value: float, decimals: int = 2) -> float:
    """Round a finite float cleanly (eliminating Yahoo binary float artifacts)."""
    if not math.isfinite(value):
        return 0.0
    return round(float(value), decimals)


def round_to_tick(price: float, tick_size: Optional[float] = None) -> float:
    """Round a positive price to its nearest valid NSE/BSE equity tick increment."""
    tick = tick_size if (tick_size and tick_size > 0) else get_equity_tick_size(price)
    if tick <= 0:
        return round_price(price, 2)
    steps = round(price / tick)
    decimals = 2 if tick < 0.1 else (1 if tick < 1.0 else 2)
    return round(steps * tick, decimals)


def coerce_float(value: Any, default: Optional[float] = None) -> Optional[float]:
    """Defensively convert NSE/BSE/Yahoo values (strings with commas/% or numbers) to float."""
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        fval = float(value)
        return fval if math.isfinite(fval) else default
    if isinstance(value, str):
        cleaned = value.strip()
        if cleaned.lower() in _NULL_TOKENS:
            return default
        cleaned = cleaned.replace(",", "").replace("₹", "").replace("%", "").strip()
        if cleaned.lower() in _NULL_TOKENS:
            return default
        try:
            fval = float(cleaned)
            return fval if math.isfinite(fval) else default
        except ValueError:
            return default
    return default


def coerce_int(value: Any, default: Optional[int] = None) -> Optional[int]:
    """Defensively convert numeric strings/floats to int."""
    fval = coerce_float(value, default=None)
    if fval is None:
        return default
    try:
        return int(round(fval))
    except (ValueError, OverflowError):
        return default


def parse_indian_scaled_number(value: Any, default: Optional[float] = None) -> Optional[float]:
    """Parse Indian formatted numbers such as '1.51 L', '157.98 Cr', '42.5K', or plain numbers."""
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        fval = float(value)
        return fval if math.isfinite(fval) else default
    if not isinstance(value, str):
        return default

    cleaned = value.strip().replace("₹", "")
    if cleaned.lower() in _NULL_TOKENS:
        return default

    match = _SCALED_RE.match(cleaned)
    if not match:
        return coerce_float(cleaned, default=default)

    num_str, unit = match.group(1), (match.group(2) or "").lower()
    base = coerce_float(num_str, default=None)
    if base is None:
        return default

    if unit in ("k", "thousand"):
        return base * 1_000.0
    if unit in ("l", "lac", "lacs", "lakh", "lakhs"):
        return base * 100_000.0
    if unit in ("cr", "crore", "crores"):
        return base * 10_000_000.0
    if unit == "m":
        return base * 1_000_000.0
    if unit == "b":
        return base * 1_000_000_000.0
    return base


def parse_indian_crores(value: Any, default: Optional[float] = None) -> Optional[float]:
    """Parse a value and express it in Crores (1 Cr = 1e7).

    Strings with explicit unit suffixes ('157.98 Cr', '1.51 L', '42 K') are
    scaled accordingly. Bare numbers or plain numeric strings without a unit are
    returned as-is (assumed already expressed in Crores, matching NSE turnover/FII APIs).
    """
    if value is None or isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        fval = float(value)
        return fval if math.isfinite(fval) else default
    if not isinstance(value, str):
        return default

    cleaned = value.strip().replace("₹", "")
    if cleaned.lower() in _NULL_TOKENS:
        return default
    match = _SCALED_RE.match(cleaned)
    if not match:
        return coerce_float(cleaned, default=default)
    unit = (match.group(2) or "").lower()
    if not unit:
        return coerce_float(match.group(1), default=default)
    raw = parse_indian_scaled_number(cleaned, default=None)
    if raw is None:
        return default
    return raw / 10_000_000.0


def nse_fake_utc_to_true_utc_sec(epoch_val: int | float) -> int:
    """Fix NSE chart-databyindex-dynamic IST-as-UTC fake epoch by subtracting 19800s.

    Accepts either epoch milliseconds (> 1e11) or epoch seconds and returns true UTC seconds.
    """
    sec = float(epoch_val) / 1000.0 if epoch_val > 100_000_000_000 else float(epoch_val)
    return int(round(sec)) - IST_OFFSET_SECONDS


def downsample_points(points: list[Any], max_points: int = 600) -> list[Any]:
    """Downsample a chronological list while preserving the first and last points."""
    n = len(points)
    if max_points <= 0 or n <= max_points:
        return list(points)
    if max_points == 1:
        return [points[-1]]
    if max_points == 2:
        return [points[0], points[-1]]

    step = (n - 1) / float(max_points - 1)
    indices = [int(round(i * step)) for i in range(max_points)]
    # Guarantee monotonic uniqueness with exact endpoints
    indices[0] = 0
    indices[-1] = n - 1
    out: list[Any] = []
    last_idx = -1
    for idx in indices:
        clamped = min(max(idx, 0), n - 1)
        if clamped > last_idx:
            out.append(points[clamped])
            last_idx = clamped
    return out


def build_order_book_from_nse(raw_ob: Optional[dict[str, Any]]) -> Optional[OrderBook]:
    """Parse NSE NextApi GetQuoteApi 5-level `orderBook` dict into OrderBook."""
    if not isinstance(raw_ob, dict) or not raw_ob:
        return None

    bids: list[OrderBookLevel] = []
    asks: list[OrderBookLevel] = []

    for lvl in range(1, 6):
        bp = coerce_float(raw_ob.get(f"buyPrice{lvl}"))
        bq = coerce_int(raw_ob.get(f"buyQuantity{lvl}"), default=0) or 0
        bo = coerce_int(raw_ob.get(f"buyOrder{lvl}"), default=None)
        if bp is not None and bp > 0 and bq >= 0:
            bids.append(OrderBookLevel(price=round_price(bp, 2), quantity=bq, orders=bo))

        sp = coerce_float(raw_ob.get(f"sellPrice{lvl}"))
        sq = coerce_int(raw_ob.get(f"sellQuantity{lvl}"), default=0) or 0
        so = coerce_int(raw_ob.get(f"sellOrder{lvl}"), default=None)
        if sp is not None and sp > 0 and sq >= 0:
            asks.append(OrderBookLevel(price=round_price(sp, 2), quantity=sq, orders=so))

    total_buy = coerce_int(
        raw_ob.get("totalBuyQuantity", raw_ob.get("totalBuyQty")), default=None
    )
    total_sell = coerce_int(
        raw_ob.get("totalSellQuantity", raw_ob.get("totalSellQty")), default=None
    )

    if total_buy is None:
        total_buy = sum(lvl.quantity for lvl in bids)
    if total_sell is None:
        total_sell = sum(lvl.quantity for lvl in asks)

    denom = total_buy + total_sell
    imbalance_pct = (
        round(((total_buy - total_sell) / denom) * 100.0, 2) if denom > 0 else 0.0
    )

    if not bids and not asks and total_buy == 0 and total_sell == 0:
        return None

    return OrderBook(
        bids=bids,
        asks=asks,
        total_buy_qty=max(0, total_buy),
        total_sell_qty=max(0, total_sell),
        imbalance_pct=imbalance_pct,
    )


def build_synthetic_order_book(
    ltp: float,
    tick_size: Optional[float],
    rng: random.Random,
    base_qty: int = 250,
) -> OrderBook:
    """Build a realistic 5-level simulated order book around LTP (REPLAY/SIMULATION only)."""
    tick = tick_size if (tick_size and tick_size > 0) else get_equity_tick_size(ltp)
    bids: list[OrderBookLevel] = []
    asks: list[OrderBookLevel] = []

    for lvl in range(1, 6):
        bid_px = max(tick, round_to_tick(ltp - lvl * tick, tick))
        ask_px = round_to_tick(ltp + lvl * tick, tick)
        bid_qty = max(10, int(base_qty * (0.6 + 1.4 * rng.random()) * (1.0 + 0.18 * lvl)))
        ask_qty = max(10, int(base_qty * (0.6 + 1.4 * rng.random()) * (1.0 + 0.18 * lvl)))
        bids.append(
            OrderBookLevel(
                price=bid_px,
                quantity=bid_qty,
                orders=max(1, int(rng.randint(2, 18))),
            )
        )
        asks.append(
            OrderBookLevel(
                price=ask_px,
                quantity=ask_qty,
                orders=max(1, int(rng.randint(2, 18))),
            )
        )

    total_buy = sum(b.quantity for b in bids) * rng.randint(3, 6)
    total_sell = sum(a.quantity for a in asks) * rng.randint(3, 6)
    denom = total_buy + total_sell
    imbalance_pct = round(((total_buy - total_sell) / denom) * 100.0, 2) if denom > 0 else 0.0

    return OrderBook(
        bids=bids,
        asks=asks,
        total_buy_qty=total_buy,
        total_sell_qty=total_sell,
        imbalance_pct=imbalance_pct,
    )


def compute_market_breadth(
    advances: int,
    declines: int,
    unchanged: int,
    scope: str = "NIFTY 50",
) -> MarketBreadth:
    """Compute canonical A/D ratio, breadth score (-100..+100), and regime label."""
    adv = max(0, int(advances))
    dec = max(0, int(declines))
    unc = max(0, int(unchanged))
    total = adv + dec + unc
    ad_ratio = round(adv / max(dec, 1), 2)
    raw_score = ((adv - dec) / max(total, 1)) * 100.0
    score = round(max(-100.0, min(100.0, raw_score)), 2)

    if score > 40.0:
        regime = "Strong Risk-On"
    elif score >= 15.0:
        regime = "Bullish Breadth"
    elif score >= -15.0:
        regime = "Mixed/Choppy"
    elif score >= -40.0:
        regime = "Bearish Breadth"
    else:
        regime = "Broad Sell-Off"

    return MarketBreadth(
        advances=adv,
        declines=dec,
        unchanged=unc,
        total=total,
        ad_ratio=ad_ratio,
        breadth_score=score,
        regime=regime,
        scope=scope,
    )


def compute_sector_performance(quotes: list[Quote]) -> list[SectorPerformance]:
    """Aggregate equal-weight and turnover-weighted sector performance from NSE quotes."""
    buckets: dict[str, list[Quote]] = {}
    for q in quotes:
        sector = (q.sector or "Other").strip() or "Other"
        buckets.setdefault(sector, []).append(q)

    results: list[SectorPerformance] = []
    for sector, items in buckets.items():
        if not items:
            continue
        pcts = [q.pct_change for q in items]
        eq_avg = sum(pcts) / len(pcts)
        total_turnover = sum((q.turnover or 0.0) for q in items)
        if total_turnover > 0:
            weighted = sum(q.pct_change * (q.turnover or 0.0) for q in items) / total_turnover
            turnover_cr = round(total_turnover / 10_000_000.0, 2)
        else:
            weighted = eq_avg
            turnover_cr = None

        adv = sum(1 for q in items if q.pct_change > 0)
        dec = sum(1 for q in items if q.pct_change < 0)
        unc = len(items) - adv - dec
        best = max(items, key=lambda x: x.pct_change)
        worst = min(items, key=lambda x: x.pct_change)

        results.append(
            SectorPerformance(
                sector=sector,
                pct_change=round(eq_avg, 2),
                weighted_pct_change=round(weighted, 2),
                advances=adv,
                declines=dec,
                unchanged=unc,
                turnover_cr=turnover_cr,
                top_gainer=best.symbol,
                top_loser=worst.symbol,
                stock_count=len(items),
            )
        )

    results.sort(key=lambda s: s.pct_change, reverse=True)
    return results
