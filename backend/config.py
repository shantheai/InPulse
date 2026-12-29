"""Single source of truth for IN-PULSE configuration, universe, calendars, fees, and endpoints."""

from __future__ import annotations

import os
import re
from datetime import date
from pathlib import Path
from typing import Any, Final

# ---------------------------------------------------------------------------
# App Metadata & Runtime Paths
# ---------------------------------------------------------------------------
APP_NAME: Final[str] = "IN-PULSE"
APP_VERSION: Final[str] = "1.0.0"
APP_TAGLINE: Final[str] = "Real-Time NSE/BSE Intraday Trading Insights & Tracking Terminal"
DISCLAIMER: Final[str] = (
    "Educational & analytical insights only. Not SEBI-registered investment advice. "
    "Paper trading only — no real broker order execution."
)

DEFAULT_HOST: Final[str] = os.getenv("INPULSE_HOST", os.getenv("HOST", "127.0.0.1"))
DEFAULT_PORT: Final[int] = int(os.getenv("INPULSE_PORT", os.getenv("PORT", "8000")))
DEFAULT_MODE: Final[str] = os.getenv("INPULSE_DEFAULT_MODE", "AUTO").strip().upper()
REPLAY_SEED: Final[int] = int(os.getenv("INPULSE_REPLAY_SEED", "20261229"))

BASE_DIR: Final[Path] = Path(__file__).resolve().parent.parent
DATA_DIR: Final[Path] = BASE_DIR / "data"
DB_PATH: Final[Path] = Path(os.getenv("INPULSE_DB_PATH", str(DATA_DIR / "terminal.db")))
FRONTEND_DIST_DIR: Final[Path] = BASE_DIR / "frontend" / "dist"

IST_TZ_NAME: Final[str] = "Asia/Kolkata"
IST_OFFSET_SECONDS: Final[int] = 19800  # +05:30; NSE chart-databyindex-dynamic quirk & LWC display shift

# ---------------------------------------------------------------------------
# Symbol Validation & Aliases (Corporate Actions)
# ---------------------------------------------------------------------------
UNIVERSE_SYMBOL_REGEX: Final[re.Pattern[str]] = re.compile(r"^[A-Z0-9][A-Z0-9&._-]{0,19}\Z")
BSE_CODE_REGEX: Final[re.Pattern[str]] = re.compile(r"^[0-9]{1,10}\Z")
_CONTROL_CHAR_REGEX: Final[re.Pattern[str]] = re.compile(r"[\x00-\x1f\x7f]")
UNIVERSE_COMPANY_NAME_MAX_LEN: Final[int] = 120
UNIVERSE_SECTOR_MAX_LEN: Final[int] = 60


def validate_universe_symbol(symbol: str) -> str:
    """Validate and normalize an Indian equity ticker symbol."""
    if _CONTROL_CHAR_REGEX.search(symbol):
        raise ValueError("Symbol cannot contain control characters.")
    clean = symbol.strip().upper()
    if not clean:
        raise ValueError("Symbol cannot be empty.")
    if not UNIVERSE_SYMBOL_REGEX.fullmatch(clean):
        raise ValueError(
            "Invalid symbol format. Must match ^[A-Z0-9][A-Z0-9&._-]{0,19}$."
        )
    return clean


def validate_bse_code(bse_code: str | None) -> str | None:
    """Validate an optional BSE scrip code (digits only)."""
    if bse_code is None:
        return None
    if _CONTROL_CHAR_REGEX.search(bse_code):
        raise ValueError("BSE code cannot contain control characters.")
    clean = bse_code.strip()
    if not clean:
        return None
    if not BSE_CODE_REGEX.fullmatch(clean):
        raise ValueError("BSE code must contain digits only (max 10 digits).")
    return clean


def sanitize_universe_text(
    value: str | None, *, field_name: str, max_len: int
) -> str | None:
    """Strip ASCII control chars, trim whitespace, and enforce max length."""
    if value is None:
        return None
    cleaned = _CONTROL_CHAR_REGEX.sub("", value).strip()
    if len(cleaned) > max_len:
        raise ValueError(f"{field_name} must be at most {max_len} characters.")
    return cleaned or None


SYMBOL_ALIASES: Final[dict[str, str]] = {
    "TATAMOTORS": "TMPV",
}

SYMBOL_ALIAS_NOTES: Final[dict[str, str]] = {
    "TATAMOTORS": (
        "Tata Motors demerged effective Oct 1, 2025 into TMPV "
        "(Tata Motors Passenger Vehicles Ltd, BSE 500570) and TMCV "
        "(Tata Motors Ltd — Commercial Vehicles, BSE 544569)."
    ),
}


