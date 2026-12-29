"""Frozen Pydantic v2 data contracts shared across backend modules and mirrored in TypeScript."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import Any, Literal, Optional
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from backend.config import (
    DISCLAIMER,
    IST_TZ_NAME,
    STALE_THRESHOLDS_MS,
    UNIVERSE_COMPANY_NAME_MAX_LEN,
    UNIVERSE_SECTOR_MAX_LEN,
    sanitize_universe_text,
    validate_bse_code,
    validate_universe_symbol,
)

IST = ZoneInfo(IST_TZ_NAME)


# ---------------------------------------------------------------------------
# Enums
# ---------------------------------------------------------------------------
class DataSource(str, Enum):
    NSE_LIVE = "NSE_LIVE"
    BSE_LIVE = "BSE_LIVE"
    YAHOO_FALLBACK = "YAHOO_FALLBACK"
    HISTORICAL_REPLAY = "HISTORICAL_REPLAY"
    SIMULATION = "SIMULATION"


class MarketState(str, Enum):
    PRE_OPEN = "PRE_OPEN"
    OPEN = "OPEN"
    CLOSING = "CLOSING"
    CLOSED = "CLOSED"
    HOLIDAY = "HOLIDAY"
    WEEKEND = "WEEKEND"


class FeedMode(str, Enum):
    AUTO = "AUTO"
    LIVE_ONLY = "LIVE_ONLY"
    REPLAY = "REPLAY"
    SIMULATION = "SIMULATION"


class ReplayScenario(str, Enum):
    TREND_UP = "TREND_UP"
    TREND_DOWN = "TREND_DOWN"
    VOLATILE_REVERSAL = "VOLATILE_REVERSAL"
    RANGEBOUND_CHOP = "RANGEBOUND_CHOP"


class Exchange(str, Enum):
    NSE = "NSE"
    BSE = "BSE"
    MIXED = "MIXED"


class Direction(str, Enum):
    LONG = "LONG"
    SHORT = "SHORT"


class SignalStatus(str, Enum):
    ACTIVE = "ACTIVE"
    TARGET_HIT = "TARGET_HIT"
    STOPPED_OUT = "STOPPED_OUT"
    EXPIRED = "EXPIRED"


class BiasLabel(str, Enum):
    STRONG_BULLISH = "STRONG_BULLISH"
    BULLISH = "BULLISH"
    NEUTRAL = "NEUTRAL"
    BEARISH = "BEARISH"
    STRONG_BEARISH = "STRONG_BEARISH"


class SetupType(str, Enum):
    VWAP_RECLAIM = "VWAP_RECLAIM"
    VWAP_REJECTION = "VWAP_REJECTION"
    ORB_BREAKOUT = "ORB_BREAKOUT"
    EMA_9_21_CROSS = "EMA_9_21_CROSS"
    SUPERTREND_FLIP = "SUPERTREND_FLIP"
    RSI_BOUNCE_DIV = "RSI_BOUNCE_DIV"
    BB_SQUEEZE_BREAKOUT = "BB_SQUEEZE_BREAKOUT"
    CPR_BREAKOUT = "CPR_BREAKOUT"
    CPR_INSIDE = "CPR_INSIDE"


class AlertMetric(str, Enum):
    PRICE = "PRICE"
    PCT_CHG = "PCT_CHG"
    RSI = "RSI"
    RVOL = "RVOL"
    VWAP_CROSS = "VWAP_CROSS"
    BIAS = "BIAS"
    SIGNAL = "SIGNAL"
    SPREAD = "SPREAD"


class AlertOperator(str, Enum):
    GT = "GT"
    LT = "LT"
    CROSS_ABOVE = "CROSS_ABOVE"
    CROSS_BELOW = "CROSS_BELOW"
    EQ = "EQ"


class PaperSide(str, Enum):
    BUY = "BUY"
    SELL = "SELL"


class ExitReason(str, Enum):
    MANUAL = "MANUAL"
    SL_HIT = "SL_HIT"
    TARGET_HIT = "TARGET_HIT"
    EOD = "EOD"


# ---------------------------------------------------------------------------
# Provenance Envelope & Honesty Invariant
# ---------------------------------------------------------------------------
class ProvenanceMeta(BaseModel):
    """Mandatory provenance metadata attached to every REST response & WS payload."""

    model_config = ConfigDict(extra="forbid")

    source: DataSource
    exchange: Exchange = Exchange.NSE
    is_live: bool = False
    delay_minutes: int = Field(default=0, ge=0)
    market_state: MarketState = MarketState.CLOSED
    market_sub_phase: Optional[str] = None
    as_of_timestamp_ist: str
    as_of_timestamp_utc: str
    latency_ms: int = Field(default=0, ge=0)
    stale: bool = False
    stale_after_ms: int = Field(default=15000, ge=0)
    fallback_reason: Optional[str] = None
    disclaimer: str = DISCLAIMER

    @model_validator(mode="after")
    def enforce_honesty_invariant(self) -> "ProvenanceMeta":
        if self.is_live:
            valid = (
                self.source in (DataSource.NSE_LIVE, DataSource.BSE_LIVE)
                and self.market_state == MarketState.OPEN
                and not self.stale
                and self.delay_minutes == 0
            )
            if not valid:
                raise ValueError(
                    "Data honesty violation: is_live=True requires "
                    "source in (NSE_LIVE, BSE_LIVE), market_state==OPEN, "
                    "stale==False, and delay_minutes==0. "
                    f"Got source={self.source.value}, "
                    f"market_state={self.market_state.value}, "
                    f"stale={self.stale}, delay_minutes={self.delay_minutes}."
                )
        return self


def build_provenance_meta(
    source: DataSource,
    market_state: MarketState,
    *,
    exchange: Exchange = Exchange.NSE,
    delay_minutes: int = 0,
    market_sub_phase: Optional[str] = None,
    as_of: Optional[datetime] = None,
    latency_ms: int = 0,
    stale: bool = False,
    stale_after_ms: Optional[int] = None,
    fallback_reason: Optional[str] = None,
    disclaimer: str = DISCLAIMER,
) -> ProvenanceMeta:
    """Safely construct ProvenanceMeta with guaranteed honest is_live computation."""
    if as_of is None:
        dt_utc = datetime.now(timezone.utc)
    elif as_of.tzinfo is None:
        dt_utc = as_of.replace(tzinfo=timezone.utc)
    else:
        dt_utc = as_of.astimezone(timezone.utc)

    dt_ist = dt_utc.astimezone(IST)
    safe_delay = max(0, int(delay_minutes))
    safe_latency = max(0, int(latency_ms))

    if stale_after_ms is None:
        if source in (DataSource.NSE_LIVE, DataSource.BSE_LIVE):
            stale_after_ms = STALE_THRESHOLDS_MS["live_stale_ms"]
        elif source == DataSource.YAHOO_FALLBACK:
            stale_after_ms = STALE_THRESHOLDS_MS["yahoo_stale_ms"]
        else:
            stale_after_ms = STALE_THRESHOLDS_MS["replay_stale_ms"]

    is_live = (
        source in (DataSource.NSE_LIVE, DataSource.BSE_LIVE)
        and market_state == MarketState.OPEN
        and not stale
        and safe_delay == 0
    )

    return ProvenanceMeta(
        source=source,
        exchange=exchange,
        is_live=is_live,
        delay_minutes=safe_delay,
        market_state=market_state,
        market_sub_phase=market_sub_phase,
        as_of_timestamp_ist=dt_ist.isoformat(),
        as_of_timestamp_utc=dt_utc.isoformat().replace("+00:00", "Z"),
        latency_ms=safe_latency,
        stale=stale,
        stale_after_ms=stale_after_ms,
        fallback_reason=fallback_reason,
        disclaimer=disclaimer,
    )


# ---------------------------------------------------------------------------
# Universe, Indices, Quotes & Market Depth
# ---------------------------------------------------------------------------
class InstrumentInfo(BaseModel):
    symbol: str
    bse_code: Optional[str] = None
    company_name: str
    sector: str
    isin: Optional[str] = None
    is_fno: bool = False
    lot_size: Optional[int] = None
    indices: list[str] = Field(default_factory=list)
    yahoo_nse: str
    yahoo_bse: str
    tick_size: Optional[float] = None
    alias_from: Optional[str] = None


class IndexQuote(BaseModel):
    name: str
    exchange: Exchange
    last: float
    change: float
    pct_change: float
    open: Optional[float] = None
    high: Optional[float] = None
    low: Optional[float] = None
    previous_close: Optional[float] = None
    year_high: Optional[float] = None
    year_low: Optional[float] = None
    pe: Optional[float] = None
    pb: Optional[float] = None
    dy: Optional[float] = None
    advances: Optional[int] = None
    declines: Optional[int] = None
    unchanged: Optional[int] = None
    timestamp_ms: int
    source: DataSource
    delay_minutes: int = 0
    pinned: bool = False


class OrderBookLevel(BaseModel):
    price: float
    quantity: int
    orders: Optional[int] = None


class OrderBook(BaseModel):
    bids: list[OrderBookLevel] = Field(default_factory=list)
    asks: list[OrderBookLevel] = Field(default_factory=list)
    total_buy_qty: int = 0
    total_sell_qty: int = 0
    imbalance_pct: Optional[float] = None


class Quote(BaseModel):
    symbol: str
    exchange: Exchange
    ltp: float
    change: float
    pct_change: float
    open: float
    high: float
    low: float
    previous_close: float
    volume: int = 0
    turnover: Optional[float] = None
    vwap: Optional[float] = None
    tick_size: Optional[float] = None
    timestamp_ms: int
    source: DataSource
    delay_minutes: int = 0
    stale: bool = False
    is_fno: bool = False
    sector: Optional[str] = None
    company_name: Optional[str] = None


class QuoteDetail(BaseModel):
    quote: Quote
    order_book: Optional[OrderBook] = None
    delivery_pct: Optional[float] = None
    impact_cost: Optional[float] = None
    daily_volatility: Optional[float] = None
    annual_volatility: Optional[float] = None
    market_cap_cr: Optional[float] = None
    free_float_mcap_cr: Optional[float] = None
    applicable_margin_pct: Optional[float] = None
    year_high: Optional[float] = None
    year_low: Optional[float] = None
    price_band: Optional[str] = None
    sector_pe: Optional[float] = None
    symbol_pe: Optional[float] = None
    basic_industry: Optional[str] = None
    isin: Optional[str] = None
    is_suspended: bool = False
    alias_notice: Optional[str] = None
    last_update_time: Optional[str] = None
    meta: ProvenanceMeta


class GiftNiftyInfo(BaseModel):
    last_price: float
    day_change: float
    pct_change: float
    expiry_date: Optional[str] = None
    contracts_traded: Optional[int] = None
    timestamp_ist: Optional[str] = None
    source: DataSource = DataSource.NSE_LIVE


class FiiDiiEntry(BaseModel):
    category: str  # "FII/FPI" or "DII"
    date: str
    buy_value_cr: float
    sell_value_cr: float
    net_value_cr: float


class MarketBreadth(BaseModel):
    advances: int
    declines: int
    unchanged: int
    total: int
    ad_ratio: float
    breadth_score: float = Field(ge=-100.0, le=100.0)
    regime: str
    scope: str = "NIFTY 50"


class SectorPerformance(BaseModel):
    sector: str
    pct_change: float
    weighted_pct_change: Optional[float] = None
    advances: int = 0
    declines: int = 0
    unchanged: int = 0
    turnover_cr: Optional[float] = None
    top_gainer: Optional[str] = None
    top_loser: Optional[str] = None
    stock_count: int = 0


class SpreadRow(BaseModel):
    symbol: str
    nse_ltp: float
    bse_ltp: float
    spread_abs: float
    spread_pct: float
    cheaper_exchange: Exchange
    richer_exchange: Exchange
    nse_ts_ms: int
    bse_ts_ms: int
    quote_skew_sec: float
    async_quotes: bool = False
    delayed_comparison: bool = False
    async_reason: Optional[str] = None
    delay_warning: Optional[str] = None
    round_trip_cost_pct: float = 0.0
    cost_viable: bool = False


class MoverItem(BaseModel):
    symbol: str
    company_name: Optional[str] = None
    ltp: float
    pct_change: float
    volume: int = 0
    turnover_cr: Optional[float] = None
    rvol: Optional[float] = None
    prev_close: Optional[float] = None


# ---------------------------------------------------------------------------
# Candles, Indicators, Overlays & Insights
# ---------------------------------------------------------------------------
class CandleBar(BaseModel):
    """OHLCV bar; `time` is ALWAYS true UTC epoch seconds."""

    time: int
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0


class CPRLevels(BaseModel):
    pivot: float
    bc: float
    tc: float
    cpr_top: float
    cpr_bottom: float
    r1: float
    r2: float
    r3: float
    s1: float
    s2: float
    s3: float
    cpr_width_pct: float
    classification: Literal["NARROW", "AVERAGE", "WIDE"]
    pdh: Optional[float] = None
    pdl: Optional[float] = None
    pdc: Optional[float] = None


class ORBLevels(BaseModel):
    window_minutes: int
    high: Optional[float] = None
    low: Optional[float] = None
    mid: Optional[float] = None
    range_pct: Optional[float] = None
    status: Literal["FORMING", "INSIDE", "BREAKOUT_LONG", "BREAKOUT_SHORT"] = "FORMING"


class SwingLevel(BaseModel):
    price: float
    kind: Literal["SUPPORT", "RESISTANCE"]
    touches: int = 1
    strength: float = 1.0


class IndicatorSeries(BaseModel):
    rsi14: list[Optional[float]] = Field(default_factory=list)
    macd: list[Optional[float]] = Field(default_factory=list)
    macd_signal: list[Optional[float]] = Field(default_factory=list)
    macd_hist: list[Optional[float]] = Field(default_factory=list)
    atr14: list[Optional[float]] = Field(default_factory=list)
    atr14_pct: list[Optional[float]] = Field(default_factory=list)
    adx14: list[Optional[float]] = Field(default_factory=list)
    di_plus: list[Optional[float]] = Field(default_factory=list)
    di_minus: list[Optional[float]] = Field(default_factory=list)
    rvol: list[Optional[float]] = Field(default_factory=list)
    bb_pct_b: list[Optional[float]] = Field(default_factory=list)
    bb_bandwidth: list[Optional[float]] = Field(default_factory=list)
    bb_squeeze_active: list[bool] = Field(default_factory=list)
    bb_squeeze_release: list[bool] = Field(default_factory=list)
    macd_crossover: Optional[Literal["BULLISH", "BEARISH", "NONE"]] = None
    volume_spike_state: Optional[Literal["NONE", "MODERATE", "HIGH_SHOCKER"]] = None


class OverlaySeries(BaseModel):
    vwap: list[Optional[float]] = Field(default_factory=list)
    vwap_upper_1: list[Optional[float]] = Field(default_factory=list)
    vwap_lower_1: list[Optional[float]] = Field(default_factory=list)
    vwap_upper_2: list[Optional[float]] = Field(default_factory=list)
    vwap_lower_2: list[Optional[float]] = Field(default_factory=list)
    ema9: list[Optional[float]] = Field(default_factory=list)
    ema21: list[Optional[float]] = Field(default_factory=list)
    ema50: list[Optional[float]] = Field(default_factory=list)
    ema200: list[Optional[float]] = Field(default_factory=list)
    sma20: list[Optional[float]] = Field(default_factory=list)
    supertrend: list[Optional[float]] = Field(default_factory=list)
    supertrend_dir: list[Optional[int]] = Field(default_factory=list)
    supertrend_flip: Optional[Literal["FLIP_BULLISH", "FLIP_BEARISH", "NONE"]] = None
    bb_upper: list[Optional[float]] = Field(default_factory=list)
    bb_mid: list[Optional[float]] = Field(default_factory=list)
    bb_lower: list[Optional[float]] = Field(default_factory=list)
    orb_15m: Optional[ORBLevels] = None
    orb_30m: Optional[ORBLevels] = None
    cpr: Optional[CPRLevels] = None
    swing_levels: list[SwingLevel] = Field(default_factory=list)


class FactorBreakdown(BaseModel):
    trend: float = Field(default=0.0, ge=-30.0, le=30.0)
    vwap: float = Field(default=0.0, ge=-20.0, le=20.0)
    momentum: float = Field(default=0.0, ge=-20.0, le=20.0)
    volume: float = Field(default=0.0, ge=-15.0, le=15.0)
    adx: float = Field(default=0.0, ge=-15.0, le=15.0)


class EntryZone(BaseModel):
    low: float
    high: float
    ref: float


class TradeSetup(BaseModel):
    setup_type: SetupType
    direction: Direction
    confidence: int = Field(ge=0, le=100)
    entry_zone: EntryZone
    stop_loss: float
    target_1: float
    target_2: float
    rr_t1: float
    rr_t2: float
    invalidation: str
    rationale: str


class InsightSummary(BaseModel):
    bias_score: float = Field(ge=-100.0, le=100.0)
    bias_label: BiasLabel
    data_completeness_pct: float = Field(default=100.0, ge=0.0, le=100.0)
    factors: FactorBreakdown
    setup: Optional[TradeSetup] = None
    trend_regime: Optional[str] = None
    summary: Optional[str] = None


class SignalRecord(BaseModel):
    id: str
    symbol: str
    exchange: Exchange
    direction: Direction
    setup_type: SetupType
    timeframe: str = "5m"
    confidence: int = Field(ge=0, le=100)
    bias_score: float = Field(default=0.0, ge=-100.0, le=100.0)
    entry_zone: EntryZone
    stop_loss: float
    target_1: float
    target_2: float
    rr_t1: float
    rr_t2: float
    invalidation: str
    rationale: str
    factors: FactorBreakdown
    status: SignalStatus = SignalStatus.ACTIVE
    hit_level: Optional[Literal["T1", "T2"]] = None
    outcome_pnl_pct: Optional[float] = None
    created_at_ist: str
    created_at_ms: int
    expires_at_ist: Optional[str] = None
    resolved_at_ist: Optional[str] = None
    resolved_price: Optional[float] = None
    source: DataSource


class SignalStats(BaseModel):
    total: int = 0
    active: int = 0
    target_hit: int = 0
    stopped_out: int = 0
    expired: int = 0
    win_rate_pct: Optional[float] = None


class ScannerRow(BaseModel):
    symbol: str
    exchange: Exchange
    company_name: Optional[str] = None
    sector: Optional[str] = None
    is_fno: bool = False
    ltp: float
    pct_change: float
    volume: int = 0
    turnover_cr: Optional[float] = None
    rvol: Optional[float] = None
    rsi14: Optional[float] = None
    vwap: Optional[float] = None
    vwap_diff_pct: Optional[float] = None
    supertrend_dir: Optional[int] = None
    adx14: Optional[float] = None
    orb_status: Optional[str] = None
    bias_score: float = Field(default=0.0, ge=-100.0, le=100.0)
    bias_label: BiasLabel = BiasLabel.NEUTRAL
    active_setup: Optional[SetupType] = None
    setup_direction: Optional[Direction] = None
    setup_rr: Optional[float] = None
    nse_bse_spread_pct: Optional[float] = None
    spread_async: bool = False
    source: DataSource


# ---------------------------------------------------------------------------
# System Status, Market Clock & Composite Snapshots
# ---------------------------------------------------------------------------
class MarketClockInfo(BaseModel):
    market_state: MarketState
    market_sub_phase: str
    session_regime: str  # PRE_CAS | CAS_1_0 | CAS_2_0 | MUHURAT
    is_continuous_open: bool
    ist_now: str
    utc_now: str
    next_open_at_ist: Optional[str] = None
    countdown_label: str
    countdown_sec: int = Field(default=0, ge=0)
    session_elapsed_minutes: int = Field(default=0, ge=0)
    holiday_name: Optional[str] = None
    special_session_label: Optional[str] = None


class ProviderHealth(BaseModel):
    provider: str  # "nse", "bse", "yahoo"
    circuit_state: Literal["CLOSED", "OPEN", "HALF_OPEN"]
    consecutive_failures: int = 0
    total_requests: int = 0
    total_errors: int = 0
    last_success_ms: Optional[int] = None
    last_error_ms: Optional[int] = None
    last_error_message: Optional[str] = None
    avg_latency_ms: float = 0.0
    cooldown_remaining_sec: float = 0.0
    cache_hit_rate_pct: Optional[float] = None


class SystemStatus(BaseModel):
    mode: FeedMode
    active_source: DataSource
    replay_playing: bool = False
    replay_speed: int = 1
    replay_scenario: ReplayScenario = ReplayScenario.TREND_UP
    replay_progress_pct: Optional[float] = None
    market_clock: MarketClockInfo
    providers: list[ProviderHealth] = Field(default_factory=list)
    ws_clients: int = 0
    uptime_sec: float = 0.0
    db_ok: bool = True
    universe_count: int = 0
    meta: ProvenanceMeta


class MarketSnapshot(BaseModel):
    indices: list[IndexQuote] = Field(default_factory=list)
    gift_nifty: Optional[GiftNiftyInfo] = None
    fii_dii: list[FiiDiiEntry] = Field(default_factory=list)
    breadth: Optional[MarketBreadth] = None
    sectors: list[SectorPerformance] = Field(default_factory=list)
    top_gainers: list[MoverItem] = Field(default_factory=list)
    top_losers: list[MoverItem] = Field(default_factory=list)
    volume_shockers: list[MoverItem] = Field(default_factory=list)
    most_active: list[MoverItem] = Field(default_factory=list)
    quotes: list[Quote] = Field(default_factory=list)
    spreads: list[SpreadRow] = Field(default_factory=list)
    signals: list[SignalRecord] = Field(default_factory=list)
    active_alerts: list[TriggeredAlert] = Field(default_factory=list)
    status: SystemStatus
    meta: ProvenanceMeta


class CandleResponse(BaseModel):
    symbol: str
    exchange: Exchange
    tf: str
    bars: list[CandleBar] = Field(default_factory=list)
    overlays: OverlaySeries
    indicators: IndicatorSeries
    insight: InsightSummary
    signals: list[SignalRecord] = Field(default_factory=list)
    alias_notice: Optional[str] = None
    meta: ProvenanceMeta


# ---------------------------------------------------------------------------
# Workspace: Watchlists & Alerts
# ---------------------------------------------------------------------------
class WatchlistItem(BaseModel):
    id: Optional[int] = None
    watchlist_id: int
    symbol: str
    exchange: Exchange = Exchange.NSE
    sort_order: int = 0
    added_at_ms: Optional[int] = None


class Watchlist(BaseModel):
    id: int
    name: str
    is_default: bool = False
    created_at_ms: int
    items: list[WatchlistItem] = Field(default_factory=list)


class AlertRule(BaseModel):
    id: Optional[int] = None
    symbol: str
    exchange: Exchange = Exchange.NSE
    metric: AlertMetric
    operator: AlertOperator
    threshold: float
    cooldown_sec: int = Field(default=300, ge=10)
    enabled: bool = True
    notes: Optional[str] = None
    last_triggered_at_ms: Optional[int] = None
    created_at_ms: Optional[int] = None


class TriggeredAlert(BaseModel):
    id: int
    rule_id: Optional[int] = None
    symbol: str
    exchange: Exchange
    metric: Optional[AlertMetric] = None
    message: str
    value: float
    severity: Literal["INFO", "WARNING", "CRITICAL"] = "INFO"
    source: DataSource
    acknowledged: bool = False
    triggered_at_ist: str
    triggered_at_ms: int


# ---------------------------------------------------------------------------
# Risk Calculator & Indian Statutory Charges
# ---------------------------------------------------------------------------
class ChargeCalcRequest(BaseModel):
    side: Direction = Direction.LONG
    exchange: Exchange = Exchange.NSE
    entry: float = Field(gt=0)
    exit: Optional[float] = Field(default=None, gt=0)
    stop_loss: Optional[float] = Field(default=None, gt=0)
    target: Optional[float] = Field(default=None, gt=0)
    qty: Optional[int] = Field(default=None, ge=1)
    capital: Optional[float] = Field(default=None, gt=0)
    risk_pct: float = Field(default=1.0, gt=0, le=100.0)
    leverage: float = Field(default=1.0, ge=1.0, le=5.0)
    brokerage_mode: Literal["DISCOUNT_FLAT_20", "ZERO", "CUSTOM_PCT"] = "DISCOUNT_FLAT_20"
    broker_flat_cap: float = Field(default=20.0, ge=0)
    broker_pct: float = Field(default=0.0003, ge=0, le=0.05)
    trade_date: Optional[str] = None  # YYYY-MM-DD (handles BSE Jan 1, 2027 cutover)


class ChargeCalcResponse(BaseModel):
    side: Direction
    exchange: Exchange
    trade_date: str
    entry: float
    exit: float
    qty: int
    recommended_qty: Optional[int] = None
    qty_by_risk: Optional[int] = None
    qty_by_margin: Optional[int] = None
    risk_amount: Optional[float] = None
    risk_per_share: Optional[float] = None
    expected_reward: Optional[float] = None
    buy_value: float
    sell_value: float
    turnover: float
    brokerage: float
    stt: float
    stamp_duty: float
    exchange_txn: float
    exchange_txn_rate: float
    sebi_charges: float
    gst: float
    dp_charges: float = 0.0
    total_charges: float
    gross_pnl: float
    net_pnl: float
    breakeven_move: float
    breakeven_price: float
    round_trip_cost_pct: float
    r_multiple: Optional[float] = None


# ---------------------------------------------------------------------------
# Paper Trading & Journal
# ---------------------------------------------------------------------------
class PaperOrderRequest(BaseModel):
    symbol: str
    exchange: Exchange = Exchange.NSE
    side: PaperSide
    qty: int = Field(ge=1)
    stop_loss: Optional[float] = Field(default=None, gt=0)
    target: Optional[float] = Field(default=None, gt=0)
    linked_signal_id: Optional[str] = None
    notes: Optional[str] = None


class PaperPosition(BaseModel):
    id: int
    symbol: str
    exchange: Exchange
    side: Direction
    qty: int
    entry_price: float
    current_ltp: Optional[float] = None
    stop_loss: Optional[float] = None
    target: Optional[float] = None
    entry_charges: float = 0.0
    exit_price: Optional[float] = None
    exit_charges: float = 0.0
    unrealized_pnl: float = 0.0
    realized_pnl: float = 0.0
    net_pnl: float = 0.0
    exit_reason: Optional[ExitReason] = None
    status: Literal["OPEN", "CLOSED"]
    linked_signal_id: Optional[str] = None
    notes: Optional[str] = None
    opened_at_ist: str
    opened_at_ms: int
    closed_at_ist: Optional[str] = None
    closed_at_ms: Optional[int] = None
    source: DataSource


class PaperSummary(BaseModel):
    open_positions: list[PaperPosition] = Field(default_factory=list)
    closed_positions: list[PaperPosition] = Field(default_factory=list)
    total_trades: int = 0
    winning_trades: int = 0
    losing_trades: int = 0
    unrealized_mtm_pnl: float = 0.0
    realized_pnl: float = 0.0
    total_est_charges: float = 0.0
    net_pnl: float = 0.0
    win_rate_pct: Optional[float] = None
    avg_win: Optional[float] = None
    avg_loss: Optional[float] = None
    profit_factor: Optional[float] = None
    expectancy_per_trade: Optional[float] = None
    max_intraday_drawdown: float = 0.0
    return_vol_ratio: Optional[float] = None
    return_vol_ratio_label: str = "Per-Trade Return/Volatility Ratio"
    meta: ProvenanceMeta


# ---------------------------------------------------------------------------
# System Control & Settings Requests / Models
# ---------------------------------------------------------------------------
class ReplayControlRequest(BaseModel):
    action: Literal["play", "pause", "reset", "step"] = "play"
    speed: Optional[Literal[1, 2, 5, 10]] = None
    scenario: Optional[ReplayScenario] = None


class ModeRequest(BaseModel):
    mode: FeedMode


class UniverseAddRequest(BaseModel):
    symbol: str
    bse_code: Optional[str] = None
    company_name: Optional[str] = None
    sector: str = "Custom"
    is_fno: bool = False

    @field_validator("symbol", mode="before")
    @classmethod
    def validate_symbol(cls, value: Any) -> str:
        if not isinstance(value, str):
            raise ValueError("Symbol must be a string.")
        return validate_universe_symbol(value)

    @field_validator("bse_code", mode="before")
    @classmethod
    def validate_bse(cls, value: Any) -> Optional[str]:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("BSE code must be a string of digits.")
        return validate_bse_code(value)

    @field_validator("company_name", mode="before")
    @classmethod
    def validate_company_name(cls, value: Any) -> Optional[str]:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("company_name must be a string.")
        return sanitize_universe_text(
            value, field_name="company_name", max_len=UNIVERSE_COMPANY_NAME_MAX_LEN
        )

    @field_validator("sector", mode="before")
    @classmethod
    def validate_sector(cls, value: Any) -> str:
        if value is None:
            return "Custom"
        if not isinstance(value, str):
            raise ValueError("sector must be a string.")
        cleaned = sanitize_universe_text(
            value, field_name="sector", max_len=UNIVERSE_SECTOR_MAX_LEN
        )
        return cleaned or "Custom"


class AppSettings(BaseModel):
    mode: FeedMode = FeedMode.AUTO
    replay_scenario: ReplayScenario = ReplayScenario.TREND_UP
    replay_speed: Literal[1, 2, 5, 10] = 1
    brokerage_mode: Literal["DISCOUNT_FLAT_20", "ZERO", "CUSTOM_PCT"] = "DISCOUNT_FLAT_20"
    broker_flat_cap: float = Field(default=20.0, ge=0)
    broker_pct: float = Field(default=0.0003, ge=0, le=0.05)
    default_capital: float = Field(default=100000.0, gt=0)
    default_risk_pct: float = Field(default=1.0, gt=0, le=100.0)
    default_leverage: float = Field(default=1.0, ge=1.0, le=5.0)
    bse_date_override: Optional[str] = None
    signal_min_confidence: int = Field(default=50, ge=0, le=100)
    desktop_notifications: bool = False


# ---------------------------------------------------------------------------
# WebSocket Envelope
# ---------------------------------------------------------------------------
WSEventType = Literal[
    "tick_batch",
    "candle_update",
    "breadth",
    "signals",
    "alert_triggered",
    "paper_update",
    "status",
    "heartbeat",
]


class WSEnvelope(BaseModel):
    type: WSEventType
    ts: int  # UTC epoch milliseconds
    source: DataSource
    seq: int = Field(ge=0)
    is_live: bool = False
    meta: Optional[ProvenanceMeta] = None
    payload: dict[str, Any] = Field(default_factory=dict)


# Resolve forward references for MarketSnapshot.active_alerts
MarketSnapshot.model_rebuild()
