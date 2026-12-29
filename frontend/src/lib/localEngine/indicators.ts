import type {
  CPRLevels,
  CandleBar,
  IndicatorSeries,
  ORBLevels,
  OverlaySeries,
  SwingLevel,
} from "../../types/contracts";
import { istDateKey } from "./marketClock";

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

export function sma(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i] ?? 0;
    if (i >= period) sum -= values[i - period] ?? 0;
    if (i >= period - 1) out[i] = round4(sum / period);
  }
  return out;
}

export function ema(values: number[], period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i] ?? 0;
  let prev = sum / period;
  out[period - 1] = round4(prev);
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i += 1) {
    prev = ((values[i] ?? 0) - prev) * k + prev;
    out[i] = round4(prev);
  }
  return out;
}

function emaFromNullable(values: Array<number | null>, period: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  const validIndices: number[] = [];
  const validVals: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (v !== null && v !== undefined && Number.isFinite(v)) {
      validIndices.push(i);
      validVals.push(v);
    }
  }
  const e = ema(validVals, period);
  for (let j = 0; j < validIndices.length; j += 1) {
    const idx = validIndices[j];
    const ev = e[j];
    if (idx !== undefined && ev !== undefined) out[idx] = ev;
  }
  return out;
}

export function computeVwap(bars: CandleBar[]): {
  vwap: Array<number | null>;
  u1: Array<number | null>;
  l1: Array<number | null>;
  u2: Array<number | null>;
  l2: Array<number | null>;
} {
  const vwap: Array<number | null> = [];
  const u1: Array<number | null> = [];
  const l1: Array<number | null> = [];
  const u2: Array<number | null> = [];
  const l2: Array<number | null> = [];

  let currentDay = "";
  let cumPV = 0;
  let cumPV2 = 0;
  let cumV = 0;

  for (const b of bars) {
    const day = istDateKey(b.time * 1000);
    if (day !== currentDay) {
      currentDay = day;
      cumPV = 0;
      cumPV2 = 0;
      cumV = 0;
    }
    const tp = (b.high + b.low + b.close) / 3;
    const v = Math.max(0, b.volume);
    cumPV += tp * v;
    cumPV2 += tp * tp * v;
    cumV += v;
    if (cumV <= 0) {
      vwap.push(round2(tp));
      u1.push(round2(tp));
      l1.push(round2(tp));
      u2.push(round2(tp));
      l2.push(round2(tp));
    } else {
      const mean = cumPV / cumV;
      const variance = Math.max(0, cumPV2 / cumV - mean * mean);
      const sd = Math.sqrt(variance);
      vwap.push(round2(mean));
      u1.push(round2(mean + sd));
      l1.push(round2(mean - sd));
      u2.push(round2(mean + 2 * sd));
      l2.push(round2(mean - 2 * sd));
    }
  }
  return { vwap, u1, l1, u2, l2 };
}

export function computeRsi(closes: number[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    if (diff >= 0) gainSum += diff;
    else lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : round2(100 - 100 / (1 + avgGain / avgLoss));
  for (let i = period + 1; i < closes.length; i += 1) {
    const diff = (closes[i] ?? 0) - (closes[i - 1] ?? 0);
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : round2(100 - 100 / (1 + avgGain / avgLoss));
  }
  return out;
}

export function computeAtr(bars: CandleBar[], period = 14): Array<number | null> {
  const out: Array<number | null> = new Array(bars.length).fill(null);
  if (bars.length < period + 1) return out;
  const trs: number[] = [0];
  for (let i = 1; i < bars.length; i += 1) {
    const cur = bars[i]!;
    const prevClose = bars[i - 1]!.close;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prevClose), Math.abs(cur.low - prevClose));
    trs.push(tr);
  }
  let sum = 0;
  for (let i = 1; i <= period; i += 1) sum += trs[i] ?? 0;
  let atr = sum / period;
  out[period] = round4(atr);
  for (let i = period + 1; i < bars.length; i += 1) {
    atr = (atr * (period - 1) + (trs[i] ?? 0)) / period;
    out[i] = round4(atr);
  }
  return out;
}

