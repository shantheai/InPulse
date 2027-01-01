/**
 * Competitor-inspired quantitative & technical intelligence tools (100% free, zero-API, real math).
 * Covers:
 * 1. Market Mood Index (MMI Fear & Greed 0-100) — Tickertape-style
 * 2. Technical Rating Gauges (Oscillators / Summary / Moving Averages) & MTF Matrix — TradingView / Investing.com style
 * 3. NR4 / NR7 Narrow Range & Candlestick Pattern Detector — StockEdge-style
 * 4. DVM Scorecard (Durability, Valuation, Momentum) & Auto SWOT — Trendlyne-style
 * 5. Custom Multi-Condition Screener Rule Engine + localStorage Presets — Chartink-style
 */

import type {
  CandleBar,
  IndicatorSeries,
  MarketSnapshot,
  OverlaySeries,
  ScannerRow,
} from "../types/contracts";
import type { AnalyzedFundamentalStock } from "./fundamentalsEngine";

// ===========================================================================
// 1. Market Mood Index (Fear & Greed 0 - 100)
// ===========================================================================

export type MoodZone =
  | "EXTREME_FEAR"
  | "FEAR"
  | "GREED"
  | "EXTREME_GREED";

export interface MoodFactor {
  name: string;
  score: number; // 0-100 (higher = greed/bullish)
  reading: string;
  weight: number;
}

