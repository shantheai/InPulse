import type {
  CandleBar,
  Direction,
  Exchange,
  IndicatorSeries,
  OverlaySeries,
  TradeSetup,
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

export interface FairValueGap {
  kind: "BULLISH" | "BEARISH";
  low: number;
  high: number;
  mid: number;
  sizePct: number;
  barsAgo: number;
  mitigated: boolean;
}

export interface OrderBlock {
  kind: "DEMAND" | "SUPPLY";
  low: number;
  high: number;
  strengthPct: number;
  barsAgo: number;
  distPct: number;
}

export interface ProMomentumSnapshot {
  ichimokuTenkan: number | null;
  ichimokuKijun: number | null;
  ichimokuCloudTop: number | null;
  ichimokuCloudBottom: number | null;
  ichimokuBias: "BULLISH" | "BEARISH" | "INSIDE CLOUD" | "—";
  stochRsiK: number | null;
  stochRsiD: number | null;
  stochRsiState: "OVERBOUGHT" | "OVERSOLD" | "BULLISH" | "BEARISH" | "—";
  williamsR: number | null;
  mfi14: number | null;
  obvTrend: "ACCUMULATION" | "DISTRIBUTION" | "FLAT";
  linRegSlopePct: number | null;
  linRegR2: number | null;
  linRegUpper: number | null;
  linRegLower: number | null;
  trendQuality: "CLEAN TREND" | "MODERATE" | "CHOPPY / NOISE";
}

export interface SessionWindowInfo {
  label: string;
  status: "PRIME" | "CAUTION" | "AVOID" | "OFF_HOURS";
  advice: string;
}

export interface TradeCallSheet {
  action: "BUY CALL" | "SELL SHORT" | "NO TRADE (WAIT)";
  grade: "A+" | "A" | "B" | "C";
  direction: Direction;
  confidencePct: number;
  entryRef: number;
  entryLow: number;
  entryHigh: number;
  stopLoss: number;
  riskPerShare: number;
  riskPct: number;
  tp1: number;
  tp2: number;
  tp3: number;
  trailSl: number;
  suggestedQty: number;
  estCharges: number;
  estNetProfitTp1: number;
  estNetProfitTp2: number;
  estNetProfitTp3: number;
  estMaxRiskInr: number;
  grossRrTp1: number;
  netRrTp1: number;
  netRrTp2: number;
  invalidation: string;
  rationale: string;
  sessionWindow: SessionWindowInfo;
  asSetup: TradeSetup;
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
  fvgs: FairValueGap[];
  orderBlocks: OrderBlock[];
  pro: ProMomentumSnapshot;
  callSheet: TradeCallSheet;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lastNum(arr: Array<number | null>): number | null {
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

function getIstSessionWindow(nowMs: number = Date.now()): SessionWindowInfo {
  const ist = new Date(nowMs + 5.5 * 60 * 60 * 1000);
  const day = ist.getUTCDay();
  if (day === 0 || day === 6) {
    return {
      label: "Weekend Prep",
      status: "OFF_HOURS",
      advice: "Market closed — use levels & call sheet for next-session watchlist planning.",
    };
  }
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins >= 9 * 60 + 15 && mins < 9 * 60 + 30) {
    return {
      label: "Opening Volatility (09:15–09:30)",
      status: "CAUTION",
      advice: "Wait for first 15m Opening Range (ORB) close before taking directional entries.",
    };
  }
  if (mins >= 9 * 60 + 30 && mins < 11 * 60 + 15) {
    return {
      label: "Prime Morning Window",
      status: "PRIME",
      advice: "Highest institutional volume & follow-through. Ideal for ORB/VWAP/CPR calls.",
    };
  }
  if (mins >= 11 * 60 + 15 && mins < 13 * 60 + 15) {
    return {
      label: "Midday Chop (11:15–13:15)",
      status: "CAUTION",
      advice: "Lower volume window — prefer A+/A setups only or halve position size.",
    };
  }
  if (mins >= 13 * 60 + 15 && mins < 15 * 60 + 5) {
    return {
      label: "Prime Afternoon Drive",
      status: "PRIME",
      advice: "European open & institutional repositioning — strong trend continuation potential.",
    };
  }
  if (mins >= 15 * 60 + 5 && mins <= 15 * 60 + 30) {
    return {
      label: "Square-Off Zone (15:05–15:30)",
      status: "AVOID",
      advice: "MIS auto-squareoff window — avoid opening fresh intraday positions.",
    };
  }
  return {
    label: "Post / Pre-Market",
    status: "OFF_HOURS",
    advice: "Live continuous session closed — levels & call sheet show next-session blueprint.",
  };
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

  if (prev.close < prev.open && cur.close > cur.open && cur.close >= prev.open && cur.open <= prev.close && body > prevBody) {
    out.push({ name: "Bullish Engulfing", bias: "BULLISH", detail: "Buyers fully engulfed prior red bar." });
  } else if (prev.close > prev.open && cur.close < cur.open && cur.close <= prev.open && cur.open >= prev.close && body > prevBody) {
    out.push({ name: "Bearish Engulfing", bias: "BEARISH", detail: "Sellers fully engulfed prior green bar." });
  }

  if (lowerWick >= body * 2 && upperWick <= range * 0.25 && range > 0) {
    out.push({ name: "Bullish Hammer", bias: "BULLISH", detail: "Strong lower-wick rejection of lows." });
  } else if (upperWick >= body * 2 && lowerWick <= range * 0.25 && range > 0) {
    out.push({ name: "Shooting Star", bias: "BEARISH", detail: "Heavy upper-wick supply rejection." });
  }

  if (body / range < 0.12) {
    out.push({ name: "Doji (Indecision)", bias: "NEUTRAL", detail: "Tight open/close balance — await breakout." });
  }

  if (cur.high <= prev.high && cur.low >= prev.low) {
    out.push({ name: "Inside Bar Coil", bias: "NEUTRAL", detail: "Volatility contraction — breakout watch." });
  }

  if (cur.close > prev.high && prev.close > prev2.high) {
    out.push({ name: "3-Bar Breakout", bias: "BULLISH", detail: "Consecutive higher closes clearing prior highs." });
  } else if (cur.close < prev.low && prev.close < prev2.low) {
    out.push({ name: "3-Bar Breakdown", bias: "BEARISH", detail: "Consecutive lower closes losing prior lows." });
  }

  const rvol = lastNum(indicators.rvol);
  if (rvol !== null && rvol >= 1.5) {
    const dir = cur.close >= cur.open ? "BULLISH" : "BEARISH";
    out.push({
      name: `Volume Surge (${rvol.toFixed(1)}×)`,
      bias: dir,
      detail: `Participation is ${rvol.toFixed(2)}× average — validates move.`,
    });
  }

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
        out.push({
          name: "Bullish RSI Divergence",
          bias: "BULLISH",
          detail: `Price held low while RSI rose (${minRsi.toFixed(0)} → ${curRsi.toFixed(0)}).`,
        });
      }
      if (maxRsi !== null && cur.high >= maxPrice * 0.999 && curRsi < maxRsi - 3) {
        out.push({
          name: "Bearish RSI Divergence",
          bias: "BEARISH",
          detail: `Price tested high while RSI faded (${maxRsi.toFixed(0)} → ${curRsi.toFixed(0)}).`,
        });
      }
    }
  }

  return out.slice(0, 6);
}

