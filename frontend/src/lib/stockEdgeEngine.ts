/**
 * StockEdge-inspired Analytics Engine (100% free, zero-API, deterministic math).
 * Covers:
 * 1. Geometric Multi-Bar Chart Pattern Recognition (Flags, Triangles, Double Top/Bottom,
 *    Head & Shoulders, Wedges, Darvas Box, VCP) with Entry / Target / Stop-Loss.
 * 2. Momentum Score (0-100), Relative Strength vs Nifty, & Edge Meter Score (0-100).
 * 3. Relative Rotation Graph (RRG) 4-Quadrant Engine (Sectors & Stocks).
 * 4. Piotroski-style Fundamental Health Score (honest available-metric check).
 * 5. Named Trading Strategies (Combo Scans) + CSV Exporter.
 */

import type {
  CandleBar,
  IndicatorSeries,
  MarketSnapshot,
  OverlaySeries,
  ScannerRow,
} from "../types/contracts";
import type { AnalyzedFundamentalStock } from "./fundamentalsEngine";
import type { CustomScreenerRule } from "./competitorTools";

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

// ===========================================================================
// 1. Multi-Bar Chart Pattern Recognition (StockEdge Chart Patterns style)
// ===========================================================================

export type PatternDirection = "BULLISH" | "BEARISH";
export type PatternStatus = "BREAKOUT" | "BREAKDOWN" | "FORMING";

export interface ChartPatternResult {
  id: string;
  name: string;
  category: "CONTINUATION" | "REVERSAL" | "COMPRESSION";
  direction: PatternDirection;
  status: PatternStatus;
  confidence: number; // 45-92
  entry: number;
  target: number;
  stopLoss: number;
  rrRatio: number;
  rationale: string;
}

interface PivotPoint {
  idx: number;
  price: number;
}

function findPivots(bars: CandleBar[], lookback = 2): { highs: PivotPoint[]; lows: PivotPoint[] } {
  const highs: PivotPoint[] = [];
  const lows: PivotPoint[] = [];
  for (let i = lookback; i < bars.length - lookback; i += 1) {
    const h = bars[i]!.high;
    const l = bars[i]!.low;
    let isH = true;
    let isL = true;
    for (let j = i - lookback; j <= i + lookback; j += 1) {
      if (j === i) continue;
      if (bars[j]!.high >= h) isH = false;
      if (bars[j]!.low <= l) isL = false;
    }
    if (isH) highs.push({ idx: i, price: h });
    if (isL) lows.push({ idx: i, price: l });
  }
  return { highs, lows };
}

function makePattern(
  id: string,
  name: string,
  category: ChartPatternResult["category"],
  direction: PatternDirection,
  status: PatternStatus,
  confidence: number,
  entry: number,
  target: number,
  stopLoss: number,
  rationale: string,
): ChartPatternResult | null {
  if (!Number.isFinite(entry) || !Number.isFinite(target) || !Number.isFinite(stopLoss)) return null;
  if (entry <= 0 || target <= 0 || stopLoss <= 0) return null;
  const risk = Math.max(0.05, Math.abs(entry - stopLoss));
  const reward = Math.abs(target - entry);
  const rrRatio = r2(reward / risk);
  if (rrRatio < 0.7) return null;
  return {
    id,
    name,
    category,
    direction,
    status,
    confidence: Math.round(clamp(confidence, 45, 92)),
    entry: r2(entry),
    target: r2(target),
    stopLoss: r2(stopLoss),
    rrRatio,
    rationale,
  };
}

