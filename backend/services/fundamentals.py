"""Free real fundamental valuation fetcher & cache (Yahoo Finance quoteSummary + Screener.in).

Supports:
- Full core universe screener (`GET /api/fundamentals`)
- On-demand lookup for any of the 2,669 NSE equities (`GET /api/fundamentals/{symbol}`)
- Graceful fallback to the real bundled snapshot if upstream temporarily rate-limits.
"""

from __future__ import annotations

import http.cookiejar
import json
import logging
import re
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

_CACHE_TTL_SEC = 6 * 3600
_cache_all: dict[str, Any] = {"ts": 0.0, "items": [], "fetched_at": ""}
_cache_single: dict[str, tuple[float, dict[str, Any]]] = {}

_SNAPSHOT_PATH = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "src"
    / "lib"
    / "localEngine"
    / "fundamentalsSnapshot.json"
)
_UNIVERSE_PATH = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "src"
    / "lib"
    / "localEngine"
    / "universeData.json"
)


def _raw_num(d: dict[str, Any], key: str) -> Optional[float]:
    v = d.get(key) if isinstance(d, dict) else None
    val = v.get("raw") if isinstance(v, dict) else v
    if isinstance(val, (int, float)) and val == val:
        return float(val)
    return None


def _get_yahoo_session() -> tuple[urllib.request.OpenerDirector, str]:
    cj = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))
    opener.addheaders = [("User-Agent", _UA)]
    try:
        opener.open("https://fc.yahoo.com", timeout=6)
    except Exception:
        pass
    crumb = opener.open("https://query2.finance.yahoo.com/v1/test/getcrumb", timeout=8).read().decode("utf-8", "ignore").strip()
    return opener, crumb


def _load_snapshot_items() -> list[dict[str, Any]]:
    try:
        if _SNAPSHOT_PATH.exists():
            data = json.loads(_SNAPSHOT_PATH.read_text(encoding="utf-8"))
            items = data.get("items")
            if isinstance(items, list):
                return items
    except Exception as exc:
        logger.warning("Failed to read fundamentals snapshot: %s", exc)
    return []


def _load_universe_meta() -> list[dict[str, Any]]:
    try:
        if _UNIVERSE_PATH.exists():
            return json.loads(_UNIVERSE_PATH.read_text(encoding="utf-8"))
    except Exception:
        pass
    return []


def _fetch_one(
    symbol: str,
    company_name: str,
    sector: str,
    yahoo_symbol: str,
    opener: urllib.request.OpenerDirector,
    crumb: str,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "symbol": symbol,
        "companyName": company_name,
        "sector": sector,
        "yahooSector": None,
        "industry": None,
        "summary": None,
        "price": None,
        "marketCapCr": None,
        "bookValue": None,
        "pb": None,
        "trailingPe": None,
        "forwardPe": None,
        "eps": None,
        "roePct": None,
        "roaPct": None,
        "rocePct": None,
        "debtToEquity": None,
        "currentRatio": None,
        "operatingMarginPct": None,
        "profitMarginPct": None,
        "revenueGrowthPct": None,
        "earningsGrowthPct": None,
        "dividendYieldPct": None,
        "freeCashFlowCr": None,
        "targetMeanPrice": None,
        "recommendationKey": None,
        "numAnalysts": None,
        "week52High": None,
        "week52Low": None,
        "beta": None,
        "source": "YAHOO_QUOTE_SUMMARY",
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
    }

    if crumb:
        try:
            url = (
                f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{urllib.parse.quote(yahoo_symbol)}"
                f"?modules=defaultKeyStatistics,financialData,assetProfile,summaryDetail&crumb={urllib.parse.quote(crumb)}"
            )
            req = urllib.request.Request(url, headers={"User-Agent": _UA})
            txt = opener.open(req, timeout=10).read().decode("utf-8", "ignore")
            res = json.loads(txt)["quoteSummary"]["result"][0]
            fd = res.get("financialData") or {}
            ks = res.get("defaultKeyStatistics") or {}
            ap = res.get("assetProfile") or {}
            sd = res.get("summaryDetail") or {}

            price = _raw_num(fd, "currentPrice")
            mcap = _raw_num(sd, "marketCap")
            fcf = _raw_num(fd, "freeCashflow")
            summary = (ap.get("longBusinessSummary") or "").strip()
            if len(summary) > 360:
                cut = summary[:357]
                dot = cut.rfind(".")
                summary = cut[: dot + 1] if dot > 180 else cut + "..."

            def pct(d: dict[str, Any], k: str) -> Optional[float]:
                v = _raw_num(d, k)
                return round(v * 100.0, 2) if v is not None else None

            def rnd(d: dict[str, Any], k: str) -> Optional[float]:
                v = _raw_num(d, k)
                return round(v, 2) if v is not None else None

            out.update(
                {
                    "yahooSector": ap.get("sector"),
                    "industry": ap.get("industry"),
                    "summary": summary or None,
                    "price": round(price, 2) if price is not None else None,
                    "marketCapCr": round(mcap / 1e7, 0) if mcap is not None else None,
                    "bookValue": rnd(ks, "bookValue"),
                    "pb": rnd(ks, "priceToBook"),
                    "trailingPe": rnd(sd, "trailingPE"),
                    "forwardPe": rnd(sd, "forwardPE"),
                    "eps": rnd(ks, "trailingEps"),
                    "roePct": pct(fd, "returnOnEquity"),
                    "roaPct": pct(fd, "returnOnAssets"),
                    "debtToEquity": rnd(fd, "debtToEquity"),
                    "currentRatio": rnd(fd, "currentRatio"),
                    "operatingMarginPct": pct(fd, "operatingMargins"),
                    "profitMarginPct": pct(fd, "profitMargins"),
                    "revenueGrowthPct": pct(fd, "revenueGrowth"),
                    "earningsGrowthPct": pct(fd, "earningsGrowth"),
                    "dividendYieldPct": pct(sd, "dividendYield"),
                    "freeCashFlowCr": round(fcf / 1e7, 0) if fcf is not None else None,
                    "targetMeanPrice": rnd(fd, "targetMeanPrice"),
                    "recommendationKey": fd.get("recommendationKey") if isinstance(fd.get("recommendationKey"), str) else None,
                    "numAnalysts": int(_raw_num(fd, "numberOfAnalystOpinions") or 0) or None,
                    "week52High": rnd(sd, "fiftyTwoWeekHigh"),
                    "week52Low": rnd(sd, "fiftyTwoWeekLow"),
                    "beta": rnd(sd, "beta"),
                }
            )
            if not out["sector"] or out["sector"] == "NSE Equity":
                out["sector"] = ap.get("sector") or "NSE Equity"
        except Exception as exc:
            logger.debug("Yahoo quoteSummary failed for %s: %s", symbol, exc)

    # Enrich ROCE or missing ratios from Screener.in public page
    try:
        surl = f"https://www.screener.in/company/{urllib.parse.quote(symbol)}/consolidated/"
        req = urllib.request.Request(surl, headers={"User-Agent": _UA})
        html = urllib.request.urlopen(req, timeout=8).read().decode("utf-8", "ignore")
        roce_m = re.search(r'ROCE\s*</span>\s*<span[^>]*>\s*<span class="number">([-\d.,]+)', html)
        if roce_m:
            out["rocePct"] = float(roce_m.group(1).replace(",", ""))
            out["source"] = "YAHOO_AND_SCREENER"
        if out["bookValue"] is None:
            bv_m = re.search(r'Book Value\s*</span>\s*<span[^>]*>.*?<span class="number">([-\d.,]+)', html, re.S)
            if bv_m:
                out["bookValue"] = float(bv_m.group(1).replace(",", ""))
    except Exception:
        pass

    return out