def resolve_symbol_alias(symbol: str) -> tuple[str, str | None]:
    """Normalize a user-supplied symbol and resolve legacy aliases."""
    clean = symbol.strip().upper()
    if clean in SYMBOL_ALIASES:
        canonical = SYMBOL_ALIASES[clean]
        return canonical, SYMBOL_ALIAS_NOTES.get(clean)
    return clean, None


# ---------------------------------------------------------------------------
# Verified 43-Stock Liquid Intraday Universe (Survey Explorer 2 §2.3)
# ---------------------------------------------------------------------------
UNIVERSE_STOCKS: Final[list[dict[str, Any]]] = [
    {
        "symbol": "HDFCBANK",
        "bse_code": "500180",
        "company_name": "HDFC Bank Ltd.",
        "sector": "Banking (Private)",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "HDFCBANK.NS",
        "yahoo_bse": "HDFCBANK.BO",
    },
    {
        "symbol": "ICICIBANK",
        "bse_code": "532174",
        "company_name": "ICICI Bank Ltd.",
        "sector": "Banking (Private)",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "ICICIBANK.NS",
        "yahoo_bse": "ICICIBANK.BO",
    },
    {
        "symbol": "KOTAKBANK",
        "bse_code": "500247",
        "company_name": "Kotak Mahindra Bank Ltd.",
        "sector": "Banking (Private)",
        "isin": "INE237A01028",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "KOTAKBANK.NS",
        "yahoo_bse": "KOTAKBANK.BO",
    },
    {
        "symbol": "AXISBANK",
        "bse_code": "532215",
        "company_name": "Axis Bank Ltd.",
        "sector": "Banking (Private)",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "AXISBANK.NS",
        "yahoo_bse": "AXISBANK.BO",
    },
    {
        "symbol": "SBIN",
        "bse_code": "500112",
        "company_name": "State Bank of India",
        "sector": "Banking (PSU)",
        "isin": "INE062A01020",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "SBIN.NS",
        "yahoo_bse": "SBIN.BO",
    },
    {
        "symbol": "BAJFINANCE",
        "bse_code": "500034",
        "company_name": "Bajaj Finance Ltd.",
        "sector": "Financial Services / NBFC",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "BAJFINANCE.NS",
        "yahoo_bse": "BAJFINANCE.BO",
    },
    {
        "symbol": "BAJAJFINSV",
        "bse_code": "532978",
        "company_name": "Bajaj Finserv Ltd.",
        "sector": "Financial Services / NBFC",
        "isin": "INE918I01026",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "BAJAJFINSV.NS",
        "yahoo_bse": "BAJAJFINSV.BO",
    },
    {
        "symbol": "SHRIRAMFIN",
        "bse_code": "511218",
        "company_name": "Shriram Finance Ltd.",
        "sector": "Financial Services / NBFC",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "SHRIRAMFIN.NS",
        "yahoo_bse": "SHRIRAMFIN.BO",
    },
    {
        "symbol": "JIOFIN",
        "bse_code": "543940",
        "company_name": "Jio Financial Services Ltd.",
        "sector": "Financial Services / NBFC",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "JIOFIN.NS",
        "yahoo_bse": "JIOFIN.BO",
    },
    {
        "symbol": "RELIANCE",
        "bse_code": "500325",
        "company_name": "Reliance Industries Ltd.",
        "sector": "Energy / Oil & Gas",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "RELIANCE.NS",
        "yahoo_bse": "RELIANCE.BO",
    },
    {
        "symbol": "ONGC",
        "bse_code": "500312",
        "company_name": "Oil & Natural Gas Corp Ltd.",
        "sector": "Energy / Oil & Gas",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "ONGC.NS",
        "yahoo_bse": "ONGC.BO",
    },
    {
        "symbol": "NTPC",
        "bse_code": "532555",
        "company_name": "NTPC Ltd.",
        "sector": "Power / Utilities",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "NTPC.NS",
        "yahoo_bse": "NTPC.BO",
    },
    {
        "symbol": "POWERGRID",
        "bse_code": "532898",
        "company_name": "Power Grid Corp of India Ltd.",
        "sector": "Power / Utilities",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "POWERGRID.NS",
        "yahoo_bse": "POWERGRID.BO",
    },
    {
        "symbol": "COALINDIA",
        "bse_code": "533278",
        "company_name": "Coal India Ltd.",
        "sector": "Metals & Mining / Energy",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "COALINDIA.NS",
        "yahoo_bse": "COALINDIA.BO",
    },
    {
        "symbol": "TCS",
        "bse_code": "532540",
        "company_name": "Tata Consultancy Services Ltd.",
        "sector": "IT",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "TCS.NS",
        "yahoo_bse": "TCS.BO",
    },
    {
        "symbol": "INFY",
        "bse_code": "500209",
        "company_name": "Infosys Ltd.",
        "sector": "IT",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "INFY.NS",
        "yahoo_bse": "INFY.BO",
    },
    {
        "symbol": "HCLTECH",
        "bse_code": "532281",
        "company_name": "HCL Technologies Ltd.",
        "sector": "IT",
        "isin": "INE860A01027",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "HCLTECH.NS",
        "yahoo_bse": "HCLTECH.BO",
    },
    {
        "symbol": "WIPRO",
        "bse_code": "507685",
        "company_name": "Wipro Ltd.",
        "sector": "IT",
        "isin": "INE075A01022",
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "WIPRO.NS",
        "yahoo_bse": "WIPRO.BO",
    },
    {
        "symbol": "TECHM",
        "bse_code": "532755",
        "company_name": "Tech Mahindra Ltd.",
        "sector": "IT",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "TECHM.NS",
        "yahoo_bse": "TECHM.BO",
    },
    {
        "symbol": "BHARTIARTL",
        "bse_code": "532454",
        "company_name": "Bharti Airtel Ltd.",
        "sector": "Telecom",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "BHARTIARTL.NS",
        "yahoo_bse": "BHARTIARTL.BO",
    },
    {
        "symbol": "ITC",
        "bse_code": "500875",
        "company_name": "ITC Ltd.",
        "sector": "FMCG",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "ITC.NS",
        "yahoo_bse": "ITC.BO",
    },
    {
        "symbol": "HINDUNILVR",
        "bse_code": "500696",
        "company_name": "Hindustan Unilever Ltd.",
        "sector": "FMCG",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "HINDUNILVR.NS",
        "yahoo_bse": "HINDUNILVR.BO",
    },
    {
        "symbol": "NESTLEIND",
        "bse_code": "500790",
        "company_name": "Nestle India Ltd.",
        "sector": "FMCG",
        "isin": "INE239A01024",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "NESTLEIND.NS",
        "yahoo_bse": "NESTLEIND.BO",
    },
    {
        "symbol": "LT",
        "bse_code": "500510",
        "company_name": "Larsen & Toubro Ltd.",
        "sector": "Capital Goods / Infra",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "LT.NS",
        "yahoo_bse": "LT.BO",
    },
    {
        "symbol": "BEL",
        "bse_code": "500049",
        "company_name": "Bharat Electronics Ltd.",
        "sector": "Capital Goods / Defence",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "BEL.NS",
        "yahoo_bse": "BEL.BO",
    },
    {
        "symbol": "TMPV",
        "bse_code": "500570",
        "company_name": "Tata Motors Passenger Vehicles",
        "sector": "Auto",
        "isin": "INE155A01022",
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "TMPV.NS",
        "yahoo_bse": "TMPV.BO",
        "alias_from": "TATAMOTORS",
    },
    {
        "symbol": "TMCV",
        "bse_code": "544569",
        "company_name": "Tata Motors Ltd. (CV)",
        "sector": "Auto (Commercial)",
        "isin": "INE1TAE01010",
        "is_fno": False,
        "indices": ["NIFTY 200"],
        "yahoo_nse": "TMCV.NS",
        "yahoo_bse": "TMCV.BO",
    },
    {
        "symbol": "MARUTI",
        "bse_code": "532500",
        "company_name": "Maruti Suzuki India Ltd.",
        "sector": "Auto",
        "isin": "INE585B01010",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "MARUTI.NS",
        "yahoo_bse": "MARUTI.BO",
    },
    {
        "symbol": "M&M",
        "bse_code": "500520",
        "company_name": "Mahindra & Mahindra Ltd.",
        "sector": "Auto",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "M&M.NS",
        "yahoo_bse": "M&M.BO",
    },
    {
        "symbol": "BAJAJ-AUTO",
        "bse_code": "532977",
        "company_name": "Bajaj Auto Ltd.",
        "sector": "Auto",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "BAJAJ-AUTO.NS",
        "yahoo_bse": "BAJAJ-AUTO.BO",
    },
    {
        "symbol": "SUNPHARMA",
        "bse_code": "524715",
        "company_name": "Sun Pharma Industries Ltd.",
        "sector": "Pharma & Healthcare",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "SUNPHARMA.NS",
        "yahoo_bse": "SUNPHARMA.BO",
    },
    {
        "symbol": "CIPLA",
        "bse_code": "500087",
        "company_name": "Cipla Ltd.",
        "sector": "Pharma & Healthcare",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "CIPLA.NS",
        "yahoo_bse": "CIPLA.BO",
    },
    {
        "symbol": "DRREDDY",
        "bse_code": "500124",
        "company_name": "Dr. Reddy's Laboratories Ltd.",
        "sector": "Pharma & Healthcare",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "DRREDDY.NS",
        "yahoo_bse": "DRREDDY.BO",
    },
    {
        "symbol": "TATASTEEL",
        "bse_code": "500470",
        "company_name": "Tata Steel Ltd.",
        "sector": "Metals & Mining",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "TATASTEEL.NS",
        "yahoo_bse": "TATASTEEL.BO",
    },
    {
        "symbol": "HINDALCO",
        "bse_code": "500440",
        "company_name": "Hindalco Industries Ltd.",
        "sector": "Metals & Mining",
        "isin": "INE038A01020",
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "HINDALCO.NS",
        "yahoo_bse": "HINDALCO.BO",
    },
    {
        "symbol": "JSWSTEEL",
        "bse_code": "500228",
        "company_name": "JSW Steel Ltd.",
        "sector": "Metals & Mining",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "JSWSTEEL.NS",
        "yahoo_bse": "JSWSTEEL.BO",
    },
    {
        "symbol": "ADANIENT",
        "bse_code": "512599",
        "company_name": "Adani Enterprises Ltd.",
        "sector": "Metals & Diversified",
        "isin": "INE423A01024",
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "ADANIENT.NS",
        "yahoo_bse": "ADANIENT.BO",
    },
    {
        "symbol": "ADANIPORTS",
        "bse_code": "532921",
        "company_name": "Adani Ports & SEZ Ltd.",
        "sector": "Infrastructure / Ports",
        "isin": "INE742F01042",
        "is_fno": True,
        "indices": ["NIFTY 50"],
        "yahoo_nse": "ADANIPORTS.NS",
        "yahoo_bse": "ADANIPORTS.BO",
    },
    {
        "symbol": "ULTRACEMCO",
        "bse_code": "532538",
        "company_name": "UltraTech Cement Ltd.",
        "sector": "Cement",
        "isin": "INE481G01011",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "ULTRACEMCO.NS",
        "yahoo_bse": "ULTRACEMCO.BO",
    },
    {
        "symbol": "ASIANPAINT",
        "bse_code": "500820",
        "company_name": "Asian Paints Ltd.",
        "sector": "Consumer Durables",
        "isin": "INE021A01026",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "ASIANPAINT.NS",
        "yahoo_bse": "ASIANPAINT.BO",
    },
    {
        "symbol": "TITAN",
        "bse_code": "500114",
        "company_name": "Titan Company Ltd.",
        "sector": "Consumer Durables",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "TITAN.NS",
        "yahoo_bse": "TITAN.BO",
    },
    {
        "symbol": "ETERNAL",
        "bse_code": "543320",
        "company_name": "Eternal Ltd.",
        "sector": "Consumer / Retailing",
        "isin": None,
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "ETERNAL.NS",
        "yahoo_bse": "ETERNAL.BO",
    },
    {
        "symbol": "INDIGO",
        "bse_code": "539448",
        "company_name": "InterGlobe Aviation Ltd.",
        "sector": "Aviation / Services",
        "isin": "INE646L01027",
        "is_fno": True,
        "indices": ["NIFTY 50", "SENSEX"],
        "yahoo_nse": "INDIGO.NS",
        "yahoo_bse": "INDIGO.BO",
    },
]