export function detectChartPatterns(bars: CandleBar[]): ChartPatternResult[] {
  const n = bars.length;
  if (n < 30) return [];

  const win = bars.slice(-Math.min(100, n));
  const wLen = win.length;
  const last = win[wLen - 1]!.close;
  const { highs, lows } = findPivots(win, 2);
  const patterns: ChartPatternResult[] = [];

  // --- A. Bullish Flag & Bearish Flag (Pole + Tight Consolidation) ---
  if (wLen >= 28) {
    const poleSlice = win.slice(wLen - 26, wLen - 10);
    const flagSlice = win.slice(wLen - 10);
    const pStart = poleSlice[0]!.close;
    const pEnd = poleSlice[poleSlice.length - 1]!.close;
    const polePct = ((pEnd - pStart) / pStart) * 100;
    const poleHeight = Math.abs(pEnd - pStart);
    const fHigh = Math.max(...flagSlice.map((b) => b.high));
    const fLow = Math.min(...flagSlice.map((b) => b.low));
    const flagRange = fHigh - fLow;

    if (polePct >= 0.85 && flagRange <= poleHeight * 0.58 && fLow >= pStart + poleHeight * 0.4) {
      const status: PatternStatus = last >= fHigh * 0.999 ? "BREAKOUT" : "FORMING";
      const pat = makePattern(
        "BULL_FLAG",
        "Bullish Flag",
        "CONTINUATION",
        "BULLISH",
        status,
        status === "BREAKOUT" ? 78 : 66,
        status === "BREAKOUT" ? last : fHigh,
        fHigh + poleHeight * 0.85,
        fLow,
        `Strong +${polePct.toFixed(2)}% flagpole followed by tight ${((flagRange / last) * 100).toFixed(2)}% consolidation.`,
      );
      if (pat) patterns.push(pat);
    } else if (polePct <= -0.85 && flagRange <= poleHeight * 0.58 && fHigh <= pStart - poleHeight * 0.4) {
      const status: PatternStatus = last <= fLow * 1.001 ? "BREAKDOWN" : "FORMING";
      const pat = makePattern(
        "BEAR_FLAG",
        "Bearish Flag",
        "CONTINUATION",
        "BEARISH",
        status,
        status === "BREAKDOWN" ? 78 : 66,
        status === "BREAKDOWN" ? last : fLow,
        Math.max(1, fLow - poleHeight * 0.85),
        fHigh,
        `Sharp ${polePct.toFixed(2)}% drop followed by tight ${((flagRange / last) * 100).toFixed(2)}% pause channel.`,
      );
      if (pat) patterns.push(pat);
    }
  }

  // --- B. Double Bottom (W) & Double Top (M) ---
  if (lows.length >= 2) {
    const l2 = lows[lows.length - 1]!;
    const l1 = lows[lows.length - 2]!;
    const diffPct = Math.abs(l2.price - l1.price) / l1.price * 100;
    if (l2.idx - l1.idx >= 5 && diffPct <= 0.45) {
      const midSlice = win.slice(l1.idx, l2.idx + 1);
      const neckline = Math.max(...midSlice.map((b) => b.high));
      const depth = neckline - Math.min(l1.price, l2.price);
      if (depth / neckline >= 0.004) {
        const status: PatternStatus = last >= neckline ? "BREAKOUT" : "FORMING";
        const pat = makePattern(
          "DOUBLE_BOTTOM",
          "Double Bottom (W)",
          "REVERSAL",
          "BULLISH",
          status,
          status === "BREAKOUT" ? 80 : 65,
          status === "BREAKOUT" ? last : neckline,
          neckline + depth,
          Math.min(l1.price, l2.price) * 0.998,
          `Two aligned swing lows (Δ${diffPct.toFixed(2)}%) defending ₹${Math.min(l1.price, l2.price).toFixed(1)} with neckline at ₹${neckline.toFixed(1)}.`,
        );
        if (pat) patterns.push(pat);
      }
    }
  }

  if (highs.length >= 2) {
    const h2 = highs[highs.length - 1]!;
    const h1 = highs[highs.length - 2]!;
    const diffPct = Math.abs(h2.price - h1.price) / h1.price * 100;
    if (h2.idx - h1.idx >= 5 && diffPct <= 0.45) {
      const midSlice = win.slice(h1.idx, h2.idx + 1);
      const neckline = Math.min(...midSlice.map((b) => b.low));
      const depth = Math.max(h1.price, h2.price) - neckline;
      if (depth / neckline >= 0.004) {
        const status: PatternStatus = last <= neckline ? "BREAKDOWN" : "FORMING";
        const pat = makePattern(
          "DOUBLE_TOP",
          "Double Top (M)",
          "REVERSAL",
          "BEARISH",
          status,
          status === "BREAKDOWN" ? 80 : 65,
          status === "BREAKDOWN" ? last : neckline,
          Math.max(1, neckline - depth),
          Math.max(h1.price, h2.price) * 1.002,
          `Two aligned swing highs (Δ${diffPct.toFixed(2)}%) rejected near ₹${Math.max(h1.price, h2.price).toFixed(1)}; neckline ₹${neckline.toFixed(1)}.`,
        );
        if (pat) patterns.push(pat);
      }
    }
  }

  // --- C. Triangles & Wedges (from last 2 swing highs & 2 swing lows) ---
  if (highs.length >= 2 && lows.length >= 2) {
    const h1 = highs[highs.length - 2]!;
    const h2 = highs[highs.length - 1]!;
    const l1 = lows[lows.length - 2]!;
    const l2 = lows[lows.length - 1]!;
    const hSlopePct = ((h2.price - h1.price) / h1.price) * 100;
    const lSlopePct = ((l2.price - l1.price) / l1.price) * 100;
    const height = Math.max(h1.price, h2.price) - Math.min(l1.price, l2.price);

    if (height > 0 && Math.abs(hSlopePct) <= 0.25 && lSlopePct >= 0.22) {
      const status: PatternStatus = last >= h2.price ? "BREAKOUT" : "FORMING";
      const pat = makePattern(
        "ASC_TRIANGLE",
        "Ascending Triangle",
        "CONTINUATION",
        "BULLISH",
        status,
        status === "BREAKOUT" ? 77 : 64,
        status === "BREAKOUT" ? last : h2.price,
        h2.price + height * 0.8,
        l2.price,
        `Flat resistance near ₹${h2.price.toFixed(1)} with rising higher lows (+${lSlopePct.toFixed(2)}%).`,
      );
      if (pat) patterns.push(pat);
    } else if (height > 0 && Math.abs(lSlopePct) <= 0.25 && hSlopePct <= -0.22) {
      const status: PatternStatus = last <= l2.price ? "BREAKDOWN" : "FORMING";
      const pat = makePattern(
        "DESC_TRIANGLE",
        "Descending Triangle",
        "CONTINUATION",
        "BEARISH",
        status,
        status === "BREAKDOWN" ? 77 : 64,
        status === "BREAKDOWN" ? last : l2.price,
        Math.max(1, l2.price - height * 0.8),
        h2.price,
        `Flat support near ₹${l2.price.toFixed(1)} with lower highs (${hSlopePct.toFixed(2)}%).`,
      );
      if (pat) patterns.push(pat);
    } else if (hSlopePct <= -0.2 && lSlopePct >= 0.2) {
      const dir: PatternDirection = last >= (h2.price + l2.price) / 2 ? "BULLISH" : "BEARISH";
      const pat = makePattern(
        "SYM_TRIANGLE",
        "Symmetrical Triangle",
        "COMPRESSION",
        dir,
        "FORMING",
        60,
        dir === "BULLISH" ? h2.price : l2.price,
        dir === "BULLISH" ? h2.price + height * 0.75 : Math.max(1, l2.price - height * 0.75),
        dir === "BULLISH" ? l2.price : h2.price,
        `Converging trendlines (H ${hSlopePct.toFixed(2)}%, L +${lSlopePct.toFixed(2)}%) — coiling for breakout.`,
      );
      if (pat) patterns.push(pat);
    } else if (hSlopePct <= -0.2 && lSlopePct < hSlopePct * 0.55 && lSlopePct < -0.05) {
      const pat = makePattern(
        "FALLING_WEDGE",
        "Falling Wedge",
        "REVERSAL",
        "BULLISH",
        last >= h2.price ? "BREAKOUT" : "FORMING",
        67,
        last >= h2.price ? last : h2.price,
        h1.price,
        l2.price * 0.997,
        `Downward-sloping converging wedge hints selling pressure fading.`,
      );
      if (pat) patterns.push(pat);
    } else if (lSlopePct >= 0.2 && hSlopePct > 0.05 && hSlopePct < lSlopePct * 0.65) {
      const pat = makePattern(
        "RISING_WEDGE",
        "Rising Wedge",
        "REVERSAL",
        "BEARISH",
        last <= l2.price ? "BREAKDOWN" : "FORMING",
        67,
        last <= l2.price ? last : l2.price,
        l1.price,
        h2.price * 1.003,
        `Upward-narrowing wedge signals weakening buying momentum.`,
      );
      if (pat) patterns.push(pat);
    }
  }

  // --- D. Head & Shoulders / Inverse Head & Shoulders ---
  if (highs.length >= 3) {
    const [ls, hd, rs] = highs.slice(-3);
    if (ls && hd && rs && hd.price > ls.price * 1.002 && hd.price > rs.price * 1.002) {
      const shoulderDiff = Math.abs(ls.price - rs.price) / ls.price * 100;
      if (shoulderDiff <= 0.65) {
        const neck = Math.min(...win.slice(ls.idx, rs.idx + 1).map((b) => b.low));
        const pat = makePattern(
          "HEAD_SHOULDERS",
          "Head & Shoulders",
          "REVERSAL",
          "BEARISH",
          last <= neck ? "BREAKDOWN" : "FORMING",
          last <= neck ? 81 : 64,
          last <= neck ? last : neck,
          Math.max(1, neck - (hd.price - neck)),
          rs.price * 1.002,
          `Left/Right shoulders aligned (Δ${shoulderDiff.toFixed(2)}%) with head peak ₹${hd.price.toFixed(1)}.`,
        );
        if (pat) patterns.push(pat);
      }
    }
  }

  if (lows.length >= 3) {
    const [ls, hd, rs] = lows.slice(-3);
    if (ls && hd && rs && hd.price < ls.price * 0.998 && hd.price < rs.price * 0.998) {
      const shoulderDiff = Math.abs(ls.price - rs.price) / ls.price * 100;
      if (shoulderDiff <= 0.65) {
        const neck = Math.max(...win.slice(ls.idx, rs.idx + 1).map((b) => b.high));
        const pat = makePattern(
          "INV_HEAD_SHOULDERS",
          "Inverse Head & Shoulders",
          "REVERSAL",
          "BULLISH",
          last >= neck ? "BREAKOUT" : "FORMING",
          last >= neck ? 81 : 64,
          last >= neck ? last : neck,
          neck + (neck - hd.price),
          rs.price * 0.998,
          `Bullish reversal trio with head low ₹${hd.price.toFixed(1)} & neckline ₹${neck.toFixed(1)}.`,
        );
        if (pat) patterns.push(pat);
      }
    }
  }

  // --- E. Darvas Box / Range Breakout + VCP (Volatility Contraction Pattern) ---
  if (wLen >= 25) {
    const box = win.slice(wLen - 22, wLen - 1);
    const boxH = Math.max(...box.map((b) => b.high));
    const boxL = Math.min(...box.map((b) => b.low));
    const boxPct = ((boxH - boxL) / boxL) * 100;
    if (boxPct <= 1.65) {
      if (last > boxH) {
        const pat = makePattern(
          "DARVAS_BREAKOUT",
          "Darvas Box Breakout",
          "COMPRESSION",
          "BULLISH",
          "BREAKOUT",
          76,
          last,
          boxH + (boxH - boxL) * 1.4,
          boxL,
          `Broke above tight ${boxPct.toFixed(2)}% 21-bar box (₹${boxL.toFixed(1)}–₹${boxH.toFixed(1)}).`,
        );
        if (pat) patterns.push(pat);
      } else if (last < boxL) {
        const pat = makePattern(
          "DARVAS_BREAKDOWN",
          "Darvas Box Breakdown",
          "COMPRESSION",
          "BEARISH",
          "BREAKDOWN",
          76,
          last,
          Math.max(1, boxL - (boxH - boxL) * 1.4),
          boxH,
          `Broke below tight ${boxPct.toFixed(2)}% 21-bar box (₹${boxL.toFixed(1)}–₹${boxH.toFixed(1)}).`,
        );
        if (pat) patterns.push(pat);
      }
    }

    // VCP: 3 progressively tighter 8-bar ranges
    const r1 = rangePct(win.slice(wLen - 24, wLen - 16));
    const r2v = rangePct(win.slice(wLen - 16, wLen - 8));
    const r3 = rangePct(win.slice(wLen - 8));
    if (r1 > 0.3 && r2v < r1 * 0.85 && r3 < r2v * 0.88) {
      const top = Math.max(...win.slice(wLen - 8).map((b) => b.high));
      const bot = Math.min(...win.slice(wLen - 8).map((b) => b.low));
      const pat = makePattern(
        "VCP",
        "VCP Volatility Squeeze",
        "COMPRESSION",
        "BULLISH",
        last >= top ? "BREAKOUT" : "FORMING",
        last >= top ? 79 : 68,
        last >= top ? last : top,
        top + (top - bot) * 2.2,
        bot,
        `3 contractions: ${r1.toFixed(2)}% → ${r2v.toFixed(2)}% → ${r3.toFixed(2)}%. Classic expansion trigger.`,
      );
      if (pat) patterns.push(pat);
    }
  }

  return patterns
    .sort((a, b) => (a.status !== "FORMING" ? 1 : 0) - (b.status !== "FORMING" ? 1 : 0) || b.confidence - a.confidence)
    .reverse()
    .slice(0, 5);
}

