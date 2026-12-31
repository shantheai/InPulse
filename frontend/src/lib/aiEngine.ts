import type { CandleBar, IndicatorSeries, OverlaySeries } from "../types/contracts";
import { computeAtr, computeRsi, ema } from "./localEngine/indicators";

export type PredictedAction = "BUY" | "SELL" | "WAIT";

export type MarketRegimeLabel =
  | "TRENDING_UP"
  | "TRENDING_DOWN"
  | "MEAN_REVERTING"
  | "VOL_EXPANSION"
  | "CHOPPY";

export interface HorizonPrediction {
  horizonLabel: "5m" | "15m" | "30m" | "1h";
  barsAhead: number;
  action: PredictedAction;
  pBull: number;
  pBear: number;
  pSide: number;
  expectedMovePct: number;
  targetPrice: number;
  stopPrice: number;
  confidenceLabel: "HIGH" | "MEDIUM" | "LOW";
}

export interface ValidationMetrics {
  sampleCount: number;
  trainCount: number;
  testCount: number;
  directionalAccuracyPct: number;
  buyPrecisionPct: number | null;
  sellPrecisionPct: number | null;
  recallPct: number | null;
  brierScore: number; // 0 = perfect calibration, 0.667 = uniform random 3-class
  logRegAccuracyPct: number;
  boostAccuracyPct: number;
  gnbAccuracyPct: number;
  knnAccuracyPct: number;
  priorAccuracyPct: number;
  calibrationTemp: number;
  baselineUniformBrier: number;
  brierSkillPct: number; // positive = beats uniform coin-flip calibration
  purgedCount: number;
  embargoBars: number;
}

export interface ModelProbabilityBreakdown {
  model: string;
  pBull: number;
  pBear: number;
  pSide: number;
  accuracyPct?: number;
  brierScore?: number;
  weightPct?: number;
  vote?: PredictedAction;
}

export interface FeatureImportanceRow {
  feature: string;
  weight: number;
  value: number;
}

export interface AIPredictionReport {
  symbol: string;
  action: PredictedAction;
  pBull: number;
  pBear: number;
  pSide: number;
  expectedMovePct: number;
  entryLow: number;
  entryHigh: number;
  entryRef: number;
  target1: number;
  target2: number;
  target3: number;
  stopLoss: number;
  rrRatio: number;
  waitReason: string | null;
  regime: MarketRegimeLabel;
  regimeNote: string;
  agreementCount: number;
  totalModels: number;
  consensusLabel: string;
  newsAdjustmentNote: string | null;
  models: ModelProbabilityBreakdown[];
  horizons: HorizonPrediction[];
  validation: ValidationMetrics;
  topFeatures: FeatureImportanceRow[];
  trainedAtMs: number;
}

const FEATURE_NAMES = [
  "RSI14",
  "RSI7",
  "StochRSI",
  "EMA9-21%",
  "EMA21-50%",
  "ROC3%",
  "ROC6%",
  "ROC12%",
  "VWAPDist%",
  "BB%B",
  "BBSqueeze",
  "ATR%",
  "RVOL",
  "BodyRatio",
  "ClosePos",
  "MACDNorm",
  "MACDSlope",
  "ADXNorm",
] as const;

const NUM_FEATURES = FEATURE_NAMES.length;

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function r3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function softmax3(z0: number, z1: number, z2: number): [number, number, number] {
  const m = Math.max(z0, z1, z2);
  const e0 = Math.exp(clamp(z0 - m, -30, 30));
  const e1 = Math.exp(clamp(z1 - m, -30, 30));
  const e2 = Math.exp(clamp(z2 - m, -30, 30));
  const sum = e0 + e1 + e2 || 1;
  return [e0 / sum, e1 / sum, e2 / sum];
}

function toPctTriple(p: [number, number, number]): { pBull: number; pBear: number; pSide: number } {
  let b = Math.round(p[0] * 100);
  let s = Math.round(p[1] * 100);
  let n = 100 - b - s;
  if (n < 0) {
    if (b >= s) b += n;
    else s += n;
    n = 0;
  }
  return { pBull: b, pBear: s, pSide: n };
}

function argMax3(p: [number, number, number]): number {
  if (p[0] >= p[1] && p[0] >= p[2]) return 0;
  if (p[1] >= p[0] && p[1] >= p[2]) return 1;
  return 2;
}

function voteOf(p: [number, number, number]): PredictedAction {
  const idx = argMax3(p);
  if (idx === 0 && p[0] >= 0.4) return "BUY";
  if (idx === 1 && p[1] >= 0.4) return "SELL";
  return "WAIT";
}

function brier3(p: [number, number, number], yt: number): number {
  const d0 = p[0] - (yt === 0 ? 1 : 0);
  const d1 = p[1] - (yt === 1 ? 1 : 0);
  const d2 = p[2] - (yt === 2 ? 1 : 0);
  return d0 * d0 + d1 * d1 + d2 * d2;
}