function detectFvgs(bars: CandleBar[]): FairValueGap[] {
  const gaps: FairValueGap[] = [];
  if (bars.length < 5) return gaps;
  const start = Math.max(2, bars.length - 50);
  for (let i = bars.length - 1; i >= start; i -= 1) {
    const b1 = bars[i - 2]!;
    const b3 = bars[i]!;
    const barsAgo = bars.length - 1 - i;
    if (b3.low > b1.high) {
      const sizePct = ((b3.low - b1.high) / Math.max(1, b1.high)) * 100;
      if (sizePct >= 0.08) {
        const mitigated = bars.slice(i + 1).some((x) => x.low <= b1.high);
        gaps.push({
          kind: "BULLISH",
          low: r2(b1.high),
          high: r2(b3.low),
          mid: r2((b1.high + b3.low) / 2),
          sizePct: r2(sizePct),
          barsAgo,
          mitigated,
        });
      }
    } else if (b3.high < b1.low) {
      const sizePct = ((b1.low - b3.high) / Math.max(1, b1.low)) * 100;
      if (sizePct >= 0.08) {
        const mitigated = bars.slice(i + 1).some((x) => x.high >= b1.low);
        gaps.push({
          kind: "BEARISH",
          low: r2(b3.high),
          high: r2(b1.low),
          mid: r2((b1.low + b3.high) / 2),
          sizePct: r2(sizePct),
          barsAgo,
          mitigated,
        });
      }
    }
    if (gaps.length >= 6) break;
  }
  return gaps;
}