function rangePct(slice: CandleBar[]): number {
  if (slice.length === 0) return 0;
  const hi = Math.max(...slice.map((b) => b.high));
  const lo = Math.min(...slice.map((b) => b.low));
  return lo > 0 ? ((hi - lo) / lo) * 100 : 0;
}

// ===========================================================================
// 2. StockEdge Momentum Score (0-100), Relative Strength & Edge Meter
// ===========================================================================

export interface EdgeMeterReport {
  edgeMeter: number; // 0-100
  edgeLabel: string;
  momentumScore: number; // 0-100 (61-100 Bullish, 41-60 Neutral, 0-40 Bearish)
  momentumZone: "BULLISH" | "NEUTRAL" | "BEARISH";
  rsScore: number; // 0-100 vs benchmark/session
  rsDeltaPct: number;
  summary: string;
}

function lastNum(arr: Array<number | null> | undefined): number | null {
  if (!arr) return null;
  for (let i = arr.length - 1; i >= 0; i -= 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) return v;
  }
  return null;
}

export function computeEdgeMeter(
  bars: CandleBar[],
  overlays: OverlaySeries | null,
  indicators: IndicatorSeries | null,
  benchmarkPctChange = 0,
  fundamentalValueScore?: number | null,
): EdgeMeterReport {
  const n = bars.length;
  const lastClose = n > 0 ? bars[n - 1]!.close : 0;
  const firstClose = n > 0 ? bars[Math.max(0, n - Math.min(n, 75))]!.close : lastClose;
  const stockSessionPct = firstClose > 0 ? ((lastClose - firstClose) / firstClose) * 100 : 0;

  // Momentum Score (0-100) mirroring StockEdge v13 zones
  let mom = 50;
  const rsi = lastNum(indicators?.rsi14);
  if (rsi !== null) mom += (rsi - 50) * 0.7;

  const ema21 = lastNum(overlays?.ema21);
  const ema50 = lastNum(overlays?.ema50);
  if (ema21 !== null && lastClose > 0) mom += lastClose > ema21 ? 10 : -10;
  if (ema50 !== null && ema21 !== null) mom += ema21 > ema50 ? 8 : -8;

  const vwap = lastNum(overlays?.vwap);
  if (vwap !== null && lastClose > 0) mom += lastClose > vwap ? 7 : -7;

  const stDir = lastNum(overlays?.supertrend_dir);
  if (stDir !== null) mom += stDir > 0 ? 8 : -8;

  const rvol = lastNum(indicators?.rvol);
  if (rvol !== null && rvol >= 1.3) {
    mom += stockSessionPct >= 0 ? 6 : -6;
  }
  const momentumScore = Math.round(clamp(mom, 4, 98));
  const momentumZone: EdgeMeterReport["momentumZone"] =
    momentumScore >= 61 ? "BULLISH" : momentumScore <= 40 ? "BEARISH" : "NEUTRAL";

  // Relative Strength vs Nifty / benchmark
  const rsDeltaPct = r2(stockSessionPct - benchmarkPctChange);
  const rsScore = Math.round(clamp(50 + rsDeltaPct * 16, 4, 98));

  // Edge Meter (0-100): Momentum 45% + RS 25% + Fundamentals 30% (or scaled 60/40 if no fundamentals)
  const edgeRaw =
    fundamentalValueScore !== null && fundamentalValueScore !== undefined
      ? momentumScore * 0.45 + rsScore * 0.25 + fundamentalValueScore * 0.30
      : momentumScore * 0.62 + rsScore * 0.38;
  const edgeMeter = Math.round(clamp(edgeRaw, 4, 98));
  const edgeLabel =
    edgeMeter >= 72
      ? "Strong Edge"
      : edgeMeter >= 58
        ? "Bullish Edge"
        : edgeMeter >= 42
          ? "Neutral Zone"
          : "Weak Edge";

  const summary =
    rsDeltaPct >= 0
      ? `Outperforming benchmark by +${rsDeltaPct.toFixed(2)}% with ${momentumZone.toLowerCase()} momentum.`
      : `Lagging benchmark by ${rsDeltaPct.toFixed(2)}% with ${momentumZone.toLowerCase()} momentum.`;

  return { edgeMeter, edgeLabel, momentumScore, momentumZone, rsScore, rsDeltaPct, summary };
}