UNIVERSE_BY_SYMBOL: Final[dict[str, dict[str, Any]]] = {
    item["symbol"]: item for item in UNIVERSE_STOCKS
}

# ---------------------------------------------------------------------------
# Tracked Indices & Yahoo Fallback Mappings (Survey Explorer 2 §2.2)
# ---------------------------------------------------------------------------
TRACKED_INDICES: Final[list[dict[str, Any]]] = [
    {
        "name": "NIFTY 50",
        "exchange": "NSE",
        "feed_key": "NIFTY 50",
        "bse_code": None,
        "yahoo_ticker": "^NSEI",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": False,
        "pinned": True,
    },
    {
        "name": "NIFTY BANK",
        "exchange": "NSE",
        "feed_key": "NIFTY BANK",
        "bse_code": None,
        "yahoo_ticker": "^NSEBANK",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": False,
        "pinned": True,
    },
    {
        "name": "BSE SENSEX",
        "exchange": "BSE",
        "feed_key": "SENSEX",
        "bse_code": "16",
        "yahoo_ticker": "^BSESN",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": True,
        "pinned": True,
    },
    {
        "name": "INDIA VIX",
        "exchange": "NSE",
        "feed_key": "INDIA VIX",
        "bse_code": None,
        "yahoo_ticker": "^INDIAVIX",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": False,
        "pinned": True,
    },
    {
        "name": "NIFTY IT",
        "exchange": "NSE",
        "feed_key": "NIFTY IT",
        "bse_code": None,
        "yahoo_ticker": "^CNXIT",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": False,
        "pinned": True,
    },
    {
        "name": "NIFTY FIN SERVICE",
        "exchange": "NSE",
        "feed_key": "NIFTY FIN SERVICE",
        "bse_code": None,
        "yahoo_ticker": "NIFTY_FIN_SERVICE.NS",
        "yahoo_alt_ticker": None,
        "yahoo_verified": True,
        "is_delayed_on_yahoo": False,
        "pinned": True,
    },
    {
        "name": "NIFTY MIDCAP 100",
        "exchange": "NSE",
        "feed_key": "NIFTY MIDCAP 100",
        "bse_code": None,
        "yahoo_ticker": None,
        "yahoo_alt_ticker": "^NSEMDCP50",
        "yahoo_candidates": ["NIFTY_MIDCAP_100.NS", "^NSEMDCP50"],
        "yahoo_verified": False,
        "is_delayed_on_yahoo": False,
        "pinned": False,
    },
    {
        "name": "BSE BANKEX",
        "exchange": "BSE",
        "feed_key": "BANKEX",
        "bse_code": None,
        "yahoo_ticker": None,
        "yahoo_alt_ticker": None,
        "yahoo_verified": False,
        "is_delayed_on_yahoo": True,
        "pinned": False,
    },
    {
        "name": "BSE 500",
        "exchange": "BSE",
        "feed_key": "BSE 500",
        "bse_code": None,
        "yahoo_ticker": None,
        "yahoo_alt_ticker": None,
        "yahoo_verified": False,
        "is_delayed_on_yahoo": True,
        "pinned": False,
    },
]

