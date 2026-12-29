"""Deterministic anchored Ornstein-Uhlenbeck + jump-diffusion replay & scenario simulator.

Generates synchronized NSE/BSE quotes, multi-day OHLCV history (with U-shaped NSE volume
curve 09:15–15:30 IST), realistic previous-day OHLC for CPR/Pivots, 5-level order books,
GIFT Nifty, FII/DII flows, and breadth.

HONESTY MANDATE: All outputs are strictly badged `HISTORICAL_REPLAY` or `SIMULATION`
with `is_live=False`.
"""

from __future__ import annotations

import math
import random
from datetime import datetime, timedelta, timezone
from typing import Any, Optional
from zoneinfo import ZoneInfo

from backend.config import (
    INDEX_BY_NAME,
    IST_TZ_NAME,
    REPLAY_SEED,
    TRACKED_INDICES,
    UNIVERSE_BY_SYMBOL,
    UNIVERSE_STOCKS,
    get_equity_tick_size,
    resolve_symbol_alias,
)
from backend.ingestion.base import (
    build_synthetic_order_book,
    compute_market_breadth,
    round_price,
    round_to_tick,
    utc_ms_now,
)
from backend.ingestion.market_clock import get_market_clock, previous_trading_day
from backend.schemas import (
    CandleBar,
    DataSource,
    Exchange,
    FiiDiiEntry,
    GiftNiftyInfo,
    IndexQuote,
    MarketBreadth,
    MarketState,
    MoverItem,
    Quote,
    QuoteDetail,
    ReplayScenario,
    build_provenance_meta,
)

IST = ZoneInfo(IST_TZ_NAME)

# Offline baseline prices anchored near late-Dec 2026 levels (Survey Explorer 1 §1.5 D)
BASELINE_STOCK_PRICES: dict[str, float] = {
    "HDFCBANK": 1742.50,
    "ICICIBANK": 1318.20,
    "KOTAKBANK": 1796.40,
    "AXISBANK": 1154.60,
    "SBIN": 842.30,
    "BAJFINANCE": 7124.50,
    "BAJAJFINSV": 1685.40,
    "SHRIRAMFIN": 3120.80,
    "JIOFIN": 314.60,
    "RELIANCE": 1218.40,
    "ONGC": 248.75,
    "NTPC": 362.40,
    "POWERGRID": 318.90,
    "COALINDIA": 405.20,
    "TCS": 2487.10,
    "INFY": 1882.60,
    "HCLTECH": 1844.30,
    "WIPRO": 298.45,
    "TECHM": 1692.10,
    "BHARTIARTL": 1618.70,
    "ITC": 472.30,
    "HINDUNILVR": 2386.50,
    "NESTLEIND": 2248.00,
    "LT": 3624.80,
    "BEL": 296.40,
    "TMPV": 748.60,
    "TMCV": 312.80,
    "MARUTI": 11245.00,
    "M&M": 3042.50,
    "BAJAJ-AUTO": 9185.00,
    "SUNPHARMA": 1824.90,
    "CIPLA": 1512.40,
    "DRREDDY": 1268.30,
    "TATASTEEL": 146.85,
    "HINDALCO": 642.10,
    "JSWSTEEL": 948.20,
    "ADANIENT": 2486.00,
    "ADANIPORTS": 1244.70,
    "ULTRACEMCO": 11420.00,
    "ASIANPAINT": 2394.60,
    "TITAN": 3412.80,
    "ETERNAL": 268.40,
    "INDIGO": 4520.00,
}

BASELINE_INDEX_PRICES: dict[str, float] = {
    "NIFTY 50": 25281.00,
    "NIFTY BANK": 62995.75,
    "BSE SENSEX": 82176.28,
    "INDIA VIX": 13.85,
    "NIFTY IT": 42180.50,
    "NIFTY FIN SERVICE": 26410.20,
    "NIFTY MIDCAP 100": 57420.60,
    "BSE BANKEX": 69850.40,
    "BSE 500": 37140.25,
}

# Scenario parameter profiles (per 1-minute bar)
_SCENARIO_PARAMS: dict[ReplayScenario, dict[str, float]] = {
    ReplayScenario.TREND_UP: {
        "drift_per_min": 0.00011,
        "vol_per_min": 0.0011,
        "kappa": 0.015,
        "jump_prob": 0.018,
        "jump_scale": 0.0032,
        "reversal_at": -1.0,
    },
    ReplayScenario.TREND_DOWN: {
        "drift_per_min": -0.00011,
        "vol_per_min": 0.0012,
        "kappa": 0.015,
        "jump_prob": 0.020,
        "jump_scale": 0.0035,
        "reversal_at": -1.0,
    },
    ReplayScenario.VOLATILE_REVERSAL: {
        "drift_per_min": -0.00020,
        "vol_per_min": 0.0018,
        "kappa": 0.025,
        "jump_prob": 0.035,
        "jump_scale": 0.0052,
        "reversal_at": 0.48,  # sharp reversal halfway through session
    },
    ReplayScenario.RANGEBOUND_CHOP: {
        "drift_per_min": 0.0,
        "vol_per_min": 0.00085,
        "kappa": 0.14,  # strong mean reversion
        "jump_prob": 0.010,
        "jump_scale": 0.0022,
        "reversal_at": -1.0,
    },
}