// ===========================================================================
// 3. Relative Rotation Graph (RRG) — Sectors & Stocks
// ===========================================================================

export type RrgQuadrant = "LEADING" | "WEAKENING" | "LAGGING" | "IMPROVING";

export interface RrgPoint {
  id: string;
  label: string;
  rsRatio: number; // centered at 100 (X axis)
  rsMomentum: number; // centered at 100 (Y axis)
  quadrant: RrgQuadrant;
  pctChange: number;
  breadthPct: number;
}

function classifyQuadrant(rsRatio: number, rsMomentum: number): RrgQuadrant {
  if (rsRatio >= 100 && rsMomentum >= 100) return "LEADING";
  if (rsRatio >= 100 && rsMomentum < 100) return "WEAKENING";
  if (rsRatio < 100 && rsMomentum < 100) return "LAGGING";
  return "IMPROVING";
}

function zScoreScale(values: number[]): (v: number) => number {
  if (values.length === 0) return () => 100;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length;
  const std = Math.max(0.05, Math.sqrt(variance));
  // Map z in [-2, +2] -> [93.6, 106.4] centered cleanly at 100
  return (v: number): number => r2(clamp(100 + ((v - mean) / std) * 3.2, 93.2, 106.8));
}

export function computeSectorRRG(snapshot: MarketSnapshot): RrgPoint[] {
  const raw = snapshot.sectors.map((sec) => {
    const total = Math.max(1, sec.advances + sec.declines + sec.unchanged);
    const breadthPct = (sec.advances / total) * 100;
    const momProxy = (breadthPct - 50) * 0.4 + ((sec.weighted_pct_change ?? sec.pct_change) - sec.pct_change) * 10 + sec.pct_change * 2.5;
    return { sec, breadthPct, momProxy };
  });

  const scaleRatio = zScoreScale(raw.map((r) => r.sec.pct_change));
  const scaleMom = zScoreScale(raw.map((r) => r.momProxy));

  return raw.map(({ sec, breadthPct, momProxy }) => {
    const rsRatio = scaleRatio(sec.pct_change);
    const rsMomentum = scaleMom(momProxy);
    return {
      id: sec.sector,
      label: sec.sector,
      rsRatio,
      rsMomentum,
      quadrant: classifyQuadrant(rsRatio, rsMomentum),
      pctChange: sec.pct_change,
      breadthPct: Math.round(breadthPct),
    };
  });
}