export interface MarketMoodResult {
  score: number; // 0-100
  zone: MoodZone;
  label: string;
  actionHint: string;
  factors: MoodFactor[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function avg(arr: number[]): number | null {
  if (arr.length === 0) return null;
  let sum = 0;
  for (const x of arr) sum += x;
  return sum / arr.length;
}

export function computeMarketMoodIndex(
  snapshot: MarketSnapshot,
  fundamentals: AnalyzedFundamentalStock[] = [],
): MarketMoodResult {
  const factors: MoodFactor[] = [];

  // Factor 1: Market Breadth (A/D ratio)
  const b = snapshot.breadth;
  if (b && b.total > 0) {
    const advFrac = b.advances / b.total; // 0..1
    const score = clamp(advFrac * 100, 0, 100);
    factors.push({
      name: "Breadth (A/D)",
      score: Math.round(score),
      reading: `${b.advances}↑ / ${b.declines}↓ (${b.ad_ratio.toFixed(2)}x)`,
      weight: 0.30,
    });
  }

  // Factor 2: Index Momentum (Nifty 50 / Sensex / Bank Nifty)
  const coreIndices = snapshot.indices.filter((i) => {
    const n = i.name.toUpperCase();
    return n.includes("NIFTY 50") || n.includes("BANK") || n.includes("SENSEX");
  });
  const idxChg = avg(coreIndices.map((i) => i.pct_change));
  if (idxChg !== null) {
    // Map -2.5% -> 5, 0% -> 50, +2.5% -> 95
    const score = clamp(50 + idxChg * 18, 2, 98);
    factors.push({
      name: "Index Momentum",
      score: Math.round(score),
      reading: `${idxChg >= 0 ? "+" : ""}${idxChg.toFixed(2)}% avg`,
      weight: 0.25,
    });
  }

  // Factor 3: India VIX / Volatility Fear Proxy
  const vix = snapshot.indices.find((i) => i.name.toUpperCase().includes("VIX"));
  if (vix && vix.last > 0) {
    // Lower VIX = Greed; Higher VIX = Fear (10 -> 90, 15 -> 60, 20 -> 35, 30 -> 8)
    const score = clamp(100 - (vix.last - 8) * 4.2, 2, 96);
    factors.push({
      name: "India VIX",
      score: Math.round(score),
      reading: `${vix.last.toFixed(2)} (${vix.pct_change >= 0 ? "+" : ""}${vix.pct_change.toFixed(1)}%)`,
      weight: 0.20,
    });
  } else if (snapshot.quotes.length > 0) {
    const absChgs = snapshot.quotes.map((q) => Math.abs(q.pct_change));
    const avgAbs = avg(absChgs) ?? 1.0;
    const score = clamp(85 - avgAbs * 18, 10, 90);
    factors.push({
      name: "Session Volatility",
      score: Math.round(score),
      reading: `${avgAbs.toFixed(2)}% avg move`,
      weight: 0.15,
    });
  }

  // Factor 4: 52W Price Strength (live quotes vs 52W low..high from fundamentals snapshot)
  if (fundamentals.length > 0) {
    const qMap = new Map<string, number>();
    for (const q of snapshot.quotes) {
      if (q.exchange === "NSE" || !qMap.has(q.symbol)) qMap.set(q.symbol, q.ltp);
    }
    const positions: number[] = [];
    for (const f of fundamentals) {
      if (f.week52High !== null && f.week52Low !== null && f.week52High > f.week52Low) {
        const px = qMap.get(f.symbol) ?? f.price;
        if (px !== null && px > 0) {
          positions.push(clamp(((px - f.week52Low) / (f.week52High - f.week52Low)) * 100, 0, 100));
        }
      }
    }
    const avgPos = avg(positions);
    if (avgPos !== null) {
      factors.push({
        name: "52W Strength",
        score: Math.round(avgPos),
        reading: `${avgPos.toFixed(0)}% of range`,
        weight: 0.15,
      });
    }
  }

  // Factor 5: FII + DII Combined Net Flow
  if (snapshot.fii_dii.length > 0) {
    const netTotal = snapshot.fii_dii.reduce((acc, e) => acc + e.net_value_cr, 0);
    // Map -3000 Cr -> 15, 0 -> 50, +3000 Cr -> 85
    const score = clamp(50 + (netTotal / 3000) * 35, 5, 95);
    factors.push({
      name: "FII/DII Flow",
      score: Math.round(score),
      reading: `${netTotal >= 0 ? "+" : ""}₹${Math.round(netTotal).toLocaleString("en-IN")} Cr`,
      weight: 0.15,
    });
  }

  let totalW = 0;
  let weighted = 0;
  for (const f of factors) {
    weighted += f.score * f.weight;
    totalW += f.weight;
  }
  const score = totalW > 0 ? Math.round(clamp(weighted / totalW, 0, 100)) : 50;

  let zone: MoodZone;
  let label: string;
  let actionHint: string;
  if (score < 25) {
    zone = "EXTREME_FEAR";
    label = "Extreme Fear";
    actionHint = "High reversal risk; favor deep-value pullbacks & reduced size.";
  } else if (score < 50) {
    zone = "FEAR";
    label = "Fear";
    actionHint = "Cautious tape; demand tight stop-losses & VWAP confirmation.";
  } else if (score < 72) {
    zone = "GREED";
    label = "Greed";
    actionHint = "Constructive trend; ride breakouts while trailing winners.";
  } else {
    zone = "EXTREME_GREED";
    label = "Extreme Greed";
    actionHint = "Frothy momentum; avoid chasing extended gaps near resistance.";
  }

  return { score, zone, label, actionHint, factors };
}

// ===========================================================================
// 2. Technical Rating Gauge & MTF Summary Matrix (TradingView-style)
// ===========================================================================

export type GaugeVerdict =
  | "STRONG_SELL"
  | "SELL"
  | "NEUTRAL"
  | "BUY"
  | "STRONG_BUY";

export interface SignalVote {
  name: string;
  valueLabel: string;
  vote: "BUY" | "NEUTRAL" | "SELL";
}

export interface GaugeBucket {
  score: number; // -100..+100
  verdict: GaugeVerdict;
  label: string;
  buy: number;
  neutral: number;
  sell: number;
  items: SignalVote[];
}

export interface MtfSummaryRow {
  timeframe: string;
  barsCount: number;
  verdict: GaugeVerdict;
  label: string;
  score: number;
  buy: number;
  neutral: number;
  sell: number;
  rsi: number | null;
  trend: "UP" | "DOWN" | "FLAT";
}

export interface TechnicalGaugeReport {
  oscillators: GaugeBucket;
  movingAverages: GaugeBucket;
  summary: GaugeBucket;
  mtfMatrix: MtfSummaryRow[];
}

function verdictFromScore(score: number): { verdict: GaugeVerdict; label: string } {
  if (score >= 45) return { verdict: "STRONG_BUY", label: "Strong Buy" };
  if (score >= 15) return { verdict: "BUY", label: "Buy" };
  if (score <= -45) return { verdict: "STRONG_SELL", label: "Strong Sell" };
  if (score <= -15) return { verdict: "SELL", label: "Sell" };
  return { verdict: "NEUTRAL", label: "Neutral" };
}

function buildBucket(items: SignalVote[]): GaugeBucket {
  let buy = 0;
  let neutral = 0;
  let sell = 0;
  for (const it of items) {
    if (it.vote === "BUY") buy += 1;
    else if (it.vote === "SELL") sell += 1;
    else neutral += 1;
  }
  const total = Math.max(1, items.length);
  const score = Math.round(((buy - sell) / total) * 100);
  const { verdict, label } = verdictFromScore(score);
  return { score, verdict, label, buy, neutral, sell, items };
}

function calcEma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let ema = 0;
  for (let i = 0; i < period; i += 1) ema += values[i]!;
  ema /= period;
  for (let i = period; i < values.length; i += 1) {
    ema = values[i]! * k + ema * (1 - k);
  }
  return ema;
}

function calcSma(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) sum += values[i]!;
  return sum / period;
}

