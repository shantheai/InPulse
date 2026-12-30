"""Official NSE EQUITY_L.csv ISIN-deduped security master service."""

from __future__ import annotations

import csv
import io
import time
from typing import Any

import httpx

from backend import config

_NSE_EQUITY_LIST_URL = "https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv"
_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_cache: dict[str, Any] = {"ts": 0.0, "records": []}


def _classify_series(series: str) -> str:
    s = series.upper()
    if s == "EQ":
        return "EQ"
    if s in ("BE", "BZ"):
        return "BE"
    if s in ("SM", "ST", "SZ"):
        return "SME"
    return "OTHER"


async def fetch_security_master(force: bool = False) -> list[dict[str, Any]]:
    """Fetch & ISIN-deduplicate official NSE EQUITY_L.csv (cached 12 hours)."""
    now = time.time()
    if not force and _cache["records"] and (now - _cache["ts"]) < 43200.0:
        return _cache["records"]

    core_map = {str(s["symbol"]).upper(): s for s in config.UNIVERSE_STOCKS}
    try:
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True, headers={"User-Agent": _UA}) as client:
            resp = await client.get(_NSE_EQUITY_LIST_URL)
            resp.raise_for_status()
            text = resp.text
    except Exception:
        return _cache["records"]

    reader = csv.DictReader(io.StringIO(text))
    seen_isin: set[str] = set()
    records: list[dict[str, Any]] = []
    for row in reader:
        clean = {k.strip(): (v or "").strip() for k, v in row.items() if k}
        sym = clean.get("SYMBOL", "").upper()
        if not sym:
            continue
        isin = clean.get("ISIN NUMBER", "").upper()
        if isin and isin in seen_isin:
            continue
        if isin:
            seen_isin.add(isin)
        series = clean.get("SERIES", "EQ").upper()
        s_class = _classify_series(series)
        core = core_map.get(sym)
        try:
            lot = max(1, int(clean.get("MARKET LOT", "1")))
        except ValueError:
            lot = 1
        records.append(
            {
                "symbol": sym,
                "company_name": clean.get("NAME OF COMPANY", sym),
                "series": series,
                "series_class": s_class,
                "isin": isin or None,
                "lot_size": lot,
                "bse_code": core.get("bse_code") if core else None,
                "sector": core.get("sector") if core else None,
                "is_fno": bool(core.get("is_fno")) if core else False,
                "intraday_eligible": s_class == "EQ",
            }
        )

    if records:
        _cache["ts"] = now
        _cache["records"] = records
    return records