function detectOrderBlocks(bars: CandleBar[], atr: number, ltp: number): OrderBlock[] {
  const obs: OrderBlock[] = [];
  if (bars.length < 10) return obs;
  const start = Math.max(1, bars.length - 55);
  for (let i = bars.length - 3; i >= start; i -= 1) {
    const base = bars[i]!;
    const imp2 = bars[i + 2]!;
    const move = imp2.close - base.open;
    // Bullish demand OB: bearish candle followed by strong upward impulse >= 1.5x ATR
    if (base.close < base.open && move >= 1.5 * atr) {
      obs.push({
        kind: "DEMAND",
        low: r2(base.low),
        high: r2(Math.max(base.open, base.high)),
        strengthPct: r2((move / Math.max(1, ltp)) * 100),
        barsAgo: bars.length - 1 - i,
        distPct: r2(((base.high - ltp) / Math.max(1, ltp)) * 100),
      });
    } else if (base.close > base.open && -move >= 1.5 * atr) {
      // Bearish supply OB: bullish candle followed by strong downward impulse >= 1.5x ATR
      obs.push({
        kind: "SUPPLY",
        low: r2(Math.min(base.open, base.low)),
        high: r2(base.high),
        strengthPct: r2((-move / Math.max(1, ltp)) * 100),
        barsAgo: bars.length - 1 - i,
        distPct: r2(((base.low - ltp) / Math.max(1, ltp)) * 100),
      });
    }
    if (obs.length >= 5) break;
  }
  return obs;
}