export function computeAdx(
  bars: CandleBar[],
  period = 14,
): { adx: Array<number | null>; diPlus: Array<number | null>; diMinus: Array<number | null> } {
  const n = bars.length;
  const adx: Array<number | null> = new Array(n).fill(null);
  const diPlus: Array<number | null> = new Array(n).fill(null);
  const diMinus: Array<number | null> = new Array(n).fill(null);
  if (n < period * 2) return { adx, diPlus, diMinus };

  const trArr: number[] = [0];
  const dmPlus: number[] = [0];
  const dmMinus: number[] = [0];
  for (let i = 1; i < n; i += 1) {
    const cur = bars[i]!;
    const prev = bars[i - 1]!;
    const up = cur.high - prev.high;
    const dn = prev.low - cur.low;
    dmPlus.push(up > dn && up > 0 ? up : 0);
    dmMinus.push(dn > up && dn > 0 ? dn : 0);
    trArr.push(Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close)));
  }

  let sTr = 0;
  let sP = 0;
  let sM = 0;
  for (let i = 1; i <= period; i += 1) {
    sTr += trArr[i] ?? 0;
    sP += dmPlus[i] ?? 0;
    sM += dmMinus[i] ?? 0;
  }

  const dxArr: Array<number | null> = new Array(n).fill(null);
  const calcDx = (i: number): void => {
    if (sTr <= 0) return;
    const p = (100 * sP) / sTr;
    const m = (100 * sM) / sTr;
    diPlus[i] = round2(p);
    diMinus[i] = round2(m);
    const denom = p + m;
    dxArr[i] = denom > 0 ? (100 * Math.abs(p - m)) / denom : 0;
  };
  calcDx(period);
  for (let i = period + 1; i < n; i += 1) {
    sTr = sTr - sTr / period + (trArr[i] ?? 0);
    sP = sP - sP / period + (dmPlus[i] ?? 0);
    sM = sM - sM / period + (dmMinus[i] ?? 0);
    calcDx(i);
  }

  let dxSum = 0;
  let dxCount = 0;
  let startIdx = -1;
  for (let i = period; i < n; i += 1) {
    const dx = dxArr[i];
    if (dx !== null && dx !== undefined) {
      dxSum += dx;
      dxCount += 1;
      if (dxCount === period) {
        startIdx = i;
        break;
      }
    }
  }
  if (startIdx === -1) return { adx, diPlus, diMinus };
  let curAdx = dxSum / period;
  adx[startIdx] = round2(curAdx);
  for (let i = startIdx + 1; i < n; i += 1) {
    const dx = dxArr[i] ?? curAdx;
    curAdx = (curAdx * (period - 1) + dx) / period;
    adx[i] = round2(curAdx);
  }
  return { adx, diPlus, diMinus };
}

export function computeSupertrend(
  bars: CandleBar[],
  period = 10,
  multiplier = 3.0,
): {
  line: Array<number | null>;
  dir: Array<number | null>;
  flip: "FLIP_BULLISH" | "FLIP_BEARISH" | "NONE";
} {
  const n = bars.length;
  const line: Array<number | null> = new Array(n).fill(null);
  const dir: Array<number | null> = new Array(n).fill(null);
  const atr = computeAtr(bars, period);

  let finalUpper = 0;
  let finalLower = 0;
  let prevDir = 1;
  let initialized = false;

  for (let i = 0; i < n; i += 1) {
    const a = atr[i];
    if (a === null || a === undefined) continue;
    const b = bars[i]!;
    const hl2 = (b.high + b.low) / 2;
    const basicUpper = hl2 + multiplier * a;
    const basicLower = hl2 - multiplier * a;
    if (!initialized) {
      finalUpper = basicUpper;
      finalLower = basicLower;
      prevDir = b.close >= hl2 ? 1 : -1;
      initialized = true;
    } else {
      const prevClose = bars[i - 1]!.close;
      finalUpper = basicUpper < finalUpper || prevClose > finalUpper ? basicUpper : finalUpper;
      finalLower = basicLower > finalLower || prevClose < finalLower ? basicLower : finalLower;
      if (prevDir === -1 && b.close > finalUpper) prevDir = 1;
      else if (prevDir === 1 && b.close < finalLower) prevDir = -1;
    }
    dir[i] = prevDir;
    line[i] = round2(prevDir === 1 ? finalLower : finalUpper);
  }

  let flip: "FLIP_BULLISH" | "FLIP_BEARISH" | "NONE" = "NONE";
  if (n >= 2) {
    const last = dir[n - 1];
    const prev = dir[n - 2];
    if (last === 1 && prev === -1) flip = "FLIP_BULLISH";
    else if (last === -1 && prev === 1) flip = "FLIP_BEARISH";
  }
  return { line, dir, flip };
}