def fetch_all_fundamentals(force: bool = False) -> dict[str, Any]:
    """Return fundamentals for the core universe (6h cached; snapshot fallback)."""
    now = time.time()
    if not force and _cache_all["items"] and (now - _cache_all["ts"]) < _CACHE_TTL_SEC:
        return {
            "fetched_at": _cache_all["fetched_at"],
            "count": len(_cache_all["items"]),
            "source": "LIVE_CACHE",
            "items": _cache_all["items"],
        }

    # First serve snapshot immediately if not forced, and warm cache
    if not force:
        snap = _load_snapshot_items()
        if snap:
            ts_str = snap[0].get("fetchedAt") or datetime.now(timezone.utc).isoformat()
            _cache_all.update({"ts": now, "items": snap, "fetched_at": ts_str})
            return {"fetched_at": ts_str, "count": len(snap), "source": "SNAPSHOT", "items": snap}

    universe = _load_universe_meta()
    try:
        opener, crumb = _get_yahoo_session()
    except Exception:
        snap = _load_snapshot_items()
        return {
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "count": len(snap),
            "source": "SNAPSHOT_FALLBACK",
            "items": snap,
        }

    results: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=5) as ex:
        futs = [
            ex.submit(
                _fetch_one,
                u["symbol"],
                u.get("company_name", u["symbol"]),
                u.get("sector", "NSE Equity"),
                u.get("yahoo_nse") or f"{u['symbol']}.NS",
                opener,
                crumb,
            )
            for u in universe
        ]
        for fut in as_completed(futs):
            try:
                results.append(fut.result())
            except Exception:
                pass

    if not results:
        results = _load_snapshot_items()
    order = {u["symbol"]: i for i, u in enumerate(universe)}
    results.sort(key=lambda r: order.get(r["symbol"], 999))
    ts_str = datetime.now(timezone.utc).isoformat()
    _cache_all.update({"ts": now, "items": results, "fetched_at": ts_str})
    return {
        "fetched_at": ts_str,
        "count": len(results),
        "source": "LIVE_YAHOO_SCREENER",
        "items": results,
    }


def fetch_single_fundamental(symbol: str) -> Optional[dict[str, Any]]:
    """Fetch real fundamentals on demand for ANY NSE equity symbol."""
    clean = symbol.strip().upper()
    if not clean or len(clean) > 24:
        return None
    now = time.time()
    cached = _cache_single.get(clean)
    if cached and (now - cached[0]) < _CACHE_TTL_SEC:
        return cached[1]

    # Check bundled snapshot first for instant response on core 43
    for item in _load_snapshot_items():
        if item.get("symbol") == clean:
            _cache_single[clean] = (now, item)
            return item

    try:
        opener, crumb = _get_yahoo_session()
        rec = _fetch_one(clean, clean, "NSE Equity", f"{clean}.NS", opener, crumb)
        if rec.get("price") is not None or rec.get("bookValue") is not None:
            _cache_single[clean] = (now, rec)
            return rec
    except Exception as exc:
        logger.warning("Single fundamental fetch failed for %s: %s", clean, exc)
    return None