function computeProMomentum(
  bars: CandleBar[],
  indicators: IndicatorSeries,
  ltp: number,
): ProMomentumSnapshot {
  const n = bars.length;
  const hiLoMid = (slice: CandleBar[]): number | null => {
    if (slice.length === 0) return null;
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of slice) {
      if (b.high > hi) hi = b.high;
      if (b.low < lo) lo = b.low;
    }
    return (hi + lo) / 2;
  };

  // Ichimoku Cloud snapshot
  const tenkan = n >= 9 ? hiLoMid(bars.slice(-9)) : null;
  const kijun = n >= 26 ? hiLoMid(bars.slice(-26)) : null;
  const senkouA = tenkan !== null && kijun !== null ? (tenkan + kijun) / 2 : null;
  const senkouB = n >= 52 ? hiLoMid(bars.slice(-52)) : null;
  const cloudTop = senkouA !== null && senkouB !== null ? Math.max(senkouA, senkouB) : null;
  const cloudBottom = senkouA !== null && senkouB !== null ? Math.min(senkouA, senkouB) : null;
  let ichimokuBias: ProMomentumSnapshot["ichimokuBias"] = "—";
  if (cloudTop !== null && cloudBottom !== null) {
    ichimokuBias = ltp > cloudTop ? "BULLISH" : ltp < cloudBottom ? "BEARISH" : "INSIDE CLOUD";
  } else if (tenkan !== null && kijun !== null) {
    ichimokuBias = tenkan >= kijun ? "BULLISH" : "BEARISH";
  }

  // Stochastic RSI (%K / %D) over last 14 valid RSI readings
  const validRsi = indicators.rsi14.filter((v): v is number => v !== null && Number.isFinite(v));
  let stochRsiK: number | null = null;
  let stochRsiD: number | null = null;
  let stochRsiState: ProMomentumSnapshot["stochRsiState"] = "—";
  if (validRsi.length >= 16) {
    const kVals: number[] = [];
    for (let i = validRsi.length - 5; i < validRsi.length; i += 1) {
      const win = validRsi.slice(Math.max(0, i - 13), i + 1);
      const minR = Math.min(...win);
      const maxR = Math.max(...win);
      const span = maxR - minR;
      kVals.push(span > 0 ? ((validRsi[i]! - minR) / span) * 100 : 50);
    }
    stochRsiK = r2(kVals[kVals.length - 1]!);
    stochRsiD = r2(kVals.slice(-3).reduce((a, b) => a + b, 0) / Math.min(3, kVals.length));
    if (stochRsiK >= 80) stochRsiState = "OVERBOUGHT";
    else if (stochRsiK <= 20) stochRsiState = "OVERSOLD";
    else stochRsiState = stochRsiK >= stochRsiD ? "BULLISH" : "BEARISH";
  }

  // Williams %R (14)
  let williamsR: number | null = null;
  if (n >= 14) {
    const win = bars.slice(-14);
    const hh = Math.max(...win.map((b) => b.high));
    const ll = Math.min(...win.map((b) => b.low));
    williamsR = hh > ll ? r2(((hh - ltp) / (hh - ll)) * -100) : -50;
  }

  // Money Flow Index (MFI 14 — volume-weighted RSI)
  let mfi14: number | null = null;
  if (n >= 15) {
    let posFlow = 0;
    let negFlow = 0;
    for (let i = n - 14; i < n; i += 1) {
      const curTp = (bars[i]!.high + bars[i]!.low + bars[i]!.close) / 3;
      const prevTp = (bars[i - 1]!.high + bars[i - 1]!.low + bars[i - 1]!.close) / 3;
      const mf = curTp * Math.max(0, bars[i]!.volume);
      if (curTp >= prevTp) posFlow += mf;
      else negFlow += mf;
    }
    mfi14 = negFlow === 0 ? 100 : r2(100 - 100 / (1 + posFlow / negFlow));
  }

  // OBV Flow Slope (last 15 bars)
  let obvTrend: ProMomentumSnapshot["obvTrend"] = "FLAT";
  if (n >= 16) {
    let obv = 0;
    const obvArr: number[] = [];
    for (let i = n - 15; i < n; i += 1) {
      const dir = bars[i]!.close > bars[i - 1]!.close ? 1 : bars[i]!.close < bars[i - 1]!.close ? -1 : 0;
      obv += dir * bars[i]!.volume;
      obvArr.push(obv);
    }
    const delta = obvArr[obvArr.length - 1]! - obvArr[0]!;
    const avgVol = bars.slice(-15).reduce((a, b) => a + b.volume, 0) / 15;
    if (avgVol > 0) {
      if (delta > avgVol * 0.8) obvTrend = "ACCUMULATION";
      else if (delta < -avgVol * 0.8) obvTrend = "DISTRIBUTION";
    }
  }

  // Linear Regression Channel (20 bars): slope % + R² goodness-of-fit
  let linRegSlopePct: number | null = null;
  let linRegR2: number | null = null;
  let linRegUpper: number | null = null;
  let linRegLower: number | null = null;
  let trendQuality: ProMomentumSnapshot["trendQuality"] = "CHOPPY / NOISE";
  const lrLen = Math.min(20, n);
  if (lrLen >= 10) {
    const ys = bars.slice(-lrLen).map((b) => b.close);
    const meanX = (lrLen - 1) / 2;
    const meanY = ys.reduce((a, b) => a + b, 0) / lrLen;
    let num = 0;
    let den = 0;
    for (let i = 0; i < lrLen; i += 1) {
      num += (i - meanX) * (ys[i]! - meanY);
      den += (i - meanX) * (i - meanX);
    }
    const slope = den > 0 ? num / den : 0;
    const intercept = meanY - slope * meanX;
    let ssRes = 0;
    let ssTot = 0;
    for (let i = 0; i < lrLen; i += 1) {
      const pred = intercept + slope * i;
      ssRes += (ys[i]! - pred) * (ys[i]! - pred);
      ssTot += (ys[i]! - meanY) * (ys[i]! - meanY);
    }
    const r2Val = ssTot > 0 ? clamp(1 - ssRes / ssTot, 0, 1) : 0;
    const stdErr = Math.sqrt(ssRes / lrLen);
    const endPred = intercept + slope * (lrLen - 1);
    linRegSlopePct = meanY > 0 ? Math.round(((slope / meanY) * 100) * 1000) / 1000 : 0;
    linRegR2 = r2(r2Val);
    linRegUpper = r2(endPred + 2 * stdErr);
    linRegLower = r2(endPred - 2 * stdErr);
    trendQuality = r2Val >= 0.62 ? "CLEAN TREND" : r2Val >= 0.35 ? "MODERATE" : "CHOPPY / NOISE";
  }

  return {
    ichimokuTenkan: tenkan !== null ? r2(tenkan) : null,
    ichimokuKijun: kijun !== null ? r2(kijun) : null,
    ichimokuCloudTop: cloudTop !== null ? r2(cloudTop) : null,
    ichimokuCloudBottom: cloudBottom !== null ? r2(cloudBottom) : null,
    ichimokuBias,
    stochRsiK,
    stochRsiD,
    stochRsiState,
    williamsR,
    mfi14,
    obvTrend,
    linRegSlopePct,
    linRegR2,
    linRegUpper,
    linRegLower,
    trendQuality,
  };
}

