"""Live high-value Indian corporate news RSS aggregator & catalyst classifier."""

from __future__ import annotations

import asyncio
import email.utils
import re
import time
import xml.etree.ElementTree as ET
from typing import Any
from urllib.parse import urlparse

import httpx

from backend import config

_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)

_FEEDS: tuple[tuple[str, str], ...] = (
    (
        "Order Wins & Contracts",
        'https://news.google.com/rss/search?q=(%22order+win%22+OR+%22bagged+order%22+OR+%22bags+order%22+OR+%22contract+worth%22+OR+%22L1+bidder%22+OR+%22LOA%22)+India+stock+crore+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
    ),
    (
        "M&A & Acquisitions",
        'https://news.google.com/rss/search?q=(%22acquires%22+OR+%22acquisition%22+OR+%22merger%22+OR+%22demerger%22+OR+%22stake+sale%22+OR+%22joint+venture%22)+NSE+BSE+crore+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
    ),
    (
        "Results & Corporate Actions",
        'https://news.google.com/rss/search?q=(%22Q3+results%22+OR+%22profit+jumps%22+OR+%22buyback%22+OR+%22bonus+issue%22+OR+%22stock+split%22+OR+%22dividend%22)+NSE+BSE+shares+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
    ),
    (
        "Deals, USFDA & Upgrades",
        'https://news.google.com/rss/search?q=(%22block+deal%22+OR+%22bulk+deal%22+OR+%22USFDA%22+OR+%22capacity+expansion%22+OR+%22target+price%22+OR+%22upgrade%22)+NSE+BSE+shares+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
    ),
    (
        "Economic Times Stocks",
        "https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms",
    ),
)

_CR_RE = re.compile(r"(?:₹|rs\.?|inr)\s*([\d,]+(?:\.\d+)?)\s*(lakh\s+crore|crore|cr\b)", re.I)
_USD_RE = re.compile(r"\$\s*([\d,]+(?:\.\d+)?)\s*(billion|bn|million|mn)", re.I)
_STRIP_SUFFIX_RE = re.compile(r"\b(ltd\.?|limited|industries|india|corp\.?|company|corporation)\b", re.I)

_EXTRA_ALIASES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("HAL", ("hindustan aeronautics",)),
    ("BEL", ("bharat electronics",)),
    ("LT", ("larsen & toubro", "larsen and toubro", "l&t ")),
    ("RELIANCE", ("reliance industries", "jio platforms")),
    ("TCS", ("tata consultancy",)),
    ("INFY", ("infosys",)),
    ("HDFCBANK", ("hdfc bank",)),
    ("ICICIBANK", ("icici bank",)),
    ("SBIN", ("state bank of india", "sbi ")),
    ("TMPV", ("tata motors",)),
    ("SUNPHARMA", ("sun pharma",)),
    ("ADANIPORTS", ("adani ports",)),
    ("ADANIENT", ("adani enterprises",)),
    ("BHARTIARTL", ("bharti airtel", "airtel")),
    ("ETERNAL", ("zomato", "eternal")),
)

_cache: dict[str, Any] = {"ts": 0.0, "items": []}


def _safe_url(raw: str) -> str:
    try:
        parsed = urlparse(raw.strip())
        if parsed.scheme in ("http", "https") and parsed.netloc:
            return raw.strip()
    except Exception:
        pass
    return "https://news.google.com"


def _extract_value(text: str) -> tuple[str | None, float]:
    m = _CR_RE.search(text)
    if m:
        val = float(m.group(1).replace(",", ""))
        is_lakh = "lakh" in m.group(2).lower()
        cr = val * 100000.0 if is_lakh else val
        if cr > 0:
            return (f"₹{m.group(1)}L Cr" if is_lakh else f"₹{m.group(1)} Cr"), cr
    m2 = _USD_RE.search(text)
    if m2:
        val = float(m2.group(1).replace(",", ""))
        is_bn = m2.group(2).lower().startswith("b")
        cr = val * 8400.0 if is_bn else val * 8.4
        if cr > 0:
            return f"${m2.group(1)} {'Bn' if is_bn else 'Mn'}", cr
    return None, 0.0


