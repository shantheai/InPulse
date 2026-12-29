/**
 * Frozen TypeScript contracts mirroring backend/schemas.py.
 * Strict zero-`any` definitions shared across API client, WS client, and React views.
 */

export type DataSource =
  | "NSE_LIVE"
  | "BSE_LIVE"
  | "YAHOO_FALLBACK"
  | "HISTORICAL_REPLAY"
  | "SIMULATION";

export type MarketState =
  | "PRE_OPEN"
  | "OPEN"
  | "CLOSING"
  | "CLOSED"
  | "HOLIDAY"
  | "WEEKEND";

export type FeedMode = "AUTO" | "LIVE_ONLY" | "REPLAY" | "SIMULATION";

export type ReplayScenario =
  | "TREND_UP"
  | "TREND_DOWN"
  | "VOLATILE_REVERSAL"
  | "RANGEBOUND_CHOP";

export type Exchange = "NSE" | "BSE" | "MIXED";

export type Direction = "LONG" | "SHORT";

export type SignalStatus = "ACTIVE" | "TARGET_HIT" | "STOPPED_OUT" | "EXPIRED";

export type BiasLabel =
  | "STRONG_BULLISH"
  | "BULLISH"
  | "NEUTRAL"
  | "BEARISH"
  | "STRONG_BEARISH";

export type SetupType =
  | "VWAP_RECLAIM"
  | "VWAP_REJECTION"
  | "ORB_BREAKOUT"
  | "EMA_9_21_CROSS"
  | "SUPERTREND_FLIP"
  | "RSI_BOUNCE_DIV"
  | "BB_SQUEEZE_BREAKOUT"
  | "CPR_BREAKOUT"
  | "CPR_INSIDE";

export type AlertMetric =
  | "PRICE"
  | "PCT_CHG"
  | "RSI"
  | "RVOL"
  | "VWAP_CROSS"
  | "BIAS"
  | "SIGNAL"
  | "SPREAD";

export type AlertOperator =
  | "GT"
  | "LT"
  | "CROSS_ABOVE"
  | "CROSS_BELOW"
  | "EQ";

export type PaperSide = "BUY" | "SELL";

export type ExitReason = "MANUAL" | "SL_HIT" | "TARGET_HIT" | "EOD";

export type BrokerageMode = "DISCOUNT_FLAT_20" | "ZERO" | "CUSTOM_PCT";

export type ReplayAction = "play" | "pause" | "reset" | "step";

export type ReplaySpeed = 1 | 2 | 5 | 10;

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export type AlertSeverity = "INFO" | "WARNING" | "CRITICAL";

export type WSEventType =
  | "tick_batch"
  | "candle_update"
  | "breadth"
  | "signals"
  | "alert_triggered"
  | "paper_update"
  | "status"
  | "heartbeat";

// ---------------------------------------------------------------------------
// Provenance Envelope
// ---------------------------------------------------------------------------
export interface ProvenanceMeta {
  source: DataSource;
  exchange: Exchange;
  is_live: boolean;
  delay_minutes: number;
  market_state: MarketState;
  market_sub_phase: string | null;
  as_of_timestamp_ist: string;
  as_of_timestamp_utc: string;
  latency_ms: number;
  stale: boolean;
  stale_after_ms: number;
  fallback_reason: string | null;
  disclaimer: string;
}

// ---------------------------------------------------------------------------
// Universe, Indices, Quotes & Market Depth
// ---------------------------------------------------------------------------
export interface InstrumentInfo {
  symbol: string;
  bse_code: string | null;
  company_name: string;
  sector: string;
  isin: string | null;
  is_fno: boolean;
  lot_size: number | null;
  indices: string[];
  yahoo_nse: string;
  yahoo_bse: string;
  tick_size: number | null;
  alias_from: string | null;
}

export interface IndexQuote {
  name: string;
  exchange: Exchange;
  last: number;
  change: number;
  pct_change: number;
  open: number | null;
  high: number | null;
  low: number | null;
  previous_close: number | null;
  year_high: number | null;
  year_low: number | null;
  pe: number | null;
  pb: number | null;
  dy: number | null;
  advances: number | null;
  declines: number | null;
  unchanged: number | null;
  timestamp_ms: number;
  source: DataSource;
  delay_minutes: number;
  pinned: boolean;
}