INDEX_BY_NAME: Final[dict[str, dict[str, Any]]] = {
    item["name"]: item for item in TRACKED_INDICES
}

SECTOR_YAHOO_INDICES: Final[dict[str, str]] = {
    "IT": "^CNXIT",
    "Banking": "^NSEBANK",
    "Metal": "^CNXMETAL",
    "PSU Bank": "^CNXPSUBANK",
    "Energy": "^CNXENERGY",
    "Pharma": "^CNXPHARMA",
    "Auto": "^CNXAUTO",
    "Realty": "^CNXREALTY",
    "FMCG": "^CNXFMCG",
}

# ---------------------------------------------------------------------------
# Default Watchlists
# ---------------------------------------------------------------------------
DEFAULT_WATCHLISTS: Final[list[dict[str, Any]]] = [
    {
        "name": "Core NIFTY",
        "is_default": True,
        "symbols": [
            "RELIANCE",
            "HDFCBANK",
            "ICICIBANK",
            "INFY",
            "TCS",
            "SBIN",
            "TMPV",
            "LT",
            "BHARTIARTL",
            "BAJFINANCE",
        ],
    },
    {
        "name": "High Beta",
        "is_default": False,
        "symbols": [
            "ADANIENT",
            "ADANIPORTS",
            "TATASTEEL",
            "HINDALCO",
            "JSWSTEEL",
            "BEL",
            "ETERNAL",
            "INDIGO",
            "JIOFIN",
            "TMCV",
        ],
    },
]