export function computeBollinger(
  closes: number[],
  period = 20,
  mult = 2,
): {
  upper: Array<number | null>;
  mid: Array<number | null>;
  lower: Array<number | null>;
  pctB: Array<number | null>;
  bandwidth: Array<number | null>;
  squeezeActive: boolean[];
  squeezeRelease: boolean[];
} {
  const n = closes.length;
  const upper: Array<number | null> = new Array(n).fill(null);
  const mid: Array<number | null> = sma(closes, period);
  const lower: Array<number | null> = new Array(n).fill(null);
  const pctB: Array<number | null> = new Array(n).fill(null);
  const bandwidth: Array<number | null> = new Array(n).fill(null);
  const squeezeActive: boolean[] = new Array(n).fill(false);
  const squeezeRelease: boolean[] = new Array(n).fill(false);

  for (let i = period - 1; i < n; i += 1) {
    const m = mid[i];
    if (m === null || m === undefined) continue;
    let varSum = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      const diff = (closes[j] ?? m) - m;
      varSum += diff * diff;
    }
    const sd = Math.sqrt(varSum / period);
    const u = m + mult * sd;
    const l = m - mult * sd;
    upper[i] = round2(u);
    lower[i] = round2(l);
    const width = u - l;
    pctB[i] = width > 0 ? round4(((closes[i] ?? m) - l) / width) : 0.5;
    bandwidth[i] = m > 0 ? round4((width / m) * 100) : 0;
  }

  for (let i = period; i < n; i += 1) {
    const bw = bandwidth[i];
    if (bw === null || bw === undefined) continue;
    const window: number[] = [];
    for (let j = Math.max(0, i - 19); j <= i; j += 1) {
      const v = bandwidth[j];
      if (v !== null && v !== undefined) window.push(v);
    }
    const minBw = Math.min(...window);
    const sq = bw <= Math.max(1.2, minBw * 1.1);
    squeezeActive[i] = sq;
    if (!sq && squeezeActive[i - 1]) squeezeRelease[i] = true;
  }
  return { upper, mid, lower, pctB, bandwidth, squeezeActive, squeezeRelease };
}

function computeCprAndPivots(bars: CandleBar[]): CPRLevels | null {
  if (bars.length === 0) return null;
  const byDay = new Map<string, CandleBar[]>();
  for (const b of bars) {
    const d = istDateKey(b.time * 1000);
    const arr = byDay.get(d);
    if (arr) arr.push(b);
    else byDay.set(d, [b]);
  }
  const days = Array.from(byDay.keys()).sort();
  const refDay = days.length >= 2 ? days[days.length - 2]! : days[days.length - 1]!;
  const refBars = byDay.get(refDay) ?? [];
  if (refBars.length === 0) return null;

  let pdh = -Infinity;
  let pdl = Infinity;
  for (const b of refBars) {
    if (b.high > pdh) pdh = b.high;
    if (b.low < pdl) pdl = b.low;
  }
  const pdc = refBars[refBars.length - 1]!.close;
  const pivot = (pdh + pdl + pdc) / 3;
  const bc = (pdh + pdl) / 2;
  const tc = 2 * pivot - bc;
  const cprTop = Math.max(bc, tc);
  const cprBottom = Math.min(bc, tc);
  const r1 = 2 * pivot - pdl;
  const s1 = 2 * pivot - pdh;
  const r2 = pivot + (pdh - pdl);
  const s2 = pivot - (pdh - pdl);
  const r3 = pdh + 2 * (pivot - pdl);
  const s3 = pdl - 2 * (pdh - pivot);
  const widthPct = pivot > 0 ? ((cprTop - cprBottom) / pivot) * 100 : 0;
  const classification: "NARROW" | "AVERAGE" | "WIDE" =
    widthPct < 0.25 ? "NARROW" : widthPct > 0.65 ? "WIDE" : "AVERAGE";

  return {
    pivot: round2(pivot),
    bc: round2(bc),
    tc: round2(tc),
    cpr_top: round2(cprTop),
    cpr_bottom: round2(cprBottom),
    r1: round2(r1),
    r2: round2(r2),
    r3: round2(r3),
    s1: round2(s1),
    s2: round2(s2),
    s3: round2(s3),
    cpr_width_pct: round4(widthPct),
    classification,
    pdh: round2(pdh),
    pdl: round2(pdl),
    pdc: round2(pdc),
  };
}