export interface OrderBookLevel {
  price: number;
  quantity: number;
  orders: number | null;
}

export interface OrderBook {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  total_buy_qty: number;
  total_sell_qty: number;
  imbalance_pct: number | null;
}

export interface Quote {
  symbol: string;
  exchange: Exchange;
  ltp: number;
  change: number;
  pct_change: number;
  open: number;
  high: number;
  low: number;
  previous_close: number;
  volume: number;
  turnover: number | null;
  vwap: number | null;
  tick_size: number | null;
  timestamp_ms: number;
  source: DataSource;
  delay_minutes: number;
  stale: boolean;
  is_fno: boolean;
  sector: string | null;
  company_name: string | null;
}

export interface QuoteDetail {
  quote: Quote;
  order_book: OrderBook | null;
  delivery_pct: number | null;
  impact_cost: number | null;
  daily_volatility: number | null;
  annual_volatility: number | null;
  market_cap_cr: number | null;
  free_float_mcap_cr: number | null;
  applicable_margin_pct: number | null;
  year_high: number | null;
  year_low: number | null;
  price_band: string | null;
  sector_pe: number | null;
  symbol_pe: number | null;
  basic_industry: string | null;
  isin: string | null;
  is_suspended: boolean;
  alias_notice: string | null;
  last_update_time: string | null;
  meta: ProvenanceMeta;
}

export interface GiftNiftyInfo {
  last_price: number;
  day_change: number;
  pct_change: number;
  expiry_date: string | null;
  contracts_traded: number | null;
  timestamp_ist: string | null;
  source: DataSource;
}

export interface FiiDiiEntry {
  category: string;
  date: string;
  buy_value_cr: number;
  sell_value_cr: number;
  net_value_cr: number;
}

export interface MarketBreadth {
  advances: number;
  declines: number;
  unchanged: number;
  total: number;
  ad_ratio: number;
  breadth_score: number;
  regime: string;
  scope: string;
}

export interface SectorPerformance {
  sector: string;
  pct_change: number;
  weighted_pct_change: number | null;
  advances: number;
  declines: number;
  unchanged: number;
  turnover_cr: number | null;
  top_gainer: string | null;
  top_loser: string | null;
  stock_count: number;
}

export interface SpreadRow {
  symbol: string;
  nse_ltp: number;
  bse_ltp: number;
  spread_abs: number;
  spread_pct: number;
  cheaper_exchange: Exchange;
  richer_exchange: Exchange;
  nse_ts_ms: number;
  bse_ts_ms: number;
  quote_skew_sec: number;
  async_quotes: boolean;
  delayed_comparison: boolean;
  async_reason: string | null;
  delay_warning: string | null;
  round_trip_cost_pct: number;
  cost_viable: boolean;
}

export interface MoverItem {
  symbol: string;
  company_name: string | null;
  ltp: number;
  pct_change: number;
  volume: number;
  turnover_cr: number | null;
  rvol: number | null;
  prev_close: number | null;
}