# ---------------------------------------------------------------------------
# Verified NSE/BSE Trading Holiday Calendars (2025, 2026, 2027)
# Counts: 2025 = 14 weekday closures, 2026 = 16, 2027 = 10
# Source: NSE/CMTR/65587, NSE/CMTR/71775 + Election Notice, NSE/CMTR/78111
# ---------------------------------------------------------------------------
HOLIDAYS_2025: Final[dict[str, str]] = {
    "2025-02-26": "Mahashivratri",
    "2025-03-14": "Holi",
    "2025-03-31": "Id-Ul-Fitr (Ramzan Id)",
    "2025-04-10": "Shri Mahavir Jayanti",
    "2025-04-14": "Dr. Baba Saheb Ambedkar Jayanti",
    "2025-04-18": "Good Friday",
    "2025-05-01": "Maharashtra Day",
    "2025-08-15": "Independence Day",
    "2025-08-27": "Ganesh Chaturthi",
    "2025-10-02": "Mahatma Gandhi Jayanti",
    "2025-10-21": "Diwali Laxmi Pujan (Muhurat Trading)",
    "2025-10-22": "Diwali-Balipratipada",
    "2025-11-05": "Guru Nanak Dev Gurpurb",
    "2025-12-25": "Christmas",
}

HOLIDAYS_2026: Final[dict[str, str]] = {
    "2026-01-15": "Municipal Corporation Election – Maharashtra",
    "2026-01-26": "Republic Day",
    "2026-03-03": "Holi",
    "2026-03-26": "Shri Ram Navami",
    "2026-03-31": "Shri Mahavir Jayanti",
    "2026-04-03": "Good Friday",
    "2026-04-14": "Dr. Baba Saheb Ambedkar Jayanti",
    "2026-05-01": "Maharashtra Day",
    "2026-05-28": "Bakri Id",
    "2026-06-26": "Muharram",
    "2026-09-14": "Ganesh Chaturthi",
    "2026-10-02": "Mahatma Gandhi Jayanti",
    "2026-10-20": "Dussehra",
    "2026-11-10": "Diwali-Balipratipada",
    "2026-11-24": "Prakash Gurpurb Sri Guru Nanak Dev",
    "2026-12-25": "Christmas",
}