function computeOrb(bars: CandleBar[], windowMinutes: number): ORBLevels | null {
  if (bars.length === 0) return null;
  const lastDay = istDateKey(bars[bars.length - 1]!.time * 1000);
  const todayBars = bars.filter((b) => istDateKey(b.time * 1000) === lastDay);
  if (todayBars.length === 0) return null;
  const firstTs = todayBars[0]!.time;
  const endTs = firstTs + windowMinutes * 60;
  const windowBars = todayBars.filter((b) => b.time < endTs);
  if (windowBars.length === 0) return null;

  let hi = -Infinity;
  let lo = Infinity;
  for (const b of windowBars) {
    if (b.high > hi) hi = b.high;
    if (b.low < lo) lo = b.low;
  }
  const mid = (hi + lo) / 2;
  const lastClose = todayBars[todayBars.length - 1]!.close;
  const forming = todayBars[todayBars.length - 1]!.time < endTs;
  let status: ORBLevels["status"] = "INSIDE";
  if (forming) status = "FORMING";
  else if (lastClose > hi) status = "BREAKOUT_LONG";
  else if (lastClose < lo) status = "BREAKOUT_SHORT";

  return {
    window_minutes: windowMinutes,
    high: round2(hi),
    low: round2(lo),
    mid: round2(mid),
    range_pct: mid > 0 ? round4(((hi - lo) / mid) * 100) : null,
    status,
  };
}

function computeSwingLevels(bars: CandleBar[]): SwingLevel[] {
  const levels: SwingLevel[] = [];
  if (bars.length < 11) return levels;
  const candidates: Array<{ price: number; kind: "SUPPORT" | "RESISTANCE" }> = [];
  for (let i = 2; i < bars.length - 2; i += 1) {
    const b = bars[i]!;
    if (
      b.high > bars[i - 1]!.high &&
      b.high > bars[i - 2]!.high &&
      b.high > bars[i + 1]!.high &&
      b.high > bars[i + 2]!.high
    ) {
      candidates.push({ price: b.high, kind: "RESISTANCE" });
    }
    if (
      b.low < bars[i - 1]!.low &&
      b.low < bars[i - 2]!.low &&
      b.low < bars[i + 1]!.low &&
      b.low < bars[i + 2]!.low
    ) {
      candidates.push({ price: b.low, kind: "SUPPORT" });
    }
  }
  const grouped: SwingLevel[] = [];
  for (const c of candidates) {
    const match = grouped.find(
      (g) => g.kind === c.kind && Math.abs(g.price - c.price) / Math.max(1, c.price) < 0.004,
    );
    if (match) {
      match.price = round2((match.price * match.touches + c.price) / (match.touches + 1));
      match.touches += 1;
      match.strength = Math.min(100, match.touches * 25);
    } else {
      grouped.push({ price: round2(c.price), kind: c.kind, touches: 1, strength: 25 });
    }
  }
  return grouped
    .sort((a, b) => b.touches - a.touches || b.price - a.price)
    .slice(0, 6);
}

