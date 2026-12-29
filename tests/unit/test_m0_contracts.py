"""M0 unit tests validating config constants, calendars, fees, and frozen Pydantic contracts."""

from __future__ import annotations

from datetime import date, datetime, timezone

import pytest
from pydantic import ValidationError

from backend.config import (
    CHARGE_RATES,
    DEFAULT_HOST,
    DEFAULT_MODE,
    DEFAULT_PORT,
    DEFAULT_WATCHLISTS,
    HOLIDAYS_2025,
    HOLIDAYS_2026,
    HOLIDAYS_2027,
    NSE_ENDPOINTS,
    REPLAY_SEED,
    SESSION_TIMINGS,
    SPECIAL_SESSIONS,
    SYMBOL_ALIASES,
    TRACKED_INDICES,
    TRADING_HOLIDAYS,
    UNIVERSE_BY_SYMBOL,
    UNIVERSE_STOCKS,
    get_equity_tick_size,
    get_exchange_txn_rate,
    resolve_symbol_alias,
)
from backend.schemas import (
    AlertMetric,
    AlertOperator,
    AlertRule,
    BiasLabel,
    CandleBar,
    ChargeCalcRequest,
    DataSource,
    Direction,
    Exchange,
    FactorBreakdown,
    FeedMode,
    InsightSummary,
    MarketState,
    PaperOrderRequest,
    PaperSide,
    ProvenanceMeta,
    Quote,
    ReplayControlRequest,
    ReplayScenario,
    SetupType,
    SignalRecord,
    SignalStatus,
    SpreadRow,
    WSEnvelope,
    build_provenance_meta,
)


def test_universe_has_43_unique_stocks_with_valid_bse_codes() -> None:
    assert len(UNIVERSE_STOCKS) == 43
    symbols = [s["symbol"] for s in UNIVERSE_STOCKS]
    bse_codes = [s["bse_code"] for s in UNIVERSE_STOCKS]

    assert len(set(symbols)) == 43
    assert len(set(bse_codes)) == 43
    assert set(UNIVERSE_BY_SYMBOL.keys()) == set(symbols)

    for stock in UNIVERSE_STOCKS:
        code = stock["bse_code"]
        assert isinstance(code, str) and code.isdigit() and len(code) == 6
        assert isinstance(stock["is_fno"], bool)
        assert stock["yahoo_nse"] == f"{stock['symbol']}.NS"
        assert stock["yahoo_bse"] == f"{stock['symbol']}.BO"
        assert stock["company_name"]
        assert stock["sector"]

    # Corporate action updates verified Dec 2026
    assert UNIVERSE_BY_SYMBOL["TMPV"]["bse_code"] == "500570"
    assert UNIVERSE_BY_SYMBOL["TMCV"]["bse_code"] == "544569"
    assert UNIVERSE_BY_SYMBOL["ETERNAL"]["bse_code"] == "543320"
    assert "TATAMOTORS" not in UNIVERSE_BY_SYMBOL


def test_tatamotors_alias_resolves_to_tmpv() -> None:
    assert SYMBOL_ALIASES == {"TATAMOTORS": "TMPV"}
    canonical, notice = resolve_symbol_alias("tatamotors")
    assert canonical == "TMPV"
    assert notice is not None and "demerged" in notice.lower()

    same, no_notice = resolve_symbol_alias("RELIANCE")
    assert same == "RELIANCE"
    assert no_notice is None


def test_default_watchlists_reference_universe_symbols() -> None:
    names = {wl["name"] for wl in DEFAULT_WATCHLISTS}
    assert {"Core NIFTY", "High Beta"} == names
    for wl in DEFAULT_WATCHLISTS:
        for sym in wl["symbols"]:
            assert sym in UNIVERSE_BY_SYMBOL, f"Watchlist symbol {sym} missing from universe"


def test_tracked_indices_and_nse_endpoints() -> None:
    index_names = {idx["name"] for idx in TRACKED_INDICES}
    expected = {
        "NIFTY 50",
        "NIFTY BANK",
        "NIFTY IT",
        "NIFTY FIN SERVICE",
        "NIFTY MIDCAP 100",
        "INDIA VIX",
        "BSE SENSEX",
        "BSE BANKEX",
        "BSE 500",
    }
    assert index_names == expected
    assert "loosers" in NSE_ENDPOINTS["losers"]
    assert "GetQuoteApi" in NSE_ENDPOINTS["quote_detail"]
    assert "indexTrackerApi" in NSE_ENDPOINTS["index_tracker"]