HOLIDAYS_2027: Final[dict[str, str]] = {
    "2027-01-26": "Republic Day",
    "2027-03-10": "Id-Ul-Fitr (Ramzan Id)",
    "2027-03-22": "Holi",
    "2027-03-26": "Good Friday",
    "2027-04-14": "Dr. Baba Saheb Ambedkar Jayanti",
    "2027-04-15": "Shri Ram Navami",
    "2027-04-19": "Shri Mahavir Jayanti",
    "2027-05-17": "Bakri Id",
    "2027-06-16": "Muharram",
    "2027-10-29": "Diwali Laxmi Pujan (Muhurat Trading)",
}

TRADING_HOLIDAYS: Final[dict[str, str]] = {
    **HOLIDAYS_2025,
    **HOLIDAYS_2026,
    **HOLIDAYS_2027,
}

# Special trading sessions (Muhurat Trading — annual exact hour notified via circular)
SPECIAL_SESSIONS: Final[dict[str, dict[str, str]]] = {
    "2025-10-21": {
        "type": "MUHURAT",
        "label": "Diwali Laxmi Pujan Muhurat Trading",
        "pre_open_start": "13:30:00",
        "open_start": "13:45:00",
        "open_end": "14:45:00",
        "close_end": "15:00:00",
    },
    "2026-11-08": {
        "type": "MUHURAT",
        "label": "Diwali Laxmi Pujan Muhurat Trading",
        "pre_open_start": "17:45:00",
        "open_start": "18:00:00",
        "open_end": "19:00:00",
        "close_end": "19:15:00",
    },
    "2027-10-29": {
        "type": "MUHURAT",
        "label": "Diwali Laxmi Pujan Muhurat Trading",
        "pre_open_start": "17:45:00",
        "open_start": "18:00:00",
        "open_end": "19:00:00",
        "close_end": "19:15:00",
    },
}

# ---------------------------------------------------------------------------
# Market Session Timings — CAS 2.0 (effective Dec 7, 2026) & Pre-Open (Sep 7, 2026)
# All times in IST (Asia/Kolkata) HH:MM:SS
# ---------------------------------------------------------------------------
SESSION_TIMINGS: Final[dict[str, Any]] = {
    "block_deal_am_start": "08:45:00",
    "block_deal_am_end": "09:00:00",
    "pre_open_start": "09:00:00",
    "pre_open_end": "09:15:00",
    "pre_open_sub_phases": [
        ("09:00:00", "09:05:00", "ORDER_ENTRY_ALL"),
        ("09:05:00", "09:08:00", "ORDER_ENTRY_LIMIT_ONLY"),
        ("09:08:00", "09:10:00", "RANDOM_CLOSE"),
        ("09:10:00", "09:12:00", "ORDER_MATCHING"),
        ("09:12:00", "09:15:00", "BUFFER"),
    ],
    "open_start": "09:15:00",
    "open_end": "15:30:00",
    "trading_minutes": 375,
    "signal_window_start": "09:20:00",
    "signal_window_end": "15:05:00",
    "signal_expiry_time": "15:15:00",
    "closing_start": "15:30:00",
    "closing_end": "16:00:00",
    "closing_sub_phases": [
        ("15:30:00", "15:40:00", "CAS_AUCTION"),
        ("15:40:00", "15:45:00", "DERIVATIVES_TAIL"),
        ("15:45:00", "15:50:00", "TRANSITION"),
        ("15:50:00", "16:00:00", "POST_CLOSE"),
    ],
    "cas_1_0_start_date": "2026-08-03",
    "cas_1_0_end_date": "2026-12-06",
    "cas_2_0_effective_date": "2026-12-07",
    "cas_1_0_fno_cts_end": "15:15:00",
    "pre_open_revised_effective_date": "2026-09-07",
}