export function buildStockPredictionReport(params: {
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  exchange: Exchange;
  ltp: number;
  capital?: number;
  riskPct?: number;
}): StockPredictionReport | null {
  const { bars, overlays, indicators, exchange } = params;
  if (bars.length < 15 || !overlays || !indicators) return null;

  const capital = params.capital && params.capital > 0 ? params.capital : 100000;
  const riskPctRule = params.riskPct && params.riskPct > 0 ? params.riskPct : 1;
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

  const cSlice = bars.slice(-22);
  const highest22 = Math.max(...cSlice.map((b) => b.high));
  const lowest22 = Math.min(...cSlice.map((b) => b.low));
  const chandelierLongStop = r2(highest22 - 3 * atr);
  const chandelierShortStop = r2(lowest22 + 3 * atr);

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

  const pro = computeProMomentum(bars, indicators, ltp);
  const fvgs = detectFvgs(bars);
  const orderBlocks = detectOrderBlocks(bars, atr, ltp);

  // 8-point Conviction Checklist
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
  // Blend checklist with MTF alignment & OBV/Ichimoku confirmation for higher-accuracy grading
  const mtfBonusL = mtfRows.length > 0 ? (mtfBullCount / mtfRows.length) * 14 : 0;
  const mtfBonusS = mtfRows.length > 0 ? (mtfBearCount / mtfRows.length) * 14 : 0;
  const proBonusL = (pro.ichimokuBias === "BULLISH" ? 4 : 0) + (pro.obvTrend === "ACCUMULATION" ? 4 : 0);
  const proBonusS = (pro.ichimokuBias === "BEARISH" ? 4 : 0) + (pro.obvTrend === "DISTRIBUTION" ? 4 : 0);
  const longScorePct = Math.round(clamp((longPass / checklist.length) * 78 + mtfBonusL + proBonusL, 0, 98));
  const shortScorePct = Math.round(clamp((shortPass / checklist.length) * 78 + mtfBonusS + proBonusS, 0, 98));
  const direction: Direction = longScorePct >= shortScorePct ? "LONG" : "SHORT";
  const topScore = Math.max(longScorePct, shortScorePct);

  const isChoppy = (adx !== null && adx < 17) || pro.trendQuality === "CHOPPY / NOISE";
  let verdict: StockPredictionReport["verdict"] = "STAND ASIDE";
  if (longScorePct >= 75 && !isChoppy) verdict = "STRONG BUY";
  else if (longScorePct >= 56 && longScorePct > shortScorePct + 8) verdict = "BUY PULLBACK";
  else if (shortScorePct >= 75 && !isChoppy) verdict = "STRONG SELL";
  else if (shortScorePct >= 56 && shortScorePct > longScorePct + 8) verdict = "SELL RALLY";

  const sampleQty = Math.max(1, Math.floor(capital / ltp));
  const costSample = calculateChargesLocal({
    entry: ltp,
    exit: ltp,
    qty: sampleQty,
    exchange: exchange === "BSE" ? "BSE" : "NSE",
    side: direction,
  });
  const rtCostPct = costSample.round_trip_cost_pct;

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

  // Unified Actionable Trade Call Sheet (Entry, SL, TP1, TP2, TP3, Net Profit after charges)
  const riskDist = clamp(atr * 1.45, ltp * 0.0025, ltp * 0.025);
  const entryHalf = Math.min(riskDist * 0.14, ltp * 0.0012);
  const entryLow = r2(ltp - entryHalf);
  const entryHigh = r2(ltp + entryHalf);
  let sl = direction === "LONG" ? ltp - riskDist : ltp + riskDist;
  const stLine = lastNum(overlays.supertrend);
  if (stLine !== null) {
    if (direction === "LONG" && stLine < ltp && ltp - stLine <= ltp * 0.022 && ltp - stLine >= ltp * 0.0025) {
      sl = stLine;
    } else if (direction === "SHORT" && stLine > ltp && stLine - ltp <= ltp * 0.022 && stLine - ltp >= ltp * 0.0025) {
      sl = stLine;
    }
  }
  const actualRisk = Math.max(0.05, Math.abs(ltp - sl));
  const tp1 = r2(direction === "LONG" ? ltp + actualRisk * 1.5 : ltp - actualRisk * 1.5);
  const tp2 = r2(direction === "LONG" ? ltp + actualRisk * 2.5 : ltp - actualRisk * 2.5);
  const tp3 = r2(direction === "LONG" ? ltp + actualRisk * 3.5 : ltp - actualRisk * 3.5);

  const sizedByRisk = Math.floor((capital * (riskPctRule / 100)) / actualRisk);
  const sizedByMargin = Math.floor((capital * 5) / ltp);
  const suggestedQty = Math.max(1, Math.min(sizedByRisk || 1, sizedByMargin || 1));

  const calcTp1 = calculateChargesLocal({
    entry: ltp,
    exit: tp1,
    stop_loss: sl,
    qty: suggestedQty,
    exchange: exchange === "BSE" ? "BSE" : "NSE",
    side: direction,
  });
  const calcTp2 = calculateChargesLocal({
    entry: ltp,
    exit: tp2,
    stop_loss: sl,
    qty: suggestedQty,
    exchange: exchange === "BSE" ? "BSE" : "NSE",
    side: direction,
  });
  const calcTp3 = calculateChargesLocal({
    entry: ltp,
    exit: tp3,
    stop_loss: sl,
    qty: suggestedQty,
    exchange: exchange === "BSE" ? "BSE" : "NSE",
    side: direction,
  });

  const sessionWindow = getIstSessionWindow();
  const action: TradeCallSheet["action"] =
    verdict === "STRONG BUY" || verdict === "BUY PULLBACK"
      ? "BUY CALL"
      : verdict === "STRONG SELL" || verdict === "SELL RALLY"
        ? "SELL SHORT"
        : "NO TRADE (WAIT)";
  const grade: TradeCallSheet["grade"] =
    topScore >= 80 && !isChoppy && sessionWindow.status !== "AVOID"
      ? "A+"
      : topScore >= 68 && !isChoppy
        ? "A"
        : topScore >= 56
          ? "B"
          : "C";

  const callSheet: TradeCallSheet = {
    action,
    grade,
    direction,
    confidencePct: topScore,
    entryRef: r2(ltp),
    entryLow,
    entryHigh,
    stopLoss: r2(sl),
    riskPerShare: r2(actualRisk),
    riskPct: r2((actualRisk / ltp) * 100),
    tp1,
    tp2,
    tp3,
    trailSl: direction === "LONG" ? chandelierLongStop : chandelierShortStop,
    suggestedQty,
    estCharges: calcTp1.total_charges,
    estNetProfitTp1: calcTp1.net_pnl,
    estNetProfitTp2: calcTp2.net_pnl,
    estNetProfitTp3: calcTp3.net_pnl,
    estMaxRiskInr: r2(actualRisk * suggestedQty + calcTp1.total_charges),
    grossRrTp1: 1.5,
    netRrTp1: calcTp1.r_multiple !== null ? r2(calcTp1.r_multiple) : 1.5,
    netRrTp2: calcTp2.r_multiple !== null ? r2(calcTp2.r_multiple) : 2.5,
    invalidation: `5m candle close ${direction === "LONG" ? "below" : "above"} ₹${formatPricePlain(r2(sl))}${vwap ? ` or opposite side of VWAP (₹${formatPricePlain(r2(vwap))})` : ""}.`,
    rationale:
      action === "NO TRADE (WAIT)"
        ? `Conflicting signals (${longScorePct}% vs ${shortScorePct}%) or ${pro.trendQuality.toLowerCase()}. Wait for VWAP/ORB break with volume.`
        : `${direction === "LONG" ? mtfBullCount : mtfBearCount}/${mtfRows.length} MTF aligned · ${pro.ichimokuBias} Ichimoku · ${pro.obvTrend} OBV · R²=${pro.linRegR2?.toFixed(2) ?? "—"}.`,
    sessionWindow,
    asSetup: {
      setup_type: orb?.status.startsWith("BREAKOUT") ? "ORB_BREAKOUT" : "EMA_9_21_CROSS",
      direction,
      confidence: topScore,
      entry_zone: { low: entryLow, high: entryHigh, ref: r2(ltp) },
      stop_loss: r2(sl),
      target_1: tp1,
      target_2: tp2,
      rr_t1: 1.5,
      rr_t2: 2.5,
      invalidation: `Close beyond ₹${formatPricePlain(r2(sl))}`,
      rationale: `${grade} ${action} · Net R:R ${(calcTp1.r_multiple ?? 1.5).toFixed(2)}R at TP1`,
    },
  };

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

  let hiIdx = 0;
  let loIdx = 0;
  for (let i = 0; i < recent.length; i += 1) {
    if (recent[i]!.high >= recent[hiIdx]!.high) hiIdx = i;
    if (recent[i]!.low <= recent[loIdx]!.low) loIdx = i;
  }
  const fibTrend: "UP" | "DOWN" = hiIdx >= loIdx ? "UP" : "DOWN";
  const fibLevels: FibLevel[] = [0.236, 0.382, 0.5, 0.618, 0.786, 1.272, 1.618].map((ratio) => {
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
    fvgs,
    orderBlocks,
    pro,
    callSheet,
  };
}

function formatPricePlain(v: number): string {
  return v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
