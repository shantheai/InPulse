import type {
  CandleBar,
  Direction,
  Exchange,
  IndicatorSeries,
  OverlaySeries,
} from "../types/contracts";
import { calculateChargesLocal } from "./localEngine/charges";
import { computeAtr, computeRsi, computeSupertrend, ema } from "./localEngine/indicators";

export interface TimeframeAlignmentRow {
  label: string;
  barCount: number;
  trend: "BULLISH" | "BEARISH" | "NEUTRAL";
  emaState: string;
  rsi: number | null;
  supertrend: "UP" | "DOWN" | "—";
  lastClose: number;
}

export interface DetectedPattern {
  name: string;
  bias: "BULLISH" | "BEARISH" | "NEUTRAL";
  detail: string;
}

export interface ChecklistItem {
  label: string;
  passedLong: boolean;
  passedShort: boolean;
  reading: string;
}

export interface PlaybookTier {
  name: string;
  slMult: number;
  slPrice: number;
  t1Price: number;
  t2Price: number;
  riskPct: number;
  grossRrT1: number;
  netRrT1: number;
}

export interface LevelLadderRow {
  label: string;
  price: number;
  distPct: number;
  kind: "RESISTANCE" | "SUPPORT" | "PIVOT" | "CURRENT" | "BENCHMARK";
}

export interface FibLevel {
  ratio: string;
  price: number;
  isGolden: boolean;
}