# ---------------------------------------------------------------------------
# Tiered Equity Tick Sizes (Effective Apr 15, 2025; NSE/FAOP/67134)
# Each tuple is (upper_bound_inclusive_or_inf, tick_size_inr)
# ---------------------------------------------------------------------------
EQUITY_TICK_SIZE_TIERS: Final[list[tuple[float, float]]] = [
    (249.999999, 0.01),
    (1000.0, 0.05),
    (5000.0, 0.10),
    (10000.0, 0.50),
    (20000.0, 1.00),
    (float("inf"), 5.00),
]

INDEX_FUTURES_TICK_SIZE_TIERS: Final[list[tuple[float, float]]] = [
    (15000.0, 0.05),
    (30000.0, 0.10),
    (float("inf"), 0.20),
]

OPTIONS_DEFAULT_TICK_SIZE: Final[float] = 0.05


def get_equity_tick_size(price: float) -> float:
    """Return the Apr 15, 2025 tiered NSE/BSE cash equity tick size in INR."""
    for upper, tick in EQUITY_TICK_SIZE_TIERS:
        if price <= upper:
            return tick
    return 5.00


# ---------------------------------------------------------------------------
# Indian Intraday Statutory Charge Rates (Dec 2026 + BSE Jan 1, 2027 cutover)
# ---------------------------------------------------------------------------
CHARGE_RATES: Final[dict[str, Any]] = {
    "broker_flat_cap": 20.0,
    "broker_pct": 0.0003,  # 0.03% per executed order capped at ₹20 (Zerodha discount default)
    "stt_sell_rate": 0.00025,  # 0.025% sell side only
    "stamp_duty_buy_rate": 0.00003,  # 0.003% buy side only
    "nse_txn_rate": 0.0000307,  # 0.00307% effective (base 0.00297% + IPFT 0.0001%)
    "nse_txn_base_rate": 0.0000297,
    "nse_ipft_rate": 0.0000010,
    "bse_txn_rate_pre_2027": 0.0000375,  # 0.00375% through 2026-12-31
    "bse_txn_rate_2027": 0.0000300,  # 0.00300% w.e.f. 2027-01-01
    "bse_txn_cutover_date": "2027-01-01",
    "sebi_turnover_rate": 0.000001,  # 0.0001% (₹10 / crore)
    "gst_rate": 0.18,  # 18% on (brokerage + exchange_txn + sebi_charges)
    "dp_charge_intraday": 0.0,
    "default_mis_leverage": 5.0,
}


def get_exchange_txn_rate(exchange: str, trade_date: date | str | None = None) -> float:
    """Return effective exchange transaction charge rate for NSE or BSE on trade_date."""
    ex = exchange.strip().upper()
    if ex == "NSE":
        return float(CHARGE_RATES["nse_txn_rate"])
    if ex == "BSE":
        if trade_date is None:
            iso = date.today().isoformat()
        elif isinstance(trade_date, date):
            iso = trade_date.isoformat()
        else:
            iso = trade_date[:10]
        if iso >= str(CHARGE_RATES["bse_txn_cutover_date"]):
            return float(CHARGE_RATES["bse_txn_rate_2027"])
        return float(CHARGE_RATES["bse_txn_rate_pre_2027"])
    raise ValueError(f"Unsupported exchange for charge lookup: {exchange}")


# ---------------------------------------------------------------------------
# Resilience, Rate-Limiting, TTL Cache & Streaming Defaults (Surveys 1 & 3)
# ---------------------------------------------------------------------------
RATE_LIMITS: Final[dict[str, dict[str, float]]] = {
    "nse": {"rate_per_sec": 0.67, "burst": 3.0},
    "bse": {"rate_per_sec": 0.67, "burst": 3.0},
    "yahoo": {"rate_per_sec": 2.0, "burst": 5.0},
}

CACHE_TTLS_SEC: Final[dict[str, float]] = {
    "indices": 2.0,
    "quotes": 4.0,
    "quote_detail": 6.0,
    "breadth": 5.0,
    "market_status": 15.0,
    "movers": 20.0,
    "turnover": 30.0,
    "fiidii": 300.0,
    "candles": 15.0,
    "universe": 300.0,
    "index_chart_dynamic": 30.0,
}