function calcRsi(closes: number[], period = 14): number | null {
  if (closes.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = closes[i]! - closes[i - 1]!;
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function calcWilliamsR(bars: CandleBar[], period = 14): number | null {
  if (bars.length < period) return null;
  const slice = bars.slice(-period);
  const hh = Math.max(...slice.map((b) => b.high));
  const ll = Math.min(...slice.map((b) => b.low));
  const c = slice[slice.length - 1]!.close;
  if (hh === ll) return -50;
  return ((hh - c) / (hh - ll)) * -100;
}

function calcCci(bars: CandleBar[], period = 20): number | null {
  if (bars.length < period) return null;
  const tps = bars.slice(-period).map((b) => (b.high + b.low + b.close) / 3);
  const mean = tps.reduce((a, b) => a + b, 0) / period;
  const md = tps.reduce((a, b) => a + Math.abs(b - mean), 0) / period;
  if (md === 0) return 0;
  return (tps[tps.length - 1]! - mean) / (0.015 * md);
}

function calcStochK(bars: CandleBar[], period = 14): number | null {
  if (bars.length < period) return null;
  const slice = bars.slice(-period);
  const hh = Math.max(...slice.map((b) => b.high));
  const ll = Math.min(...slice.map((b) => b.low));
  const c = slice[slice.length - 1]!.close;
  if (hh === ll) return 50;
  return ((c - ll) / (hh - ll)) * 100;
}

function calcMfi(bars: CandleBar[], period = 14): number | null {
  if (bars.length <= period) return null;
  let pos = 0;
  let neg = 0;
  for (let i = bars.length - period; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const prev = bars[i - 1]!;
    const tp = (cur.high + cur.low + cur.close) / 3;
    const ptp = (prev.high + prev.low + prev.close) / 3;
    const mf = tp * cur.volume;
    if (tp > ptp) pos += mf;
    else if (tp < ptp) neg += mf;
  }
  if (neg === 0) return pos > 0 ? 100 : 50;
  return 100 - 100 / (1 + pos / neg);
}

function calcAwesomeOsc(bars: CandleBar[]): number | null {
  if (bars.length < 34) return null;
  const mids = bars.map((b) => (b.high + b.low) / 2);
  const s5 = calcSma(mids, 5);
  const s34 = calcSma(mids, 34);
  if (s5 === null || s34 === null) return null;
  return s5 - s34;
}

function calcKijun(bars: CandleBar[], period = 26): number | null {
  if (bars.length < period) return null;
  const slice = bars.slice(-period);
  return (Math.max(...slice.map((b) => b.high)) + Math.min(...slice.map((b) => b.low))) / 2;
}

function lastNonNull(arr: Array<number | null> | undefined): number | null {
  if (!arr) return null;
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

function resampleBars(bars: CandleBar[], factor: number): CandleBar[] {
  if (factor <= 1) return bars;
  const out: CandleBar[] = [];
  for (let i = 0; i < bars.length; i += factor) {
    const chunk = bars.slice(i, i + factor);
    if (chunk.length === 0) continue;
    let hi = chunk[0]!.high;
    let lo = chunk[0]!.low;
    let vol = 0;
    for (const c of chunk) {
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
      vol += c.volume;
    }
    out.push({
      time: chunk[0]!.time,
      open: chunk[0]!.open,
      high: hi,
      low: lo,
      close: chunk[chunk.length - 1]!.close,
      volume: vol,
    });
  }
  return out;
}

function quickBucketForBars(bars: CandleBar[]): { bucket: GaugeBucket; rsi: number | null; trend: "UP" | "DOWN" | "FLAT" } {
  const closes = bars.map((b) => b.close);
  const price = closes[closes.length - 1] ?? 0;
  const votes: SignalVote[] = [];
  const rsi = calcRsi(closes, 14);
  if (rsi !== null) {
    votes.push({
      name: "RSI (14)",
      valueLabel: rsi.toFixed(1),
      vote: rsi < 35 ? "BUY" : rsi > 68 ? "SELL" : rsi >= 54 ? "BUY" : rsi <= 46 ? "SELL" : "NEUTRAL",
    });
  }
  const ema9 = calcEma(closes, 9);
  const ema21 = calcEma(closes, 21);
  if (ema9 !== null) {
    votes.push({
      name: "EMA 9",
      valueLabel: ema9.toFixed(1),
      vote: price > ema9 ? "BUY" : price < ema9 ? "SELL" : "NEUTRAL",
    });
  }
  if (ema21 !== null) {
    votes.push({
      name: "EMA 21",
      valueLabel: ema21.toFixed(1),
      vote: price > ema21 ? "BUY" : price < ema21 ? "SELL" : "NEUTRAL",
    });
  }
  const sma20 = calcSma(closes, 20);
  if (sma20 !== null) {
    votes.push({
      name: "SMA 20",
      valueLabel: sma20.toFixed(1),
      vote: price > sma20 ? "BUY" : price < sma20 ? "SELL" : "NEUTRAL",
    });
  }
  if (closes.length >= 11) {
    const mom = price - closes[closes.length - 11]!;
    votes.push({
      name: "Momentum 10",
      valueLabel: mom.toFixed(2),
      vote: mom > 0 ? "BUY" : mom < 0 ? "SELL" : "NEUTRAL",
    });
  }
  const stK = calcStochK(bars, 14);
  if (stK !== null) {
    votes.push({
      name: "Stoch %K",
      valueLabel: stK.toFixed(1),
      vote: stK < 25 ? "BUY" : stK > 75 ? "SELL" : "NEUTRAL",
    });
  }
  const bucket = buildBucket(votes);
  const trend: "UP" | "DOWN" | "FLAT" =
    ema9 !== null && ema21 !== null
      ? ema9 > ema21 * 1.0005
        ? "UP"
        : ema9 < ema21 * 0.9995
          ? "DOWN"
          : "FLAT"
      : bucket.score >= 20
        ? "UP"
        : bucket.score <= -20
          ? "DOWN"
          : "FLAT";
  return { bucket, rsi, trend };
}

export function computeTechnicalRatingGauge(
  bars: CandleBar[],
  overlays: OverlaySeries | null,
  indicators: IndicatorSeries | null,
  baseTimeframe = "5m",
): TechnicalGaugeReport {
  const closes = bars.map((b) => b.close);
  const price = closes.length > 0 ? closes[closes.length - 1]! : 0;

  // --- Oscillators (up to 9) ---
  const osc: SignalVote[] = [];
  const rsi14 = lastNonNull(indicators?.rsi14) ?? calcRsi(closes, 14);
  if (rsi14 !== null) {
    osc.push({
      name: "RSI (14)",
      valueLabel: rsi14.toFixed(1),
      vote: rsi14 <= 32 ? "BUY" : rsi14 >= 68 ? "SELL" : rsi14 > 54 ? "BUY" : rsi14 < 46 ? "SELL" : "NEUTRAL",
    });
  }
  const stochK = calcStochK(bars, 14);
  if (stochK !== null) {
    osc.push({
      name: "Stoch %K (14)",
      valueLabel: stochK.toFixed(1),
      vote: stochK <= 20 ? "BUY" : stochK >= 80 ? "SELL" : "NEUTRAL",
    });
  }
  const cci = calcCci(bars, 20);
  if (cci !== null) {
    osc.push({
      name: "CCI (20)",
      valueLabel: cci.toFixed(0),
      vote: cci <= -100 ? "BUY" : cci >= 100 ? "SELL" : "NEUTRAL",
    });
  }
  const willR = calcWilliamsR(bars, 14);
  if (willR !== null) {
    osc.push({
      name: "Williams %R",
      valueLabel: willR.toFixed(1),
      vote: willR <= -80 ? "BUY" : willR >= -20 ? "SELL" : "NEUTRAL",
    });
  }
  const macdHist = lastNonNull(indicators?.macd_hist);
  if (macdHist !== null) {
    osc.push({
      name: "MACD Hist",
      valueLabel: macdHist.toFixed(2),
      vote: macdHist > 0.01 ? "BUY" : macdHist < -0.01 ? "SELL" : "NEUTRAL",
    });
  }
  const adx = lastNonNull(indicators?.adx14);
  const diP = lastNonNull(indicators?.di_plus);
  const diM = lastNonNull(indicators?.di_minus);
  if (adx !== null && diP !== null && diM !== null) {
    osc.push({
      name: "ADX / DI (14)",
      valueLabel: `${adx.toFixed(0)}`,
      vote: adx >= 20 && diP > diM ? "BUY" : adx >= 20 && diM > diP ? "SELL" : "NEUTRAL",
    });
  }
  const mfi = calcMfi(bars, 14);
  if (mfi !== null) {
    osc.push({
      name: "MFI (14)",
      valueLabel: mfi.toFixed(0),
      vote: mfi <= 25 ? "BUY" : mfi >= 78 ? "SELL" : mfi > 55 ? "BUY" : mfi < 45 ? "SELL" : "NEUTRAL",
    });
  }
  const ao = calcAwesomeOsc(bars);
  if (ao !== null) {
    osc.push({
      name: "Awesome Osc",
      valueLabel: ao.toFixed(2),
      vote: ao > 0 ? "BUY" : ao < 0 ? "SELL" : "NEUTRAL",
    });
  }
  if (closes.length >= 11) {
    const mom = price - closes[closes.length - 11]!;
    osc.push({
      name: "Momentum (10)",
      valueLabel: mom >= 0 ? `+${mom.toFixed(2)}` : mom.toFixed(2),
      vote: mom > 0 ? "BUY" : mom < 0 ? "SELL" : "NEUTRAL",
    });
  }

  // --- Moving Averages & Trend (up to 10) ---
  const ma: SignalVote[] = [];
  const maLevels: Array<{ name: string; val: number | null }> = [
    { name: "EMA 9", val: lastNonNull(overlays?.ema9) ?? calcEma(closes, 9) },
    { name: "EMA 21", val: lastNonNull(overlays?.ema21) ?? calcEma(closes, 21) },
    { name: "EMA 50", val: lastNonNull(overlays?.ema50) ?? calcEma(closes, 50) },
    { name: "EMA 200", val: lastNonNull(overlays?.ema200) ?? calcEma(closes, 200) },
    { name: "SMA 10", val: calcSma(closes, 10) },
    { name: "SMA 20", val: lastNonNull(overlays?.sma20) ?? calcSma(closes, 20) },
    { name: "SMA 50", val: calcSma(closes, 50) },
    { name: "VWAP", val: lastNonNull(overlays?.vwap) },
    { name: "Ichimoku Kijun", val: calcKijun(bars, 26) },
  ];
  for (const lvl of maLevels) {
    if (lvl.val !== null && lvl.val > 0 && price > 0) {
      ma.push({
        name: lvl.name,
        valueLabel: `₹${lvl.val.toFixed(1)}`,
        vote: price > lvl.val * 1.0002 ? "BUY" : price < lvl.val * 0.9998 ? "SELL" : "NEUTRAL",
      });
    }
  }
  const stDir = lastNonNull(overlays?.supertrend_dir);
  if (stDir !== null) {
    ma.push({
      name: "Supertrend",
      valueLabel: stDir > 0 ? "Bullish" : "Bearish",
      vote: stDir > 0 ? "BUY" : stDir < 0 ? "SELL" : "NEUTRAL",
    });
  }

  const oscillators = buildBucket(osc);
  const movingAverages = buildBucket(ma);
  const summary = buildBucket([...osc, ...ma]);

  // --- MTF Alignment Matrix by resampling loaded bars (zero extra API calls!) ---
  const baseMin = baseTimeframe === "1m" ? 1 : baseTimeframe === "15m" ? 15 : 5;
  const targets: Array<{ label: string; minutes: number }> = [
    { label: baseTimeframe, minutes: baseMin },
    { label: baseMin === 1 ? "5m" : baseMin === 5 ? "15m" : "30m", minutes: baseMin === 1 ? 5 : baseMin === 5 ? 15 : 30 },
    { label: baseMin === 1 ? "15m" : baseMin === 5 ? "30m" : "1h", minutes: baseMin === 1 ? 15 : baseMin === 5 ? 30 : 60 },
    { label: "Session", minutes: baseMin * 6 },
  ];
  const mtfMatrix: MtfSummaryRow[] = [];
  for (const t of targets) {
    const factor = Math.max(1, Math.round(t.minutes / baseMin));
    const rs = resampleBars(bars, factor);
    if (rs.length < 15) continue;
    const res = quickBucketForBars(rs);
    mtfMatrix.push({
      timeframe: t.label,
      barsCount: rs.length,
      verdict: res.bucket.verdict,
      label: res.bucket.label,
      score: res.bucket.score,
      buy: res.bucket.buy,
      neutral: res.bucket.neutral,
      sell: res.bucket.sell,
      rsi: res.rsi,
      trend: res.trend,
    });
  }

  return { oscillators, movingAverages, summary, mtfMatrix };
}

// ===========================================================================
// 3. NR4 / NR7 Narrow Range & Candlestick Pattern Detector (StockEdge-style)
// ===========================================================================

export interface DetectedPattern {
  id: string;
  name: string;
  direction: "BULLISH" | "BEARISH" | "BREAKOUT";
  strength: "HIGH" | "MEDIUM";
  description: string;
  triggerHigh: number | null;
  triggerLow: number | null;
  barsAgo: number;
}

export function detectCandlestickAndNRPatterns(bars: CandleBar[]): DetectedPattern[] {
  const out: DetectedPattern[] = [];
  const n = bars.length;
  if (n < 8) return out;

  const b = bars[n - 1]!;
  const p = bars[n - 2]!;
  const p2 = bars[n - 3]!;
  const range = (x: CandleBar): number => Math.max(0.0001, x.high - x.low);
  const body = (x: CandleBar): number => Math.abs(x.close - x.open);
  const upperWick = (x: CandleBar): number => x.high - Math.max(x.open, x.close);
  const lowerWick = (x: CandleBar): number => Math.min(x.open, x.close) - x.low;
  const isGreen = (x: CandleBar): boolean => x.close >= x.open;

  // NR7 / NR4 on last closed bar (use index n-1 and n-2)
  const lastR = range(b);
  const prev6 = bars.slice(n - 7, n - 1).map(range);
  const prev3 = bars.slice(n - 4, n - 1).map(range);
  if (prev6.length === 6 && lastR <= Math.min(...prev6)) {
    out.push({
      id: "NR7",
      name: "NR7 Contraction",
      direction: "BREAKOUT",
      strength: "HIGH",
      description: `Narrowest range in 7 bars (₹${lastR.toFixed(2)}). Expect volatility expansion on High/Low break.`,
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  } else if (prev3.length === 3 && lastR <= Math.min(...prev3)) {
    out.push({
      id: "NR4",
      name: "NR4 Squeeze",
      direction: "BREAKOUT",
      strength: "MEDIUM",
      description: `Narrowest range in 4 bars (₹${lastR.toFixed(2)}). Breakout watch above/below trigger.`,
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  // Inside Bar
  if (b.high <= p.high && b.low >= p.low) {
    out.push({
      id: "INSIDE_BAR",
      name: "Inside Bar",
      direction: "BREAKOUT",
      strength: "MEDIUM",
      description: "Price coiled inside prior bar's high/low — mother-candle breakout setup.",
      triggerHigh: p.high,
      triggerLow: p.low,
      barsAgo: 0,
    });
  }

  // Candlestick patterns on current or previous bar
  const bR = range(b);
  const bBody = body(b);
  const uW = upperWick(b);
  const lW = lowerWick(b);

  if (bBody / bR >= 0.82 && isGreen(b)) {
    out.push({
      id: "BULL_MARUBOZU",
      name: "Bullish Marubozu",
      direction: "BULLISH",
      strength: "HIGH",
      description: "Strong buying control from open to close with tiny wicks.",
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  } else if (bBody / bR >= 0.82 && !isGreen(b)) {
    out.push({
      id: "BEAR_MARUBOZU",
      name: "Bearish Marubozu",
      direction: "BEARISH",
      strength: "HIGH",
      description: "Heavy selling pressure throughout the bar; sellers dominated.",
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  if (lW >= bBody * 2.1 && uW <= bR * 0.22 && bBody / bR <= 0.38) {
    out.push({
      id: "HAMMER",
      name: "Hammer / Pin Bar",
      direction: "BULLISH",
      strength: "HIGH",
      description: "Long lower rejection wick signals buyers absorbing dips.",
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  if (uW >= bBody * 2.1 && lW <= bR * 0.22 && bBody / bR <= 0.38) {
    out.push({
      id: "SHOOTING_STAR",
      name: "Shooting Star",
      direction: "BEARISH",
      strength: "HIGH",
      description: "Long upper rejection wick signals sellers capping highs.",
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  if (bBody / bR <= 0.12) {
    out.push({
      id: "DOJI",
      name: "Doji Indecision",
      direction: "BREAKOUT",
      strength: "MEDIUM",
      description: "Open ≈ Close equilibrium; watch confirmation on next bar.",
      triggerHigh: b.high,
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  // Engulfing
  if (!isGreen(p) && isGreen(b) && b.close >= p.open && b.open <= p.close && bBody > body(p) * 1.05) {
    out.push({
      id: "BULL_ENGULFING",
      name: "Bullish Engulfing",
      direction: "BULLISH",
      strength: "HIGH",
      description: "Green bar fully engulfs prior red body — strong reversal cue.",
      triggerHigh: b.high,
      triggerLow: Math.min(b.low, p.low),
      barsAgo: 0,
    });
  } else if (isGreen(p) && !isGreen(b) && b.open >= p.close && b.close <= p.open && bBody > body(p) * 1.05) {
    out.push({
      id: "BEAR_ENGULFING",
      name: "Bearish Engulfing",
      direction: "BEARISH",
      strength: "HIGH",
      description: "Red bar fully engulfs prior green body — bearish reversal cue.",
      triggerHigh: Math.max(b.high, p.high),
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  // Morning Star / Evening Star (3-bar)
  if (
    !isGreen(p2) &&
    body(p2) / range(p2) >= 0.45 &&
    body(p) / range(p) <= 0.35 &&
    isGreen(b) &&
    b.close > (p2.open + p2.close) / 2
  ) {
    out.push({
      id: "MORNING_STAR",
      name: "Morning Star (3-bar)",
      direction: "BULLISH",
      strength: "HIGH",
      description: "Classic 3-bar bottom reversal reclaiming midpoint of bearish bar.",
      triggerHigh: b.high,
      triggerLow: Math.min(p2.low, p.low, b.low),
      barsAgo: 0,
    });
  } else if (
    isGreen(p2) &&
    body(p2) / range(p2) >= 0.45 &&
    body(p) / range(p) <= 0.35 &&
    !isGreen(b) &&
    b.close < (p2.open + p2.close) / 2
  ) {
    out.push({
      id: "EVENING_STAR",
      name: "Evening Star (3-bar)",
      direction: "BEARISH",
      strength: "HIGH",
      description: "Classic 3-bar top reversal breaking below midpoint of bullish bar.",
      triggerHigh: Math.max(p2.high, p.high, b.high),
      triggerLow: b.low,
      barsAgo: 0,
    });
  }

  return out;
}

// ===========================================================================
// 4. DVM Scorecard & Auto SWOT (Trendlyne-style)
// ===========================================================================

export type DvmGrade = "GOOD" | "MID" | "LOW";

export interface DvmScorecard {
  durability: number; // 0-100
  valuation: number; // 0-100
  momentum: number; // 0-100
  dGrade: DvmGrade;
  vGrade: DvmGrade;
  mGrade: DvmGrade;
  compositeLabel: string;
  swot: {
    strengths: string[];
    weaknesses: string[];
    opportunities: string[];
    threats: string[];
  };
}

function gradeScore(score: number, goodThr = 55, midThr = 35): DvmGrade {
  if (score >= goodThr) return "GOOD";
  if (score >= midThr) return "MID";
  return "LOW";
}

export function computeDvmAndSwot(
  stock: AnalyzedFundamentalStock,
  intradayPctChange = 0,
): DvmScorecard {
  // Durability: Quality (0-25) + Health (0-20) -> 0-100
  const durRaw = ((stock.pillars.quality + stock.pillars.health) / 45) * 100;
  const durability = Math.round(clamp(durRaw, 5, 98));

  // Valuation: Valuation (0-30) -> 0-100
  const valRaw = (stock.pillars.valuation / 30) * 100;
  const valuation = Math.round(clamp(valRaw, 5, 98));

  // Momentum: Growth (0-15) + News Catalyst (0-10) + 52W strength + intraday %
  let momBase = ((stock.pillars.growth + stock.pillars.newsCatalyst) / 25) * 65;
  if (stock.drawdownFrom52wHighPct !== null) {
    // Near 52W high = stronger trend momentum
    momBase += clamp(30 + stock.drawdownFrom52wHighPct * 0.85, 0, 30);
  } else {
    momBase += 15;
  }
  momBase += clamp(intradayPctChange * 3.5, -10, 12);
  const momentum = Math.round(clamp(momBase, 5, 98));

  const dGrade = gradeScore(durability, 56, 36);
  const vGrade = gradeScore(valuation, 52, 34);
  const mGrade = gradeScore(momentum, 58, 38);

  let compositeLabel = "Balanced";
  if (dGrade === "GOOD" && vGrade === "GOOD" && mGrade === "GOOD") {
    compositeLabel = "Strong Performer";
  } else if (dGrade === "GOOD" && vGrade === "GOOD") {
    compositeLabel = "Value Compounder";
  } else if (dGrade === "GOOD" && mGrade === "GOOD") {
    compositeLabel = "Momentum Leader";
  } else if (vGrade === "LOW" && dGrade === "GOOD") {
    compositeLabel = "Expensive Quality";
  } else if (dGrade === "LOW" && vGrade === "GOOD") {
    compositeLabel = "Turnaround / Risky";
  }

  // Build concise, factual SWOT from real metrics
  const strengths: string[] = [...stock.strengths.slice(0, 3)];
  if (strengths.length === 0) {
    if (stock.roePct !== null && stock.roePct >= 14) strengths.push(`Solid ROE (${stock.roePct.toFixed(1)}%)`);
    if (stock.dividendYieldPct !== null && stock.dividendYieldPct >= 1.5)
      strengths.push(`Healthy dividend yield (${stock.dividendYieldPct.toFixed(2)}%)`);
  }

  const weaknesses: string[] = [...stock.risks.slice(0, 3)];
  if (weaknesses.length === 0 && stock.pb !== null && stock.pb > 6) {
    weaknesses.push(`Elevated Price-to-Book (${stock.pb.toFixed(1)}x)`);
  }

  const opportunities: string[] = [];
  if (stock.analystUpsidePct !== null && stock.analystUpsidePct >= 10) {
    opportunities.push(`Street target implies +${stock.analystUpsidePct.toFixed(1)}% upside`);
  }
  if (stock.marginOfSafetyPct !== null && stock.marginOfSafetyPct >= 12) {
    opportunities.push(`Trading ${stock.marginOfSafetyPct.toFixed(1)}% below blended intrinsic value`);
  }
  if (stock.newsSentimentScore > 0.2 && stock.newsItems.length > 0) {
    opportunities.push(`Positive 7d news catalyst (${stock.newsItems[0]!.category.replace(/_/g, " ")})`);
  }
  if (stock.forwardPe !== null && stock.trailingPe !== null && stock.forwardPe < stock.trailingPe * 0.9) {
    opportunities.push(`Forward P/E (${stock.forwardPe.toFixed(1)}x) lower than trailing (${stock.trailingPe.toFixed(1)}x)`);
  }
  if (opportunities.length === 0) {
    opportunities.push("Watch quarterly results & volume breakout confirmation.");
  }

  const threats: string[] = [];
  if (stock.beta !== null && stock.beta > 1.3) {
    threats.push(`High market beta (${stock.beta.toFixed(2)}) increases drawdown swings`);
  }
  if (stock.newsSentimentScore < -0.2 && stock.newsItems.length > 0) {
    threats.push(`Negative recent headline flow (${stock.newsItems[0]!.category.replace(/_/g, " ")})`);
  }
  if (stock.drawdownFrom52wHighPct !== null && stock.drawdownFrom52wHighPct <= -22) {
    threats.push(`Deep pullback (${stock.drawdownFrom52wHighPct.toFixed(1)}% off 52W high)`);
  }
  if (!stock.isFinancial && stock.debtToEquity !== null && stock.debtToEquity > 100) {
    threats.push(`High leverage (D/E ${stock.debtToEquity.toFixed(0)}%) vulnerable to rate shifts`);
  }
  if (threats.length === 0) {
    threats.push("Broad market volatility or sector rotation risk.");
  }

  return {
    durability,
    valuation,
    momentum,
    dGrade,
    vGrade,
    mGrade,
    compositeLabel,
    swot: {
      strengths: strengths.slice(0, 3),
      weaknesses: weaknesses.slice(0, 3),
      opportunities: opportunities.slice(0, 3),
      threats: threats.slice(0, 3),
    },
  };
}

// ===========================================================================
// 5. Custom Multi-Condition Screener Builder (Chartink-style)
// ===========================================================================

export type ScreenerMetricKey =
  | "rsi14"
  | "rvol"
  | "pct_change"
  | "vwap_diff_pct"
  | "adx14"
  | "bias_score"
  | "setup_rr";

export type ScreenerOp = "GT" | "GTE" | "LT" | "LTE";

export interface CustomScreenerRule {
  id: string;
  metric: ScreenerMetricKey;
  op: ScreenerOp;
  value: number;
}

export interface SavedScreenerPreset {
  id: string;
  name: string;
  matchAll: boolean;
  rules: CustomScreenerRule[];
}

export const SCREENER_METRIC_META: Record<ScreenerMetricKey, { label: string; unit: string; defaultVal: number }> = {
  rsi14: { label: "RSI (14)", unit: "", defaultVal: 35 },
  rvol: { label: "RVOL", unit: "x", defaultVal: 1.5 },
  pct_change: { label: "% Change", unit: "%", defaultVal: 1.0 },
  vwap_diff_pct: { label: "VWAP Δ", unit: "%", defaultVal: 0.2 },
  adx14: { label: "ADX (14)", unit: "", defaultVal: 22 },
  bias_score: { label: "Bias Score", unit: "", defaultVal: 25 },
  setup_rr: { label: "Setup R:R", unit: "R", defaultVal: 1.8 },
};

export const STARTER_SCREENER_PRESETS: SavedScreenerPreset[] = [
  {
    id: "preset_vwap_breakout",
    name: "VWAP Vol Breakout",
    matchAll: true,
    rules: [
      { id: "r1", metric: "vwap_diff_pct", op: "GT", value: 0.1 },
      { id: "r2", metric: "rvol", op: "GTE", value: 1.3 },
      { id: "r3", metric: "bias_score", op: "GTE", value: 20 },
    ],
  },
  {
    id: "preset_oversold_bounce",
    name: "Oversold Bounce",
    matchAll: true,
    rules: [
      { id: "r1", metric: "rsi14", op: "LTE", value: 38 },
      { id: "r2", metric: "rvol", op: "GTE", value: 1.0 },
    ],
  },
  {
    id: "preset_strong_momentum",
    name: "Strong Momentum",
    matchAll: true,
    rules: [
      { id: "r1", metric: "adx14", op: "GTE", value: 22 },
      { id: "r2", metric: "bias_score", op: "GTE", value: 35 },
      { id: "r3", metric: "pct_change", op: "GT", value: 0.8 },
    ],
  },
  {
    id: "preset_bearish_breakdown",
    name: "Bearish Breakdown",
    matchAll: true,
    rules: [
      { id: "r1", metric: "bias_score", op: "LTE", value: -25 },
      { id: "r2", metric: "vwap_diff_pct", op: "LT", value: -0.1 },
    ],
  },
];

export function evaluateCustomScanRules(
  row: ScannerRow,
  rules: CustomScreenerRule[],
  matchAll = true,
): boolean {
  if (rules.length === 0) return true;
  const check = (r: CustomScreenerRule): boolean => {
    const raw = row[r.metric];
    if (raw === null || raw === undefined || !Number.isFinite(raw)) return false;
    switch (r.op) {
      case "GT":
        return raw > r.value;
      case "GTE":
        return raw >= r.value;
      case "LT":
        return raw < r.value;
      case "LTE":
        return raw <= r.value;
    }
  };
  return matchAll ? rules.every(check) : rules.some(check);
}

const CUSTOM_PRESETS_KEY = "inpulse.custom_screener_presets.v1";

export function loadSavedScreenerPresets(): SavedScreenerPreset[] {
  try {
    const raw = window.localStorage.getItem(CUSTOM_PRESETS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as SavedScreenerPreset[];
  } catch {
    return [];
  }
}

export function saveCustomScreenerPresets(presets: SavedScreenerPreset[]): void {
  try {
    window.localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(presets.slice(0, 12)));
  } catch {
    // Ignore quota errors
  }
}