def test_holiday_calendar_counts_and_weekdays() -> None:
    assert len(HOLIDAYS_2025) == 14
    assert len(HOLIDAYS_2026) == 16
    assert len(HOLIDAYS_2027) == 10
    assert len(TRADING_HOLIDAYS) == 40

    for iso_date in TRADING_HOLIDAYS:
        d = date.fromisoformat(iso_date)
        assert d.weekday() < 5, f"Holiday {iso_date} falls on a weekend"

    assert "2026-01-15" in HOLIDAYS_2026
    assert "2026-03-26" in HOLIDAYS_2026
    assert "2026-12-25" in HOLIDAYS_2026
    assert "2027-01-26" in HOLIDAYS_2027
    assert "2027-10-29" in HOLIDAYS_2027

    assert "2025-10-21" in SPECIAL_SESSIONS
    assert "2026-11-08" in SPECIAL_SESSIONS
    assert "2027-10-29" in SPECIAL_SESSIONS


def test_cas_2_0_session_timings_and_tick_sizes() -> None:
    assert SESSION_TIMINGS["pre_open_start"] == "09:00:00"
    assert SESSION_TIMINGS["open_start"] == "09:15:00"
    assert SESSION_TIMINGS["open_end"] == "15:30:00"
    assert SESSION_TIMINGS["closing_end"] == "16:00:00"
    assert SESSION_TIMINGS["cas_2_0_effective_date"] == "2026-12-07"
    assert SESSION_TIMINGS["pre_open_revised_effective_date"] == "2026-09-07"
    assert SESSION_TIMINGS["trading_minutes"] == 375

    # Apr 15, 2025 tiered equity tick sizes
    assert get_equity_tick_size(120.0) == 0.01
    assert get_equity_tick_size(249.99) == 0.01
    assert get_equity_tick_size(250.00) == 0.05
    assert get_equity_tick_size(1000.00) == 0.05
    assert get_equity_tick_size(1000.10) == 0.10
    assert get_equity_tick_size(5000.00) == 0.10
    assert get_equity_tick_size(5000.50) == 0.50
    assert get_equity_tick_size(10000.00) == 0.50
    assert get_equity_tick_size(15000.00) == 1.00
    assert get_equity_tick_size(20000.00) == 1.00
    assert get_equity_tick_size(25000.00) == 5.00


def test_charge_rates_and_bse_jan_2027_cutover() -> None:
    assert CHARGE_RATES["broker_flat_cap"] == 20.0
    assert CHARGE_RATES["broker_pct"] == 0.0003
    assert CHARGE_RATES["stt_sell_rate"] == 0.00025
    assert CHARGE_RATES["stamp_duty_buy_rate"] == 0.00003
    assert CHARGE_RATES["nse_txn_rate"] == 0.0000307
    assert CHARGE_RATES["bse_txn_rate_pre_2027"] == 0.0000375
    assert CHARGE_RATES["bse_txn_rate_2027"] == 0.0000300
    assert CHARGE_RATES["bse_txn_cutover_date"] == "2027-01-01"
    assert CHARGE_RATES["sebi_turnover_rate"] == 0.000001
    assert CHARGE_RATES["gst_rate"] == 0.18

    assert get_exchange_txn_rate("NSE", "2026-12-29") == 0.0000307
    assert get_exchange_txn_rate("NSE", "2027-01-05") == 0.0000307
    assert get_exchange_txn_rate("BSE", "2026-12-31") == 0.0000375
    assert get_exchange_txn_rate("BSE", date(2027, 1, 1)) == 0.0000300