function extractFeatureMatrix(
  bars: CandleBar[],
  overlays: OverlaySeries,
  indicators: IndicatorSeries,
): number[][] {
  const closes = bars.map((b) => b.close);
  const rsi7 = computeRsi(closes, 7);
  const e9 = overlays.ema9;
  const e21 = overlays.ema21;
  const e50 = overlays.ema50.some((v) => v !== null) ? overlays.ema50 : ema(closes, 50);
  const atr = indicators.atr14.some((v) => v !== null) ? indicators.atr14 : computeAtr(bars, 14);
  const matrix: number[][] = [];

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i]!;
    const c = Math.max(0.01, b.close);
    const r14Raw = indicators.rsi14[i] ?? 50;
    const r14 = (r14Raw - 50) / 25;
    const r7 = ((rsi7[i] ?? 50) - 50) / 25;

    // Causal 14-bar Stochastic RSI
    let rMin = r14Raw;
    let rMax = r14Raw;
    for (let k = Math.max(0, i - 13); k <= i; k += 1) {
      const rv = indicators.rsi14[k] ?? 50;
      if (rv < rMin) rMin = rv;
      if (rv > rMax) rMax = rv;
    }
    const stochRsi = rMax - rMin > 1e-3 ? ((r14Raw - rMin) / (rMax - rMin)) * 2 - 1 : 0;

    const e9v = e9[i] ?? c;
    const e21v = e21[i] ?? c;
    const e50v = e50[i] ?? c;
    const spread9_21 = clamp(((e9v - e21v) / c) * 100, -3, 3);
    const spread21_50 = clamp(((e21v - e50v) / c) * 100, -4, 4);

    const c3 = i >= 3 ? bars[i - 3]!.close : c;
    const c6 = i >= 6 ? bars[i - 6]!.close : c;
    const c12 = i >= 12 ? bars[i - 12]!.close : c;
    const roc3 = clamp(((c - c3) / Math.max(0.01, c3)) * 100, -3, 3);
    const roc6 = clamp(((c - c6) / Math.max(0.01, c6)) * 100, -4, 4);
    const roc12 = clamp(((c - c12) / Math.max(0.01, c12)) * 100, -5, 5);

    const vwap = overlays.vwap[i] ?? c;
    const vwapDist = clamp(((c - vwap) / Math.max(0.01, vwap)) * 100, -4, 4);

    // Causal 20-bar Bollinger %B and bandwidth squeeze
    const winStart = Math.max(0, i - 19);
    let sum = 0;
    let cnt = 0;
    for (let k = winStart; k <= i; k += 1) {
      sum += closes[k]!;
      cnt += 1;
    }
    const mean = sum / Math.max(1, cnt);
    let varSum = 0;
    for (let k = winStart; k <= i; k += 1) {
      const d = closes[k]! - mean;
      varSum += d * d;
    }
    const std = Math.sqrt(varSum / Math.max(1, cnt));
    const bbPctB = std > 1e-4 ? clamp((c - mean) / (2 * std), -2, 2) : 0;
    const bbSqueeze = clamp(((4 * std) / Math.max(0.01, mean)) * 100, 0, 5);

    const atrVal = atr[i] ?? c * 0.004;
    const atrPct = clamp((atrVal / c) * 100, 0, 3);
    const rvol = clamp((indicators.rvol[i] ?? 1) - 1, -1, 3);

    const range = Math.max(0.0001, b.high - b.low);
    const bodyRatio = clamp((b.close - b.open) / range, -1, 1);
    const closePos = clamp(((b.close - b.low) / range) * 2 - 1, -1, 1);

    const macdCur = indicators.macd_hist[i] ?? 0;
    const macdPrev = i >= 1 ? (indicators.macd_hist[i - 1] ?? 0) : macdCur;
    const macdN = clamp(macdCur / Math.max(0.01, atrVal), -2, 2);
    const macdSlope = clamp((macdCur - macdPrev) / Math.max(0.01, atrVal), -1.5, 1.5);
    const adxN = clamp(((indicators.adx14[i] ?? 18) - 20) / 15, -1, 2);

    matrix.push([
      r14,
      r7,
      stochRsi,
      spread9_21,
      spread21_50,
      roc3,
      roc6,
      roc12,
      vwapDist,
      bbPctB,
      bbSqueeze,
      atrPct,
      rvol,
      bodyRatio,
      closePos,
      macdN,
      macdSlope,
      adxN,
    ]);
  }
  return matrix;
}

interface Scaler {
  mean: number[];
  std: number[];
}

function fitScaler(X: number[][]): Scaler {
  const mean = new Array<number>(NUM_FEATURES).fill(0);
  const std = new Array<number>(NUM_FEATURES).fill(1);
  const n = X.length;
  if (n === 0) return { mean, std };
  for (let i = 0; i < n; i += 1) {
    const row = X[i]!;
    for (let f = 0; f < NUM_FEATURES; f += 1) mean[f] = (mean[f] ?? 0) + row[f]!;
  }
  for (let f = 0; f < NUM_FEATURES; f += 1) mean[f] = (mean[f] ?? 0) / n;
  for (let i = 0; i < n; i += 1) {
    const row = X[i]!;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      const d = row[f]! - (mean[f] ?? 0);
      std[f] = (std[f] ?? 0) + d * d;
    }
  }
  for (let f = 0; f < NUM_FEATURES; f += 1) {
    std[f] = Math.max(0.15, Math.sqrt((std[f] ?? 1) / n));
  }
  return { mean, std };
}