def u_shaped_volume_multiplier(minute_idx: int, total_minutes: int = 375) -> float:
    """Typical NSE intraday U-shaped volume participation curve (09:15–15:30 IST).

    High at open (09:15–09:45), lull at midday (12:00–13:30), surge into close (14:45–15:30).
    """
    if total_minutes <= 1:
        return 1.0
    x = max(0.0, min(1.0, minute_idx / float(total_minutes - 1)))
    # Smooth quadratic + edge spikes
    u_base = 0.55 + 2.1 * ((x - 0.52) ** 2)
    open_boost = 1.45 * math.exp(-x * 16.0)
    close_boost = 1.15 * math.exp(-(1.0 - x) * 14.0)
    return max(0.45, u_base + open_boost + close_boost)


def _aggregate_bars(bars_1m: list[CandleBar], tf_minutes: int) -> list[CandleBar]:
    """Aggregate chronological 1m CandleBars into tf-minute buckets aligned on UTC boundaries."""
    if not bars_1m or tf_minutes <= 1:
        return list(bars_1m)
    bucket_sec = tf_minutes * 60
    buckets: dict[int, CandleBar] = {}
    order: list[int] = []
    for b in bars_1m:
        key = (b.time // bucket_sec) * bucket_sec
        existing = buckets.get(key)
        if existing is None:
            buckets[key] = CandleBar(
                time=key,
                open=b.open,
                high=b.high,
                low=b.low,
                close=b.close,
                volume=b.volume,
            )
            order.append(key)
        else:
            existing.high = max(existing.high, b.high)
            existing.low = min(existing.low, b.low)
            existing.close = b.close
            existing.volume = round_price(existing.volume + b.volume, 2)
    return [buckets[k] for k in order]


class _InstrumentState:
    __slots__ = (
        "symbol",
        "is_index",
        "sector",
        "company_name",
        "is_fno",
        "bse_code",
        "anchor_price",
        "prev_close",
        "prev_day_ohlc",
        "bars_1m",
        "cum_pv",
        "cum_vol",
        "today_open",
        "today_high",
        "today_low",
        "today_vol",
        "today_turnover",
        "ltp",
        "bse_ltp",
        "bse_offset_bps",
        "beta",
        "vol_mult",
        "base_bar_vol",
    )

    def __init__(
        self,
        symbol: str,
        *,
        is_index: bool,
        sector: str,
        company_name: str,
        is_fno: bool,
        bse_code: Optional[str],
        anchor_price: float,
        beta: float,
        vol_mult: float,
        base_bar_vol: float,
    ) -> None:
        self.symbol = symbol
        self.is_index = is_index
        self.sector = sector
        self.company_name = company_name
        self.is_fno = is_fno
        self.bse_code = bse_code
        self.anchor_price = anchor_price
        self.prev_close = anchor_price
        self.prev_day_ohlc: dict[str, float] = {}
        self.bars_1m: list[CandleBar] = []
        self.cum_pv = 0.0
        self.cum_vol = 0.0
        self.today_open = anchor_price
        self.today_high = anchor_price
        self.today_low = anchor_price
        self.today_vol = 0
        self.today_turnover = 0.0
        self.ltp = anchor_price
        self.bse_ltp = anchor_price
        self.bse_offset_bps = 0.0
        self.beta = beta
        self.vol_mult = vol_mult
        self.base_bar_vol = base_bar_vol


class ReplayEngine:
    """Deterministic seeded OU + jump-diffusion replay/simulation engine."""

    SESSION_MINUTES = 375  # 09:15 to 15:30 IST
    INITIAL_ELAPSED_MINUTES = 165  # start around 12:00 IST (rich history, 210m left)
    TICKS_PER_MINUTE = 4  # 1 tick = 15 simulated seconds

    def __init__(
        self,
        *,
        seed: int = REPLAY_SEED,
        scenario: ReplayScenario = ReplayScenario.TREND_UP,
        source: DataSource = DataSource.HISTORICAL_REPLAY,
        speed: int = 1,
        universe: Optional[list[dict[str, Any]]] = None,
    ) -> None:
        self.seed = int(seed)
        self.scenario = scenario
        self.source = source if source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION) else DataSource.HISTORICAL_REPLAY
        self.speed = speed if speed in (1, 2, 5, 10) else 1
        self.playing = False

        self._anchored_prices: dict[str, float] = {}
        self._universe_list: list[dict[str, Any]] = list(universe) if universe is not None else list(UNIVERSE_STOCKS)
        self._rng = random.Random(self.seed)
        self._instruments: dict[str, _InstrumentState] = {}
        self._indices: dict[str, _InstrumentState] = {}
        self._current_minute_idx = 0
        self._tick_in_minute = 0
        self._session_open_utc_sec = 0
        self._prev_session_open_utc_sec = 0
        self._sim_ts_ms = utc_ms_now()
        self._fii_dii: list[FiiDiiEntry] = []

        self.reset()

    def _compute_session_dates(self) -> tuple[datetime, datetime]:
        now_ist = datetime.now(IST)
        # Anchor session date to most recent trading day so timestamps look authentic
        d = now_ist.date()
        if d.weekday() >= 5:
            d = previous_trading_day(d)
        prev_d = previous_trading_day(d)
        cur_open = datetime(d.year, d.month, d.day, 9, 15, 0, tzinfo=IST)
        prev_open = datetime(prev_d.year, prev_d.month, prev_d.day, 9, 15, 0, tzinfo=IST)
        return prev_open, cur_open

    def _build_instrument(
        self,
        symbol: str,
        *,
        is_index: bool,
        sector: str,
        company_name: str,
        is_fno: bool,
        bse_code: Optional[str],
        default_price: float,
    ) -> _InstrumentState:
        price = self._anchored_prices.get(symbol, default_price)
        if price <= 0:
            price = default_price
        # Deterministic per-symbol characteristics
        sym_rng = random.Random(f"{self.seed}:{symbol}")
        beta = 0.65 + 0.75 * sym_rng.random()
        vol_mult = (0.55 + 0.45 * sym_rng.random()) if is_index else (0.8 + 0.75 * sym_rng.random())
        base_bar_vol = 0.0 if is_index else float(sym_rng.randint(18_000, 145_000))
        return _InstrumentState(
            symbol=symbol,
            is_index=is_index,
            sector=sector,
            company_name=company_name,
            is_fno=is_fno,
            bse_code=bse_code,
            anchor_price=round_price(price, 2),
            beta=beta,
            vol_mult=vol_mult,
            base_bar_vol=base_bar_vol,
        )

    def _simulate_minute_bar(
        self,
        inst: _InstrumentState,
        bar_ts_sec: int,
        minute_idx: int,
        prev_price: float,
        mean_price: float,
        params: dict[str, float],
        market_shock: float,
        is_today: bool,
    ) -> CandleBar:
        """Generate a single OHLCV 1-minute bar via OU + jump-diffusion + U-curve volume."""
        drift = params["drift_per_min"] * inst.beta
        if params["reversal_at"] >= 0 and (minute_idx / float(self.SESSION_MINUTES)) >= params["reversal_at"]:
            drift = -drift * 1.45

        vol = params["vol_per_min"] * inst.vol_mult
        kappa = params["kappa"]
        ou_pull = kappa * math.log(max(mean_price, 0.01) / max(prev_price, 0.01))
        idio = self._rng.gauss(0.0, vol)
        jump = 0.0
        if self._rng.random() < params["jump_prob"]:
            direction = 1.0 if (drift >= 0 and self._rng.random() < 0.6) or (drift < 0 and self._rng.random() < 0.4) else -1.0
            jump = direction * abs(self._rng.gauss(0.0, params["jump_scale"] * inst.vol_mult))

        # India VIX moves inversely to equity drift
        if inst.symbol == "INDIA VIX":
            ret = -0.35 * market_shock - 0.5 * drift + idio * 1.2 + ou_pull
        else:
            ret = drift + ou_pull + 0.55 * inst.beta * market_shock + idio + jump

        ret = max(-0.025, min(0.025, ret))
        open_px = prev_price
        raw_close = max(0.5, prev_price * math.exp(ret))
        wick_scale = max(abs(ret) * 0.65, vol * (0.45 + 0.7 * self._rng.random()))
        raw_high = max(open_px, raw_close) * (1.0 + abs(self._rng.gauss(0.0, wick_scale * 0.55)))
        raw_low = min(open_px, raw_close) * (1.0 - abs(self._rng.gauss(0.0, wick_scale * 0.55)))

        tick = 0.05 if inst.is_index else get_equity_tick_size(raw_close)
        o_r = round_to_tick(open_px, tick)
        c_r = round_to_tick(raw_close, tick)
        h_r = round_to_tick(max(o_r, c_r, raw_high), tick)
        l_r = round_to_tick(min(o_r, c_r, max(tick, raw_low)), tick)

        if inst.is_index:
            volume = 0.0
        else:
            u_mult = u_shaped_volume_multiplier(minute_idx, self.SESSION_MINUTES)
            shock_boost = 1.0 + min(3.0, abs(ret) / max(vol, 1e-5) * 0.35)
            noise = 0.55 + 0.9 * self._rng.random()
            volume = float(max(100, int(round(inst.base_bar_vol * u_mult * shock_boost * noise))))

        bar = CandleBar(time=bar_ts_sec, open=o_r, high=h_r, low=l_r, close=c_r, volume=volume)

        if is_today:
            inst.ltp = c_r
            inst.today_high = max(inst.today_high, h_r)
            inst.today_low = min(inst.today_low, l_r)
            inst.today_vol += int(round(volume))
            tp = (h_r + l_r + c_r) / 3.0
            inst.cum_pv += tp * volume
            inst.cum_vol += volume
            inst.today_turnover += tp * volume
            self._update_bse_quote(inst)
        return bar

    def _update_bse_quote(self, inst: _InstrumentState) -> None:
        if inst.is_index:
            inst.bse_ltp = inst.ltp
            return
        # Slight BSE offset (±0.01%–0.12%) with occasional wider arbitrage spike
        if self._rng.random() < 0.08:
            offset_bps = self._rng.choice([-1.0, 1.0]) * self._rng.uniform(8.0, 14.0)
        else:
            offset_bps = self._rng.uniform(-5.5, 5.5)
        inst.bse_offset_bps = offset_bps
        raw_bse = inst.ltp * (1.0 + offset_bps / 10_000.0)
        inst.bse_ltp = round_to_tick(max(0.5, raw_bse), get_equity_tick_size(inst.ltp))

    def _generate_fii_dii(self) -> list[FiiDiiEntry]:
        prev_d = previous_trading_day(datetime.now(IST).date())
        d_str = prev_d.strftime("%d-%b-%Y")
        bias = 1.0 if self.scenario == ReplayScenario.TREND_UP else (-1.0 if self.scenario == ReplayScenario.TREND_DOWN else 0.0)
        fii_buy = round_price(9500 + self._rng.uniform(0, 3200) + bias * 800, 2)
        fii_sell = round_price(9800 + self._rng.uniform(0, 3200) - bias * 700, 2)
        dii_buy = round_price(10200 + self._rng.uniform(0, 2800) + bias * 350, 2)
        dii_sell = round_price(9600 + self._rng.uniform(0, 2500) - bias * 250, 2)
        return [
            FiiDiiEntry(
                category="DII",
                date=d_str,
                buy_value_cr=dii_buy,
                sell_value_cr=dii_sell,
                net_value_cr=round_price(dii_buy - dii_sell, 2),
            ),
            FiiDiiEntry(
                category="FII/FPI",
                date=d_str,
                buy_value_cr=fii_buy,
                sell_value_cr=fii_sell,
                net_value_cr=round_price(fii_buy - fii_sell, 2),
            ),
        ]

    def reset(self, *, scenario: Optional[ReplayScenario] = None, seed: Optional[int] = None) -> None:
        """Reset engine deterministically and generate synchronized prior + current session bars."""
        if scenario is not None:
            self.scenario = scenario
        if seed is not None:
            self.seed = int(seed)

        self._rng = random.Random(self.seed + hash(self.scenario.value) % 1000)
        # Keep hash-independent determinism across Python processes!
        scen_offset = {
            ReplayScenario.TREND_UP: 11,
            ReplayScenario.TREND_DOWN: 23,
            ReplayScenario.VOLATILE_REVERSAL: 37,
            ReplayScenario.RANGEBOUND_CHOP: 53,
        }.get(self.scenario, 7)
        self._rng = random.Random(self.seed * 100 + scen_offset)

        prev_open_ist, cur_open_ist = self._compute_session_dates()
        self._prev_session_open_utc_sec = int(prev_open_ist.astimezone(timezone.utc).timestamp())
        self._session_open_utc_sec = int(cur_open_ist.astimezone(timezone.utc).timestamp())

        self._instruments = {}
        self._indices = {}

        for cfg in TRACKED_INDICES:
            name = cfg["name"]
            self._indices[name] = self._build_instrument(
                name,
                is_index=True,
                sector="Index",
                company_name=name,
                is_fno=name in ("NIFTY 50", "NIFTY BANK", "NIFTY FIN SERVICE", "BSE SENSEX"),
                bse_code=cfg.get("bse_code"),
                default_price=BASELINE_INDEX_PRICES.get(name, 25000.0),
            )

        for stk in self._universe_list:
            sym = stk["symbol"]
            self._instruments[sym] = self._build_instrument(
                sym,
                is_index=False,
                sector=stk.get("sector", "Custom"),
                company_name=stk.get("company_name", sym),
                is_fno=bool(stk.get("is_fno", False)),
                bse_code=stk.get("bse_code"),
                default_price=BASELINE_STOCK_PRICES.get(sym, 500.0),
            )

        params = _SCENARIO_PARAMS[self.scenario]
        prev_params = {
            "drift_per_min": 0.00001,
            "vol_per_min": 0.0009,
            "kappa": 0.04,
            "jump_prob": 0.012,
            "jump_scale": 0.0025,
            "reversal_at": -1.0,
        }

        all_insts = list(self._indices.values()) + list(self._instruments.values())

        # 1. Generate full prior session (180 1m bars sampled every ~2m? No: full 375 1m bars -> rich prev day OHLC + EMA50/200!)
        prev_cursors: dict[str, float] = {i.symbol: i.anchor_price for i in all_insts}
        for m in range(self.SESSION_MINUTES):
            ts_sec = self._prev_session_open_utc_sec + m * 60
            mkt_shock = self._rng.gauss(0.0, 0.00045)
            for inst in all_insts:
                bar = self._simulate_minute_bar(
                    inst,
                    ts_sec,
                    m,
                    prev_cursors[inst.symbol],
                    inst.anchor_price,
                    prev_params,
                    mkt_shock,
                    is_today=False,
                )
                inst.bars_1m.append(bar)
                prev_cursors[inst.symbol] = bar.close

        for inst in all_insts:
            prev_bars = inst.bars_1m
            inst.prev_day_ohlc = {
                "open": prev_bars[0].open,
                "high": max(b.high for b in prev_bars),
                "low": min(b.low for b in prev_bars),
                "close": prev_bars[-1].close,
            }
            inst.prev_close = prev_bars[-1].close
            # Today's small opening gap
            gap = self._rng.gauss(0.0, 0.0018) * inst.vol_mult
            tick = 0.05 if inst.is_index else get_equity_tick_size(inst.prev_close)
            open_px = round_to_tick(max(0.5, inst.prev_close * (1.0 + gap)), tick)
            inst.today_open = open_px
            inst.today_high = open_px
            inst.today_low = open_px
            inst.ltp = open_px
            inst.today_vol = 0
            inst.today_turnover = 0.0
            inst.cum_pv = 0.0
            inst.cum_vol = 0.0
            self._update_bse_quote(inst)

        # 2. Generate initial intraday session bars up to INITIAL_ELAPSED_MINUTES
        cur_cursors: dict[str, float] = {i.symbol: i.today_open for i in all_insts}
        for m in range(self.INITIAL_ELAPSED_MINUTES):
            ts_sec = self._session_open_utc_sec + m * 60
            mkt_shock = self._rng.gauss(0.0, params["vol_per_min"] * 0.55)
            for inst in all_insts:
                bar = self._simulate_minute_bar(
                    inst,
                    ts_sec,
                    m,
                    cur_cursors[inst.symbol],
                    inst.prev_close,
                    params,
                    mkt_shock,
                    is_today=True,
                )
                inst.bars_1m.append(bar)
                cur_cursors[inst.symbol] = bar.close

        self._current_minute_idx = self.INITIAL_ELAPSED_MINUTES
        self._tick_in_minute = 0
        self._sim_ts_ms = (self._session_open_utc_sec + self._current_minute_idx * 60) * 1000
        self._fii_dii = self._generate_fii_dii()

    def anchor_prices(self, prices: dict[str, float]) -> int:
        """Anchor baseline prices to real NSE/Yahoo last-close prices and reset cleanly."""
        updated = 0
        for raw_key, val in prices.items():
            if val is None or not math.isfinite(val) or val <= 0:
                continue
            key = raw_key.strip().upper()
            # Accept both index names and stock symbols
            if key in INDEX_BY_NAME:
                if self._anchored_prices.get(key) != round_price(val, 2):
                    self._anchored_prices[key] = round_price(val, 2)
                    updated += 1
            else:
                canon, _ = resolve_symbol_alias(key)
                if self._anchored_prices.get(canon) != round_price(val, 2):
                    self._anchored_prices[canon] = round_price(val, 2)
                    updated += 1
        if updated > 0:
            self.reset()
        return updated

    def set_universe(self, universe: list[dict[str, Any]]) -> None:
        self._universe_list = list(universe)
        existing = set(self._instruments.keys())
        for stk in self._universe_list:
            sym = stk["symbol"]
            if sym not in existing:
                inst = self._build_instrument(
                    sym,
                    is_index=False,
                    sector=stk.get("sector", "Custom"),
                    company_name=stk.get("company_name", sym),
                    is_fno=bool(stk.get("is_fno", False)),
                    bse_code=stk.get("bse_code"),
                    default_price=BASELINE_STOCK_PRICES.get(sym, 500.0),
                )
                inst.prev_day_ohlc = {
                    "open": inst.anchor_price,
                    "high": round_price(inst.anchor_price * 1.01, 2),
                    "low": round_price(inst.anchor_price * 0.99, 2),
                    "close": inst.anchor_price,
                }
                self._instruments[sym] = inst

    def add_symbol(
        self,
        symbol: str,
        *,
        company_name: Optional[str] = None,
        sector: str = "Custom",
        is_fno: bool = False,
        bse_code: Optional[str] = None,
        anchor_price: float = 500.0,
    ) -> None:
        sym = symbol.strip().upper()
        if sym in self._instruments:
            return
        inst = self._build_instrument(
            sym,
            is_index=False,
            sector=sector,
            company_name=company_name or sym,
            is_fno=is_fno,
            bse_code=bse_code,
            default_price=anchor_price,
        )
        # Seed minimal history synchronized with session clock
        inst.prev_day_ohlc = {
            "open": inst.anchor_price,
            "high": round_price(inst.anchor_price * 1.012, 2),
            "low": round_price(inst.anchor_price * 0.988, 2),
            "close": inst.anchor_price,
        }
        params = _SCENARIO_PARAMS[self.scenario]
        prev = inst.anchor_price
        for m in range(self._current_minute_idx):
            ts_sec = self._session_open_utc_sec + m * 60
            bar = self._simulate_minute_bar(
                inst, ts_sec, m, prev, inst.anchor_price, params, 0.0, is_today=True
            )
            inst.bars_1m.append(bar)
            prev = bar.close
        self._instruments[sym] = inst

    def remove_symbol(self, symbol: str) -> None:
        self._instruments.pop(symbol.strip().upper(), None)

    def play(self) -> None:
        self.playing = True

    def pause(self) -> None:
        self.playing = False

    def set_speed(self, speed: int) -> None:
        if speed in (1, 2, 5, 10):
            self.speed = speed

    def set_scenario(self, scenario: ReplayScenario) -> None:
        self.scenario = scenario
        self.reset(scenario=scenario)

    def set_source(self, source: DataSource) -> None:
        if source in (DataSource.HISTORICAL_REPLAY, DataSource.SIMULATION):
            self.source = source

    @property
    def progress_pct(self) -> float:
        total_ticks = self.SESSION_MINUTES * self.TICKS_PER_MINUTE
        done = self._current_minute_idx * self.TICKS_PER_MINUTE + self._tick_in_minute
        return round(min(100.0, max(0.0, (done / float(total_ticks)) * 100.0)), 1)

    def step(self, ticks: int = 1) -> list[Quote]:
        """Advance replay by `ticks` micro-steps (4 ticks = 1 simulated 1m bar)."""
        if ticks <= 0:
            return self.get_quotes(Exchange.NSE)

        params = _SCENARIO_PARAMS[self.scenario]
        all_insts = list(self._indices.values()) + list(self._instruments.values())

        for _ in range(ticks):
            if self._current_minute_idx >= self.SESSION_MINUTES:
                # Loop cleanly for continuous replay/simulation
                self.reset()
                return self.get_quotes(Exchange.NSE)

            bar_ts_sec = self._session_open_utc_sec + self._current_minute_idx * 60
            sub_scale = 1.0 / math.sqrt(float(self.TICKS_PER_MINUTE))
            mkt_shock = self._rng.gauss(0.0, params["vol_per_min"] * 0.45 * sub_scale)

            for inst in all_insts:
                if self._tick_in_minute == 0 or not inst.bars_1m or inst.bars_1m[-1].time != bar_ts_sec:
                    # Open a new 1-minute bar
                    bar = self._simulate_minute_bar(
                        inst,
                        bar_ts_sec,
                        self._current_minute_idx,
                        inst.ltp,
                        inst.prev_close,
                        params,
                        mkt_shock,
                        is_today=True,
                    )
                    # Scale initial micro-bar volume to 1/TICKS_PER_MINUTE
                    if not inst.is_index:
                        sub_vol = float(max(25, int(round(bar.volume / self.TICKS_PER_MINUTE))))
                        delta_v = sub_vol - bar.volume
                        bar.volume = sub_vol
                        inst.today_vol = max(0, inst.today_vol + int(round(delta_v)))
                        tp = (bar.high + bar.low + bar.close) / 3.0
                        inst.cum_pv += tp * delta_v
                        inst.cum_vol = max(0.0, inst.cum_vol + delta_v)
                        inst.today_turnover = max(0.0, inst.today_turnover + tp * delta_v)
                    inst.bars_1m.append(bar)
                    # Cap total retained 1m history at ~900 bars
                    if len(inst.bars_1m) > 900:
                        inst.bars_1m = inst.bars_1m[-900:]
                else:
                    # Update forming 1-minute bar with a realistic micro-tick
                    cur = inst.bars_1m[-1]
                    drift = (params["drift_per_min"] * inst.beta) / self.TICKS_PER_MINUTE
                    if params["reversal_at"] >= 0 and (
                        self._current_minute_idx / float(self.SESSION_MINUTES)
                    ) >= params["reversal_at"]:
                        drift = -drift * 1.45
                    vol = params["vol_per_min"] * inst.vol_mult * sub_scale
                    ou_pull = (params["kappa"] / self.TICKS_PER_MINUTE) * math.log(
                        max(inst.prev_close, 0.01) / max(inst.ltp, 0.01)
                    )
                    ret = drift + ou_pull + 0.55 * inst.beta * mkt_shock + self._rng.gauss(0.0, vol)
                    if inst.symbol == "INDIA VIX":
                        ret = -0.3 * ret
                    ret = max(-0.01, min(0.01, ret))
                    tick = 0.05 if inst.is_index else get_equity_tick_size(inst.ltp)
                    new_px = round_to_tick(max(0.5, inst.ltp * math.exp(ret)), tick)
                    cur.close = new_px
                    cur.high = max(cur.high, new_px)
                    cur.low = min(cur.low, new_px)
                    inst.ltp = new_px
                    inst.today_high = max(inst.today_high, new_px)
                    inst.today_low = min(inst.today_low, new_px)
                    if not inst.is_index:
                        u_mult = u_shaped_volume_multiplier(self._current_minute_idx, self.SESSION_MINUTES)
                        add_vol = float(
                            max(25, int(round((inst.base_bar_vol / self.TICKS_PER_MINUTE) * u_mult * (0.6 + 0.8 * self._rng.random()))))
                        )
                        cur.volume = round_price(cur.volume + add_vol, 2)
                        inst.today_vol += int(round(add_vol))
                        inst.cum_pv += new_px * add_vol
                        inst.cum_vol += add_vol
                        inst.today_turnover += new_px * add_vol
                    self._update_bse_quote(inst)

            self._tick_in_minute += 1
            if self._tick_in_minute >= self.TICKS_PER_MINUTE:
                self._tick_in_minute = 0
                self._current_minute_idx += 1

            self._sim_ts_ms = (
                self._session_open_utc_sec
                + self._current_minute_idx * 60
                + self._tick_in_minute * (60 // self.TICKS_PER_MINUTE)
            ) * 1000

        return self.get_quotes(Exchange.NSE)

    def _to_quote(self, inst: _InstrumentState, exchange: Exchange) -> Quote:
        ltp = inst.bse_ltp if exchange == Exchange.BSE else inst.ltp
        change = round_price(ltp - inst.prev_close, 2)
        pct_change = round_price((change / inst.prev_close) * 100.0, 2) if inst.prev_close > 0 else 0.0
        vwap = round_price(inst.cum_pv / inst.cum_vol, 2) if inst.cum_vol > 0 else None
        vol = int(round(inst.today_vol * 0.14)) if exchange == Exchange.BSE else inst.today_vol
        turnover = round_price(inst.today_turnover * (0.14 if exchange == Exchange.BSE else 1.0), 2)
        return Quote(
            symbol=inst.symbol,
            exchange=exchange,
            ltp=ltp,
            change=change,
            pct_change=pct_change,
            open=inst.today_open,
            high=max(inst.today_high, ltp),
            low=min(inst.today_low, ltp),
            previous_close=inst.prev_close,
            volume=vol,
            turnover=turnover,
            vwap=vwap,
            tick_size=get_equity_tick_size(ltp),
            timestamp_ms=self._sim_ts_ms,
            source=self.source,
            delay_minutes=0,
            stale=False,
            is_fno=inst.is_fno,
            sector=inst.sector,
            company_name=inst.company_name,
        )

    def get_quotes(
        self, exchange: Exchange = Exchange.NSE, symbols: Optional[list[str]] = None
    ) -> list[Quote]:
        ex = Exchange.BSE if exchange == Exchange.BSE else Exchange.NSE
        if symbols:
            wanted = [resolve_symbol_alias(s)[0] for s in symbols]
            return [self._to_quote(self._instruments[s], ex) for s in wanted if s in self._instruments]
        return [self._to_quote(inst, ex) for inst in self._instruments.values()]

    def get_indices(self) -> list[IndexQuote]:
        out: list[IndexQuote] = []
        for cfg in TRACKED_INDICES:
            name = cfg["name"]
            inst = self._indices.get(name)
            if inst is None:
                continue
            chg = round_price(inst.ltp - inst.prev_close, 2)
            pct = round_price((chg / inst.prev_close) * 100.0, 2) if inst.prev_close > 0 else 0.0
            adv = dec = unc = None
            if name == "NIFTY 50":
                adv = sum(1 for s in self._instruments.values() if s.ltp > s.prev_close)
                dec = sum(1 for s in self._instruments.values() if s.ltp < s.prev_close)
                unc = len(self._instruments) - adv - dec
            out.append(
                IndexQuote(
                    name=name,
                    exchange=Exchange.BSE if cfg["exchange"] == "BSE" else Exchange.NSE,
                    last=inst.ltp,
                    change=chg,
                    pct_change=pct,
                    open=inst.today_open,
                    high=inst.today_high,
                    low=inst.today_low,
                    previous_close=inst.prev_close,
                    year_high=round_price(inst.anchor_price * 1.18, 2),
                    year_low=round_price(inst.anchor_price * 0.78, 2),
                    advances=adv,
                    declines=dec,
                    unchanged=unc,
                    timestamp_ms=self._sim_ts_ms,
                    source=self.source,
                    delay_minutes=0,
                    pinned=bool(cfg.get("pinned", False)),
                )
            )
        return out

    def get_breadth(self) -> MarketBreadth:
        adv = sum(1 for s in self._instruments.values() if s.ltp > s.prev_close)
        dec = sum(1 for s in self._instruments.values() if s.ltp < s.prev_close)
        unc = len(self._instruments) - adv - dec
        return compute_market_breadth(adv, dec, unc, scope=f"Tracked ({len(self._instruments)})")

    def get_gift_nifty(self) -> GiftNiftyInfo:
        nifty = self._indices.get("NIFTY 50")
        base = nifty.ltp if nifty else 25281.0
        prev = nifty.prev_close if nifty else base
        gift_px = round_price(base + 28.5, 2)
        chg = round_price(gift_px - prev, 2)
        pct = round_price((chg / prev) * 100.0, 2) if prev > 0 else 0.0
        return GiftNiftyInfo(
            last_price=gift_px,
            day_change=chg,
            pct_change=pct,
            expiry_date="29-Dec-2026",
            contracts_traded=48250,
            timestamp_ist=datetime.fromtimestamp(self._sim_ts_ms / 1000.0, tz=timezone.utc).astimezone(IST).isoformat(),
            source=self.source,
        )

    def get_fii_dii(self) -> list[FiiDiiEntry]:
        return list(self._fii_dii)

    def get_movers(self) -> dict[str, list[MoverItem]]:
        quotes = self.get_quotes(Exchange.NSE)
        by_pct_desc = sorted(quotes, key=lambda q: q.pct_change, reverse=True)
        by_pct_asc = sorted(quotes, key=lambda q: q.pct_change)
        by_vol = sorted(quotes, key=lambda q: q.volume, reverse=True)

        def _to_mover(q: Quote, rvol: Optional[float] = None) -> MoverItem:
            return MoverItem(
                symbol=q.symbol,
                company_name=q.company_name,
                ltp=q.ltp,
                pct_change=q.pct_change,
                volume=q.volume,
                turnover_cr=round_price((q.turnover or 0.0) / 10_000_000.0, 2) if q.turnover else None,
                rvol=rvol,
                prev_close=q.previous_close,
            )

        # Synthetic RVOL proxy vs average expected volume at current minute
        elapsed = max(1, self._current_minute_idx)
        shockers: list[MoverItem] = []
        for q in quotes:
            inst = self._instruments.get(q.symbol)
            if not inst or inst.base_bar_vol <= 0:
                continue
            expected = inst.base_bar_vol * elapsed * 1.1
            rvol = round_price(q.volume / max(expected, 1.0), 2)
            shockers.append(_to_mover(q, rvol=rvol))
        shockers.sort(key=lambda m: m.rvol or 0.0, reverse=True)

        return {
            "gainers": [_to_mover(q) for q in by_pct_desc[:10]],
            "losers": [_to_mover(q) for q in by_pct_asc[:10]],
            "volume_shockers": shockers[:10],
            "most_active": [_to_mover(q) for q in by_vol[:10]],
        }

    def get_candles(
        self, symbol: str, exchange: Exchange = Exchange.NSE, tf: str = "5m", limit: int = 300
    ) -> list[CandleBar]:
        upper = symbol.strip().upper()
        inst = self._indices.get(upper)
        if inst is None:
            canon, _ = resolve_symbol_alias(upper)
            inst = self._instruments.get(canon)
        if inst is None:
            return []

        tf_clean = tf.strip().lower()
        if tf_clean in ("1m", "1min"):
            bars = list(inst.bars_1m)
        elif tf_clean in ("5m", "5min"):
            bars = _aggregate_bars(inst.bars_1m, 5)
        elif tf_clean in ("15m", "15min"):
            bars = _aggregate_bars(inst.bars_1m, 15)
        elif tf_clean in ("1d", "d", "day"):
            bars = _aggregate_bars(inst.bars_1m, 375)
        else:
            bars = _aggregate_bars(inst.bars_1m, 5)

        if exchange == Exchange.BSE and not inst.is_index and inst.bse_offset_bps != 0.0:
            factor = 1.0 + inst.bse_offset_bps / 10_000.0
            tick = get_equity_tick_size(inst.bse_ltp)
            bars = [
                CandleBar(
                    time=b.time,
                    open=round_to_tick(b.open * factor, tick),
                    high=round_to_tick(b.high * factor, tick),
                    low=round_to_tick(b.low * factor, tick),
                    close=round_to_tick(b.close * factor, tick),
                    volume=round_price(b.volume * 0.14, 2),
                )
                for b in bars
            ]

        return bars[-limit:] if limit > 0 else bars

    def get_prev_day_ohlc(self, symbol: str) -> Optional[dict[str, float]]:
        upper = symbol.strip().upper()
        inst = self._indices.get(upper)
        if inst is None:
            canon, _ = resolve_symbol_alias(upper)
            inst = self._instruments.get(canon)
        if inst is None or not inst.prev_day_ohlc:
            return None
        return dict(inst.prev_day_ohlc)

    def get_quote_detail(
        self, symbol: str, exchange: Exchange = Exchange.NSE
    ) -> Optional[QuoteDetail]:
        canon, alias_notice = resolve_symbol_alias(symbol)
        inst = self._instruments.get(canon)
        if inst is None:
            return None
        quote = self._to_quote(inst, exchange)
        ob_rng = random.Random(f"{self.seed}:{canon}:{self._current_minute_idx}:{self._tick_in_minute}")
        order_book = build_synthetic_order_book(quote.ltp, quote.tick_size, ob_rng, base_qty=320)
        clock = get_market_clock()
        meta = build_provenance_meta(
            source=self.source,
            market_state=clock.market_state,
            exchange=exchange,
            delay_minutes=0,
            market_sub_phase=clock.market_sub_phase,
            as_of=datetime.fromtimestamp(self._sim_ts_ms / 1000.0, tz=timezone.utc),
            latency_ms=1,
            stale=False,
            fallback_reason=f"Synthetic {self.source.value} ({self.scenario.value})",
        )
        return QuoteDetail(
            quote=quote,
            order_book=order_book,
            delivery_pct=round_price(42.5 + (ob_rng.random() * 24.0), 2),
            impact_cost=round_price(0.02 + ob_rng.random() * 0.04, 4),
            daily_volatility=round_price(1.1 + ob_rng.random() * 1.4, 2),
            annual_volatility=round_price(21.0 + ob_rng.random() * 16.0, 2),
            market_cap_cr=round_price(quote.ltp * 125.0, 2),
            free_float_mcap_cr=round_price(quote.ltp * 68.0, 2),
            applicable_margin_pct=20.0,
            year_high=round_price(inst.anchor_price * 1.22, 2),
            year_low=round_price(inst.anchor_price * 0.74, 2),
            price_band="No Band" if inst.is_fno else "20%",
            sector_pe=24.5,
            symbol_pe=round_price(18.0 + ob_rng.random() * 28.0, 2),
            basic_industry=inst.sector,
            isin=(UNIVERSE_BY_SYMBOL.get(canon) or {}).get("isin"),
            is_suspended=False,
            alias_notice=alias_notice,
            last_update_time=datetime.fromtimestamp(self._sim_ts_ms / 1000.0, tz=timezone.utc).astimezone(IST).strftime("%d-%b-%Y %H:%M:%S"),
            meta=meta,
        )