export function computeAllIndicators(bars: CandleBar[]): {
  overlays: OverlaySeries;
  indicators: IndicatorSeries;
} {
  const closes = bars.map((b) => b.close);
  const volumes = bars.map((b) => b.volume);
  const v = computeVwap(bars);
  const ema9 = ema(closes, 9);
  const ema21 = ema(closes, 21);
  const ema50 = ema(closes, 50);
  const ema200 = ema(closes, 200);
  const sma20 = sma(closes, 20);
  const st = computeSupertrend(bars, 10, 3.0);
  const bb = computeBollinger(closes, 20, 2);
  const rsi14 = computeRsi(closes, 14);
  const atr14 = computeAtr(bars, 14);
  const atr14Pct = atr14.map((a, i) => {
    const c = closes[i] ?? 0;
    return a !== null && c > 0 ? round4((a / c) * 100) : null;
  });
  const adxObj = computeAdx(bars, 14);

  const ema12 = ema(closes, 12);
  const ema26 = ema(closes, 26);
  const macdLine: Array<number | null> = closes.map((_, i) => {
    const f = ema12[i];
    const s = ema26[i];
    return f !== null && f !== undefined && s !== null && s !== undefined ? round4(f - s) : null;
  });
  const macdSignal = emaFromNullable(macdLine, 9);
  const macdHist: Array<number | null> = macdLine.map((m, i) => {
    const sig = macdSignal[i];
    return m !== null && m !== undefined && sig !== null && sig !== undefined ? round4(m - sig) : null;
  });

  let macdCrossover: IndicatorSeries["macd_crossover"] = "NONE";
  if (macdHist.length >= 2) {
    const lastH = macdHist[macdHist.length - 1];
    const prevH = macdHist[macdHist.length - 2];
    if (lastH !== null && prevH !== null && lastH !== undefined && prevH !== undefined) {
      if (lastH > 0 && prevH <= 0) macdCrossover = "BULLISH";
      else if (lastH < 0 && prevH >= 0) macdCrossover = "BEARISH";
    }
  }

  const volSma = sma(volumes, 20);
  const rvol: Array<number | null> = volumes.map((vol, i) => {
    const avg = volSma[i];
    return avg !== null && avg !== undefined && avg > 0 ? round2(vol / avg) : null;
  });
  const lastRvol = rvol.length > 0 ? rvol[rvol.length - 1] : null;
  const volumeSpikeState: IndicatorSeries["volume_spike_state"] =
    lastRvol !== null && lastRvol !== undefined
      ? lastRvol >= 2.2
        ? "HIGH_SHOCKER"
        : lastRvol >= 1.4
          ? "MODERATE"
          : "NONE"
      : "NONE";

  return {
    overlays: {
      vwap: v.vwap,
      vwap_upper_1: v.u1,
      vwap_lower_1: v.l1,
      vwap_upper_2: v.u2,
      vwap_lower_2: v.l2,
      ema9,
      ema21,
      ema50,
      ema200,
      sma20,
      supertrend: st.line,
      supertrend_dir: st.dir,
      supertrend_flip: st.flip,
      bb_upper: bb.upper,
      bb_mid: bb.mid,
      bb_lower: bb.lower,
      orb_15m: computeOrb(bars, 15),
      orb_30m: computeOrb(bars, 30),
      cpr: computeCprAndPivots(bars),
      swing_levels: computeSwingLevels(bars),
    },
    indicators: {
      rsi14,
      macd: macdLine,
      macd_signal: macdSignal,
      macd_hist: macdHist,
      atr14,
      atr14_pct: atr14Pct,
      adx14: adxObj.adx,
      di_plus: adxObj.diPlus,
      di_minus: adxObj.diMinus,
      rvol,
      bb_pct_b: bb.pctB,
      bb_bandwidth: bb.bandwidth,
      bb_squeeze_active: bb.squeezeActive,
      bb_squeeze_release: bb.squeezeRelease,
      macd_crossover: macdCrossover,
      volume_spike_state: volumeSpikeState,
    },
  };
}