export function computeStockRRG(snapshot: MarketSnapshot): RrgPoint[] {
  const nseQuotes = snapshot.quotes.filter((q) => q.exchange === "NSE").slice(0, 24);
  const raw = nseQuotes.map((q) => {
    const range = Math.max(0.01, q.high - q.low);
    const closeLoc = ((q.ltp - q.low) / range) * 100;
    const vwapBoost = q.vwap && q.vwap > 0 ? ((q.ltp - q.vwap) / q.vwap) * 100 : 0;
    const momProxy = (closeLoc - 50) * 0.6 + vwapBoost * 15;
    return { q, closeLoc, momProxy };
  });

  const scaleRatio = zScoreScale(raw.map((r) => r.q.pct_change));
  const scaleMom = zScoreScale(raw.map((r) => r.momProxy));

  return raw.map(({ q, closeLoc, momProxy }) => {
    const rsRatio = scaleRatio(q.pct_change);
    const rsMomentum = scaleMom(momProxy);
    return {
      id: q.symbol,
      label: q.symbol,
      rsRatio,
      rsMomentum,
      quadrant: classifyQuadrant(rsRatio, rsMomentum),
      pctChange: q.pct_change,
      breadthPct: Math.round(closeLoc),
    };
  });
}

// ===========================================================================
// 4. Piotroski-style Fundamental Health Check (Honest Available Ratios)
// ===========================================================================