@pytest.mark.parametrize(
    ("source", "market_state", "stale", "delay_minutes"),
    [
        (DataSource.YAHOO_FALLBACK, MarketState.OPEN, False, 0),
        (DataSource.HISTORICAL_REPLAY, MarketState.OPEN, False, 0),
        (DataSource.SIMULATION, MarketState.OPEN, False, 0),
        (DataSource.NSE_LIVE, MarketState.CLOSED, False, 0),
        (DataSource.NSE_LIVE, MarketState.PRE_OPEN, False, 0),
        (DataSource.NSE_LIVE, MarketState.CLOSING, False, 0),
        (DataSource.NSE_LIVE, MarketState.HOLIDAY, False, 0),
        (DataSource.NSE_LIVE, MarketState.WEEKEND, False, 0),
        (DataSource.NSE_LIVE, MarketState.OPEN, True, 0),
        (DataSource.NSE_LIVE, MarketState.OPEN, False, 15),
        (DataSource.BSE_LIVE, MarketState.OPEN, False, 15),
    ],
)
def test_provenance_meta_rejects_dishonest_is_live(
    source: DataSource,
    market_state: MarketState,
    stale: bool,
    delay_minutes: int,
) -> None:
    with pytest.raises(ValidationError, match="Data honesty violation"):
        ProvenanceMeta(
            source=source,
            exchange=Exchange.NSE,
            is_live=True,
            delay_minutes=delay_minutes,
            market_state=market_state,
            as_of_timestamp_ist="2026-12-29T12:00:00+05:30",
            as_of_timestamp_utc="2026-12-29T06:30:00Z",
            latency_ms=50,
            stale=stale,
        )


def test_provenance_meta_allows_honest_live_states() -> None:
    for src, ex in [(DataSource.NSE_LIVE, Exchange.NSE), (DataSource.BSE_LIVE, Exchange.BSE)]:
        meta = ProvenanceMeta(
            source=src,
            exchange=ex,
            is_live=True,
            delay_minutes=0,
            market_state=MarketState.OPEN,
            market_sub_phase="CONTINUOUS",
            as_of_timestamp_ist="2026-12-29T12:00:00+05:30",
            as_of_timestamp_utc="2026-12-29T06:30:00Z",
            latency_ms=84,
            stale=False,
        )
        assert meta.is_live is True
        assert meta.delay_minutes == 0


def test_build_provenance_meta_computes_honest_flags_and_ist() -> None:
    ts = datetime(2026, 12, 29, 6, 30, 0, tzinfo=timezone.utc)

    live_meta = build_provenance_meta(
        DataSource.NSE_LIVE, MarketState.OPEN, as_of=ts, latency_ms=92
    )
    assert live_meta.is_live is True
    assert live_meta.as_of_timestamp_ist == "2026-12-29T12:00:00+05:30"
    assert live_meta.as_of_timestamp_utc == "2026-12-29T06:30:00Z"
    assert live_meta.stale_after_ms == 15000

    yahoo_bse = build_provenance_meta(
        DataSource.YAHOO_FALLBACK,
        MarketState.OPEN,
        exchange=Exchange.BSE,
        delay_minutes=15,
        as_of=ts,
        fallback_reason="BSE direct API returned 403",
    )
    assert yahoo_bse.is_live is False
    assert yahoo_bse.delay_minutes == 15
    assert yahoo_bse.stale_after_ms == 60000

    replay = build_provenance_meta(
        DataSource.HISTORICAL_REPLAY, MarketState.CLOSED, as_of=ts
    )
    assert replay.is_live is False


