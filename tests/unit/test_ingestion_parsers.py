"""Unit tests for defensive NSE, BSE, and Yahoo Finance parsers and quirks."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from backend.config import NSE_ENDPOINTS
from backend.ingestion.base import (
    IngestionError,
    coerce_float,
    coerce_int,
    nse_fake_utc_to_true_utc_sec,
    parse_indian_crores,
    parse_indian_scaled_number,
)
from backend.ingestion.bse_client import parse_bse_scrip_header
from backend.ingestion.nse_client import (
    parse_all_indices,
    parse_fii_dii,
    parse_index_chart_dynamic,
    parse_market_status,
    parse_most_active,
    parse_quote_detail,
    parse_variations,
    parse_volume_gainers,
)
from backend.ingestion.yahoo_client import parse_yahoo_chart
from backend.schemas import DataSource, Exchange, MarketState


def test_nse_losers_endpoint_uses_exact_nse_spelling() -> None:
    assert "index=loosers" in NSE_ENDPOINTS["losers"]


def test_numeric_coercion_and_indian_scaled_numbers() -> None:
    assert coerce_float("1,234.56") == pytest.approx(1234.56)
    assert coerce_float("2.5%") == pytest.approx(2.5)
    assert coerce_float("-") is None
    assert coerce_float("N/A") is None
    assert coerce_float(float("nan")) is None
    assert coerce_float(float("inf")) is None
    assert coerce_int("12,345.6") == 12346

    assert parse_indian_scaled_number("1.51 L") == pytest.approx(151_000.0)
    assert parse_indian_scaled_number("130.30 Lakhs") == pytest.approx(13_030_000.0)
    assert parse_indian_scaled_number("157.98 Cr") == pytest.approx(1_579_800_000.0)
    assert parse_indian_scaled_number("42.5K") == pytest.approx(42_500.0)

    assert parse_indian_crores("157.98 Cr") == pytest.approx(157.98)
    assert parse_indian_crores("50 L") == pytest.approx(0.5)
    assert parse_indian_crores("10670.94") == pytest.approx(10670.94)


def test_nse_chart_dynamic_minus_19800s_ist_as_utc_fix() -> None:
    # Exact verified quirk from Survey Explorer 1 §1.6:
    # 1798534800000 interpreted as UTC is 2026-12-29T09:00:00+00:00 (actually 09:00 IST = 03:30 UTC)
    raw_ms = 1798534800000
    true_utc_sec = nse_fake_utc_to_true_utc_sec(raw_ms)
    assert true_utc_sec == 1798534800 - 19800
    dt_utc = datetime.fromtimestamp(true_utc_sec, tz=timezone.utc)
    assert dt_utc.hour == 3 and dt_utc.minute == 30

    payload = {
        "name": "NIFTY 50",
        "identifier": "NIFTY 50",
        "closePrice": 25250.5,
        "grapthData": [
            [1798534800000, 25390.65, "PO"],
            [1798535700000, 25340.20, "NM"],
            [1798545342000, 25283.15, "NM"],
        ],
    }
    parsed = parse_index_chart_dynamic(payload, max_points=2)
    assert parsed["total_raw_points"] == 3
    assert len(parsed["points"]) == 2
    assert parsed["points"][0]["time"] == 1798534800 - 19800
    assert parsed["points"][-1]["time"] == 1798545342 - 19800


def test_parse_market_status_and_all_indices_string_coercion() -> None:
    ms_payload = {
        "marketState": [
            {"market": "Capital Market", "marketStatus": "Open", "tradeDate": "29-Dec-2026 11:54"}
        ],
        "giftnifty": {
            "LASTPRICE": "25342.5",
            "DAYCHANGE": "92.0",
            "PERCHANGE": "0.36",
            "EXPIRYDATE": "29-Dec-2026",
            "CONTRACTSTRADED": "45120",
            "TIMESTMP": "29-Dec-2026 11:54",
        },
    }
    cap, gift, _ = parse_market_status(ms_payload)
    assert cap == "Open"
    assert gift is not None
    assert gift.last_price == 25342.5
    assert gift.contracts_traded == 45120

    idx_payload = {
        "advances": "1420",
        "declines": "980",
        "unchanged": "110",
        "data": [
            {
                "index": "NIFTY 50",
                "last": 25281.25,
                "variation": 31.25,
                "percentChange": 0.12,
                "open": 25290.0,
                "high": 25340.0,
                "low": 25220.0,
                "previousClose": 25250.0,
                "pe": "21.45",
                "pb": "3.62",
                "dy": "1.24",
                "advances": "28",
                "declines": "22",
                "unchanged": "0",
            }
        ],
    }
    indices, breadth = parse_all_indices(idx_payload)
    assert len(indices) == 1
    assert indices[0].pe == 21.45
    assert indices[0].advances == 28
    assert indices[0].pinned is True
    assert breadth is not None
    assert breadth.advances == 1420
    assert breadth.declines == 980
    assert breadth.regime == "Bullish Breadth"


def test_parse_variations_volume_gainers_most_active_and_fiidii() -> None:
    var_payload = {
        "NIFTY": {
            "data": [
                {
                    "symbol": "RELIANCE",
                    "ltp": 1225.4,
                    "net_price": 1.85,
                    "prev_price": 1203.1,
                    "trade_quantity": "1.51 L",
                    "turnover": "157.98 Cr",
                }
            ]
        }
    }
    movers = parse_variations(var_payload)
    assert len(movers) == 1
    assert movers[0].volume == 151000
    assert movers[0].turnover_cr == 157.98

    vg_payload = {
        "data": [
            {
                "symbol": "BEL",
                "companyName": "Bharat Electronics Ltd.",
                "volume": "130.30 L",
                "week1volChange": "3.42",
                "ltp": "298.50",
                "pChange": "4.20",
                "turnover": "769.98 Cr",
            }
        ]
    }
    vg = parse_volume_gainers(vg_payload)
    assert vg[0].volume == 13030000
    assert vg[0].rvol == 3.42
    assert vg[0].turnover_cr == 769.98

    # Prefer raw *csv numeric fields over formatted display strings
    ma_payload = {
        "data": [
            {
                "symbol": "TCS",
                "lastPrice": 2487.1,
                "pChange": -0.5,
                "totalTradedVolume": "1.2 L",
                "totalTradedVolumecsv": 123456,
                "totalTradedValue": "10.0 Cr",
                "totalTradedValuecsv": 307_000_000.0,
                "previousClose": 2500.0,
            }
        ]
    }
    ma = parse_most_active(ma_payload)
    assert ma[0].volume == 123456
    assert ma[0].turnover_cr == pytest.approx(30.7)

    fii_payload = [
        {"buyValue": "10670.94", "category": "DII", "date": "28-Dec-2026", "netValue": "-441.85", "sellValue": "11112.79"},
        {"buyValue": "8500.00", "category": "FII/FPI", "date": "28-Dec-2026", "netValue": "250.50", "sellValue": "8249.50"},
    ]
    flows = parse_fii_dii(fii_payload)
    assert len(flows) == 2
    assert flows[0].net_value_cr == -441.85
    assert flows[1].buy_value_cr == 8500.0


def test_parse_nse_nextapi_quote_detail_with_5_level_order_book() -> None:
    payload = {
        "equityResponse": [
            {
                "orderBook": {
                    "buyPrice1": 1218.3, "buyQuantity1": 100, "buyOrder1": 2,
                    "buyPrice2": 1218.2, "buyQuantity2": 250, "buyOrder2": 4,
                    "buyPrice3": 1218.1, "buyQuantity3": 150, "buyOrder3": 3,
                    "buyPrice4": 1218.0, "buyQuantity4": 400, "buyOrder4": 6,
                    "buyPrice5": 1217.9, "buyQuantity5": 300, "buyOrder5": 5,
                    "sellPrice1": 1218.4, "sellQuantity1": 120, "sellOrder1": 2,
                    "sellPrice2": 1218.5, "sellQuantity2": 200, "sellOrder2": 3,
                    "sellPrice3": 1218.6, "sellQuantity3": 180, "sellOrder3": 2,
                    "sellPrice4": 1218.7, "sellQuantity4": 100, "sellOrder4": 1,
                    "sellPrice5": 1218.8, "sellQuantity5": 200, "sellOrder5": 4,
                    "totalBuyQuantity": 1200,
                    "totalSellQuantity": 800,
                },
                "metaData": {
                    "symbol": "RELIANCE",
                    "companyName": "Reliance Industries Limited",
                    "open": 1210.0,
                    "dayHigh": 1225.0,
                    "dayLow": 1208.5,
                    "previousClose": 1205.0,
                    "averagePrice": 1216.45,
                    "change": 13.4,
                    "isinCode": "INE002A01018",
                },
                "tradeInfo": {
                    "lastPrice": 1218.4,
                    "totalTradedVolume": 4_521_000,
                    "totalTradedValue": 5_500_000_000.0,
                    "deliveryToTradedQuantity": 54.23,
                    "impactCost": 0.02,
                    "totalMarketCap": 16_500_000_000_000.0,
                },
                "priceInfo": {
                    "tickSize": 0.1,
                    "yearHigh": 1608.8,
                    "yearLow": 1150.0,
                    "cmDailyVolatility": 1.32,
                    "cmAnnualVolatility": 25.18,
                    "priceBand": "No Band",
                },
                "secInfo": {
                    "pdSectorPe": 22.1,
                    "pdSymbolPe": 24.8,
                    "basicIndustry": "Refineries & Marketing",
                    "isSuspended": False,
                },
                "lastUpdateTime": "29-Dec-2026 11:55:40",
            }
        ]
    }
    detail = parse_quote_detail(payload, "RELIANCE", market_state=MarketState.OPEN, latency_ms=88)
    assert detail.quote.ltp == 1218.4
    assert detail.quote.vwap == 1216.45
    assert detail.quote.tick_size == 0.1
    assert detail.delivery_pct == 54.23
    assert detail.impact_cost == 0.02
    assert detail.order_book is not None
    assert len(detail.order_book.bids) == 5
    assert len(detail.order_book.asks) == 5
    assert detail.order_book.total_buy_qty == 1200
    assert detail.order_book.imbalance_pct == pytest.approx(20.0)
    assert detail.meta.source == DataSource.NSE_LIVE
    assert detail.meta.is_live is True

    # Malformed payload raises IngestionError cleanly
    with pytest.raises(IngestionError):
        parse_quote_detail({"bad": "shape"}, "RELIANCE")


def test_parse_yahoo_chart_detects_bse_15m_delay_and_drops_null_bars() -> None:
    now_sec = 1798545340
    nse_payload = {
        "chart": {
            "result": [
                {
                    "meta": {
                        "symbol": "RELIANCE.NS",
                        "exchangeName": "NSI",
                        "regularMarketTime": now_sec - 2,
                        "regularMarketPrice": 1218.4000244140625,
                        "chartPreviousClose": 1210.0,
                    },
                    "timestamp": [now_sec - 120, now_sec - 60, now_sec],
                    "indicators": {
                        "quote": [
                            {
                                "open": [1217.0, None, 1218.1000976],
                                "high": [1218.5, None, 1218.9],
                                "low": [1216.8, None, 1217.9],
                                "close": [1218.2, None, 1218.4000244140625],
                                "volume": [1000, None, None],
                            }
                        ]
                    },
                }
            ]
        }
    }
    nse_parsed = parse_yahoo_chart(nse_payload, "RELIANCE.NS", now_utc_sec=now_sec, market_open=True)
    assert nse_parsed["source"] == DataSource.YAHOO_FALLBACK
    assert nse_parsed["is_live"] is False
    assert nse_parsed["delay_minutes"] == 0
    assert nse_parsed["ltp"] == 1218.4  # float artifact rounded cleanly
    assert len(nse_parsed["bars"]) == 2  # null bar dropped
    assert nse_parsed["bars"][-1].volume == 0.0

    # BSE ^BSESN / .BO with ~15m lag
    bse_payload = {
        "chart": {
            "result": [
                {
                    "meta": {
                        "symbol": "RELIANCE.BO",
                        "exchangeName": "BSE",
                        "regularMarketTime": now_sec - 910,  # ~15m 10s lag
                        "regularMarketPrice": 1217.300048828125,
                        "chartPreviousClose": 1209.5,
                    },
                    "timestamp": [now_sec - 960, now_sec - 900],
                    "indicators": {
                        "quote": [
                            {
                                "open": [1216.0, 1217.0],
                                "high": [1217.5, 1218.0],
                                "low": [1215.5, 1216.9],
                                "close": [1217.0, 1217.3],
                                "volume": [500, 300],
                            }
                        ]
                    },
                }
            ]
        }
    }
    bse_parsed = parse_yahoo_chart(bse_payload, "RELIANCE.BO", now_utc_sec=now_sec, market_open=True)
    assert bse_parsed["source"] == DataSource.YAHOO_FALLBACK
    assert bse_parsed["is_live"] is False
    assert bse_parsed["delay_minutes"] >= 15
    assert bse_parsed["exchange"] == Exchange.BSE


def test_parse_bse_scrip_header() -> None:
    payload = {
        "Header": {
            "PrevClose": "1205.00",
            "Open": "1210.00",
            "High": "1222.00",
            "Low": "1208.00",
            "TotVol": "215000",
        },
        "CurrRate": {
            "LTP": "1218.10",
            "Chg": "13.10",
            "PcChg": "1.09",
        },
    }
    q = parse_bse_scrip_header(payload, "RELIANCE", "500325")
    assert q is not None
    assert q.exchange == Exchange.BSE
    assert q.ltp == 1218.1
    assert q.source == DataSource.BSE_LIVE