CIRCUIT_BREAKER_DEFAULTS: Final[dict[str, Any]] = {
    "failure_threshold": 3,
    "cooldown_steps_sec": [30, 60, 120, 300],
}

STALE_THRESHOLDS_MS: Final[dict[str, int]] = {
    "live_warn_ms": 8000,
    "live_stale_ms": 15000,
    "yahoo_stale_ms": 60000,
    "replay_stale_ms": 30000,
}

ASYNC_QUOTE_THRESHOLD_SEC: Final[float] = 5.0
WS_HEARTBEAT_SEC: Final[int] = 15
WS_STALE_TIMEOUT_SEC: Final[int] = 30
WS_COALESCE_MS: Final[int] = 350

# ---------------------------------------------------------------------------
# Verified Live Endpoints (Survey Explorer 1 §1.5)
# Note: NSE uses HTTP/1.1 + CookieJar warmup; spelling 'loosers' is NSE's own!
# ---------------------------------------------------------------------------
NSE_BASE_URL: Final[str] = "https://www.nseindia.com"
NSE_ENDPOINTS: Final[dict[str, str]] = {
    "warmup": f"{NSE_BASE_URL}",
    "market_status": f"{NSE_BASE_URL}/api/marketStatus",
    "all_indices": f"{NSE_BASE_URL}/api/allIndices",
    "gainers": f"{NSE_BASE_URL}/api/live-analysis-variations?index=gainers",
    "losers": f"{NSE_BASE_URL}/api/live-analysis-variations?index=loosers",  # NSE spelling
    "volume_gainers": f"{NSE_BASE_URL}/api/live-analysis-volume-gainers",
    "most_active_volume": (
        f"{NSE_BASE_URL}/api/live-analysis-most-active-securities?index=volume"
    ),
    "fiidii": f"{NSE_BASE_URL}/api/fiidiiTradeReact",
    "market_turnover": f"{NSE_BASE_URL}/api/market-turnover",
    "chart_dynamic": (
        f"{NSE_BASE_URL}/api/chart-databyindex-dynamic?index={{index}}&indices=true"
    ),
    "index_tracker": (
        f"{NSE_BASE_URL}/api/NextApi/apiClient/indexTrackerApi"
        "?functionName=getIndexData&&index={index}"
    ),
    "quote_detail": (
        f"{NSE_BASE_URL}/api/NextApi/apiClient/GetQuoteApi"
        "?functionName=getSymbolData&marketType=N&series=EQ&symbol={symbol}"
    ),
}

BSE_BASE_URL: Final[str] = "https://www.bseindia.com"
BSE_API_BASE_URL: Final[str] = "https://api.bseindia.com"
BSE_ENDPOINTS: Final[dict[str, str]] = {
    "warmup": f"{BSE_BASE_URL}",
    "scrip_header": (
        f"{BSE_API_BASE_URL}/BseIndiaAPI/api/ComHeadernew/w"
        "?quotetype=EQ&scripcode={scripcode}&seriesid="
    ),
    "scrip_header_alt": (
        f"{BSE_API_BASE_URL}/BseIndiaAPI/api/getScripHeaderData/w"
        "?DebtEQflag=EQ&scripcode={scripcode}"
    ),
    "index_movers": f"{BSE_API_BASE_URL}/BseIndiaAPI/api/IndexMovers/w",
    "sensex_graph": (
        f"{BSE_API_BASE_URL}/BseIndiaAPI/api/SensexGraphData/w"
        "?index=16&flag=0&sector=&seriesid=R&frd=null&tod=null"
    ),
}

YAHOO_CHART_URL: Final[str] = (
    "https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
    "?interval={interval}&range={range}"
)
YAHOO_FALLBACK_CHART_URL: Final[str] = (
    "https://query2.finance.yahoo.com/v8/finance/chart/{symbol}"
    "?interval={interval}&range={range}"
)

DEFAULT_BROWSER_UA: Final[str] = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

NSE_BROWSER_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_BROWSER_UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate",
    "Referer": f"{NSE_BASE_URL}/",
    "Connection": "keep-alive",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
}

NSE_WARMUP_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_BROWSER_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate",
    "Connection": "keep-alive",
    "Upgrade-Insecure-Requests": "1",
}

BSE_BROWSER_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_BROWSER_UA,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate",
    "Referer": f"{BSE_BASE_URL}/",
    "Origin": BSE_BASE_URL,
}

YAHOO_BROWSER_HEADERS: Final[dict[str, str]] = {
    "User-Agent": DEFAULT_BROWSER_UA,
    "Accept": "application/json",
    "Accept-Encoding": "gzip, deflate",
}