export interface PiotroskiCheck {
  label: string;
  passed: boolean | null; // null = unavailable
  reading: string;
}

export interface PiotroskiReport {
  score: number;
  maxAvailable: number;
  normalized9: number;
  grade: "STRONG" | "AVERAGE" | "WEAK";
  checks: PiotroskiCheck[];
}

export function computePiotroskiProxy(stock: AnalyzedFundamentalStock): PiotroskiReport {
  const checks: PiotroskiCheck[] = [
    {
      label: "Positive ROA",
      passed: stock.roaPct !== null ? stock.roaPct > 0 : null,
      reading: stock.roaPct !== null ? `${stock.roaPct.toFixed(2)}%` : "N/A",
    },
    {
      label: "Positive ROE ≥ 12%",
      passed: stock.roePct !== null ? stock.roePct >= 12 : null,
      reading: stock.roePct !== null ? `${stock.roePct.toFixed(1)}%` : "N/A",
    },
    {
      label: "Positive Free Cash Flow",
      passed: stock.isFinancial ? null : stock.freeCashFlowCr !== null ? stock.freeCashFlowCr > 0 : null,
      reading: stock.isFinancial ? "N/A (Bank)" : stock.freeCashFlowCr !== null ? `₹${stock.freeCashFlowCr.toFixed(0)} Cr` : "N/A",
    },
    {
      label: "Low Debt / Equity ≤ 80%",
      passed: stock.isFinancial ? null : stock.debtToEquity !== null ? stock.debtToEquity <= 80 : null,
      reading: stock.isFinancial ? "N/A (Bank)" : stock.debtToEquity !== null ? `${stock.debtToEquity.toFixed(0)}%` : "N/A",
    },
    {
      label: "Current Ratio ≥ 1.0",
      passed: stock.isFinancial ? null : stock.currentRatio !== null ? stock.currentRatio >= 1.0 : null,
      reading: stock.isFinancial ? "N/A (Bank)" : stock.currentRatio !== null ? stock.currentRatio.toFixed(2) : "N/A",
    },
    {
      label: "Operating Margin ≥ 12%",
      passed: stock.operatingMarginPct !== null ? stock.operatingMarginPct >= 12 : null,
      reading: stock.operatingMarginPct !== null ? `${stock.operatingMarginPct.toFixed(1)}%` : "N/A",
    },
    {
      label: "Net Profit Margin ≥ 8%",
      passed: stock.profitMarginPct !== null ? stock.profitMarginPct >= 8 : null,
      reading: stock.profitMarginPct !== null ? `${stock.profitMarginPct.toFixed(1)}%` : "N/A",
    },
    {
      label: "Revenue Growth > 0%",
      passed: stock.revenueGrowthPct !== null ? stock.revenueGrowthPct > 0 : null,
      reading: stock.revenueGrowthPct !== null ? `${stock.revenueGrowthPct.toFixed(1)}%` : "N/A",
    },
    {
      label: "Earnings Growth > 0%",
      passed: stock.earningsGrowthPct !== null ? stock.earningsGrowthPct > 0 : null,
      reading: stock.earningsGrowthPct !== null ? `${stock.earningsGrowthPct.toFixed(1)}%` : "N/A",
    },
  ];

  const available = checks.filter((c) => c.passed !== null);
  const score = available.filter((c) => c.passed === true).length;
  const maxAvailable = available.length;
  const normalized9 = maxAvailable > 0 ? Math.round((score / maxAvailable) * 9) : 0;
  const grade: PiotroskiReport["grade"] =
    normalized9 >= 7 ? "STRONG" : normalized9 >= 4 ? "AVERAGE" : "WEAK";

  return { score, maxAvailable, normalized9, grade, checks };
}