def test_core_contract_models_roundtrip() -> None:
    bar = CandleBar(time=1798525800, open=1220.0, high=1225.5, low=1218.2, close=1224.0, volume=45000)
    assert bar.time == 1798525800

    quote = Quote(
        symbol="RELIANCE",
        exchange=Exchange.NSE,
        ltp=1224.0,
        change=10.5,
        pct_change=0.87,
        open=1215.0,
        high=1226.0,
        low=1212.0,
        previous_close=1213.5,
        volume=1200000,
        timestamp_ms=1798525800000,
        source=DataSource.NSE_LIVE,
    )
    assert quote.symbol == "RELIANCE"

    insight = InsightSummary(
        bias_score=64.0,
        bias_label=BiasLabel.STRONG_BULLISH,
        factors=FactorBreakdown(trend=22, vwap=14, momentum=12, volume=9, adx=7),
    )
    assert insight.bias_label == BiasLabel.STRONG_BULLISH

    sig = SignalRecord(
        id="sig_test_1",
        symbol="RELIANCE",
        exchange=Exchange.NSE,
        direction=Direction.LONG,
        setup_type=SetupType.VWAP_RECLAIM,
        confidence=78,
        bias_score=64.0,
        entry_zone={"low": 1223.0, "high": 1224.5, "ref": 1224.0},
        stop_loss=1217.5,
        target_1=1233.75,
        target_2=1240.25,
        rr_t1=1.5,
        rr_t2=2.5,
        invalidation="5m close below VWAP",
        rationale="VWAP reclaim with strong RVOL",
        factors=FactorBreakdown(trend=22, vwap=14, momentum=12, volume=9, adx=7),
        status=SignalStatus.ACTIVE,
        created_at_ist="2026-12-29T12:00:00+05:30",
        created_at_ms=1798525800000,
        source=DataSource.NSE_LIVE,
    )
    assert sig.model_dump()["status"] == "ACTIVE"

    rule = AlertRule(
        symbol="RELIANCE",
        metric=AlertMetric.PRICE,
        operator=AlertOperator.CROSS_ABOVE,
        threshold=1230.0,
    )
    assert rule.cooldown_sec == 300

    calc = ChargeCalcRequest(entry=1000.0, exit=1010.0, qty=100)
    assert calc.exchange == Exchange.NSE

    order = PaperOrderRequest(symbol="TMPV", side=PaperSide.BUY, qty=10)
    assert order.side == PaperSide.BUY

    ctrl = ReplayControlRequest(action="play", speed=2, scenario=ReplayScenario.TREND_UP)
    assert ctrl.speed == 2
    assert FeedMode.AUTO.value == "AUTO"

    env = WSEnvelope(
        type="heartbeat",
        ts=1798525800000,
        source=DataSource.NSE_LIVE,
        seq=1,
        is_live=True,
        payload={"ok": True},
    )
    assert env.type == "heartbeat"


def test_reconciliation_items_from_test_infra() -> None:
    # 1. Env-var defaults
    assert DEFAULT_HOST == "127.0.0.1"
    assert DEFAULT_PORT == 8000
    assert DEFAULT_MODE == "AUTO"
    assert REPLAY_SEED == 20261229

    # 2. Canonical SignalStatus values
    assert {s.value for s in SignalStatus} == {"ACTIVE", "TARGET_HIT", "STOPPED_OUT", "EXPIRED"}

    # 3. Canonical SetupType values (includes both CPR_BREAKOUT and CPR_INSIDE)
    assert {s.value for s in SetupType} == {
        "VWAP_RECLAIM",
        "VWAP_REJECTION",
        "ORB_BREAKOUT",
        "EMA_9_21_CROSS",
        "SUPERTREND_FLIP",
        "RSI_BOUNCE_DIV",
        "BB_SQUEEZE_BREAKOUT",
        "CPR_BREAKOUT",
        "CPR_INSIDE",
    }

    # 4. SpreadRow delayed_comparison + async_reason
    row = SpreadRow(
        symbol="RELIANCE",
        nse_ltp=1218.4,
        bse_ltp=1217.3,
        spread_abs=-1.1,
        spread_pct=-0.09,
        cheaper_exchange=Exchange.BSE,
        richer_exchange=Exchange.NSE,
        nse_ts_ms=1798525800000,
        bse_ts_ms=1798524900000,
        quote_skew_sec=900.0,
        async_quotes=True,
        delayed_comparison=True,
        async_reason="BSE Yahoo feed ~15m delayed vs NSE",
    )
    assert row.delayed_comparison is True
    assert row.async_reason is not None

    # 5. Dynamic Yahoo index tickers are nullable for unverified indices
    unverified = {
        idx["name"]: idx["yahoo_ticker"]
        for idx in TRACKED_INDICES
        if idx["name"] in {"NIFTY MIDCAP 100", "BSE BANKEX", "BSE 500"}
    }
    assert unverified == {
        "NIFTY MIDCAP 100": None,
        "BSE BANKEX": None,
        "BSE 500": None,
    }

    # 6. WSEnvelope supports optional ProvenanceMeta
    meta = build_provenance_meta(DataSource.SIMULATION, MarketState.CLOSED)
    ws_env = WSEnvelope(
        type="tick_batch",
        ts=1798525800000,
        source=DataSource.SIMULATION,
        seq=2,
        is_live=False,
        meta=meta,
        payload={"ticks": []},
    )
    assert ws_env.meta is not None and ws_env.meta.is_live is False