def _classify(title: str) -> tuple[str, str, int]:
    t = title.lower()
    if re.search(r"(order win|bagged|bags order|contract worth|l1 bidder|letter of award|\bloa\b|secures order|wins order|mega order)", t):
        cat, base = "ORDER_WIN", 78
    elif re.search(r"(acquir|acquisition|merger|demerger|stake sale|stake buy|joint venture|buyout|takeover|amalgamation)", t):
        cat, base = "M_AND_A", 80
    elif re.search(r"(block deal|bulk deal|promoter buy|promoter sell|fii buys|fii sells)", t):
        cat, base = "BLOCK_DEAL", 70
    elif re.search(r"(usfda|sebi|rbi|penalty|ban|approval|clearance|warning letter|inspection|litigation)", t):
        cat, base = "REGULATORY", 76
    elif re.search(r"(buyback|bonus issue|stock split|dividend|rights issue|qip|fund raise)", t):
        cat, base = "DIVIDEND_BONUS", 68
    elif re.search(r"(q[1-4]\s*(results|profit|earnings)|profit jumps|profit surges|profit falls|revenue rises|net profit|guidance)", t):
        cat, base = "RESULTS", 72
    elif re.search(r"(capacity expansion|new plant|capex|commissioning|greenfield|mou signed|data cent)", t):
        cat, base = "EXPANSION", 65
    elif re.search(r"(target price|upgrade|downgrade|buy call|sell call|outperform|brokerage|initiated coverage)", t):
        cat, base = "ANALYST", 58
    else:
        cat, base = "MARKET", 42

    bull = bool(re.search(r"(surge|rise|jump|gain|win|bagged|secures|approval|clearance|upgrade|buyback|bonus|expansion|record|beat|strong|rally|bullish|acquire)", t))
    bear = bool(re.search(r"(fall|drop|plunge|slip|slump|penalty|warning letter|loss|downgrade|miss|fraud|probe|raid|ban|weak|bearish|sell-off|exit)", t))
    sent = "BULLISH" if bull and not bear else ("BEARISH" if bear and not bull else "NEUTRAL")
    return cat, sent, base


def _match_symbols(title: str) -> list[str]:
    lower = f" {title.lower()} "
    hits: list[str] = []
    seen: set[str] = set()
    for sym, pats in _EXTRA_ALIASES:
        if any(p in lower for p in pats) and sym not in seen:
            seen.add(sym)
            hits.append(sym)
    for stock in config.UNIVERSE_STOCKS:
        sym = str(stock["symbol"])
        if sym in seen:
            continue
        clean = _STRIP_SUFFIX_RE.sub("", str(stock["company_name"]).lower()).strip()
        if len(clean) >= 5 and clean in lower:
            seen.add(sym)
            hits.append(sym)
        elif len(sym) >= 4 and re.search(rf"\b{re.escape(sym.lower())}\b", lower):
            seen.add(sym)
            hits.append(sym)
    return hits[:3]


def _parse_feed(xml_text: str, fallback_source: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return items

    now_ms = int(time.time() * 1000)
    for node in root.findall(".//item")[:18]:
        raw_title = (node.findtext("title") or "").strip()
        if not raw_title:
            continue
        link = _safe_url(node.findtext("link") or "")
        pub_raw = (node.findtext("pubDate") or "").strip()
        try:
            dt = email.utils.parsedate_to_datetime(pub_raw) if pub_raw else None
            pub_ms = int(dt.timestamp() * 1000) if dt else now_ms
            pub_iso = dt.isoformat() if dt else time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        except Exception:
            pub_ms = now_ms
            pub_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

        src = (node.findtext("source") or fallback_source).strip()
        title = raw_title
        dash_idx = raw_title.rfind(" - ")
        if dash_idx > 25 and len(raw_title) - dash_idx < 42:
            src = raw_title[dash_idx + 3 :].strip() or src
            title = raw_title[:dash_idx].strip()

        val_label, val_cr = _extract_value(title)
        cat, sent, base = _classify(title)
        boost = 18 if val_cr >= 5000 else 14 if val_cr >= 1000 else 9 if val_cr >= 250 else (5 if val_cr > 0 else 0)
        syms = _match_symbols(title)
        impact = min(99, base + boost + (5 if syms else 0))

        clean_id = re.sub(r"\W+", "", title[:32])
        items.append(
            {
                "id": f"{pub_ms}-{clean_id}",
                "title": title,
                "source": src,
                "url": link,
                "publishedAt": pub_iso,
                "publishedMs": pub_ms,
                "category": cat,
                "impactScore": impact,
                "sentiment": sent,
                "dealValueLabel": val_label,
                "dealValueCr": round(val_cr, 2),
                "matchedSymbols": syms,
            }
        )
    return items


async def fetch_corporate_news(force: bool = False) -> dict[str, Any]:
    now = time.time()
    if not force and _cache["items"] and (now - _cache["ts"]) < 180.0:
        return {"items": _cache["items"], "fetched_at_ms": int(_cache["ts"] * 1000)}

    async def _get(name: str, url: str) -> list[dict[str, Any]]:
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True, headers={"User-Agent": _BROWSER_UA}) as client:
                r = await client.get(url)
                if r.status_code != 200:
                    return []
                return _parse_feed(r.text, name)
        except Exception:
            return []

    batches = await asyncio.gather(*(_get(n, u) for n, u in _FEEDS))
    seen: set[str] = set()
    merged: list[dict[str, Any]] = []
    for batch in batches:
        for item in batch:
            key = re.sub(r"[^a-z0-9]", "", item["title"].lower())[:48]
            if key in seen:
                continue
            seen.add(key)
            merged.append(item)

    merged.sort(key=lambda x: (-x["impactScore"], -x["publishedMs"]))
    merged = merged[:80]
    if merged:
        _cache["ts"] = now
        _cache["items"] = merged
    return {"items": merged, "fetched_at_ms": int(now * 1000)}