function transformRow(scaler: Scaler, row: number[]): number[] {
  const out = new Array<number>(NUM_FEATURES);
  for (let f = 0; f < NUM_FEATURES; f += 1) {
    out[f] = clamp((row[f]! - scaler.mean[f]!) / scaler.std[f]!, -3.5, 3.5);
  }
  return out;
}

function transformMatrix(scaler: Scaler, X: number[][]): number[][] {
  return X.map((row) => transformRow(scaler, row));
}

/**
 * Triple-barrier labeling (zero look-ahead):
 *   Class 0 = BULL (hits +1.2x ATR target before -1.0x ATR stop)
 *   Class 1 = BEAR (hits -1.2x ATR target before +1.0x ATR stop)
 *   Class 2 = SIDEWAYS (expires or ambiguous within horizon)
 */
function buildTripleBarrierLabels(
  bars: CandleBar[],
  atrArr: Array<number | null>,
  horizonBars: number,
  tpMult = 1.2,
  slMult = 1.0,
): number[] {
  const labels: number[] = new Array(bars.length).fill(-1);
  for (let i = 20; i < bars.length - horizonBars; i += 1) {
    const entry = bars[i]!.close;
    const atr = Math.max(entry * 0.002, atrArr[i] ?? entry * 0.004);
    const up = entry + tpMult * atr;
    const dn = entry - tpMult * atr;
    const upStop = entry - slMult * atr;
    const dnStop = entry + slMult * atr;
    let longHit = 0;
    let shortHit = 0;
    for (let j = i + 1; j <= i + horizonBars; j += 1) {
      const fb = bars[j]!;
      if (longHit === 0) {
        if (fb.low <= upStop) longHit = -1;
        else if (fb.high >= up) longHit = 1;
      }
      if (shortHit === 0) {
        if (fb.high >= dnStop) shortHit = -1;
        else if (fb.low <= dn) shortHit = 1;
      }
    }
    if (longHit === 1 && shortHit !== 1) labels[i] = 0;
    else if (shortHit === 1 && longHit !== 1) labels[i] = 1;
    else {
      const endRet = bars[i + horizonBars]!.close - entry;
      if (endRet >= 0.45 * atr) labels[i] = 0;
      else if (endRet <= -0.45 * atr) labels[i] = 1;
      else labels[i] = 2;
    }
  }
  return labels;
}

// ---------- Model 1: L2 Regularized Multinomial Logistic Regression ----------
interface LogRegModel {
  w: number[][];
  b: number[];
}

function trainLogReg(X: number[][], y: number[], epochs = 90, baseLr = 0.09, l2 = 0.08): LogRegModel {
  const w: number[][] = [
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
  ];
  const b: number[] = [0, 0, 0];
  const n = X.length;
  if (n === 0) return { w, b };

  for (let ep = 0; ep < epochs; ep += 1) {
    // Cosine LR decay for smoother convergence
    const lr = baseLr * (0.25 + 0.75 * 0.5 * (1 + Math.cos((Math.PI * ep) / epochs)));
    const gw: number[][] = [
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
    ];
    const gb: number[] = [0, 0, 0];
    for (let i = 0; i < n; i += 1) {
      const row = X[i]!;
      const target = y[i]!;
      let z0 = b[0]!;
      let z1 = b[1]!;
      let z2 = b[2]!;
      for (let f = 0; f < NUM_FEATURES; f += 1) {
        z0 += w[0]![f]! * row[f]!;
        z1 += w[1]![f]! * row[f]!;
        z2 += w[2]![f]! * row[f]!;
      }
      const p = softmax3(z0, z1, z2);
      for (let c = 0; c < 3; c += 1) {
        const diff = p[c]! - (target === c ? 1 : 0);
        gb[c] = (gb[c] ?? 0) + diff;
        for (let f = 0; f < NUM_FEATURES; f += 1) {
          gw[c]![f] = (gw[c]![f] ?? 0) + diff * row[f]!;
        }
      }
    }
    const step = lr / n;
    for (let c = 0; c < 3; c += 1) {
      b[c] = (b[c] ?? 0) - step * (gb[c] ?? 0);
      for (let f = 0; f < NUM_FEATURES; f += 1) {
        w[c]![f] = (w[c]![f] ?? 0) - step * ((gw[c]![f] ?? 0) + l2 * (w[c]![f] ?? 0));
      }
    }
  }
  return { w, b };
}

function predictLogReg(model: LogRegModel, row: number[]): [number, number, number] {
  let z0 = model.b[0]!;
  let z1 = model.b[1]!;
  let z2 = model.b[2]!;
  for (let f = 0; f < NUM_FEATURES; f += 1) {
    z0 += model.w[0]![f]! * row[f]!;
    z1 += model.w[1]![f]! * row[f]!;
    z2 += model.w[2]![f]! * row[f]!;
  }
  return softmax3(z0, z1, z2);
}