// ===========================================================================
// 5. StockEdge Pre-Built Trading Strategies (Combo Scans) + CSV Export
// ===========================================================================

export interface TradingStrategyPreset {
  id: string;
  name: string;
  tag: string;
  matchAll: boolean;
  rules: CustomScreenerRule[];
}

export const STOCKEDGE_STRATEGIES: TradingStrategyPreset[] = [
  {
    id: "se_momentum_surge",
    name: "Momentum Surge",
    tag: "Bullish",
    matchAll: true,
    rules: [
      { id: "m1", metric: "bias_score", op: "GTE", value: 30 },
      { id: "m2", metric: "adx14", op: "GTE", value: 20 },
      { id: "m3", metric: "pct_change", op: "GT", value: 0.5 },
    ],
  },
  {
    id: "se_breakout_vol",
    name: "Breakout + Vol",
    tag: "Intraday",
    matchAll: true,
    rules: [
      { id: "b1", metric: "rvol", op: "GTE", value: 1.5 },
      { id: "b2", metric: "vwap_diff_pct", op: "GT", value: 0.15 },
    ],
  },
  {
    id: "se_rs_leader",
    name: "RS Leader",
    tag: "Rotation",
    matchAll: true,
    rules: [
      { id: "r1", metric: "pct_change", op: "GTE", value: 1.0 },
      { id: "r2", metric: "rsi14", op: "GTE", value: 55 },
    ],
  },
  {
    id: "se_vwap_inst",
    name: "VWAP Inst. Buy",
    tag: "Swing",
    matchAll: true,
    rules: [
      { id: "v1", metric: "vwap_diff_pct", op: "GTE", value: 0.1 },
      { id: "v2", metric: "rvol", op: "GTE", value: 1.2 },
      { id: "v3", metric: "bias_score", op: "GTE", value: 15 },
    ],
  },
  {
    id: "se_oversold_rev",
    name: "Oversold Reversal",
    tag: "Bounce",
    matchAll: true,
    rules: [
      { id: "o1", metric: "rsi14", op: "LTE", value: 35 },
      { id: "o2", metric: "rvol", op: "GTE", value: 0.9 },
    ],
  },
  {
    id: "se_short_brk",
    name: "Short Breakdown",
    tag: "Bearish",
    matchAll: true,
    rules: [
      { id: "s1", metric: "bias_score", op: "LTE", value: -25 },
      { id: "s2", metric: "vwap_diff_pct", op: "LT", value: -0.1 },
      { id: "s3", metric: "pct_change", op: "LT", value: -0.4 },
    ],
  },
];

export function exportScannerCsv(rows: ScannerRow[], filename = "inpulse-scanner.csv"): void {
  const headers = [
    "Symbol",
    "Exchange",
    "Sector",
    "LTP",
    "PctChange",
    "RVOL",
    "RSI14",
    "VWAP_Diff_Pct",
    "ADX14",
    "BiasScore",
    "BiasLabel",
    "ActiveSetup",
    "SetupRR",
  ];
  const esc = (v: string | number | null | undefined): string => {
    const s = v === null || v === undefined ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    headers.join(","),
    ...rows.map((r) =>
      [
        r.symbol,
        r.exchange,
        r.sector,
        r.ltp,
        r.pct_change,
        r.rvol,
        r.rsi14,
        r.vwap_diff_pct,
        r.adx14,
        r.bias_score,
        r.bias_label,
        r.active_setup,
        r.setup_rr,
      ]
        .map(esc)
        .join(","),
    ),
  ];
  const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