// ---------------------------------------------------------------------------
// Candles, Indicators, Overlays & Insights
// ---------------------------------------------------------------------------
export interface CandleBar {
  /** True UTC epoch seconds; chart adapter adds +19800s for IST axis display only. */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface CPRLevels {
  pivot: number;
  bc: number;
  tc: number;
  cpr_top: number;
  cpr_bottom: number;
  r1: number;
  r2: number;
  r3: number;
  s1: number;
  s2: number;
  s3: number;
  cpr_width_pct: number;
  classification: "NARROW" | "AVERAGE" | "WIDE";
  pdh: number | null;
  pdl: number | null;
  pdc: number | null;
}

export interface ORBLevels {
  window_minutes: number;
  high: number | null;
  low: number | null;
  mid: number | null;
  range_pct: number | null;
  status: "FORMING" | "INSIDE" | "BREAKOUT_LONG" | "BREAKOUT_SHORT";
}

export interface SwingLevel {
  price: number;
  kind: "SUPPORT" | "RESISTANCE";
  touches: number;
  strength: number;
}

export interface IndicatorSeries {
  rsi14: Array<number | null>;
  macd: Array<number | null>;
  macd_signal: Array<number | null>;
  macd_hist: Array<number | null>;
  atr14: Array<number | null>;
  atr14_pct: Array<number | null>;
  adx14: Array<number | null>;
  di_plus: Array<number | null>;
  di_minus: Array<number | null>;
  rvol: Array<number | null>;
  bb_pct_b: Array<number | null>;
  bb_bandwidth: Array<number | null>;
  bb_squeeze_active: boolean[];
  bb_squeeze_release: boolean[];
  macd_crossover: "BULLISH" | "BEARISH" | "NONE" | null;
  volume_spike_state: "NONE" | "MODERATE" | "HIGH_SHOCKER" | null;
}

export interface OverlaySeries {
  vwap: Array<number | null>;
  vwap_upper_1: Array<number | null>;
  vwap_lower_1: Array<number | null>;
  vwap_upper_2: Array<number | null>;
  vwap_lower_2: Array<number | null>;
  ema9: Array<number | null>;
  ema21: Array<number | null>;
  ema50: Array<number | null>;
  ema200: Array<number | null>;
  sma20: Array<number | null>;
  supertrend: Array<number | null>;
  supertrend_dir: Array<number | null>;
  supertrend_flip: "FLIP_BULLISH" | "FLIP_BEARISH" | "NONE" | null;
  bb_upper: Array<number | null>;
  bb_mid: Array<number | null>;
  bb_lower: Array<number | null>;
  orb_15m: ORBLevels | null;
  orb_30m: ORBLevels | null;
  cpr: CPRLevels | null;
  swing_levels: SwingLevel[];
}

export interface FactorBreakdown {
  trend: number;
  vwap: number;
  momentum: number;
  volume: number;
  adx: number;
}

export interface EntryZone {
  low: number;
  high: number;
  ref: number;
}

export interface TradeSetup {
  setup_type: SetupType;
  direction: Direction;
  confidence: number;
  entry_zone: EntryZone;
  stop_loss: number;
  target_1: number;
  target_2: number;
  rr_t1: number;
  rr_t2: number;
  invalidation: string;
  rationale: string;
}

export interface InsightSummary {
  bias_score: number;
  bias_label: BiasLabel;
  data_completeness_pct: number;
  factors: FactorBreakdown;
  setup: TradeSetup | null;
  trend_regime: string | null;
  summary: string | null;
}

export interface SignalRecord {
  id: string;
  symbol: string;
  exchange: Exchange;
  direction: Direction;
  setup_type: SetupType;
  timeframe: string;
  confidence: number;
  bias_score: number;
  entry_zone: EntryZone;
  stop_loss: number;
  target_1: number;
  target_2: number;
  rr_t1: number;
  rr_t2: number;
  invalidation: string;
  rationale: string;
  factors: FactorBreakdown;
  status: SignalStatus;
  hit_level: "T1" | "T2" | null;
  outcome_pnl_pct: number | null;
  created_at_ist: string;
  created_at_ms: number;
  expires_at_ist: string | null;
  resolved_at_ist: string | null;
  resolved_price: number | null;
  source: DataSource;
}

export interface SignalStats {
  total: number;
  active: number;
  target_hit: number;
  stopped_out: number;
  expired: number;
  win_rate_pct: number | null;
}

export interface ScannerRow {
  symbol: string;
  exchange: Exchange;
  company_name: string | null;
  sector: string | null;
  is_fno: boolean;
  ltp: number;
  pct_change: number;
  volume: number;
  turnover_cr: number | null;
  rvol: number | null;
  rsi14: number | null;
  vwap: number | null;
  vwap_diff_pct: number | null;
  supertrend_dir: number | null;
  adx14: number | null;
  orb_status: string | null;
  bias_score: number;
  bias_label: BiasLabel;
  active_setup: SetupType | null;
  setup_direction: Direction | null;
  setup_rr: number | null;
  nse_bse_spread_pct: number | null;
  spread_async: boolean;
  source: DataSource;
}

// ---------------------------------------------------------------------------
// System Status, Market Clock & Composite Snapshots
// ---------------------------------------------------------------------------
export interface MarketClockInfo {
  market_state: MarketState;
  market_sub_phase: string;
  session_regime: string;
  is_continuous_open: boolean;
  ist_now: string;
  utc_now: string;
  next_open_at_ist: string | null;
  countdown_label: string;
  countdown_sec: number;
  session_elapsed_minutes: number;
  holiday_name: string | null;
  special_session_label: string | null;
}

export interface ProviderHealth {
  provider: string;
  circuit_state: CircuitState;
  consecutive_failures: number;
  total_requests: number;
  total_errors: number;
  last_success_ms: number | null;
  last_error_ms: number | null;
  last_error_message: string | null;
  avg_latency_ms: number;
  cooldown_remaining_sec: number;
  cache_hit_rate_pct: number | null;
}

export interface SystemStatus {
  mode: FeedMode;
  active_source: DataSource;
  replay_playing: boolean;
  replay_speed: number;
  replay_scenario: ReplayScenario;
  replay_progress_pct: number | null;
  market_clock: MarketClockInfo;
  providers: ProviderHealth[];
  ws_clients: number;
  uptime_sec: number;
  db_ok: boolean;
  universe_count: number;
  meta: ProvenanceMeta;
}

export interface MarketSnapshot {
  indices: IndexQuote[];
  gift_nifty: GiftNiftyInfo | null;
  fii_dii: FiiDiiEntry[];
  breadth: MarketBreadth | null;
  sectors: SectorPerformance[];
  top_gainers: MoverItem[];
  top_losers: MoverItem[];
  volume_shockers: MoverItem[];
  most_active: MoverItem[];
  quotes: Quote[];
  spreads: SpreadRow[];
  signals: SignalRecord[];
  active_alerts: TriggeredAlert[];
  status: SystemStatus;
  meta: ProvenanceMeta;
}

export interface CandleResponse {
  symbol: string;
  exchange: Exchange;
  tf: string;
  bars: CandleBar[];
  overlays: OverlaySeries;
  indicators: IndicatorSeries;
  insight: InsightSummary;
  signals: SignalRecord[];
  alias_notice: string | null;
  meta: ProvenanceMeta;
}

// ---------------------------------------------------------------------------
// Workspace: Watchlists & Alerts
// ---------------------------------------------------------------------------
export interface WatchlistItem {
  id: number | null;
  watchlist_id: number;
  symbol: string;
  exchange: Exchange;
  sort_order: number;
  added_at_ms: number | null;
}

export interface Watchlist {
  id: number;
  name: string;
  is_default: boolean;
  created_at_ms: number;
  items: WatchlistItem[];
}

export interface AlertRule {
  id: number | null;
  symbol: string;
  exchange: Exchange;
  metric: AlertMetric;
  operator: AlertOperator;
  threshold: number;
  cooldown_sec: number;
  enabled: boolean;
  notes: string | null;
  last_triggered_at_ms: number | null;
  created_at_ms: number | null;
}

export interface TriggeredAlert {
  id: number;
  rule_id: number | null;
  symbol: string;
  exchange: Exchange;
  metric: AlertMetric | null;
  message: string;
  value: number;
  severity: AlertSeverity;
  source: DataSource;
  acknowledged: boolean;
  triggered_at_ist: string;
  triggered_at_ms: number;
}

// ---------------------------------------------------------------------------
// Risk Calculator & Indian Statutory Charges
// ---------------------------------------------------------------------------
export interface ChargeCalcRequest {
  side?: Direction;
  exchange?: Exchange;
  entry: number;
  exit?: number | null;
  stop_loss?: number | null;
  target?: number | null;
  qty?: number | null;
  capital?: number | null;
  risk_pct?: number;
  leverage?: number;
  brokerage_mode?: BrokerageMode;
  broker_flat_cap?: number;
  broker_pct?: number;
  trade_date?: string | null;
}

export interface ChargeCalcResponse {
  side: Direction;
  exchange: Exchange;
  trade_date: string;
  entry: number;
  exit: number;
  qty: number;
  recommended_qty: number | null;
  qty_by_risk: number | null;
  qty_by_margin: number | null;
  risk_amount: number | null;
  risk_per_share: number | null;
  expected_reward: number | null;
  buy_value: number;
  sell_value: number;
  turnover: number;
  brokerage: number;
  stt: number;
  stamp_duty: number;
  exchange_txn: number;
  exchange_txn_rate: number;
  sebi_charges: number;
  gst: number;
  dp_charges: number;
  total_charges: number;
  gross_pnl: number;
  net_pnl: number;
  breakeven_move: number;
  breakeven_price: number;
  round_trip_cost_pct: number;
  r_multiple: number | null;
}

// ---------------------------------------------------------------------------
// Paper Trading & Journal
// ---------------------------------------------------------------------------
export interface PaperOrderRequest {
  symbol: string;
  exchange?: Exchange;
  side: PaperSide;
  qty: number;
  stop_loss?: number | null;
  target?: number | null;
  linked_signal_id?: string | null;
  notes?: string | null;
}

export interface PaperPosition {
  id: number;
  symbol: string;
  exchange: Exchange;
  side: Direction;
  qty: number;
  entry_price: number;
  current_ltp: number | null;
  stop_loss: number | null;
  target: number | null;
  entry_charges: number;
  exit_price: number | null;
  exit_charges: number;
  unrealized_pnl: number;
  realized_pnl: number;
  net_pnl: number;
  exit_reason: ExitReason | null;
  status: "OPEN" | "CLOSED";
  linked_signal_id: string | null;
  notes: string | null;
  opened_at_ist: string;
  opened_at_ms: number;
  closed_at_ist: string | null;
  closed_at_ms: number | null;
  source: DataSource;
}

export interface PaperSummary {
  open_positions: PaperPosition[];
  closed_positions: PaperPosition[];
  total_trades: number;
  winning_trades: number;
  losing_trades: number;
  unrealized_mtm_pnl: number;
  realized_pnl: number;
  total_est_charges: number;
  net_pnl: number;
  win_rate_pct: number | null;
  avg_win: number | null;
  avg_loss: number | null;
  profit_factor: number | null;
  expectancy_per_trade: number | null;
  max_intraday_drawdown: number;
  return_vol_ratio: number | null;
  return_vol_ratio_label: string;
  meta: ProvenanceMeta;
}

// ---------------------------------------------------------------------------
// System Controls & Settings
// ---------------------------------------------------------------------------
export interface ReplayControlRequest {
  action: ReplayAction;
  speed?: ReplaySpeed | null;
  scenario?: ReplayScenario | null;
}

export interface ModeRequest {
  mode: FeedMode;
}

export interface UniverseAddRequest {
  symbol: string;
  bse_code?: string | null;
  company_name?: string | null;
  sector?: string;
  is_fno?: boolean;
}

export interface AppSettings {
  mode: FeedMode;
  replay_scenario: ReplayScenario;
  replay_speed: ReplaySpeed;
  brokerage_mode: BrokerageMode;
  broker_flat_cap: number;
  broker_pct: number;
  default_capital: number;
  default_risk_pct: number;
  default_leverage: number;
  bse_date_override: string | null;
  signal_min_confidence: number;
  desktop_notifications: boolean;
}

// ---------------------------------------------------------------------------
// WebSocket Protocol
// ---------------------------------------------------------------------------
export interface WSEnvelope<TPayload = Record<string, unknown>> {
  type: WSEventType;
  ts: number;
  source: DataSource;
  seq: number;
  is_live: boolean;
  payload: TPayload;
}

export interface WSClientSubscribeMessage {
  action: "subscribe";
  symbol: string;
  exchange: Exchange;
  timeframe: string;
}

export interface WSClientPingMessage {
  action: "ping";
}

export type WSClientMessage = WSClientSubscribeMessage | WSClientPingMessage;