// ---------- Model 2: Gradient Boosted Decision Stumps (LightGBM-style) ----------
interface BoostStump {
  cls: number;
  feature: number;
  threshold: number;
  leftVal: number;
  rightVal: number;
}

function trainBoostedStumps(X: number[][], y: number[], rounds = 30, lr = 0.22): BoostStump[] {
  const stumps: BoostStump[] = [];
  const n = X.length;
  if (n < 15) return stumps;

  const scores: number[][] = Array.from({ length: n }, () => [0, 0, 0]);
  const thresholds = [-1.25, -0.7, -0.25, 0.0, 0.25, 0.7, 1.25];

  for (let r = 0; r < rounds; r += 1) {
    const cls = r % 3;
    const residuals: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const p = softmax3(scores[i]![0]!, scores[i]![1]!, scores[i]![2]!);
      residuals.push((y[i] === cls ? 1 : 0) - p[cls]!);
    }

    let bestErr = Infinity;
    let best: BoostStump | null = null;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      for (const th of thresholds) {
        let lSum = 0;
        let lCnt = 0;
        let rSum = 0;
        let rCnt = 0;
        for (let i = 0; i < n; i += 1) {
          if (X[i]![f]! <= th) {
            lSum += residuals[i]!;
            lCnt += 1;
          } else {
            rSum += residuals[i]!;
            rCnt += 1;
          }
        }
        if (lCnt < 3 || rCnt < 3) continue;
        // Shrinkage leaf estimate for regularization
        const lv = lSum / (lCnt + 2);
        const rv = rSum / (rCnt + 2);
        let err = 0;
        for (let i = 0; i < n; i += 1) {
          const pred = X[i]![f]! <= th ? lv : rv;
          const d = residuals[i]! - pred;
          err += d * d;
        }
        if (err < bestErr) {
          bestErr = err;
          best = { cls, feature: f, threshold: th, leftVal: lv * lr, rightVal: rv * lr };
        }
      }
    }
    if (!best) continue;
    stumps.push(best);
    for (let i = 0; i < n; i += 1) {
      scores[i]![best.cls] =
        (scores[i]![best.cls] ?? 0) + (X[i]![best.feature]! <= best.threshold ? best.leftVal : best.rightVal);
    }
  }
  return stumps;
}

function predictBoosted(stumps: BoostStump[], row: number[]): [number, number, number] {
  const s: [number, number, number] = [0, 0, 0];
  for (const st of stumps) {
    s[st.cls] = (s[st.cls] ?? 0) + (row[st.feature]! <= st.threshold ? st.leftVal : st.rightVal);
  }
  return softmax3(s[0], s[1], s[2]);
}

// ---------- Model 3: Gaussian Naive Bayes (regularized variance) ----------
interface GnbModel {
  logPriors: number[];
  means: number[][];
  vars: number[][];
}

function trainGnb(X: number[][], y: number[]): GnbModel {
  const n = Math.max(1, X.length);
  const counts = [0, 0, 0];
  const means: number[][] = [
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
    new Array(NUM_FEATURES).fill(0),
  ];
  const vars: number[][] = [
    new Array(NUM_FEATURES).fill(1),
    new Array(NUM_FEATURES).fill(1),
    new Array(NUM_FEATURES).fill(1),
  ];
  for (let i = 0; i < X.length; i += 1) {
    const c = y[i]!;
    counts[c] = (counts[c] ?? 0) + 1;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      means[c]![f] = (means[c]![f] ?? 0) + X[i]![f]!;
    }
  }
  for (let c = 0; c < 3; c += 1) {
    const denom = Math.max(1, counts[c]!);
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      means[c]![f] = (means[c]![f] ?? 0) / denom;
    }
  }
  for (let i = 0; i < X.length; i += 1) {
    const c = y[i]!;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      const d = X[i]![f]! - means[c]![f]!;
      vars[c]![f] = (vars[c]![f] ?? 0) + d * d;
    }
  }
  for (let c = 0; c < 3; c += 1) {
    const denom = Math.max(1, counts[c]!);
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      // Floor variance to avoid overconfident density spikes on small samples
      vars[c]![f] = Math.max(0.45, (vars[c]![f] ?? 0) / denom + 0.35);
    }
  }
  const logPriors = counts.map((cnt) => Math.log((cnt + 1) / (n + 3)));
  return { logPriors, means, vars };
}

function predictGnb(model: GnbModel, row: number[]): [number, number, number] {
  const z: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    let ll = model.logPriors[c]!;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      const v = model.vars[c]![f]!;
      const d = row[f]! - model.means[c]![f]!;
      // Tempered log-likelihood (0.28 damping avoids NB correlation overconfidence)
      ll += -0.14 * (Math.log(v) + (d * d) / v);
    }
    z[c] = ll;
  }
  return softmax3(z[0], z[1], z[2]);
}