export interface StockPredictionReport {
  ltp: number;
  direction: Direction;
  verdict: "STRONG BUY" | "BUY PULLBACK" | "STAND ASIDE" | "SELL RALLY" | "STRONG SELL";
  longScorePct: number;
  shortScorePct: number;
  dayPositionPct: number;
  dayLow: number;
  dayHigh: number;
  atr: number;
  atrPct: number;
  volatilityRegime: "LOW" | "NORMAL" | "HIGH" | "EXTREME";
  expectedLow: number;
  expectedHigh: number;
  chandelierLongStop: number;
  chandelierShortStop: number;
  roundTripCostPct: number;
  mtfRows: TimeframeAlignmentRow[];
  mtfBullCount: number;
  mtfBearCount: number;
  patterns: DetectedPattern[];
  checklist: ChecklistItem[];
  playbooks: PlaybookTier[];
  levels: LevelLadderRow[];
  fibLevels: FibLevel[];
  fibTrend: "UP" | "DOWN";
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function lastNum(arr: Array<number | null>): number | null {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

function resampleBars(bars: CandleBar[], groupSec: number): CandleBar[] {
  const buckets = new Map<number, CandleBar>();
  for (const b of bars) {
    const bucket = Math.floor(b.time / groupSec) * groupSec;
    const existing = buckets.get(bucket);
    if (!existing) {
      buckets.set(bucket, {
        time: bucket,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      existing.high = Math.max(existing.high, b.high);
      existing.low = Math.min(existing.low, b.low);
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(buckets.values()).sort((a, b) => a.time - b.time);
}

function analyzeTf(label: string, bars: CandleBar[]): TimeframeAlignmentRow | null {
  if (bars.length < 12) return null;
  const closes = bars.map((b) => b.close);
  const e9 = lastNum(ema(closes, 9));
  const e21 = lastNum(ema(closes, 21));
  const rsi = lastNum(computeRsi(closes, Math.min(14, Math.max(5, Math.floor(bars.length / 2)))));
  const st = computeSupertrend(bars, Math.min(10, Math.max(5, Math.floor(bars.length / 3))), 3.0);
  const stDir = lastNum(st.dir);
  const lastClose = bars[bars.length - 1]!.close;

  let score = 0;
  let emaState = "Flat";
  if (e9 !== null && e21 !== null) {
    if (e9 > e21) {
      score += 1;
      emaState = "EMA9 > 21";
    } else {
      score -= 1;
      emaState = "EMA9 < 21";
    }
  } else if (e9 !== null) {
    score += lastClose >= e9 ? 1 : -1;
    emaState = lastClose >= e9 ? "> EMA9" : "< EMA9";
  }
  if (stDir !== null) score += stDir > 0 ? 1 : -1;
  if (rsi !== null) {
    if (rsi >= 55) score += 1;
    else if (rsi <= 45) score -= 1;
  }

  return {
    label,
    barCount: bars.length,
    trend: score >= 2 ? "BULLISH" : score <= -2 ? "BEARISH" : "NEUTRAL",
    emaState,
    rsi: rsi !== null ? r2(rsi) : null,
    supertrend: stDir === null ? "—" : stDir > 0 ? "UP" : "DOWN",
    lastClose: r2(lastClose),
  };
}

function detectPatterns(bars: CandleBar[], indicators: IndicatorSeries): DetectedPattern[] {
  const out: DetectedPattern[] = [];
  if (bars.length < 4) return out;
  const cur = bars[bars.length - 1]!;
  const prev = bars[bars.length - 2]!;
  const prev2 = bars[bars.length - 3]!;

  const body = Math.abs(cur.close - cur.open);
  const range = Math.max(0.0001, cur.high - cur.low);
  const upperWick = cur.high - Math.max(cur.open, cur.close);
  const lowerWick = Math.min(cur.open, cur.close) - cur.low;
  const prevBody = Math.abs(prev.close - prev.open);

  // Bullish / Bearish Engulfing
  if (prev.close < prev.open && cur.close > cur.open && cur.close >= prev.open && cur.open <= prev.close && body > prevBody) {
    out.push({ name: "Bullish Engulfing", bias: "BULLISH", detail: "Buyers fully engulfed prior red bar." });
  } else if (prev.close > prev.open && cur.close < cur.open && cur.close <= prev.open && cur.open >= prev.close && body > prevBody) {
    out.push({ name: "Bearish Engulfing", bias: "BEARISH", detail: "Sellers fully engulfed prior green bar." });
  }

  // Hammer / Shooting Star
  if (lowerWick >= body * 2 && upperWick <= range * 0.25 && range > 0) {
    out.push({ name: "Bullish Hammer", bias: "BULLISH", detail: "Strong lower-wick rejection of lows." });
  } else if (upperWick >= body * 2 && lowerWick <= range * 0.25 && range > 0) {
    out.push({ name: "Shooting Star", bias: "BEARISH", detail: "Heavy upper-wick supply rejection." });
  }

  // Doji
  if (body / range < 0.12) {
    out.push({ name: "Doji (Indecision)", bias: "NEUTRAL", detail: "Tight open/close balance — await breakout." });
  }

  // Inside Bar compression
  if (cur.high <= prev.high && cur.low >= prev.low) {
    out.push({ name: "Inside Bar Coil", bias: "NEUTRAL", detail: "Volatility contraction — breakout watch above/below prior bar." });
  }

  // 3-bar momentum thrust
  if (cur.close > prev.high && prev.close > prev2.high) {
    out.push({ name: "3-Bar Breakout", bias: "BULLISH", detail: "Consecutive higher closes clearing prior highs." });
  } else if (cur.close < prev.low && prev.close < prev2.low) {
    out.push({ name: "3-Bar Breakdown", bias: "BEARISH", detail: "Consecutive lower closes losing prior lows." });
  }

  // Volume Surge
  const rvol = lastNum(indicators.rvol);
  if (rvol !== null && rvol >= 1.5) {
    const dir = cur.close >= cur.open ? "BULLISH" : "BEARISH";
    out.push({
      name: `Volume Surge (${rvol.toFixed(1)}×)`,
      bias: dir,
      detail: `Participation is ${rvol.toFixed(2)}× average — validates move.`,
    });
  }

  // Simple RSI Divergence over last 15 bars
  const rsiArr = indicators.rsi14;
  if (bars.length >= 20 && rsiArr.length === bars.length) {
    const lookback = bars.slice(-16, -2);
    const lookbackRsi = rsiArr.slice(-16, -2);
    let minPrice = Infinity;
    let minRsi: number | null = null;
    let maxPrice = -Infinity;
    let maxRsi: number | null = null;
    for (let i = 0; i < lookback.length; i += 1) {
      const b = lookback[i]!;
      const rv = lookbackRsi[i];
      if (rv === null || rv === undefined) continue;
      if (b.low < minPrice) {
        minPrice = b.low;
        minRsi = rv;
      }
      if (b.high > maxPrice) {
        maxPrice = b.high;
        maxRsi = rv;
      }
    }
    const curRsi = rsiArr[rsiArr.length - 1];
    if (curRsi !== null && curRsi !== undefined) {
      if (minRsi !== null && cur.low <= minPrice * 1.001 && curRsi > minRsi + 3) {
        out.push({ name: "Bullish RSI Divergence", bias: "BULLISH", detail: `Price held/made low while RSI rose (${minRsi.toFixed(0)} → ${curRsi.toFixed(0)}).` });
      }
      if (maxRsi !== null && cur.high >= maxPrice * 0.999 && curRsi < maxRsi - 3) {
        out.push({ name: "Bearish RSI Divergence", bias: "BEARISH", detail: `Price tested high while RSI faded (${maxRsi.toFixed(0)} → ${curRsi.toFixed(0)}).` });
      }
    }
  }

  return out.slice(0, 5);
}

export function buildStockPredictionReport(params: {
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  exchange: Exchange;
  ltp: number;
}): StockPredictionReport | null {
  const { bars, overlays, indicators, exchange } = params;
  if (bars.length < 15 || !overlays || !indicators) return null;

  const ltp = params.ltp > 0 ? params.ltp : bars[bars.length - 1]!.close;
  const recent = bars.slice(-75);
  let dayHigh = -Infinity;
  let dayLow = Infinity;
  for (const b of recent) {
    if (b.high > dayHigh) dayHigh = b.high;
    if (b.low < dayLow) dayLow = b.low;
  }
  const daySpan = Math.max(0.01, dayHigh - dayLow);
  const dayPositionPct = Math.max(0, Math.min(100, ((ltp - dayLow) / daySpan) * 100));

  const atr = lastNum(indicators.atr14) ?? lastNum(computeAtr(bars, 14)) ?? ltp * 0.005;
  const atrPct = ltp > 0 ? (atr / ltp) * 100 : 0.5;
  const volatilityRegime: StockPredictionReport["volatilityRegime"] =
    atrPct >= 1.2 ? "EXTREME" : atrPct >= 0.65 ? "HIGH" : atrPct >= 0.25 ? "NORMAL" : "LOW";

  // Chandelier Exit (22-bar lookback, 3x ATR)
  const cSlice = bars.slice(-22);
  const highest22 = Math.max(...cSlice.map((b) => b.high));
  const lowest22 = Math.min(...cSlice.map((b) => b.low));
  const chandelierLongStop = r2(highest22 - 3 * atr);
  const chandelierShortStop = r2(lowest22 + 3 * atr);

  // Multi-Timeframe Alignment Matrix
  const mtfRows: TimeframeAlignmentRow[] = [];
  const tfCandidates: Array<[string, CandleBar[]]> = [
    ["Base", bars],
    ["15m", resampleBars(bars, 900)],
    ["30m", resampleBars(bars, 1800)],
    ["1h", resampleBars(bars, 3600)],
  ];
  for (const [label, bArr] of tfCandidates) {
    const row = analyzeTf(label, bArr);
    if (row) mtfRows.push(row);
  }
  const mtfBullCount = mtfRows.filter((r) => r.trend === "BULLISH").length;
  const mtfBearCount = mtfRows.filter((r) => r.trend === "BEARISH").length;

  // Transparent 8-point Conviction Checklist
  const e9 = lastNum(overlays.ema9);
  const e21 = lastNum(overlays.ema21);
  const e50 = lastNum(overlays.ema50);
  const vwap = lastNum(overlays.vwap);
  const stDir = lastNum(overlays.supertrend_dir);
  const rsi = lastNum(indicators.rsi14);
  const macdH = lastNum(indicators.macd_hist);
  const macdPrev = indicators.macd_hist.length >= 2 ? indicators.macd_hist[indicators.macd_hist.length - 2] ?? null : null;
  const adx = lastNum(indicators.adx14);
  const rvol = lastNum(indicators.rvol);
  const cpr = overlays.cpr;
  const orb = overlays.orb_15m;

  const checklist: ChecklistItem[] = [
    {
      label: "EMA Trend Stack",
      passedLong: e9 !== null && e21 !== null && e9 > e21 && (e50 === null || e21 >= e50),
      passedShort: e9 !== null && e21 !== null && e9 < e21 && (e50 === null || e21 <= e50),
      reading: e9 !== null && e21 !== null ? `${e9 > e21 ? "9>21" : "9<21"}${e50 !== null ? (e21 >= e50 ? ">50" : "<50") : ""}` : "—",
    },
    {
      label: "VWAP Institutional Bias",
      passedLong: vwap !== null && ltp > vwap,
      passedShort: vwap !== null && ltp < vwap,
      reading: vwap !== null ? `${(((ltp - vwap) / vwap) * 100 >= 0 ? "+" : "")}${(((ltp - vwap) / vwap) * 100).toFixed(2)}%` : "—",
    },
    {
      label: "Supertrend (10,3)",
      passedLong: stDir === 1,
      passedShort: stDir === -1,
      reading: stDir === 1 ? "UP" : stDir === -1 ? "DOWN" : "—",
    },
    {
      label: "RSI Momentum Zone",
      passedLong: rsi !== null && rsi >= 52 && rsi <= 72,
      passedShort: rsi !== null && rsi <= 48 && rsi >= 28,
      reading: rsi !== null ? rsi.toFixed(1) : "—",
    },
    {
      label: "MACD Histogram Slope",
      passedLong: macdH !== null && macdH > 0 && (macdPrev === null || macdH >= macdPrev),
      passedShort: macdH !== null && macdH < 0 && (macdPrev === null || macdH <= macdPrev),
      reading: macdH !== null ? (macdH > 0 ? `+${macdH.toFixed(2)}` : macdH.toFixed(2)) : "—",
    },
    {
      label: "Trend Strength (ADX ≥ 20)",
      passedLong: adx !== null && adx >= 20,
      passedShort: adx !== null && adx >= 20,
      reading: adx !== null ? adx.toFixed(1) : "—",
    },
    {
      label: "Volume Expansion (RVOL)",
      passedLong: rvol !== null && rvol >= 1.2,
      passedShort: rvol !== null && rvol >= 1.2,
      reading: rvol !== null ? `${rvol.toFixed(2)}×` : "—",
    },
    {
      label: "Structure (ORB / CPR)",
      passedLong: Boolean(orb?.status === "BREAKOUT_LONG" || (cpr && ltp > cpr.cpr_top)),
      passedShort: Boolean(orb?.status === "BREAKOUT_SHORT" || (cpr && ltp < cpr.cpr_bottom)),
      reading: orb?.status === "BREAKOUT_LONG" ? "ORB Long" : orb?.status === "BREAKOUT_SHORT" ? "ORB Short" : cpr ? `${cpr.classification} CPR` : "—",
    },
  ];

  const longPass = checklist.filter((c) => c.passedLong).length;
  const shortPass = checklist.filter((c) => c.passedShort).length;
  const longScorePct = Math.round((longPass / checklist.length) * 100);
  const shortScorePct = Math.round((shortPass / checklist.length) * 100);
  const direction: Direction = longScorePct >= shortScorePct ? "LONG" : "SHORT";

  const isChoppy = adx !== null && adx < 17;
  let verdict: StockPredictionReport["verdict"] = "STAND ASIDE";
  if (longScorePct >= 75 && !isChoppy) verdict = "STRONG BUY";
  else if (longScorePct >= 55 && longScorePct > shortScorePct) verdict = "BUY PULLBACK";
  else if (shortScorePct >= 75 && !isChoppy) verdict = "STRONG SELL";
  else if (shortScorePct >= 55 && shortScorePct > longScorePct) verdict = "SELL RALLY";

  // Round-trip cost percentage (for real ₹100,000 notional benchmark)
  const sampleQty = Math.max(1, Math.floor(100000 / ltp));
  const costSample = calculateChargesLocal({
    entry: ltp,
    exit: ltp,
    qty: sampleQty,
    exchange: exchange === "BSE" ? "BSE" : "NSE",
    side: direction,
  });
  const rtCostPct = costSample.round_trip_cost_pct;

  // Dynamic ATR Playbook Ladder with net post-charge R:R
  const makeTier = (name: string, slMult: number, rr1: number, rr2: number): PlaybookTier => {
    const risk = Math.max(ltp * 0.002, atr * slMult);
    const slPrice = r2(direction === "LONG" ? ltp - risk : ltp + risk);
    const t1Price = r2(direction === "LONG" ? ltp + risk * rr1 : ltp - risk * rr1);
    const t2Price = r2(direction === "LONG" ? ltp + risk * rr2 : ltp - risk * rr2);
    const calc = calculateChargesLocal({
      entry: ltp,
      exit: t1Price,
      stop_loss: slPrice,
      qty: sampleQty,
      exchange: exchange === "BSE" ? "BSE" : "NSE",
      side: direction,
    });
    return {
      name,
      slMult,
      slPrice,
      t1Price,
      t2Price,
      riskPct: r2((risk / ltp) * 100),
      grossRrT1: rr1,
      netRrT1: calc.r_multiple !== null ? r2(calc.r_multiple) : rr1,
    };
  };

  const playbooks: PlaybookTier[] = [
    makeTier("Scalp (Tight)", 1.0, 1.5, 2.2),
    makeTier("Intraday Swing", 1.5, 1.5, 2.5),
    makeTier("Trend Runner", 2.0, 2.0, 3.2),
  ];

  // Key Intraday Level Ladder
  const rawLevels: Array<{ label: string; price: number; kind: LevelLadderRow["kind"] }> = [
    { label: "LTP (Now)", price: ltp, kind: "CURRENT" },
  ];
  if (vwap !== null) rawLevels.push({ label: "VWAP", price: vwap, kind: "BENCHMARK" });
  if (orb?.high) rawLevels.push({ label: "ORB High", price: orb.high, kind: "RESISTANCE" });
  if (orb?.low) rawLevels.push({ label: "ORB Low", price: orb.low, kind: "SUPPORT" });
  if (cpr) {
    if (cpr.pdh) rawLevels.push({ label: "PDH", price: cpr.pdh, kind: "RESISTANCE" });
    if (cpr.pdl) rawLevels.push({ label: "PDL", price: cpr.pdl, kind: "SUPPORT" });
    rawLevels.push({ label: "Pivot R2", price: cpr.r2, kind: "RESISTANCE" });
    rawLevels.push({ label: "Pivot R1", price: cpr.r1, kind: "RESISTANCE" });
    rawLevels.push({ label: "CPR TC", price: cpr.cpr_top, kind: "PIVOT" });
    rawLevels.push({ label: "Pivot", price: cpr.pivot, kind: "PIVOT" });
    rawLevels.push({ label: "CPR BC", price: cpr.cpr_bottom, kind: "PIVOT" });
    rawLevels.push({ label: "Pivot S1", price: cpr.s1, kind: "SUPPORT" });
    rawLevels.push({ label: "Pivot S2", price: cpr.s2, kind: "SUPPORT" });
  }
  const levels: LevelLadderRow[] = rawLevels
    .map((lv) => ({
      ...lv,
      price: r2(lv.price),
      distPct: r2(((lv.price - ltp) / ltp) * 100),
    }))
    .sort((a, b) => b.price - a.price);

  // Fibonacci Retracement / Extension from recent swing
  let hiIdx = 0;
  let loIdx = 0;
  for (let i = 0; i < recent.length; i += 1) {
    if (recent[i]!.high >= recent[hiIdx]!.high) hiIdx = i;
    if (recent[i]!.low <= recent[loIdx]!.low) loIdx = i;
  }
  const fibTrend: "UP" | "DOWN" = hiIdx >= loIdx ? "UP" : "DOWN";
  const fibLevels: FibLevel[] = [0.236, 0.382, 0.5, 0.618, 0.786, 1.272].map((ratio) => {
    const price =
      fibTrend === "UP"
        ? ratio <= 1
          ? dayHigh - daySpan * ratio
          : dayLow + daySpan * ratio
        : ratio <= 1
          ? dayLow + daySpan * ratio
          : dayHigh - daySpan * ratio;
    return {
      ratio: ratio.toFixed(3),
      price: r2(price),
      isGolden: ratio === 0.382 || ratio === 0.5 || ratio === 0.618,
    };
  });

  return {
    ltp: r2(ltp),
    direction,
    verdict,
    longScorePct,
    shortScorePct,
    dayPositionPct: r2(dayPositionPct),
    dayLow: r2(dayLow),
    dayHigh: r2(dayHigh),
    atr: r2(atr),
    atrPct: r2(atrPct),
    volatilityRegime,
    expectedLow: r2(ltp - 1.5 * atr),
    expectedHigh: r2(ltp + 1.5 * atr),
    chandelierLongStop,
    chandelierShortStop,
    roundTripCostPct: r2(rtCostPct),
    mtfRows,
    mtfBullCount,
    mtfBearCount,
    patterns: detectPatterns(bars, indicators),
    checklist,
    playbooks,
    levels,
    fibLevels,
    fibTrend,
  };
}