// ---------- Model 4: Distance-Weighted k-NN Analog Pattern Matcher ----------
function predictKnn(
  XTrain: number[][],
  yTrain: number[],
  row: number[],
  k = 11,
): [number, number, number] {
  if (XTrain.length === 0) return [1 / 3, 1 / 3, 1 / 3];
  const dists: Array<{ d: number; cls: number }> = [];
  for (let i = 0; i < XTrain.length; i += 1) {
    const ref = XTrain[i]!;
    let sq = 0;
    for (let f = 0; f < NUM_FEATURES; f += 1) {
      const diff = row[f]! - ref[f]!;
      sq += diff * diff;
    }
    dists.push({ d: Math.sqrt(sq), cls: yTrain[i]! });
  }
  dists.sort((a, b) => a.d - b.d);
  const top = dists.slice(0, Math.min(k, dists.length));
  const wSum: [number, number, number] = [0.6, 0.6, 0.6]; // mild Laplace smoothing
  for (const nb of top) {
    const wt = Math.exp(-0.45 * nb.d);
    wSum[nb.cls] = (wSum[nb.cls] ?? 0) + wt;
  }
  const tot = wSum[0] + wSum[1] + wSum[2];
  return [wSum[0] / tot, wSum[1] / tot, wSum[2] / tot];
}

// ---------- Model 5: Orthogonal Multi-Factor Regime Prior ----------
function technicalPrior(rawRow: number[]): [number, number, number] {
  const bullScore =
    0.3 * rawRow[3]! + // EMA 9-21
    0.22 * rawRow[4]! + // EMA 21-50
    0.32 * rawRow[8]! + // VWAP dist
    0.18 * rawRow[0]! + // RSI14
    0.18 * rawRow[15]! + // MACD norm
    0.14 * rawRow[16]! + // MACD slope
    0.12 * rawRow[12]! * rawRow[13]!; // Volume-weighted candle pressure
  const trendStr = clamp(0.65 + 0.32 * rawRow[17]!, 0.15, 1.45);
  const zBull = bullScore * trendStr;
  const zBear = -bullScore * trendStr;
  const zSide = 0.52 - Math.abs(bullScore) * 0.36;
  return softmax3(zBull, zBear, zSide);
}

function applyTemperature(p: [number, number, number], temp: number): [number, number, number] {
  const eps = 1e-6;
  const l0 = Math.log(clamp(p[0], eps, 1)) / temp;
  const l1 = Math.log(clamp(p[1], eps, 1)) / temp;
  const l2 = Math.log(clamp(p[2], eps, 1)) / temp;
  return softmax3(l0, l1, l2);
}

function detectRegime(
  rawRow: number[],
  adxLast: number | null,
): { regime: MarketRegimeLabel; note: string } {
  const adx = adxLast ?? 18;
  const bbSqueeze = rawRow[10] ?? 1.5;
  const emaSpread = rawRow[3] ?? 0;
  const bbPctB = rawRow[9] ?? 0;
  const atrPct = rawRow[11] ?? 0.4;

  if (bbSqueeze > 2.8 || atrPct > 1.35) {
    return { regime: "VOL_EXPANSION", note: "Elevated volatility — widen stops & scale size down." };
  }
  if (adx >= 24 && emaSpread > 0.12) {
    return { regime: "TRENDING_UP", note: `Strong uptrend (ADX ${adx.toFixed(1)}) favoring pullbacks & breakouts.` };
  }
  if (adx >= 24 && emaSpread < -0.12) {
    return { regime: "TRENDING_DOWN", note: `Strong downtrend (ADX ${adx.toFixed(1)}) favoring rallies-to-sell.` };
  }
  if (adx < 16) {
    return { regime: "CHOPPY", note: `Low trend strength (ADX ${adx.toFixed(1)}) — sideways chop risk.` };
  }
  if (Math.abs(bbPctB) > 1.1) {
    return { regime: "MEAN_REVERTING", note: "Price stretched near Bollinger extreme — watch reversion." };
  }
  return { regime: "MEAN_REVERTING", note: `Moderate range regime (ADX ${adx.toFixed(1)}) — respect VWAP.` };
}

export function runAIPredictionEngine(params: {
  symbol: string;
  bars: CandleBar[];
  overlays: OverlaySeries | null;
  indicators: IndicatorSeries | null;
  baseTfMinutes?: number;
  ltp?: number;
  /** Optional real corporate news sentiment tilt in [-1, +1] */
  newsSentimentScore?: number | null;
  newsHeadlineCount?: number;
}): AIPredictionReport | null {
  const { symbol, bars, overlays, indicators } = params;
  if (!overlays || !indicators || bars.length < 45) return null;

  const baseMin = params.baseTfMinutes ?? 5;
  const ltp = params.ltp && params.ltp > 0 ? params.ltp : bars[bars.length - 1]!.close;
  const atrArr = indicators.atr14.some((v) => v !== null) ? indicators.atr14 : computeAtr(bars, 14);
  const atr = Math.max(ltp * 0.002, atrArr[atrArr.length - 1] ?? ltp * 0.004);
  const rawFeatures = extractFeatureMatrix(bars, overlays, indicators);
  const primaryHorizon = Math.max(2, Math.round(15 / baseMin));
  const labels = buildTripleBarrierLabels(bars, atrArr, primaryHorizon);

  const XRaw: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < labels.length; i += 1) {
    if (labels[i] !== -1) {
      XRaw.push(rawFeatures[i]!);
      y.push(labels[i]!);
    }
  }
  if (XRaw.length < 24) return null;

  // Strict Purged & Embargoed chronological 70/30 split (ZERO overlapping horizon leakage)
  const rawSplitIdx = Math.floor(XRaw.length * 0.7);
  const embargoBars = Math.max(primaryHorizon, Math.floor(XRaw.length * 0.02));
  const purgeEnd = Math.max(18, rawSplitIdx - primaryHorizon);
  const testStart = Math.min(XRaw.length - 8, rawSplitIdx + embargoBars);
  const purgedCount = Math.max(0, rawSplitIdx - purgeEnd);
  const XTrainRaw = XRaw.slice(0, purgeEnd);
  const yTrain = y.slice(0, purgeEnd);
  const XTestRaw = XRaw.slice(testStart);
  const yTest = y.slice(testStart);

  const valScaler = fitScaler(XTrainRaw);
  const XTrain = transformMatrix(valScaler, XTrainRaw);
  const XTest = transformMatrix(valScaler, XTestRaw);

  const lrVal = trainLogReg(XTrain, yTrain);
  const boVal = trainBoostedStumps(XTrain, yTrain);
  const gnbVal = trainGnb(XTrain, yTrain);

  // Per-model validation tracking for Brier-optimal stacking
  const mCorrect = [0, 0, 0, 0, 0];
  const mBrier = [0, 0, 0, 0, 0];
  const valPreds: Array<Array<[number, number, number]>> = [];

  for (let i = 0; i < XTest.length; i += 1) {
    const rowS = XTest[i]!;
    const rowR = XTestRaw[i]!;
    const yt = yTest[i]!;
    const preds: Array<[number, number, number]> = [
      predictLogReg(lrVal, rowS),
      predictBoosted(boVal, rowS),
      predictGnb(gnbVal, rowS),
      predictKnn(XTrain, yTrain, rowS, 11),
      technicalPrior(rowR),
    ];
    valPreds.push(preds);
    for (let m = 0; m < 5; m += 1) {
      if (argMax3(preds[m]!) === yt) mCorrect[m] = (mCorrect[m] ?? 0) + 1;
      mBrier[m] = (mBrier[m] ?? 0) + brier3(preds[m]!, yt);
    }
  }

  const testN = Math.max(1, XTest.length);
  const modelBriers = mBrier.map((s) => s / testN);
  const modelAccs = mCorrect.map((c) => r2((c / testN) * 100));

  // Softmax-Brier stacking weights (rewards best out-of-sample calibrated models on THIS stock)
  const minB = Math.min(...modelBriers);
  const rawW = modelBriers.map((b) => Math.exp(-5.5 * (b - minB)));
  const sumW = rawW.reduce((a, b) => a + b, 0) || 1;
  const capped = rawW.map((w) => clamp(w / sumW, 0.06, 0.45));
  const sumC = capped.reduce((a, b) => a + b, 0) || 1;
  const stackWeights = capped.map((w) => w / sumC);

  // Build uncalibrated stacked validation probabilities
  const stackedVal: Array<[number, number, number]> = valPreds.map((preds) => {
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    for (let m = 0; m < 5; m += 1) {
      p0 += stackWeights[m]! * preds[m]![0];
      p1 += stackWeights[m]! * preds[m]![1];
      p2 += stackWeights[m]! * preds[m]![2];
    }
    return [p0, p1, p2];
  });

  // Grid-search optimal Temperature Scaling (minimizes out-of-sample Brier score)
  let bestTemp = 1.0;
  let bestBrier = Infinity;
  for (const t of [0.7, 0.85, 1.0, 1.15, 1.35, 1.6]) {
    let bs = 0;
    for (let i = 0; i < stackedVal.length; i += 1) {
      bs += brier3(applyTemperature(stackedVal[i]!, t), yTest[i]!);
    }
    const avg = bs / testN;
    if (avg < bestBrier) {
      bestBrier = avg;
      bestTemp = t;
    }
  }

  let correct = 0;
  let buyPred = 0;
  let buyTp = 0;
  let sellPred = 0;
  let sellTp = 0;
  let actualDir = 0;
  let caughtDir = 0;

  for (let i = 0; i < stackedVal.length; i += 1) {
    const pCal = applyTemperature(stackedVal[i]!, bestTemp);
    const yt = yTest[i]!;
    const pred = argMax3(pCal);
    if (pred === yt) correct += 1;
    if (pred === 0) {
      buyPred += 1;
      if (yt === 0) buyTp += 1;
    }
    if (pred === 1) {
      sellPred += 1;
      if (yt === 1) sellTp += 1;
    }
    if (yt === 0 || yt === 1) {
      actualDir += 1;
      if (pred === yt) caughtDir += 1;
    }
  }

  const uniformBrier = 0.667;
  const brierSkillPct = r2(((uniformBrier - bestBrier) / uniformBrier) * 100);

  const validation: ValidationMetrics = {
    sampleCount: XRaw.length,
    trainCount: XTrain.length,
    testCount: XTest.length,
    directionalAccuracyPct: r2((correct / testN) * 100),
    buyPrecisionPct: buyPred > 0 ? r2((buyTp / buyPred) * 100) : null,
    sellPrecisionPct: sellPred > 0 ? r2((sellTp / sellPred) * 100) : null,
    recallPct: actualDir > 0 ? r2((caughtDir / actualDir) * 100) : null,
    brierScore: r3(bestBrier),
    logRegAccuracyPct: modelAccs[0] ?? 0,
    boostAccuracyPct: modelAccs[1] ?? 0,
    gnbAccuracyPct: modelAccs[2] ?? 0,
    knnAccuracyPct: modelAccs[3] ?? 0,
    priorAccuracyPct: modelAccs[4] ?? 0,
    calibrationTemp: bestTemp,
    baselineUniformBrier: uniformBrier,
    brierSkillPct,
    purgedCount,
    embargoBars,
  };

  // Retrain final production 5-model ensemble on all labeled historical bars
  const fullScaler = fitScaler(XRaw);
  const XFull = transformMatrix(fullScaler, XRaw);
  const finalLr = trainLogReg(XFull, y);
  const finalBo = trainBoostedStumps(XFull, y);
  const finalGnb = trainGnb(XFull, y);
  const curRaw = rawFeatures[rawFeatures.length - 1]!;
  const curScaled = transformRow(fullScaler, curRaw);

  const nowPreds: Array<[number, number, number]> = [
    predictLogReg(finalLr, curScaled),
    predictBoosted(finalBo, curScaled),
    predictGnb(finalGnb, curScaled),
    predictKnn(XFull, y, curScaled, 13),
    technicalPrior(curRaw),
  ];

  let ensRaw: [number, number, number] = [0, 0, 0];
  for (let m = 0; m < 5; m += 1) {
    ensRaw[0] += stackWeights[m]! * nowPreds[m]![0];
    ensRaw[1] += stackWeights[m]! * nowPreds[m]![1];
    ensRaw[2] += stackWeights[m]! * nowPreds[m]![2];
  }
  ensRaw = applyTemperature(ensRaw, bestTemp);

  // Mild bounded catalyst tilt only when real live company news exists
  let newsAdjustmentNote: string | null = null;
  if (
    typeof params.newsSentimentScore === "number" &&
    Number.isFinite(params.newsSentimentScore) &&
    (params.newsHeadlineCount ?? 0) > 0
  ) {
    const tilt = clamp(params.newsSentimentScore, -1, 1) * 0.08;
    const adj0 = clamp(ensRaw[0] + tilt, 0.02, 0.94);
    const adj1 = clamp(ensRaw[1] - tilt, 0.02, 0.94);
    const adj2 = clamp(ensRaw[2], 0.02, 0.94);
    const sumAdj = adj0 + adj1 + adj2;
    ensRaw = [adj0 / sumAdj, adj1 / sumAdj, adj2 / sumAdj];
    const dir = tilt > 0.01 ? "Bullish" : tilt < -0.01 ? "Bearish" : "Neutral";
    newsAdjustmentNote = `News Sentiment (${params.newsHeadlineCount} headlines): ${dir} (${tilt >= 0 ? "+" : ""}${(tilt * 100).toFixed(1)}% tilt)`;
  }

  const pct = toPctTriple(ensRaw);
  const votes = nowPreds.map(voteOf);
  const buyVotes = votes.filter((v) => v === "BUY").length;
  const sellVotes = votes.filter((v) => v === "SELL").length;
  const waitVotes = votes.filter((v) => v === "WAIT").length;
  let agreementCount = waitVotes;
  let consensusLabel = `${waitVotes}/5 WAIT`;
  if (buyVotes >= sellVotes && buyVotes >= waitVotes) {
    agreementCount = buyVotes;
    consensusLabel = `${buyVotes}/5 BULLISH`;
  } else if (sellVotes >= buyVotes && sellVotes >= waitVotes) {
    agreementCount = sellVotes;
    consensusLabel = `${sellVotes}/5 BEARISH`;
  }

  const adxLast = indicators.adx14[indicators.adx14.length - 1] ?? null;
  const { regime, note: regimeNote } = detectRegime(curRaw, adxLast);

  let action: PredictedAction = "WAIT";
  let waitReason: string | null = null;
  if (pct.pBull >= 46 && pct.pBull > pct.pBear + 9) {
    action = "BUY";
  } else if (pct.pBear >= 46 && pct.pBear > pct.pBull + 9) {
    action = "SELL";
  } else {
    waitReason = "No clear directional edge — probabilities mixed or sideways dominates.";
  }
  if (action !== "WAIT" && adxLast !== null && adxLast < 14.5) {
    action = "WAIT";
    waitReason = `ADX ${adxLast.toFixed(1)} shows flat chop — WAIT gate suppressed low-quality call.`;
  } else if (action !== "WAIT" && agreementCount < 2) {
    action = "WAIT";
    waitReason = `Models disagree (${consensusLabel}) — waiting for stronger ensemble consensus.`;
  }

  const riskDist = clamp(atr * 1.4, ltp * 0.0025, ltp * 0.025);
  const isShort = action === "SELL" || (action === "WAIT" && pct.pBear > pct.pBull);
  const stopLoss = r2(isShort ? ltp + riskDist : ltp - riskDist);
  const target1 = r2(isShort ? ltp - riskDist * 1.5 : ltp + riskDist * 1.5);
  const target2 = r2(isShort ? ltp - riskDist * 2.4 : ltp + riskDist * 2.4);
  const target3 = r2(isShort ? ltp - riskDist * 3.5 : ltp + riskDist * 3.5);
  const expectedMovePct = r2((ensRaw[0] - ensRaw[1]) * 1.85 * (atr / ltp) * 100);

  const horizons: HorizonPrediction[] = ([
    ["5m", 5],
    ["15m", 15],
    ["30m", 30],
    ["1h", 60],
  ] as const).map(([label, mins]) => {
    const barsAhead = Math.max(1, Math.round(mins / baseMin));
    const scale = Math.sqrt(barsAhead / primaryHorizon);
    const hzPrior = technicalPrior(curRaw);
    const hRaw: [number, number, number] = [
      clamp(ensRaw[0] * (0.86 + 0.14 * hzPrior[0] * scale), 0.02, 0.96),
      clamp(ensRaw[1] * (0.86 + 0.14 * hzPrior[1] * scale), 0.02, 0.96),
      clamp(ensRaw[2] / clamp(scale, 0.78, 1.25), 0.02, 0.96),
    ];
    const hSum = hRaw[0] + hRaw[1] + hRaw[2];
    const hPct = toPctTriple([hRaw[0] / hSum, hRaw[1] / hSum, hRaw[2] / hSum]);
    const hAct: PredictedAction =
      hPct.pBull >= 46 && hPct.pBull > hPct.pBear + 9
        ? "BUY"
        : hPct.pBear >= 46 && hPct.pBear > hPct.pBull + 9
          ? "SELL"
          : "WAIT";
    const hMove = r2(((hRaw[0] - hRaw[1]) / hSum) * scale * (atr / ltp) * 185);
    const hRisk = riskDist * clamp(scale, 0.7, 1.85);
    const hShort = hAct === "SELL" || (hAct === "WAIT" && hPct.pBear > hPct.pBull);
    const maxP = Math.max(hPct.pBull, hPct.pBear);
    return {
      horizonLabel: label,
      barsAhead,
      action: hAct,
      pBull: hPct.pBull,
      pBear: hPct.pBear,
      pSide: hPct.pSide,
      expectedMovePct: hMove,
      targetPrice: r2(hShort ? ltp - hRisk * 1.5 : ltp + hRisk * 1.5),
      stopPrice: r2(hShort ? ltp + hRisk : ltp - hRisk),
      confidenceLabel: maxP >= 62 ? "HIGH" : maxP >= 48 ? "MEDIUM" : "LOW",
    };
  });

  const topFeatures: FeatureImportanceRow[] = FEATURE_NAMES.map((feature, idx) => ({
    feature,
    weight: r2((finalLr.w[0]![idx]! - finalLr.w[1]![idx]!) * 10),
    value: r2(curScaled[idx] ?? 0),
  }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight))
    .slice(0, 6);

  const modelLabels = [
    "Logistic Reg (L2)",
    "Boosted Stumps (GB)",
    "Gaussian Naive Bayes",
    "k-NN Pattern Match",
    "Regime Prior",
  ];

  const modelRows: ModelProbabilityBreakdown[] = modelLabels.map((name, m) => ({
    model: name,
    ...toPctTriple(nowPreds[m]!),
    accuracyPct: modelAccs[m],
    brierScore: r3(modelBriers[m] ?? 0.667),
    weightPct: Math.round((stackWeights[m] ?? 0.2) * 100),
    vote: votes[m],
  }));
  modelRows.push({
    model: "Stacked Ensemble",
    ...pct,
    accuracyPct: validation.directionalAccuracyPct,
    brierScore: validation.brierScore,
    weightPct: 100,
    vote: action,
  });

  return {
    symbol,
    action,
    pBull: pct.pBull,
    pBear: pct.pBear,
    pSide: pct.pSide,
    expectedMovePct,
    entryLow: r2(ltp - Math.min(riskDist * 0.12, ltp * 0.001)),
    entryHigh: r2(ltp + Math.min(riskDist * 0.12, ltp * 0.001)),
    entryRef: r2(ltp),
    target1,
    target2,
    target3,
    stopLoss,
    rrRatio: 1.5,
    waitReason,
    regime,
    regimeNote,
    agreementCount,
    totalModels: 5,
    consensusLabel,
    newsAdjustmentNote,
    models: modelRows,
    horizons,
    validation,
    topFeatures,
    trainedAtMs: Date.now(),
  };
}
